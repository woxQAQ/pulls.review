import type { AgentMessage } from '@earendil-works/pi-agent-core'
import type { AssistantMessage } from '@earendil-works/pi-ai'
import type { AnalysisCheckpoint, AnalysisPlanEntry } from '@pulls.review/core/cache'
import type { AgentSessionRef, AnalyzeProgress, DiffsPayload, GroupedResult } from '@pulls.review/core/types'
import type { LlmChatInput, LlmRunner } from '../analyze/llm-runner'
import type { DesktopBridge } from './bridge'
import type { AgentInfo, AgentModel, OpenedSession, StreamEvent, StreamUpdate, ToolUpdate } from './mygo'
import { diagnostics } from '@pulls.review/core/diagnostics'
import {
  assistantMessage,
  buildAgentDeltaSystemPrompt,
  buildAgentSystemPrompt,
  buildAnalysisPrompt,
  buildChatResumePrompt,
  buildDeltaPrompt,
  buildFallbackResumePrompt,
  buildSessionContinuePrompt,
  checkAnswer,
  checkDeltaAnswer,
  CLI_AGENT_CHAT_SECTION,
  parseJsonAnswer,
  renderFilesAsText,
  toGroupedResult,
  toolCall,
  toolResultMessage,
} from '@pulls.review/core/llm'
import { Channel } from 'mygo-runtime'
import { ref } from 'vue'
import { settings } from '../state/settings'
import { errorCode } from './bridge'
import { activeProjectID, projects } from './projects'

/**
 * Analysis and chat through an ACP agent (`plans/12-mygo-desktop-acp.md`,
 * `plans/14-ai-analysis-redesign-and-resume.md`).
 *
 * The division of labour is the point. The Go backend owns the process, the protocol and the
 * read-only sandbox; this owns the prompt, the answer's validation, transcript fidelity and
 * checkpointing - the same `@pulls.review/core/llm` contract the CLI's agent adapters use.
 */

/** The agent a run uses, from Settings. */
interface Choice {
  agent: string
  model?: string
}

function chosen(): Choice | undefined {
  const { provider, acpAgent, acpModel } = settings.value.llm
  return provider === 'acp' && acpAgent ? { agent: acpAgent, model: acpModel || undefined } : undefined
}

/** The session the app records, so a chat or resumed analysis continues the same conversation. */
function sessionRef(opened: OpenedSession): AgentSessionRef {
  return { agent: opened.agent, id: opened.sessionId, model: opened.model, protocol: 'acp' }
}

/** Merged state for one ACP tool call across initial `tool_call` and incremental `tool_call_update`s. */
interface MergedToolState {
  id: string
  name: string
  title: string
  kind: string
  status: string
  paths: string[]
  inputPreview: string
  outputPreview: string
  error: string
  startedAt: number
  finished: boolean
}

function summarizeToolFallback(state: MergedToolState): string {
  if (state.title)
    return state.title
  if (state.inputPreview)
    return state.inputPreview
  if (state.paths.length > 0)
    return state.paths[0]!
  if (state.name)
    return state.name
  if (state.kind)
    return state.kind
  return 'tool'
}

function buildToolArgs(state: MergedToolState): Record<string, unknown> {
  return {
    ...(state.paths.length ? { paths: state.paths } : {}),
    ...(state.title ? { title: state.title } : {}),
    ...(state.kind ? { kind: state.kind } : {}),
    ...(state.inputPreview ? { inputPreview: state.inputPreview } : {}),
    ...(state.outputPreview ? { outputPreview: state.outputPreview } : {}),
    ...(state.status ? { status: state.status } : {}),
    ...(state.error ? { error: state.error } : {}),
    startedAt: state.startedAt,
  }
}

/** What one turn needs to know; `undefined` members are nobody's business to handle. */
interface TurnOptions {
  /** Continue this conversation instead of starting one. */
  session?: AgentSessionRef
  /** Set for an incremental re-analysis: the fresh session gets the delta rules and prompt. */
  delta?: GroupedResult
  /** True for follow-up chat (uses chat rules instead of analysis rules). */
  isChat?: boolean
  /** Prior transcript to extend when resuming or retrying within an analysis. */
  initialMessages?: AgentMessage[]
  /** Extra context for a rebuilt session: prepended to the prompt, kept out of the transcript. */
  promptContext?: string
  /** Starting step number so progress steps continue cleanly across retries and resumes. */
  baseStep?: number
  signal?: AbortSignal
  onProgress?: (progress: AnalyzeProgress) => void
  onMessages?: (messages: AgentMessage[]) => void
  onPlan?: (entries: AnalysisPlanEntry[]) => void
  onSession?: (agent: AgentSessionRef) => void
  onCheckpoint?: (patch: Partial<AnalysisCheckpoint>) => void
}

