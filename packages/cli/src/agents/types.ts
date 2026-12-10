import type { AgentMessage } from '@earendil-works/pi-agent-core'
import type { LocalAgentName } from '@pulls.review/core/analyze'
import type { ModelOption } from '@pulls.review/core/llm'

export interface AgentRunInput {
  /** The repository for a local target; an empty temp dir for a GitHub one. */
  cwd: string
  system: string
  prompt: string
  /** Omitted = the agent's default. */
  model?: string
  /** A session id to continue. */
  resume?: string
  /** Stable storage for CLIs whose session lookup is scoped to the working directory. */
  sessionDir?: string
  signal: AbortSignal
}

/** What a CLI's own event stream is mapped into; nothing outside the adapter knows the CLI's format. */
export type AgentCliEvent
  = | { kind: 'session', id: string, model?: string }
    | { kind: 'message', message: AgentMessage }
    /** The last answer: structured output when the CLI validated it, else the final text. `isError`: the CLI reported the run failed, `text` says why. */
    | { kind: 'final', text?: string, structured?: unknown, isError?: boolean }
    | { kind: 'exit', code: number | null, stderr: string, sessionLost: boolean }

export interface AgentCli {
  name: LocalAgentName
  label: string
  /** The CLI's version, or `undefined` when it is not on `PATH`. */
  detect: () => Promise<string | undefined>
  /** The agent's model catalog; `[]` when the CLI has none to list. */
  models: () => Promise<ModelOption[]>
  /** One subprocess, start to exit. */
  run: (input: AgentRunInput) => AsyncIterable<AgentCliEvent>
}

// `@pulls.review/core/llm` owns these: the ACP client in the desktop app builds the same
// transcript from a different protocol (`plans/12-mygo-desktop-acp.md`).
export { assistantMessage, toolCall, toolResultMessage } from '@pulls.review/core/llm'
