import type { AgentContext, AgentEvent, AgentLoopConfig, AgentMessage } from '@earendil-works/pi-agent-core'
import type { AssistantMessage, Message } from '@earendil-works/pi-ai'
import type { Locale } from '../../../locales'
import type { AnalyzeOptions, GroupedResult } from '../../../types/analyze'
import type { DiffsPayload } from '../../../types/diff'
import type { ResolvedModel } from './model'
import type { Analysis } from './schema'
import type { AnalysisLedger } from './tools'
import { runAgentLoop } from '@earendil-works/pi-agent-core'
import { serializeRef } from '../../../types/source'
import { createSubmitDeltaTool } from './delta'
import { AGENT_SYSTEM_PROMPT, buildAnalysisPrompt, buildDeltaPrompt, DELTA_SYSTEM_PROMPT } from './prompt'
import { createStreamFn } from './runtime'
import { createLedger, createReadDiffsTool, createSubmitGroupingTool } from './tools'

export const MAX_TURNS = 12
export const STEER_TURN = 10
export const READ_BUDGET_CHARS = 200_000

const LLM_ROLES = new Set(['system', 'user', 'assistant', 'toolResult'])

export function toLlmMessages(messages: AgentMessage[]): Message[] {
  return messages.filter((message): message is Message => LLM_ROLES.has(message.role))
}

function readPaths(args: unknown): string[] {
  const paths = (args as { paths?: unknown })?.paths
  return Array.isArray(paths) ? paths.filter((path): path is string => typeof path === 'string') : []
}

export interface LlmAnalyzeOptions extends AnalyzeOptions {
  /** Called with the full transcript so far whenever a message starts, streams, or ends. */
  onTranscript?: (messages: AgentMessage[]) => void
  /** Incremental re-analysis (plans/13): fold the dirty set into this saved result instead of starting over. */
  incremental?: { base: GroupedResult }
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
  let steered = false
  let nudged = false

  const context: AgentContext = {
    messages: [{ role: 'system', content: input.systemPrompt, timestamp: Date.now() }],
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
      if (steered || (ledger.charsRead <= READ_BUDGET_CHARS && ledger.turn < STEER_TURN))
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
      if (ledger.result !== undefined || ledger.turn >= MAX_TURNS)
        return { action: 'end' }
      return undefined
    },
  }

  // The loop works on its own copy of the context, so the live transcript is rebuilt from
  // message events: each message starts once, then streams updates that replace it.
  const live: AgentMessage[] = [...context.messages]

  const emit = (event: AgentEvent) => {
    if (event.type === 'turn_start') {
      ledger.turn += 1
      options?.onProgress?.({ step: ledger.turn, kind: 'thinking' })
    }
    else if (event.type === 'tool_execution_start') {
      if (event.toolName === 'read_diffs')
        options?.onProgress?.({ step: ledger.turn, kind: 'reading', paths: readPaths(event.args) })
      else if (event.toolName === input.submitTool)
        options?.onProgress?.({ step: ledger.turn, kind: 'organizing' })
    }
    else if (event.type === 'message_start') {
      live.push(event.message)
      options?.onTranscript?.([...live])
    }
    else if (event.type === 'message_update' || event.type === 'message_end') {
      live[live.length - 1] = event.message
      options?.onTranscript?.([...live])
    }
  }

  const newMessages = await runAgentLoop([prompt], context, config, emit, options?.signal, createStreamFn(resolved))
  const transcript = [...context.messages, ...newMessages]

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
