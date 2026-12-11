import type { AgentContext, AgentEvent, AgentLoopConfig, AgentMessage } from '@earendil-works/pi-agent-core'
import type { AssistantMessage, Message } from '@earendil-works/pi-ai'
import type { AnalysisCheckpoint, AnalysisLedgerSnapshot, AnalysisPlanEntry, AnalysisUsage } from '../../../cache/schema'
import type { Locale } from '../../../locales'
import type { AgentSessionRef, AnalyzeOptions, GroupedResult } from '../../../types/analyze'
import type { DiffsPayload } from '../../../types/diff'
import type { ResolvedModel } from './model'
import type { Analysis } from './schema'
import type { AnalysisLedger } from './tools'
import { runAgentLoop, runAgentLoopContinue } from '@earendil-works/pi-agent-core'
import { serializeRef } from '../../../types/source'
import { createSubmitDeltaTool } from './delta'
import { AGENT_SYSTEM_PROMPT, buildAnalysisPrompt, buildDeltaPrompt, DELTA_SYSTEM_PROMPT } from './prompt'
import { sanitizeMessagesForResume, sumTranscriptUsage } from './resume'
import { createStreamFn } from './runtime'
import { createLedger, createReadDiffsTool, createSubmitGroupingTool } from './tools'

export const MAX_TURNS = 12
export const STEER_TURN = 10
export const READ_BUDGET_CHARS = 200_000
const RESUME_EXTRA_TURNS = 4

const LLM_ROLES = new Set(['system', 'user', 'assistant', 'toolResult'])

export function toLlmMessages(messages: AgentMessage[]): Message[] {
  return messages.filter((message): message is Message => LLM_ROLES.has(message.role))
}

function readPaths(args: unknown): string[] {
  const paths = (args as { paths?: unknown })?.paths
  return Array.isArray(paths) ? paths.filter((path): path is string => typeof path === 'string') : []
}

function snapshotLedger(ledger: AnalysisLedger, steered: boolean, nudged: boolean): AnalysisLedgerSnapshot {
  return {
    turn: ledger.turn,
    charsRead: ledger.charsRead,
    readPaths: [...ledger.readPaths],
    submitAttempts: ledger.submitAttempts,
    steered,
    nudged,
  }
}

export interface LlmResumeInput {
  checkpoint: AnalysisCheckpoint
  /** Drift note appended to the continuation message when the diff changed slightly while paused. */
  driftNote?: string
}

export interface LlmAnalyzeOptions extends AnalyzeOptions {
  /** Called with the full transcript so far whenever a message starts, streams, or ends. */
  onTranscript?: (messages: AgentMessage[]) => void
  /** Structured plan updates (ACP agents emit these; browser/CLI runners omit). */
  onPlan?: (entries: AnalysisPlanEntry[]) => void
  /** Cumulative token/cost usage across assistant turns. */
  onUsage?: (usage: AnalysisUsage) => void
  /** Called as soon as a CLI/ACP agent reports its session reference, before the turn finishes. */
  onSession?: (agent: AgentSessionRef) => void
  /** Incremental checkpoint snapshots emitted at stable turn/tool boundaries. */
  onCheckpoint?: (patch: Partial<AnalysisCheckpoint>) => void
  /** Incremental re-analysis (plans/13): fold the dirty set into this saved result instead of starting over. */
  incremental?: { base: GroupedResult }
  /** Resume from a persisted checkpoint instead of starting from scratch (plans/14). */
  resume?: LlmResumeInput
}

interface AnalysisLoopInput {
  systemPrompt: string
  prompt: string
  tools: AgentContext['tools']
  ledger: AnalysisLedger
  /** Tool that ends the run, for progress wording (`organizing`). */
  submitTool: string
}

