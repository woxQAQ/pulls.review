import type { AgentMessage } from '@earendil-works/pi-agent-core'
import type { AssistantMessage, ToolCall } from '@earendil-works/pi-ai'
import type { AnalysisCheckpoint, AnalysisUsage } from '../../../cache/schema'
import type { DiffsPayload } from '../../../types/diff'
import { toolResultMessage } from './transcript'

export interface CheckpointDrift {
  headChanged: boolean
  added: string[]
  modified: string[]
  removed: string[]
  /** Share of current diff files that were added or modified since the checkpoint. */
  ratio: number
  localeChanged: boolean
  /** Any change that the user should be told about before resuming. */
  hasDrift: boolean
  /** Large rewrite or language change where a fresh run is recommended over resuming. */
  severe: boolean
}

export function fileShasRecord(diff: DiffsPayload): Record<string, string> {
  const shas: Record<string, string> = {}
  for (const file of diff.files)
    shas[file.path] = file.sha
  return shas
}

/** Measures how far the live diff and locale have moved since `checkpoint` was captured. */
export function computeCheckpointDrift(checkpoint: AnalysisCheckpoint, diff: DiffsPayload, locale: string): CheckpointDrift {
  const currentHead = diff.head?.sha ?? ''
  const headChanged = checkpoint.headSha !== currentHead
  const liveByPath = new Map(diff.files.map(file => [file.path, file.sha]))
  const added: string[] = []
  const modified: string[] = []
  const removed: string[] = []

  for (const [path, sha] of liveByPath) {
    const previous = checkpoint.fileShas[path]
    if (previous === undefined)
      added.push(path)
    else if (previous !== sha)
      modified.push(path)
  }
  for (const path of Object.keys(checkpoint.fileShas)) {
    if (!liveByPath.has(path))
      removed.push(path)
  }

  const total = diff.files.length
  const ratio = total === 0 ? 0 : (added.length + modified.length) / total
  const localeChanged = checkpoint.locale !== locale
  const hasDrift = headChanged || added.length > 0 || modified.length > 0 || removed.length > 0 || localeChanged
  const severe = localeChanged || ratio > 0.4
  return { headChanged, added, modified, removed, ratio, localeChanged, hasDrift, severe }
}

/** Human- and model-readable summary of what changed since a checkpoint; `undefined` if none. */
export function formatDriftNote(drift: CheckpointDrift): string | undefined {
  const lines: string[] = []
  if (drift.added.length > 0)
    lines.push(`Added files: ${drift.added.join(', ')}`)
  if (drift.modified.length > 0)
    lines.push(`Modified files (re-read if needed): ${drift.modified.join(', ')}`)
  if (drift.removed.length > 0)
    lines.push(`Removed files (omit from grouping): ${drift.removed.join(', ')}`)
  if (lines.length === 0)
    return undefined
  return `The diff updated while analysis was paused:\n${lines.join('\n')}`
}

export interface SanitizeResumeOptions {
  submitTool?: string
  pendingFix?: string
  driftNote?: string
}

function isAssistantMessage(message: AgentMessage): message is AssistantMessage {
  return message.role === 'assistant' && Array.isArray(message.content)
}

function isIncompleteStopReason(stopReason: string | undefined): boolean {
  return stopReason === 'pending' || stopReason === 'aborted' || stopReason === 'error'
}

function dropTrailingIncompleteAssistant(out: AgentMessage[]): void {
  while (out.length > 0) {
    const tail = out.at(-1)!
    if (!isAssistantMessage(tail))
      break
    const hasToolCalls = tail.content.some(part => part.type === 'toolCall')
    if (tail.stopReason === 'pending' || (isIncompleteStopReason(tail.stopReason) && !hasToolCalls)) {
      out.pop()
      continue
    }
    break
  }
}

