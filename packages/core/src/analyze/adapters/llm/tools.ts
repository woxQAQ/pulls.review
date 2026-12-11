import type { AgentTool } from '@earendil-works/pi-agent-core'
import type { Tool } from '@earendil-works/pi-ai'
import type { DiffsPayload } from '../../../types/diff'
import type { Analysis } from './schema'
import { toJsonSchema } from '@valibot/to-json-schema'
import * as v from 'valibot'
import { renderFilesAsText } from './prompt'
import { AnalysisSchema } from './schema'

export const READ_CALL_CHAR_CAP = 40_000

export interface AnalysisLedger {
  turn: number
  charsRead: number
  readPaths: Set<string>
  submitAttempts: number
  result?: Analysis
}

export function createLedger(): AnalysisLedger {
  return { turn: 0, charsRead: 0, readPaths: new Set(), submitAttempts: 0 }
}

export interface CoverageIssues {
  missing: string[]
  duplicated: string[]
  unknown: string[]
  /** Model-readable problems with split declarations (gaps, overlaps, half-declared splits). */
  splits: string[]
}

export function findCoverageIssues(diff: DiffsPayload, analysis: Analysis): CoverageIssues {
  const filesByPath = new Map(diff.files.map(file => [file.path, file]))
  const occurrences = new Map<string, { hunks?: number[] }[]>()
  const unknown: string[] = []

  const visit = (leaf: { filePaths: string[], splits?: { path: string, hunks: number[] }[] }) => {
    const splitByPath = new Map((leaf.splits ?? []).map(split => [split.path, split.hunks]))
    for (const split of leaf.splits ?? []) {
      if (!leaf.filePaths.includes(split.path))
        unknown.push(`${split.path} (in splits but not in filePaths)`)
    }
    for (const path of leaf.filePaths) {
      if (!filesByPath.has(path)) {
        unknown.push(path)
        continue
      }
      const list = occurrences.get(path) ?? []
      list.push({ hunks: splitByPath.get(path) })
      occurrences.set(path, list)
    }
  }

  for (const group of analysis.groups) {
    visit(group)
    for (const child of group.children ?? [])
      visit(child)
  }

  const duplicated: string[] = []
  const splits: string[] = []
  for (const [path, list] of occurrences) {
    const file = filesByPath.get(path)!
    const splitCount = list.filter(occurrence => occurrence.hunks !== undefined).length
    if (splitCount === 0) {
      if (list.length > 1)
        duplicated.push(path)
      continue
    }
    if (splitCount !== list.length) {
      splits.push(`${path}: split between groups but also listed as a whole file - every group holding part of a split file must declare its hunks in "splits"`)
      continue
    }
    const owner = new Map<number, number>()
    list.forEach((occurrence, groupIndex) => {
      const seen = new Set<number>()
      for (const index of occurrence.hunks!) {
        if (!Number.isInteger(index) || index < 0 || index >= file.hunks.length) {
          splits.push(`${path}: hunk ${index} is out of range (the file has ${file.hunks.length} hunks, numbered 0-${file.hunks.length - 1})`)
          continue
        }
        if (seen.has(index)) {
          splits.push(`${path}: hunk ${index} declared twice by the same group`)
          continue
        }
        seen.add(index)
        const previous = owner.get(index)
        if (previous !== undefined)
          splits.push(`${path}: hunk ${index} is assigned to two groups`)
        else
          owner.set(index, groupIndex)
      }
    })
    const uncovered = file.hunks.map((_, index) => index).filter(index => !owner.has(index))
    if (uncovered.length > 0)
      splits.push(`${path}: hunks ${uncovered.join(', ')} are not covered by any group - a split file's hunks must be covered exactly once`)
  }

  const missing = diff.files.map(file => file.path).filter(path => !occurrences.has(path))
  return { missing, duplicated, unknown, splits }
}

/** The model-facing list of what a grouping got wrong, ending in `fix` - `undefined` when nothing did. */
export function describeCoverageIssues(issues: CoverageIssues, fix: string): string | undefined {
  const lines: string[] = []
  if (issues.missing.length > 0)
    lines.push(`Missing paths: ${issues.missing.join(', ')}`)
  if (issues.duplicated.length > 0)
    lines.push(`Duplicated paths: ${issues.duplicated.join(', ')}`)
  if (issues.unknown.length > 0)
    lines.push(`Unknown paths: ${issues.unknown.join(', ')}`)
  lines.push(...issues.splits)
  if (lines.length === 0)
    return undefined
  lines.push(fix)
  return lines.join('\n')
}

const ReadDiffsParamsSchema = v.object({
  paths: v.array(v.string()),
})

