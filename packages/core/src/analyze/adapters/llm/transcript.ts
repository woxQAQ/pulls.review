import type { AssistantMessage, ToolCall, ToolResultMessage } from '@earendil-works/pi-ai'

/**
 * The pi message shapes an agent's turn is shown in. A coding agent hands us text, reasoning
 * and tool calls in its own protocol (a CLI's JSON stream, ACP's `session/update`), and the
 * app's transcript, chat and stored sessions all speak these instead.
 */

const ZERO_USAGE: AssistantMessage['usage'] = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }

/** One assistant turn, with the parts the agent produced so far. */
export function assistantMessage(provider: string, model: string, content: AssistantMessage['content'] = []): AssistantMessage {
  return {
    role: 'assistant',
    content,
    api: 'anthropic-messages',
    provider,
    model,
    usage: ZERO_USAGE,
    stopReason: content.some(part => part.type === 'toolCall') ? 'toolUse' : 'stop',
    timestamp: Date.now(),
  }
}

/** A tool call as the agent named it; its arguments are already JSON. */
export function toolCall(id: string, name: string, args: unknown): ToolCall {
  return { type: 'toolCall', id, name, arguments: (args && typeof args === 'object' && !Array.isArray(args) ? args : {}) as ToolCall['arguments'] }
}

/** What a tool call returned, for the transcript to show under it. */
export function toolResultMessage(toolCallId: string, toolName: string, text: string, isError = false): ToolResultMessage {
  return { role: 'toolResult', toolCallId, toolName, content: [{ type: 'text', text }], isError, timestamp: Date.now() }
}