/**
 * Builds a high-fidelity transcript from an ACP turn's stream. Merges incremental
 * `tool_call_update` frames by `id` so empty delta fields never blank out tool rows,
 * captures `thought` chunks as `ThinkingContent`, and forwards `plan` updates.
 */
export function createAcpTurn(
  emit: (messages: AgentMessage[]) => void,
  initialMessages: AgentMessage[] = [],
  onPlan?: (entries: AnalysisPlanEntry[]) => void,
) {
  const transcript: AgentMessage[] = [...initialMessages]
  const tools = new Map<string, MergedToolState>()
  let assistant: AssistantMessage | undefined
  let toolBatches = 0
  let inToolBatch = false

  const flush = () => {
    if (assistant && assistant.content.length)
      transcript.push({ ...assistant, stopReason: assistant.content.some(part => part.type === 'toolCall') ? 'toolUse' : 'stop' })
    assistant = undefined
    inToolBatch = false
  }
  const sync = () => emit(assistant ? [...transcript, assistant] : [...transcript])

  const upsertToolCallPart = (state: MergedToolState) => {
    const displayName = state.name || state.title || state.kind || 'tool'
    const nextCall = toolCall(state.id, displayName, buildToolArgs(state))
    // Update in-place if already in the active assistant message or the latest flushed assistant message.
    if (assistant) {
      const idx = assistant.content.findIndex(part => part.type === 'toolCall' && part.id === state.id)
      if (idx !== -1) {
        const content = [...assistant.content]
        content[idx] = nextCall
        assistant = { ...assistant, content }
        return
      }
    }
    for (let i = transcript.length - 1; i >= 0; i--) {
      const msg = transcript[i]!
      if (msg.role === 'assistant' && Array.isArray(msg.content)) {
        const idx = msg.content.findIndex(part => part.type === 'toolCall' && part.id === state.id)
        if (idx !== -1) {
          const content = [...msg.content]
          content[idx] = nextCall
          transcript[i] = { ...msg, content }
          return
        }
      }
    }
    assistant ??= { ...assistantMessage('acp', 'acp'), stopReason: 'pending' as AssistantMessage['stopReason'] }
    assistant = { ...assistant, content: [...assistant.content, nextCall] }
  }

  const mergeTool = (incoming: ToolUpdate): MergedToolState => {
    const existing = tools.get(incoming.id)
    const state: MergedToolState = existing ?? {
      id: incoming.id,
      name: '',
      title: '',
      kind: '',
      status: incoming.status || 'in_progress',
      paths: [],
      inputPreview: '',
      outputPreview: '',
      error: '',
      startedAt: Date.now(),
      finished: false,
    }
    if (incoming.name)
      state.name = incoming.name
    if (incoming.title)
      state.title = incoming.title
    if (incoming.kind)
      state.kind = incoming.kind
    if (incoming.status)
      state.status = incoming.status
    if (incoming.paths?.length)
      state.paths = incoming.paths
    if (incoming.inputPreview)
      state.inputPreview = incoming.inputPreview
    if (incoming.outputPreview)
      state.outputPreview = incoming.outputPreview
    if (incoming.error)
      state.error = incoming.error
    tools.set(incoming.id, state)
    return state
  }

  const appendTextPart = (kind: 'thinking' | 'text', chunk: string) => {
    inToolBatch = false
    assistant ??= { ...assistantMessage('acp', 'acp'), stopReason: 'pending' as AssistantMessage['stopReason'] }
    const last = assistant.content.at(-1)
    let content: AssistantMessage['content']
    if (kind === 'thinking') {
      content = last?.type === 'thinking'
        ? [...assistant.content.slice(0, -1), { ...last, thinking: last.thinking + chunk }]
        : [...assistant.content, { type: 'thinking' as const, thinking: chunk }]
    }
    else {
      content = last?.type === 'text'
        ? [...assistant.content.slice(0, -1), { ...last, text: last.text + chunk }]
        : [...assistant.content, { type: 'text' as const, text: chunk }]
    }
    assistant = { ...assistant, content }
    sync()
  }

  const applyPlan = (update: StreamUpdate) => {
    const structured: AnalysisPlanEntry[] = update.plan?.length
      ? update.plan.map(entry => ({
          content: entry.content,
          status: entry.status === 'completed' || entry.status === 'in_progress' || entry.status === 'pending'
            ? entry.status
            : undefined,
        }))
      : (update.entries ?? []).map(content => ({ content }))
    onPlan?.(structured)
  }

  const applyTool = (incoming: ToolUpdate): { tool: MergedToolState, newBatch: boolean } => {
    const state = mergeTool(incoming)
    let newBatch = false
    if (!inToolBatch && (state.status === 'pending' || state.status === 'in_progress')) {
      inToolBatch = true
      toolBatches += 1
      newBatch = true
    }

    upsertToolCallPart(state)
    if ((state.status === 'completed' || state.status === 'failed') && !state.finished) {
      state.finished = true
      flush()
      const resultText = state.error || state.outputPreview || summarizeToolFallback(state)
      const durationMs = Math.max(0, Date.now() - state.startedAt)
      const msg = toolResultMessage(state.id, state.name || state.kind || 'tool', resultText, state.status === 'failed')
      transcript.push({ ...msg, durationMs } as AgentMessage)
    }
    sync()
    return { tool: state, newBatch }
  }

  return {
    all: () => {
      flush()
      return [...transcript]
    },
    snapshot: () => assistant ? [...transcript, assistant] : [...transcript],
    batches: () => toolBatches,
    push(message: AgentMessage) {
      flush()
      transcript.push(message)
      sync()
    },
    /** Applies one protocol update; returns merged tool/step info for progress wording. */
    apply(update: StreamUpdate): { tool?: MergedToolState, newBatch?: boolean } {
      if (update.kind === 'thought' && update.text) {
        appendTextPart('thinking', update.text)
        return {}
      }
      if (update.kind === 'text' && update.text) {
        appendTextPart('text', update.text)
        return {}
      }
      if (update.kind === 'plan') {
        applyPlan(update)
        return {}
      }
      if (update.kind === 'tool' && update.tool)
        return applyTool(update.tool)
      return {}
    },
  }
}