function pairDanglingToolCalls(out: AgentMessage[]): void {
  const lastAssistantIndex = out.findLastIndex(isAssistantMessage)
  if (lastAssistantIndex === -1)
    return
  const assistant = out[lastAssistantIndex] as AssistantMessage
  const calls = assistant.content.filter((part): part is ToolCall => part.type === 'toolCall')
  if (calls.length === 0)
    return
  const answered = new Set<string>()
  for (let i = lastAssistantIndex + 1; i < out.length; i++) {
    const msg = out[i]!
    if (msg.role === 'toolResult' && typeof msg.toolCallId === 'string')
      answered.add(msg.toolCallId)
  }
  for (const call of calls) {
    if (!answered.has(call.id)) {
      out.push(toolResultMessage(
        call.id,
        call.name,
        'Interrupted before tool completed. Call this tool again if still needed.',
        true,
      ))
    }
  }
}

/**
 * Prepares a saved transcript for `runAgentLoopContinue`, which requires the last
 * message to convert to `user` or `toolResult` and forbids dangling `toolCall`s.
 */
export function sanitizeMessagesForResume(messages: AgentMessage[], options: SanitizeResumeOptions = {}): AgentMessage[] {
  const submitTool = options.submitTool ?? 'submit_grouping'
  const out = [...messages]
  dropTrailingIncompleteAssistant(out)
  pairDanglingToolCalls(out)

  const tailRole = out.at(-1)?.role
  if (options.pendingFix) {
    const content = options.driftNote
      ? `${options.driftNote}\n\n${options.pendingFix}`
      : options.pendingFix
    out.push({ role: 'user', content, timestamp: Date.now() })
  }
  else if (options.driftNote) {
    out.push({
      role: 'user',
      content: `${options.driftNote}\n\nContinue your analysis from where you left off. Do not re-read unchanged files already shown above. Call ${submitTool} when ready.`,
      timestamp: Date.now(),
    })
  }
  else if (tailRole !== 'user' && tailRole !== 'toolResult') {
    out.push({
      role: 'user',
      content: `Continue your analysis from where you left off. Do not re-read files already shown above. Call ${submitTool} when ready.`,
      timestamp: Date.now(),
    })
  }

  return out
}

/** Continuation prompt sent onto a live or reloaded CLI/ACP agent session (Tier 1 resume). */
export function buildSessionContinuePrompt(options: {
  pendingFix?: string
  patchPath?: string
  driftNote?: string
  isDelta?: boolean
}): string {
  const parts: string[] = []
  if (options.driftNote)
    parts.push(options.driftNote)
  if (options.patchPath)
    parts.push(`The current patch file is at ${options.patchPath}.`)
  if (options.pendingFix) {
    parts.push(options.pendingFix)
  }
  else {
    parts.push(options.isDelta
      ? 'Your previous turn was interrupted. Continue maintaining the grouping from where you stopped and return only the final delta JSON matching the schema.'
      : 'Your previous turn was interrupted. Continue analyzing the diff from where you stopped without repeating finished checks, and return only the final grouping JSON matching the schema.')
  }
  return parts.join('\n\n')
}

function collectToolCallPaths(call: ToolCall, target: Set<string>): void {
  const paths = call.arguments?.paths
  if (Array.isArray(paths)) {
    for (const path of paths) {
      if (typeof path === 'string' && path)
        target.add(path)
    }
  }
  const single = call.arguments?.file_path ?? call.arguments?.filePath ?? call.arguments?.path
  if (typeof single === 'string' && single)
    target.add(single)
}

function collectPriorSummary(checkpoint: AnalysisCheckpoint): { readPaths: Set<string>, notes: string[] } {
  const readPaths = new Set<string>(checkpoint.ledger?.readPaths ?? [])
  const notes: string[] = []
  for (const message of checkpoint.messages) {
    if (!isAssistantMessage(message))
      continue
    for (const part of message.content) {
      if (part.type === 'toolCall')
        collectToolCallPaths(part, readPaths)
      else if (part.type === 'thinking' && part.thinking.trim())
        notes.push(part.thinking.trim())
      else if (part.type === 'text' && part.text.trim())
        notes.push(part.text.trim())
    }
  }
  return { readPaths, notes }
}