/** The shared agent loop: one system prompt, one user prompt, read/submit tools, budget steering. */
async function runAnalysisLoop(diff: DiffsPayload, resolved: ResolvedModel, input: AnalysisLoopInput, options?: LlmAnalyzeOptions): Promise<{ analysis: Analysis, transcript: AgentMessage[] }> {
  const { ledger } = input
  const resume = options?.resume
  let steered = false
  let nudged = false

  if (resume?.checkpoint.ledger) {
    const saved = resume.checkpoint.ledger
    ledger.turn = saved.turn
    ledger.charsRead = saved.charsRead
    ledger.submitAttempts = saved.submitAttempts
    steered = saved.steered
    nudged = saved.nudged
    // Keep only paths whose file sha is unchanged so modified files can be re-read cleanly.
    const liveShaByPath = new Map(diff.files.map(file => [file.path, file.sha]))
    for (const path of saved.readPaths) {
      if (liveShaByPath.get(path) === resume.checkpoint.fileShas[path])
        ledger.readPaths.add(path)
    }
  }

  const maxTurns = resume ? Math.max(MAX_TURNS, ledger.turn + RESUME_EXTRA_TURNS) : MAX_TURNS
  const steerTurn = resume ? Math.max(STEER_TURN, ledger.turn + 2) : STEER_TURN

  const resumedMessages = resume && resume.checkpoint.messages.length > 0
    ? sanitizeMessagesForResume(resume.checkpoint.messages, {
        submitTool: input.submitTool,
        pendingFix: resume.checkpoint.pendingFix,
        driftNote: resume.driftNote,
      })
    : undefined

  const context: AgentContext = {
    messages: resumedMessages ?? [{ role: 'system', content: input.systemPrompt, timestamp: Date.now() }],
    tools: input.tools,
  }
  const prompt: AgentMessage = { role: 'user', content: input.prompt, timestamp: Date.now() }

  const config: AgentLoopConfig = {
    model: resolved.model,
    apiKey: resolved.apiKey,
    sessionId: serializeRef(diff.ref),
    cacheRetention: 'short',
    convertToLlm: toLlmMessages,
    getSteeringMessages: async () => {
      if (steered || (ledger.charsRead <= READ_BUDGET_CHARS && ledger.turn < steerTurn))
        return []
      steered = true
      return [{ role: 'user', content: `Reading budget exhausted. Call ${input.submitTool} now with what you have.`, timestamp: Date.now() }]
    },
    getFollowUpMessages: async () => {
      if (nudged || ledger.result !== undefined)
        return []
      nudged = true
      return [{ role: 'user', content: `Call ${input.submitTool} now.`, timestamp: Date.now() }]
    },
    finishTurn: ({ message }) => {
      if (message.stopReason === 'error' || message.stopReason === 'aborted')
        return undefined
      if (ledger.result !== undefined || ledger.turn >= maxTurns)
        return { action: 'end' }
      return undefined
    },
  }

  // The loop works on its own copy of the context, so the live transcript is rebuilt from
  // message events: each message starts once, then streams updates that replace it.
  const live: AgentMessage[] = [...context.messages]
  if (resumedMessages)
    options?.onTranscript?.([...live])

  const emitCheckpoint = (phase?: AnalysisCheckpoint['phase']) => {
    const usage = sumTranscriptUsage(live)
    if (usage)
      options?.onUsage?.(usage)
    options?.onCheckpoint?.({
      step: ledger.turn,
      messages: [...live],
      ledger: snapshotLedger(ledger, steered, nudged),
      usage,
      ...(phase ? { phase } : {}),
    })
  }

  const handleMessageUpdate = (event: Extract<AgentEvent, { type: 'message_update' | 'message_end' }>) => {
    live[live.length - 1] = event.message
    options?.onTranscript?.([...live])
    if (event.type !== 'message_end')
      return
    const usage = sumTranscriptUsage(live)
    if (usage)
      options?.onUsage?.(usage)
  }

  const emit = (event: AgentEvent) => {
    switch (event.type) {
      case 'turn_start':
        ledger.turn += 1
        options?.onProgress?.({ step: ledger.turn, kind: 'thinking' })
        break
      case 'tool_execution_start':
        if (event.toolName === 'read_diffs')
          options?.onProgress?.({ step: ledger.turn, kind: 'reading', paths: readPaths(event.args) })
        else if (event.toolName === input.submitTool)
          options?.onProgress?.({ step: ledger.turn, kind: 'organizing' })
        break
      case 'tool_execution_end':
        emitCheckpoint(event.toolName === input.submitTool ? 'validating' : 'exploring')
        break
      case 'turn_end':
        emitCheckpoint()
        break
      case 'message_start':
        live.push(event.message)
        options?.onTranscript?.([...live])
        break
      case 'message_update':
      case 'message_end':
        handleMessageUpdate(event)
        break
    }
  }

  const streamFn = createStreamFn(resolved)
  const newMessages = resumedMessages
    ? await runAgentLoopContinue(context, config, emit, options?.signal, streamFn)
    : await runAgentLoop([prompt], context, config, emit, options?.signal, streamFn)
  const transcript = [...context.messages, ...newMessages]
  emitCheckpoint()

  const last = newMessages.findLast((message): message is AssistantMessage => message.role === 'assistant')
  // pi-ai reports an abort that lands during auth setup as stopReason 'error', not 'aborted'.
  if (last?.stopReason === 'aborted' || options?.signal?.aborted)
    throw new DOMException('Aborted', 'AbortError')
  if (last?.stopReason === 'error')
    throw new Error(last.errorMessage)
  if (ledger.result === undefined)
    throw new Error('Agent did not submit a grouping')

  return { analysis: ledger.result, transcript }
}

export async function runAgent(diff: DiffsPayload, resolved: ResolvedModel, locale: Locale, options?: LlmAnalyzeOptions): Promise<{ analysis: Analysis, transcript: AgentMessage[] }> {
  const ledger = createLedger()
  return runAnalysisLoop(diff, resolved, {
    systemPrompt: AGENT_SYSTEM_PROMPT,
    prompt: buildAnalysisPrompt(diff, locale),
    tools: [createReadDiffsTool(diff, ledger), createSubmitGroupingTool(diff, ledger)],
    ledger,
    submitTool: 'submit_grouping',
  }, options)
}

/** Incremental re-analysis: the group skeleton plus only what changed, answered as a delta. */
export async function runDeltaAgent(diff: DiffsPayload, resolved: ResolvedModel, locale: Locale, base: GroupedResult, options?: LlmAnalyzeOptions): Promise<{ analysis: Analysis, transcript: AgentMessage[] }> {
  const ledger = createLedger()
  return runAnalysisLoop(diff, resolved, {
    systemPrompt: DELTA_SYSTEM_PROMPT,
    prompt: buildDeltaPrompt(diff, base, locale),
    tools: [createReadDiffsTool(diff, ledger), createSubmitDeltaTool(diff, base, ledger)],
    ledger,
    submitTool: 'submit_delta',
  }, options)
}