/** The agent list (Settings' picker, and the model catalog's source); `undefined` until read. */
export const acpAgents = ref<AgentInfo[]>()

/** Reads the agent list from the backend, labelling each with how it would run here. */
export async function loadAcpAgents(bridge: DesktopBridge): Promise<void> {
  try {
    acpAgents.value = await bridge.acp.listAgents()
  }
  catch {
    acpAgents.value = []
  }
}

/** One agent's models, by opening and closing a session: ACP has no cheaper way to ask. */
export async function acpModels(bridge: DesktopBridge, agent: string): Promise<AgentModel[]> {
  const opened = await bridge.acp.probe(agent)
  return opened?.models ?? []
}

/**
 * The sessions still open in the backend, by ACP session id. Kept alive across pauses and
 * completed analyses so both resumed runs and follow-up chats avoid cold-starting the agent.
 */
const live = new Map<string, OpenedSession>()

function rulesForTurn(opened: OpenedSession, diff: DiffsPayload, options: TurnOptions): string {
  const ctx = { patchPath: opened.patchPath, repository: diff.ref.kind === 'local' }
  if (options.isChat) {
    // A chat on a rebuilt session needs the review rules again: where the patch is and
    // what shape an answer takes; a continued conversation already has them.
    return options.session ? CLI_AGENT_CHAT_SECTION : `${buildAgentSystemPrompt(ctx)}\n\n${CLI_AGENT_CHAT_SECTION}`
  }
  return options.delta ? buildAgentDeltaSystemPrompt(ctx) : buildAgentSystemPrompt(ctx)
}

function isSessionLostError(err: unknown): boolean {
  return err instanceof Error && (
    err.name === 'agentSessionLost'
    // The backend's coded errors reach the page as `[agent-session-lost] …` messages.
    || errorCode(err) === 'agent-session-lost'
    || /no longer has this conversation|cannot reopen/i.test(err.message)
  )
}