export function createReadDiffsTool(diff: DiffsPayload, ledger: AnalysisLedger): AgentTool {
  const filesByPath = new Map(diff.files.map(file => [file.path, file]))

  return {
    name: 'read_diffs',
    label: 'Read diffs',
    description: 'Returns the diffs of the given manifest paths.',
    parameters: toJsonSchema(ReadDiffsParamsSchema) as Tool['parameters'],
    execute: async (_toolCallId, rawParams) => {
      const parsed = v.safeParse(ReadDiffsParamsSchema, rawParams)
      if (!parsed.success)
        throw new Error(v.summarize(parsed.issues))
      const { paths } = parsed.output

      const unknownPaths = paths.filter(path => !filesByPath.has(path))
      if (unknownPaths.length > 0)
        throw new Error(`Unknown paths: ${unknownPaths.join(', ')}`)

      const sections: string[] = []
      const returnedPaths: string[] = []
      let chars = 0

      for (let i = 0; i < paths.length; i++) {
        const path = paths[i]!
        if (ledger.readPaths.has(path)) {
          const text = `### ${path}\n(already shown above)`
          sections.push(text)
          returnedPaths.push(path)
          chars += text.length
          continue
        }

        let text = renderFilesAsText([filesByPath.get(path)!])

        if (chars + text.length > READ_CALL_CHAR_CAP && returnedPaths.length > 0) {
          sections.push(`Not returned (limit reached), request again: ${paths.slice(i).join(', ')}`)
          break
        }

        if (text.length > READ_CALL_CHAR_CAP)
          text = `${text.slice(0, READ_CALL_CHAR_CAP)}\n(truncated)`

        sections.push(text)
        returnedPaths.push(path)
        chars += text.length
      }

      for (const path of returnedPaths)
        ledger.readPaths.add(path)
      ledger.charsRead += chars

      return {
        content: [{ type: 'text', text: sections.join('\n\n') }],
        details: { paths: returnedPaths, chars },
      }
    },
  }
}

function parseJsonString(value: unknown): unknown {
  if (typeof value !== 'string')
    return value
  try {
    return JSON.parse(value)
  }
  catch {
    return value
  }
}

function normalizeGroupArguments(value: unknown): unknown {
  const group = parseJsonString(value)
  if (!group || typeof group !== 'object' || Array.isArray(group))
    return group
  const record = group as Record<string, unknown>
  const normalized: Record<string, unknown> = {
    ...record,
    filePaths: parseJsonString(record.filePaths),
    splits: parseJsonString(record.splits),
  }
  if (record.children !== undefined) {
    const children = parseJsonString(record.children)
    normalized.children = Array.isArray(children) ? children.map(normalizeGroupArguments) : children
  }
  return normalized
}

/**
 * Some models behind Anthropic-compatible endpoints (e.g. DeepSeek via the Vercel AI Gateway)
 * emit nested arrays as JSON strings; pi validates arguments before execute, so undo that first.
 */
export function prepareGroupingArguments(args: unknown): unknown {
  if (!args || typeof args !== 'object')
    return args
  const record = args as Record<string, unknown>
  const groups = parseJsonString(record.groups)
  return { ...record, groups: Array.isArray(groups) ? groups.map(normalizeGroupArguments) : groups }
}

export function createSubmitGroupingTool(diff: DiffsPayload, ledger: AnalysisLedger): AgentTool {
  return {
    name: 'submit_grouping',
    label: 'Submit grouping',
    description: 'Submit the final grouping and overall summary.',
    parameters: toJsonSchema(AnalysisSchema) as Tool['parameters'],
    prepareArguments: prepareGroupingArguments,
    execute: async (_toolCallId, rawParams) => {
      ledger.submitAttempts += 1

      const parsed = v.safeParse(AnalysisSchema, rawParams)
      if (!parsed.success)
        throw new Error(v.summarize(parsed.issues))
      const analysis = parsed.output

      const message = describeCoverageIssues(findCoverageIssues(diff, analysis), 'Fix these and call submit_grouping again.')
      if (message && ledger.submitAttempts < 2)
        throw new Error(message)

      ledger.result = analysis
      return {
        content: [{ type: 'text', text: 'Grouping accepted.' }],
        details: analysis,
        terminate: true,
      }
    },
  }
}

export const UPDATE_GROUPING_DECLARATION: Tool = {
  name: 'update_grouping',
  description: 'Replace the current grouping and overall summary. Call only when the user asks to change the grouping.',
  parameters: toJsonSchema(AnalysisSchema) as Tool['parameters'],
}

export function createUpdateGroupingTool(diff: DiffsPayload, onUpdate: (analysis: Analysis) => void | Promise<void>): AgentTool {
  return {
    ...UPDATE_GROUPING_DECLARATION,
    label: 'Update grouping',
    prepareArguments: prepareGroupingArguments,
    execute: async (_toolCallId, rawParams) => {
      const parsed = v.safeParse(AnalysisSchema, rawParams)
      if (!parsed.success)
        throw new Error(v.summarize(parsed.issues))
      const analysis = parsed.output

      const message = describeCoverageIssues(findCoverageIssues(diff, analysis), 'Fix these and call update_grouping again.')
      if (message)
        throw new Error(message)

      await onUpdate(analysis)
      return {
        content: [{ type: 'text', text: `Grouping updated: ${analysis.groups.length} groups.` }],
        details: analysis,
      }
    },
  }
}
