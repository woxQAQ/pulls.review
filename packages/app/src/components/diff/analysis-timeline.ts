import type { AgentMessage } from '@earendil-works/pi-agent-core'
import type { AssistantMessage, ToolCall, ToolResultMessage } from '@earendil-works/pi-ai'

export type ToolCategory = 'read' | 'search' | 'command' | 'grouping' | 'other'
export type ToolStatus = 'running' | 'completed' | 'failed'

export type TimelineEntry
  = | { kind: 'thinking', id: string, text: string, streaming: boolean }
    | { kind: 'text', id: string, text: string, streaming: boolean }
    | {
      kind: 'tool'
      id: string
      callId: string
      category: ToolCategory
      name: string
      title: string
      summary: string
      paths: string[]
      inputPreview?: string
      outputPreview?: string
      status: ToolStatus
      durationMs?: number
      error?: string
    }
    | { kind: 'validation', id: string, toolName: string, ok: boolean, message: string }
    | { kind: 'assistantError', id: string, message: string }

function textOfContent(content: string | { type: string, text?: string }[] | undefined): string {
  if (!content)
    return ''
  if (typeof content === 'string')
    return content
  return content.map(part => part.text ?? '').filter(Boolean).join('\n')
}

function stringArg(args: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = args[key]
    if (typeof value === 'string' && value.trim())
      return value.trim()
  }
  return undefined
}

function pathsFromArgs(args: Record<string, unknown>): string[] {
  const list = args.paths
  if (Array.isArray(list)) {
    const valid = list.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
    if (valid.length > 0)
      return valid
  }
  const single = stringArg(args, 'file_path', 'filePath', 'path')
  return single ? [single] : []
}

export function classifyTool(name: string, kind?: string): ToolCategory {
  const lower = name.toLowerCase()
  const lowerKind = (kind ?? '').toLowerCase()
  if (lower === 'submit_grouping' || lower === 'submit_delta' || lower === 'update_grouping')
    return 'grouping'
  if (lower === 'read_diffs' || lower === 'read' || lower === 'read_file' || lowerKind === 'read')
    return 'read'
  if (lower === 'grep' || lower === 'glob' || lower === 'find' || lower === 'ls' || lower === 'search' || lowerKind === 'search')
    return 'search'
  if (lower === 'bash' || lower === 'shell' || lower === 'exec' || lower === 'terminal' || lowerKind === 'execute')
    return 'command'
  return 'other'
}

function formatArgsInputPreview(args: Record<string, unknown>, category: ToolCategory): string | undefined {
  const explicit = stringArg(args, 'inputPreview', 'command', 'pattern', 'query', 'file_path', 'filePath', 'path', 'url')
  if (explicit)
    return explicit
  const paths = pathsFromArgs(args)
  if (paths.length > 0)
    return paths.join('\n')
  if (category === 'grouping')
    return undefined
  const filtered = Object.fromEntries(
    Object.entries(args).filter(([key]) => !['title', 'kind', 'status', 'outputPreview', 'error', 'startedAt'].includes(key)),
  )
  if (Object.keys(filtered).length === 0)
    return undefined
  try {
    const serialized = JSON.stringify(filtered, null, 2)
    return serialized.length > 512 ? `${serialized.slice(0, 512)}…` : serialized
  }
  catch {
    return undefined
  }
}

function summarizeTool(call: ToolCall, category: ToolCategory, paths: string[], inputPreview?: string): { title: string, summary: string } {
  const args = (call.arguments ?? {}) as Record<string, unknown>
  const explicitTitle = stringArg(args, 'title')
  const name = call.name.trim() || stringArg(args, 'kind') || 'tool'

  if (category === 'read') {
    const first = paths[0] ?? inputPreview
    const summary = paths.length > 1
      ? `${paths[0]} +${paths.length - 1}`
      : (first ?? '')
    return { title: explicitTitle ?? name, summary }
  }
  if (category === 'command') {
    const cmd = stringArg(args, 'command', 'inputPreview') ?? paths[0] ?? ''
    return { title: explicitTitle ?? name, summary: cmd.split('\n', 1)[0] ?? '' }
  }
  if (category === 'search') {
    const query = stringArg(args, 'pattern', 'query', 'inputPreview') ?? paths[0] ?? ''
    return { title: explicitTitle ?? name, summary: query }
  }
  if (category === 'grouping') {
    return { title: explicitTitle ?? name, summary: '' }
  }
  const fallbackSummary = inputPreview?.split('\n', 1)[0] ?? paths[0] ?? ''
  return { title: explicitTitle ?? name, summary: fallbackSummary }
}

function isAssistant(message: AgentMessage): message is AssistantMessage {
  return message.role === 'assistant' && Array.isArray(message.content)
}

function isToolResult(message: AgentMessage): message is ToolResultMessage {
  return message.role === 'toolResult'
}

function resolveToolStatus(result: ToolResultMessage | undefined, rawStatus: string | undefined, isRunning: boolean): ToolStatus {
  if (result)
    return result.isError ? 'failed' : 'completed'
  if (rawStatus === 'failed' || rawStatus === 'completed')
    return rawStatus
  return isRunning ? 'running' : 'completed'
}