/** Opens a session for the turn, mapping the backend's coded session-lost error to the diagnostic. */
async function openForTurn(bridge: DesktopBridge, choice: Choice, diff: DiffsPayload, resumed: string | undefined): Promise<OpenedSession> {
  let opened: OpenedSession | null = null
  try {
    opened = await bridge.acp.open({
      agent: choice.agent,
      model: choice.model ?? '',
      // A GitHub diff names no project, so its agent runs where no repository is readable.
      projectId: diff.ref.kind === 'local' ? projectForRepo(diff.ref.repo) : '',
      // The backend writes this where its sandbox lets the agent read it.
      patch: renderFilesAsText(diff.files),
      sessionId: resumed ?? '',
    })
  }
  catch (err) {
    throw isSessionLostError(err) ? diagnostics.agentSessionLost() : err
  }
  if (!opened)
    throw new Error('The agent session could not be opened.')
  return opened
}

/** Ends a turn whose stream reported failure: checkpoint, evict a lost session, throw its error. */
function failTurn(failure: { message: string, code?: string }, options: TurnOptions, turn: ReturnType<typeof createAcpTurn>, step: number, resumed: string | undefined): never {
  if (failure.code === 'agent-session-lost' && resumed)
    live.delete(resumed)
  options.onCheckpoint?.({ step, messages: turn.all() })
  throw failure.code === 'agent-session-lost' ? diagnostics.agentSessionLost() : new Error(failure.message)
}

/**
 * One turn. An analysis opens a session, records it immediately for checkpointing, sends
 * it the rules and prompt, and leaves it alive for resume or follow-up chat.
 */
async function runTurn(
  bridge: DesktopBridge,
  choice: Choice,
  diff: DiffsPayload,
  message: string,
  options: TurnOptions,
): Promise<{ opened: OpenedSession, turn: ReturnType<typeof createAcpTurn>, answer: string, step: number }> {
  const resumed = options.session?.id
  const opened = (resumed ? live.get(resumed) : undefined) ?? await openForTurn(bridge, choice, diff, resumed)

  // Register immediately so a mid-turn pause keeps the live session usable for resume.
  live.set(opened.sessionId, opened)
  const refObj = sessionRef(opened)
  options.onSession?.(refObj)
  options.onCheckpoint?.({ agent: refObj, phase: 'exploring' })

  const turn = createAcpTurn(
    messages => options.onMessages?.(messages),
    options.initialMessages,
    (entries) => {
      options.onPlan?.(entries)
      options.onCheckpoint?.({ plan: entries })
    },
  )
  const rules = rulesForTurn(opened, diff, options)
  if (!resumed && !options.initialMessages?.length)
    turn.push({ role: 'system', content: rules, timestamp: Date.now() })
  turn.push({ role: 'user', content: message, timestamp: Date.now() })

  let step = Math.max(1, options.baseStep ?? 1)
  options.onProgress?.({ step, kind: 'thinking' })

  let answer = ''
  let failure: { message: string, code?: string } | undefined
  const handleUpdate = (update: StreamUpdate) => {
    if (update.kind === 'text')
      answer += update.text ?? ''
    const applied = turn.apply(update)
    if (applied.newBatch)
      step = Math.max(step, (options.baseStep ?? 0) + turn.batches())
    const paths = applied.tool?.paths ?? update.tool?.paths ?? []
    if (paths.length)
      options.onProgress?.({ step, kind: 'reading', paths })
    else if (update.kind === 'thought')
      options.onProgress?.({ step, kind: 'thinking' })
    if (applied.tool && (applied.tool.status === 'completed' || applied.tool.status === 'failed'))
      options.onCheckpoint?.({ step, messages: turn.snapshot(), phase: 'exploring' })
  }

  const events = new Channel<StreamEvent>((event) => {
    if (event.kind === 'update' && event.update)
      handleUpdate(event.update)
    else if (event.kind === 'end' && event.stopReason === 'error')
      failure = { message: event.error ?? 'The agent failed.', code: event.code }
  })

  const onAbort = () => void bridge.acp.cancel(opened.runId)
  options.signal?.addEventListener('abort', onAbort)
  try {
    // The prompt carries the rules: ACP has no system-prompt field, and a session that was
    // loaded rather than kept alive needs them again.
    const promptText = options.promptContext ? `${rules}\n\n${options.promptContext}\n\n${message}` : `${rules}\n\n${message}`
    const result = await bridge.acp.prompt(opened.runId, promptText, events)
    if (result.stopReason === 'error')
      failure = { message: result.error ?? 'The agent failed.', code: result.code }
    if (options.signal?.aborted) {
      options.onCheckpoint?.({ step, messages: turn.all() })
      throw new DOMException('Aborted', 'AbortError')
    }
    if (failure)
      failTurn(failure, options, turn, step, resumed)
  }
  catch (err) {
    // A rejected prompt is how the backend reports a session it reaped (no end event ever
    // arrives); map it to the same diagnostic the stream path throws, so callers fall back.
    if (isSessionLostError(err))
      failTurn({ message: '', code: 'agent-session-lost' }, options, turn, step, resumed)
    throw err
  }
  finally {
    options.signal?.removeEventListener('abort', onAbort)
  }
  return { opened, turn, answer, step }
}

