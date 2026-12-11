import type { AgentMessage } from '@earendil-works/pi-agent-core'
import type { AgentStreamEvent } from '@pulls.review/core/local-rpc'
import type { AgentSessionRef, DiffsPayload, GroupedResult } from '@pulls.review/core/types'
import type { LlmRunner } from '../analyze/llm-runner'
import type { LocalAgents } from '../analyze/local-agents'
import type { LocalRpc } from './connection'
import { diagnostics } from '@pulls.review/core/diagnostics'
import { buildAnalysisPrompt, buildDeltaPrompt, buildFallbackResumePrompt, buildSessionContinuePrompt } from '@pulls.review/core/llm'
import { AGENT_SESSION_LOST, AgentStreamEventSchema, LOCAL_AGENT_CHANNEL, LOCAL_RPC, LocalAgentInfoSchema } from '@pulls.review/core/local-rpc'
import * as v from 'valibot'
import { ref } from 'vue'
import { settings } from '../state/settings'

/** What one agent run reported before it ended. */
interface Collected {
  messages: AgentMessage[]
  result?: GroupedResult
  agent?: AgentSessionRef
}

/** What a finished stream amounts to: the collected run, or the error it ended with. */
function ended(end: Extract<AgentStreamEvent, { kind: 'end' }>, collected: Collected): Collected {
  if (end.stopReason === 'aborted')
    throw new DOMException('Aborted', 'AbortError')
  if (end.stopReason === 'error')
    throw end.code === AGENT_SESSION_LOST ? diagnostics.agentSessionLost() : new Error(end.error)
  return { ...collected, agent: end.agent ?? collected.agent }
}

/** The server's agent list, read once per page load. */
export function createLocalAgents(rpc: LocalRpc): LocalAgents {
  const agents: LocalAgents = ref()
  void rpc.call(LOCAL_RPC.agentList).then(list => agents.value = v.parse(v.array(LocalAgentInfoSchema), list))
  return agents
}

/**
 * Runs analysis and chat on the `pulls.review` server through the agent CLI chosen in
 * Settings; any other provider runs in the browser as on the site.
 */
export function createAgentLlmRunner(rpc: LocalRpc, browser: LlmRunner): LlmRunner {
  const chosen = () => {
    const { provider, agent, agentModel } = settings.value.llm
    return provider === 'local-agent' && agent ? { agent, model: agentModel || undefined } : undefined
  }

  /** Subscribes to a run's stream and resolves when it ends; rejects with the run's error. */
  async function follow(streamId: string, signal: AbortSignal, onEvent: (event: AgentStreamEvent) => void | Promise<void>): Promise<Collected> {
    const reader = rpc.streaming.subscribe<unknown>(LOCAL_AGENT_CHANNEL, streamId)
    const collected: Collected = { messages: [] }
    const abort = () => {
      void rpc.call(LOCAL_RPC.agentAbort, { streamId })
      reader.cancel()
    }
    signal.addEventListener('abort', abort)
    try {
      for await (const chunk of reader) {
        // The wire validates messages loosely (`local-rpc.ts`); they are the pi messages the server built.
        const event = v.parse(AgentStreamEventSchema, chunk) as AgentStreamEvent
        if (event.kind === 'session')
          collected.agent = event.agent
        else if (event.kind === 'messages')
          collected.messages = event.messages
        else if (event.kind === 'result')
          collected.result = event.result
        await onEvent(event)
        if (event.kind === 'end')
          return ended(event, collected)
      }
    }
    finally {
      signal.removeEventListener('abort', abort)
    }
    if (signal.aborted)
      throw new DOMException('Aborted', 'AbortError')
    throw new Error('The agent run ended without a result.')
  }

  return {
    isSetup: () => chosen() !== undefined || browser.isSetup(),
    describeChoice() {
      const choice = chosen()
      if (choice)
        return { runnerKind: 'cli', modelStamp: `${choice.agent}/${choice.model || 'default'}` }
      return browser.describeChoice?.()
    },
    async analyze(diff, options) {
      const choice = chosen()
      if (!choice)
        return browser.analyze(diff, options)
      const signal = options.signal ?? new AbortController().signal
      const locale = settings.value.locale
      const base = options.incremental?.base
      const resume = options.resume
        ? {
            agent: options.resume.checkpoint.agent,
            prompt: buildSessionContinuePrompt({
              pendingFix: options.resume.checkpoint.pendingFix,
              driftNote: options.resume.driftNote,
              isDelta: !!base,
            }),
            fallbackPrompt: buildFallbackResumePrompt(options.resume.checkpoint, {
              basePrompt: base ? buildDeltaPrompt(diff, base, locale) : buildAnalysisPrompt(diff, locale),
              driftNote: options.resume.driftNote,
            }),
          }
        : undefined
      const { streamId } = v.parse(
        v.object({ streamId: v.string() }),
        await rpc.call(LOCAL_RPC.agentAnalyze, { ...choice, diff, locale, base, resume }),
      )
      const priorMessages = options.resume?.checkpoint.messages ?? []
      const run = await follow(streamId, signal, (event) => {
        if (event.kind === 'session') {
          options.onSession?.(event.agent)
          options.onCheckpoint?.({ agent: event.agent })
        }
        else if (event.kind === 'progress') {
          options.onProgress?.(event.progress)
        }
        else if (event.kind === 'messages') {
          const combined = priorMessages.length > 0 ? [...priorMessages, ...event.messages.slice(2)] : event.messages
          options.onTranscript?.(combined)
          options.onCheckpoint?.({ messages: combined })
        }
      })
      if (!run.result)
        throw new Error('The agent run ended without a result.')
      const finalMessages = priorMessages.length > 0 ? [...priorMessages, ...run.messages.slice(2)] : run.messages
      return { result: run.result, transcript: finalMessages, agent: run.agent }
    },
    async chat(input) {
      const choice = chosen()
      if (!choice)
        return browser.chat(input)
      const { diff, session, text, signal, onMessages, onGroupingUpdate } = input
      const { streamId } = v.parse(v.object({ streamId: v.string() }), await rpc.call(LOCAL_RPC.agentChat, { ...choice, diff: diff satisfies DiffsPayload, locale: settings.value.locale, session, text }))
      const run = await follow(streamId, signal, async (event) => {
        if (event.kind === 'messages')
          onMessages(event.messages)
        else if (event.kind === 'result')
          await onGroupingUpdate(event.result)
      })
      return run.messages
    },
  }
}