function buildToolEntries(
  id: string,
  part: ToolCall,
  result: ToolResultMessage | undefined,
  isRunning: boolean,
): TimelineEntry[] {
  const args = (part.arguments ?? {}) as Record<string, unknown>
  const rawKind = stringArg(args, 'kind')
  const name = part.name.trim() || rawKind || 'tool'
  const category = classifyTool(name, rawKind)
  const paths = pathsFromArgs(args)
  const inputPreview = formatArgsInputPreview(args, category)
  const { title, summary } = summarizeTool(part, category, paths, inputPreview)
  const status = resolveToolStatus(result, stringArg(args, 'status'), isRunning)
  const resultText = result ? textOfContent(result.content).trim() : ''
  const rawOutput = resultText || stringArg(args, 'outputPreview')
  const outputPreview = rawOutput && rawOutput.length > 4000 ? `${rawOutput.slice(0, 4000)}…` : rawOutput
  const error = status === 'failed' ? (resultText || stringArg(args, 'error') || outputPreview) : undefined
  const durationMs = typeof (result as { durationMs?: unknown } | undefined)?.durationMs === 'number'
    ? (result as { durationMs: number }).durationMs
    : undefined

  const items: TimelineEntry[] = [{
    kind: 'tool',
    id,
    callId: part.id,
    category,
    name,
    title,
    summary,
    paths,
    inputPreview,
    outputPreview,
    status,
    durationMs,
    error,
  }]

  if (category === 'grouping' && result) {
    items.push({
      kind: 'validation',
      id: `${id}-validation`,
      toolName: name,
      ok: !result.isError,
      message: resultText || (result.isError ? 'Validation failed.' : 'Grouping accepted.'),
    })
  }
  return items
}

function collectAssistantEntries(
  message: AssistantMessage,
  msgIndex: number,
  streaming: boolean,
  isRunning: boolean,
  resultsByCallId: Map<string, ToolResultMessage>,
  handledResultIds: Set<string>,
): TimelineEntry[] {
  const items: TimelineEntry[] = []
  message.content.forEach((part, partIndex) => {
    const id = `${msgIndex}-${partIndex}`
    const isLastPart = streaming && partIndex === message.content.length - 1
    if (part.type === 'thinking' && part.thinking.trim()) {
      items.push({ kind: 'thinking', id, text: part.thinking, streaming: isLastPart })
    }
    else if (part.type === 'text' && part.text.trim()) {
      items.push({ kind: 'text', id, text: part.text, streaming: isLastPart })
    }
    else if (part.type === 'toolCall') {
      const result = resultsByCallId.get(part.id)
      if (result)
        handledResultIds.add(part.id)
      items.push(...buildToolEntries(id, part, result, isRunning))
    }
  })
  if (message.stopReason === 'error' && message.errorMessage)
    items.push({ kind: 'assistantError', id: `${msgIndex}-err`, message: message.errorMessage })
  return items
}

const GROUPING_TOOL_NAMES = new Set(['update_grouping', 'submit_grouping', 'submit_delta'])

function collectOrphanToolResult(message: ToolResultMessage, msgIndex: number): TimelineEntry | undefined {
  const text = textOfContent(message.content).trim()
  if (GROUPING_TOOL_NAMES.has(message.toolName)) {
    return {
      kind: 'validation',
      id: `${msgIndex}-orphan-validation`,
      toolName: message.toolName,
      ok: !message.isError,
      message: text || (message.isError ? 'Validation failed.' : 'Grouping updated.'),
    }
  }
  if (message.isError && text) {
    return {
      kind: 'validation',
      id: `${msgIndex}-orphan-err`,
      toolName: message.toolName || 'tool',
      ok: false,
      message: text,
    }
  }
  return undefined
}

/**
 * Turns a raw `AgentMessage[]` transcript (browser pi-agent-core, CLI agents, or Desktop ACP)
 * into structured timeline items, pairing each `toolCall` with its `toolResult` so there are
 * never blank tool rows or orphaned result lines.
 */
export function buildAnalysisTimeline(messages: AgentMessage[], isRunning = false): TimelineEntry[] {
  const resultsByCallId = new Map<string, ToolResultMessage>()
  for (const message of messages) {
    if (isToolResult(message) && message.toolCallId)
      resultsByCallId.set(message.toolCallId, message)
  }

  const entries: TimelineEntry[] = []
  const handledResultIds = new Set<string>()
  const lastAssistantIndex = messages.findLastIndex(isAssistant)

  messages.forEach((message, msgIndex) => {
    if (isAssistant(message)) {
      const streaming = isRunning && msgIndex === lastAssistantIndex && message.stopReason === 'pending'
      entries.push(...collectAssistantEntries(message, msgIndex, streaming, isRunning, resultsByCallId, handledResultIds))
    }
    else if (isToolResult(message) && !handledResultIds.has(message.toolCallId)) {
      const orphan = collectOrphanToolResult(message, msgIndex)
      if (orphan)
        entries.push(orphan)
    }
  })

  return entries
}

/** Collects diff paths the model/agent actually read or touched, for file-coverage telemetry. */
export function extractInspectedPaths(messages: AgentMessage[], knownPaths: Set<string>): Set<string> {
  const inspected = new Set<string>()
  const record = (candidate: string) => {
    if (knownPaths.has(candidate)) {
      inspected.add(candidate)
      return
    }
    // Agent CLIs/ACP often report absolute repo paths; match by trailing path segment.
    for (const path of knownPaths) {
      if (candidate.endsWith(`/${path}`) || candidate === path)
        inspected.add(path)
    }
  }

  for (const message of messages) {
    if (!isAssistant(message))
      continue
    for (const part of message.content) {
      if (part.type !== 'toolCall')
        continue
      const args = (part.arguments ?? {}) as Record<string, unknown>
      for (const path of pathsFromArgs(args))
        record(path)
    }
  }
  return inspected
}