/** The chat's retry re-sends the transcript's last question. */
function lastUserText(messages: AgentMessage[]): string | undefined {
  const last = messages.findLast(message => message.role === 'user')
  if (!last || last.role !== 'user')
    return undefined
  return typeof last.content === 'string' ? last.content : last.content.map(part => part.type === 'text' ? part.text : '').join('')
}

/** The project a local diff belongs to: the checkout it was taken in, or the one on screen. */
function projectForRepo(repo: string): string {
  const owner = projects.value.find(project => project.path === repo || project.worktrees.some(worktree => worktree.path === repo))
  return owner?.id ?? activeProjectID.value
}

/** Analysis through the ACP agent Settings chose; any other provider keeps its own runner. */
export function createAcpRunner(bridge: DesktopBridge, fallback: LlmRunner): LlmRunner {
  function stamp(opened: OpenedSession, choice: Choice): string {
    return `${choice.agent}/${opened.model || choice.model || 'default'}`
  }

  async function runResumedTurn(
    choice: Choice,
    diff: DiffsPayload,
    basePrompt: string,
    resume: NonNullable<Parameters<LlmRunner['analyze']>[1]['resume']>,
    sharedTurn: TurnOptions,
  ) {
    const { checkpoint, driftNote } = resume
    const resumeStep = Math.max(1, checkpoint.step)
    const canNative = checkpoint.agent?.protocol === 'acp' && checkpoint.agent.agent === choice.agent && !!checkpoint.agent.id
    const fallbackPrompt = buildFallbackResumePrompt(checkpoint, { basePrompt, driftNote })
    if (!canNative) {
      return runTurn(bridge, choice, diff, fallbackPrompt, {
        ...sharedTurn,
        initialMessages: checkpoint.messages,
        baseStep: resumeStep,
      })
    }
    const continuePrompt = buildSessionContinuePrompt({
      pendingFix: checkpoint.pendingFix,
      driftNote,
      isDelta: !!sharedTurn.delta,
    })
    try {
      return await runTurn(bridge, choice, diff, continuePrompt, {
        ...sharedTurn,
        session: checkpoint.agent,
        initialMessages: checkpoint.messages,
        baseStep: resumeStep,
      })
    }
    catch (err) {
      if (!isSessionLostError(err))
        throw err
      return runTurn(bridge, choice, diff, fallbackPrompt, {
        ...sharedTurn,
        initialMessages: checkpoint.messages,
        baseStep: resumeStep,
      })
    }
  }

  async function analyze(diff: DiffsPayload, options: Parameters<LlmRunner['analyze']>[1]): Promise<Awaited<ReturnType<LlmRunner['analyze']>>> {
    const choice = chosen()
    if (!choice)
      throw diagnostics.llmNotConfigured()
    const locale = settings.value.locale
    const base = options.incremental?.base
    const basePrompt = base ? buildDeltaPrompt(diff, base, locale) : buildAnalysisPrompt(diff, locale)
    const check = (answer: string | undefined) => base
      ? checkDeltaAnswer(diff, base, parseJsonAnswer(answer))
      : checkAnswer(diff, parseJsonAnswer(answer))
    const sharedTurn: TurnOptions = {
      signal: options.signal,
      onProgress: options.onProgress,
      onMessages: options.onTranscript,
      onPlan: options.onPlan,
      onSession: options.onSession,
      onCheckpoint: options.onCheckpoint,
      delta: base,
    }

    const first = options.resume
      ? await runResumedTurn(choice, diff, basePrompt, options.resume, sharedTurn)
      : await runTurn(bridge, choice, diff, basePrompt, sharedTurn)

    let answer = check(first.answer)
    if ('analysis' in answer) {
      options.onProgress?.({ step: first.step + 1, kind: 'organizing' })
      const result: GroupedResult = toGroupedResult(diff, answer.analysis, stamp(first.opened, choice), locale)
      return { result, transcript: first.turn.all(), agent: sessionRef(first.opened) }
    }

    // Save pendingFix so if the retry is interrupted or fails, resume jumps straight to fixing it.
    const firstMessages = first.turn.all()
    options.onCheckpoint?.({
      phase: 'validating',
      step: first.step + 1,
      pendingFix: answer.fix,
      messages: firstMessages,
      agent: sessionRef(first.opened),
    })

    // One retry in the same conversation: the agent already has the patch read.
    const retry = await runTurn(bridge, choice, diff, answer.fix, {
      ...sharedTurn,
      session: sessionRef(first.opened),
      initialMessages: firstMessages,
      baseStep: first.step + 1,
    })
    answer = check(retry.answer)
    if ('fix' in answer) {
      options.onCheckpoint?.({
        phase: 'validating',
        step: retry.step,
        pendingFix: answer.fix,
        messages: retry.turn.all(),
        agent: sessionRef(retry.opened),
      })
      throw new Error(answer.fix)
    }
    options.onProgress?.({ step: retry.step + 1, kind: 'organizing' })
    const result: GroupedResult = toGroupedResult(diff, answer.analysis, stamp(retry.opened, choice), locale)
    return { result, transcript: retry.turn.all(), agent: sessionRef(retry.opened) }
  }

  /** One chat turn, recovering a lost session: reload the conversation, else re-seed a fresh one. */
  async function chatTurn(
    choice: Choice,
    diff: DiffsPayload,
    message: string,
    resume: AgentSessionRef,
    shared: TurnOptions,
  ): Promise<Awaited<ReturnType<typeof runTurn>>> {
    try {
      return await runTurn(bridge, choice, diff, message, { ...shared, session: resume })
    }
    catch (err) {
      if (!isSessionLostError(err))
        throw err
    }
    try {
      // Tier 1: the live process is gone, but the agent may still reload the conversation.
      return await runTurn(bridge, choice, diff, message, { ...shared, session: resume })
    }
    catch (err) {
      if (!isSessionLostError(err))
        throw err
    }
    // Tier 2: a fresh session, seeded with the conversation so far (off the transcript).
    return runTurn(bridge, choice, diff, message, { ...shared, promptContext: buildChatResumePrompt(shared.initialMessages ?? []) })
  }

  async function chat(input: LlmChatInput): Promise<AgentMessage[]> {
    const choice = chosen()
    if (!choice)
      throw diagnostics.llmNotConfigured()
    const { diff, session, text, signal, onMessages, onGroupingUpdate } = input
    const resume = session.agent
    if (!resume || resume.protocol !== 'acp')
      throw new Error('This conversation was not started with an ACP agent. Analyze again to chat with it.')
    const message = text ?? lastUserText(session.messages)
    if (!message)
      throw new Error('Nothing to send.')

    // The turn echoes the question itself, so its transcript starts before it; a retry
    // (no `text`) re-sends the transcript's last question rather than doubling it. The full
    // history goes along either way, so the session survives the chat intact.
    const prior = text === undefined
      ? session.messages.slice(0, session.messages.findLastIndex(entry => entry.role === 'user'))
      : session.messages
    onMessages([...prior, { role: 'user', content: message, timestamp: Date.now() }])

    const sessionChoice = { agent: resume.agent, model: resume.model }
    const shared: TurnOptions = { isChat: true, signal, onMessages, initialMessages: prior }
    const run = await chatTurn(sessionChoice, diff, message, resume, shared)
    // A fenced grouping is the chat's `update_grouping`: validated before it is applied.
    const parsed = parseJsonAnswer(run.answer)
    if (parsed !== undefined) {
      const checked = checkAnswer(diff, parsed)
      if ('analysis' in checked) {
        await onGroupingUpdate(toGroupedResult(diff, checked.analysis, stamp(run.opened, choice), settings.value.locale))
        run.turn.push(toolResultMessage('grouping', 'update_grouping', `Grouping updated: ${checked.analysis.groups.length} groups.`))
      }
      else {
        run.turn.push(toolResultMessage('grouping', 'update_grouping', checked.fix, true))
      }
    }
    return run.turn.all()
  }

  return {
    isSetup: () => chosen() !== undefined || fallback.isSetup(),
    describeChoice() {
      const choice = chosen()
      if (choice)
        return { runnerKind: 'acp', modelStamp: `${choice.agent}/${choice.model || 'default'}` }
      return fallback.describeChoice?.()
    },
    analyze: (diff, options) => chosen() ? analyze(diff, options) : fallback.analyze(diff, options),
    chat: input => chosen() ? chat(input) : fallback.chat(input),
  }
}
