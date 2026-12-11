import type { AgentMessage } from '@earendil-works/pi-agent-core'
import type { AssistantMessage } from '@earendil-works/pi-ai'
import type { AgentSessionRef, AnalyzeProgress, DiffsPayload, GroupedResult } from '@pulls.review/core/types'
import type { LlmChatInput, LlmRunner } from '../analyze/llm-runner'
import type { DesktopBridge } from './bridge'
import type { AgentInfo, AgentModel, OpenedSession, StreamEvent, StreamUpdate } from './mygo'
import { diagnostics } from '@pulls.review/core/diagnostics'
import {
  assistantMessage,
  buildAgentDeltaSystemPrompt,
  buildAgentSystemPrompt,
  buildAnalysisPrompt,
  buildDeltaPrompt,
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
import { activeProjectID, projects } from './projects'

/**
 * Analysis and chat through an ACP agent (`plans/12-mygo-desktop-acp.md`): the desktop app's
 * replacement for `plans/11`'s per-CLI adapters.
 *
 * The division of labour is the point. The Go backend owns the process, the protocol and the
 * read-only sandbox; this owns the prompt, the answer's validation and the transcript - the
 * same `@pulls.review/core/llm` contract the CLI's agent adapters use, so one agent answering
 * through either transport produces the same groups.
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

/** The session the app records, so a chat continues the same agent conversation. */
function sessionRef(opened: OpenedSession): AgentSessionRef {
  return { agent: opened.agent, id: opened.sessionId, model: opened.model, protocol: 'acp' }
}

/** What one turn needs to know; `undefined` members are nobody's business to handle. */
interface TurnOptions {
  /** Continue this conversation instead of starting one. */
  session?: AgentSessionRef
  /** Set for an incremental re-analysis: the fresh session gets the delta rules and prompt. */
  delta?: GroupedResult
  signal?: AbortSignal
  onProgress?: (progress: AnalyzeProgress) => void
  onMessages?: (messages: AgentMessage[]) => void
}

/**
 * Builds a transcript from a turn's stream. ACP sends deltas (a chunk of text, a thought, a
 * tool call's new status), so this holds the assistant message it is extending and reports
 * the whole transcript after every change - the shape the app's stores already render.
 */
function createTurn(emit: (messages: AgentMessage[]) => void) {
  const transcript: AgentMessage[] = []
  let assistant: AssistantMessage | undefined

  const flush = () => {
    if (assistant && assistant.content.length)
      transcript.push(assistant)
    assistant = undefined
  }
  const sync = () => emit(assistant ? [...transcript, assistant] : [...transcript])

  return {
    all: () => {
      flush()
      return [...transcript]
    },
    push(message: AgentMessage) {
      flush()
      transcript.push(message)
      sync()
    },
    /** Applies one protocol update; the caller decides what the progress line says. */
    apply(update: StreamUpdate) {
      if (update.kind === 'text' && update.text) {
        assistant ??= assistantMessage('acp', 'acp')
        const last = assistant.content.at(-1)
        const content = last?.type === 'text'
          ? [...assistant.content.slice(0, -1), { ...last, text: last.text + update.text }]
          : [...assistant.content, { type: 'text' as const, text: update.text }]
        assistant = { ...assistant, content }
        sync()
        return
      }
      if (update.kind !== 'tool' || !update.tool)
        return
      const { id, name, title, status, paths } = update.tool
      const known = assistant?.content.some(part => part.type === 'toolCall' && part.id === id)
      if (status === 'pending' || status === 'in_progress') {
        if (!known) {
          assistant ??= assistantMessage('acp', 'acp')
          // A tool's arguments are the agent's own; the paths it reports are what the app shows.
          assistant = { ...assistant, content: [...assistant.content, toolCall(id, name, paths.length ? { paths } : {})] }
          sync()
        }
        return
      }
      // A finished call belongs under the reply it came from, as its result.
      flush()
      transcript.push(toolResultMessage(id, name, title, status === 'failed'))
      sync()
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
 * The sessions still open in the backend, by ACP session id. An analysis is one exchange,
 * but the conversation it starts is what a later chat continues: keeping the agent's process
 * alive means the chat asks about the diff it already read, instead of paying for a load
 * that several agents do not support. The backend closes idle sessions itself.
 */
const live = new Map<string, OpenedSession>()

/**
 * One turn. An analysis opens a session, sends it the rules and the prompt, and leaves it
 * running for the chat; a chat calls the live session straight away, adding only the chat
 * guidance, because the conversation already carries the role, the patch and the rules.
 */
async function runTurn(
  bridge: DesktopBridge,
  choice: Choice,
  diff: DiffsPayload,
  message: string,
  options: TurnOptions,
): Promise<{ opened: OpenedSession, turn: ReturnType<typeof createTurn>, answer: string }> {
  const resumed = options.session?.id
  const opened = (resumed ? live.get(resumed) : undefined) ?? await bridge.acp.open({
    agent: choice.agent,
    model: choice.model ?? '',
    // A GitHub diff names no project, so its agent runs where no repository is readable.
    projectId: diff.ref.kind === 'local' ? projectForRepo(diff.ref.repo) : '',
    // The backend writes this where its sandbox lets the agent read it.
    patch: renderFilesAsText(diff.files),
    sessionId: resumed ?? '',
  })
  if (!opened)
    throw new Error('The agent session could not be opened.')

  const turn = createTurn(messages => options.onMessages?.(messages))
  const rules = resumed
    ? CLI_AGENT_CHAT_SECTION
    : options.delta
      ? buildAgentDeltaSystemPrompt({
          patchPath: opened.patchPath,
          repository: diff.ref.kind === 'local',
        })
      : buildAgentSystemPrompt({
          patchPath: opened.patchPath,
          repository: diff.ref.kind === 'local',
        })
  if (!resumed)
    turn.push({ role: 'system', content: rules, timestamp: Date.now() })
  turn.push({ role: 'user', content: message, timestamp: Date.now() })
  options.onProgress?.({ step: 1, kind: 'thinking' })

  let answer = ''
  let failure: { message: string, code?: string } | undefined
  const events = new Channel<StreamEvent>((event) => {
    if (event.kind === 'update' && event.update) {
      if (event.update.kind === 'text')
        answer += event.update.text ?? ''
      turn.apply(event.update)
      const paths = event.update.tool?.paths ?? []
      if (paths.length)
        options.onProgress?.({ step: 1, kind: 'reading', paths })
      else if (event.update.kind === 'thought')
        options.onProgress?.({ step: 1, kind: 'thinking' })
      return
    }
    if (event.kind === 'end' && event.stopReason === 'error')
      failure = { message: event.error ?? 'The agent failed.', code: event.code }
  })

  const onAbort = () => void bridge.acp.cancel(opened.runId)
  options.signal?.addEventListener('abort', onAbort)
  try {
    // The prompt carries the rules: ACP has no system-prompt field, and a session that was
    // loaded rather than kept alive needs them again.
    const result = await bridge.acp.prompt(opened.runId, `${rules}\n\n${message}`, events)
    if (result.stopReason === 'error')
      failure = { message: result.error ?? 'The agent failed.', code: result.code }
    if (options.signal?.aborted)
      throw new DOMException('Aborted', 'AbortError')
    if (failure) {
      // The backend no longer has the process: the next chat has to start over.
      if (resumed)
        live.delete(resumed)
      throw failure.code === 'agent-session-lost' ? diagnostics.agentSessionLost() : new Error(failure.message)
    }
  }
  finally {
    options.signal?.removeEventListener('abort', onAbort)
  }
  live.set(opened.sessionId, opened)
  return { opened, turn, answer }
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

  async function analyze(diff: DiffsPayload, options: Parameters<LlmRunner['analyze']>[1]): Promise<Awaited<ReturnType<LlmRunner['analyze']>>> {
    const choice = chosen()
    if (!choice)
      throw diagnostics.llmNotConfigured()
    const locale = settings.value.locale
    const base = options.incremental?.base
    const prompt = base ? buildDeltaPrompt(diff, base, locale) : buildAnalysisPrompt(diff, locale)
    const check = (answer: string | undefined) => base
      ? checkDeltaAnswer(diff, base, parseJsonAnswer(answer))
      : checkAnswer(diff, parseJsonAnswer(answer))
    const turn = { signal: options.signal, onProgress: options.onProgress, onMessages: options.onTranscript, delta: base }

    const first = await runTurn(bridge, choice, diff, prompt, turn)
    let answer = check(first.answer)
    if ('analysis' in answer) {
      options.onProgress?.({ step: 2, kind: 'organizing' })
      const result: GroupedResult = toGroupedResult(diff, answer.analysis, stamp(first.opened, choice), locale)
      return { result, transcript: first.turn.all(), agent: sessionRef(first.opened) }
    }

    // One retry in the same conversation: the agent already has the patch read.
    const retry = await runTurn(bridge, choice, diff, answer.fix, { ...turn, session: sessionRef(first.opened) })
    answer = check(retry.answer)
    if ('fix' in answer)
      throw new Error(answer.fix)
    options.onProgress?.({ step: 2, kind: 'organizing' })
    const result: GroupedResult = toGroupedResult(diff, answer.analysis, stamp(retry.opened, choice), locale)
    return { result, transcript: retry.turn.all(), agent: sessionRef(retry.opened) }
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

    const transcript: AgentMessage[] = text === undefined
      ? [...session.messages]
      : [...session.messages, { role: 'user', content: text, timestamp: Date.now() }]
    onMessages(transcript)

    const run = await runTurn(bridge, { agent: resume.agent, model: resume.model }, diff, message, { session: resume, signal, onMessages })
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
    analyze: (diff, options) => chosen() ? analyze(diff, options) : fallback.analyze(diff, options),
    chat: input => chosen() ? chat(input) : fallback.chat(input),
  }
}