/**
 * Cold fallback prompt (Tier 2 resume) when an ACP/CLI agent cannot reload its prior
 * session: distills examined files and prior reasoning into a concise handoff section
 * appended to the normal analysis prompt.
 */
export function buildFallbackResumePrompt(
  checkpoint: AnalysisCheckpoint,
  options: { basePrompt: string, patchPath?: string, driftNote?: string },
): string {
  const { readPaths, notes } = collectPriorSummary(checkpoint)

  const summaryParts: string[] = ['---RESUMED FROM PREVIOUS INTERRUPTED RUN---']
  if (readPaths.size > 0)
    summaryParts.push(`Previously inspected files/paths: ${[...readPaths].slice(0, 40).join(', ')}`)
  if (notes.length > 0)
    summaryParts.push(`Prior notes/reasoning excerpt:\n${notes.slice(-3).join('\n').slice(0, 1500)}`)
  if (checkpoint.pendingFix)
    summaryParts.push(`Validation feedback to address:\n${checkpoint.pendingFix}`)
  if (options.driftNote)
    summaryParts.push(options.driftNote)
  if (options.patchPath)
    summaryParts.push(`Current patch file: ${options.patchPath}`)

  return `${options.basePrompt}\n\n${summaryParts.join('\n\n')}`
}

/** The visible text of a user or assistant message, tool calls and thinking aside. */
function plainText(message: AgentMessage): string {
  if (typeof message.content === 'string')
    return message.content.trim()
  if (!Array.isArray(message.content))
    return ''
  return message.content
    .map(part => part.type === 'text' ? part.text : '')
    .join('\n')
    .trim()
}

/**
 * Cold fallback when a chat's agent session is lost (Tier 2): seeds a fresh session with
 * the conversation so far, so the reviewer keeps asking about the diff without re-analyzing.
 * The question itself is appended by the caller; this carries context only.
 */
export function buildChatResumePrompt(messages: AgentMessage[]): string {
  const exchanges: string[] = []
  for (const message of messages) {
    if (message.role !== 'user' && message.role !== 'assistant')
      continue
    const text = plainText(message)
    if (text)
      exchanges.push(`${message.role === 'user' ? 'Q' : 'A'}: ${text.length > 800 ? `${text.slice(0, 800)}…` : text}`)
  }
  const parts = [
    '---CHAT RESUMED IN A FRESH SESSION---',
    'The earlier session with the reviewer was lost. The patch under review is available as usual; re-read it when an answer needs it.',
  ]
  const recent = exchanges.slice(-8)
  if (recent.length > 0)
    parts.push(`The conversation so far:\n${recent.join('\n\n')}`)
  return parts.join('\n\n')
}

/** Sums token/cost usage across assistant turns; returns `undefined` when nothing was reported. */
export function sumTranscriptUsage(messages: AgentMessage[]): AnalysisUsage | undefined {
  let input = 0
  let output = 0
  let cacheRead = 0
  let cacheWrite = 0
  let totalTokens = 0
  let costTotal = 0
  for (const message of messages) {
    if (!isAssistantMessage(message) || !message.usage)
      continue
    input += message.usage.input ?? 0
    output += message.usage.output ?? 0
    cacheRead += message.usage.cacheRead ?? 0
    cacheWrite += message.usage.cacheWrite ?? 0
    totalTokens += message.usage.totalTokens ?? 0
    costTotal += message.usage.cost?.total ?? 0
  }
  if (totalTokens === 0 && input === 0 && output === 0 && costTotal === 0)
    return undefined
  return { input, output, cacheRead, cacheWrite, totalTokens, costTotal }
}
