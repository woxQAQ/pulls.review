import type { AgentMessage } from '@earendil-works/pi-agent-core'
import type { Locale } from '../../../locales'
import type { DiffGroup, DiffGroupLeaf, FileNote, GroupedResult, GroupedResultCore, LineNote, SplitFileSnapshot } from '../../../types/analyze'
import type { DiffsPayload } from '../../../types/diff'
import type { LlmAnalyzeOptions } from './agent'
import type { ResolvedModel } from './model'
import type { Analysis } from './schema'
import { normalizeGroupedResult } from '../../../types/analyze'
import { hunkFingerprints } from '../../../types/diff'
import { runAgent, runDeltaAgent } from './agent'

export const LLM_SCHEMA_VERSION = 1

/** Notes only make sense on a file the group actually holds. */
function keepOwnNotes<T extends { filePaths: string[], fileNotes?: FileNote[], lineNotes?: LineNote[] }>(group: T): T {
  const fileNotes = group.fileNotes?.filter(note => group.filePaths.includes(note.path))
  const lineNotes = group.lineNotes?.filter(note => group.filePaths.includes(note.path))
  return { ...group, fileNotes: fileNotes?.length ? fileNotes : undefined, lineNotes: lineNotes?.length ? lineNotes : undefined }
}

/**
 * A path may repeat across leaves only as a valid split: every occurrence declares a
 * slice, and the slices partition the file's hunks exactly (the rule `tools.ts`'
 * coverage check words for the model). Anything else degrades to first-leaf-wins
 * whole-file, so a malformed split can never duplicate or drop content at view time.
 */
function splitValid(path: string, occurrences: { splits?: { path: string, hunks: number[] }[] }[], diff: DiffsPayload): boolean {
  const file = diff.files.find(file => file.path === path)
  if (!file || occurrences.length < 2)
    return false
  const covered = new Set<number>()
  for (const leaf of occurrences) {
    const hunks = leaf.splits?.find(split => split.path === path)?.hunks
    if (!hunks || hunks.length === 0)
      return false
    for (const index of hunks) {
      if (!Number.isInteger(index) || index < 0 || index >= file.hunks.length || covered.has(index))
        return false
      covered.add(index)
    }
  }
  return covered.size === file.hunks.length
}

/**
 * Drops any file path the model hallucinated (not in the diff) and any it duplicated
 * across groups (first group wins, unless the repeats form a valid split), along with
 * notes on paths the group lost. Files the model left out are not re-attached here:
 * `resolveGroups` surfaces them as "Uncategorized" at view time, the same way it
 * handles files added by later commits.
 */
function reconcile(diff: DiffsPayload, analysis: Analysis): DiffGroup[] {
  const validPaths = new Set(diff.files.map(file => file.path))
  // Roots precede their children, matching the order coverage errors are worded in.
  const leaves: DiffGroupLeaf[] = analysis.groups.flatMap(group => [group, ...(group.children ?? [])])
  const occurrences = new Map<string, DiffGroupLeaf[]>()
  for (const leaf of leaves) {
    for (const path of leaf.filePaths) {
      if (!validPaths.has(path))
        continue
      const list = occurrences.get(path) ?? []
      list.push(leaf)
      occurrences.set(path, list)
    }
  }
  const splits = new Map<string, boolean>()
  for (const [path, list] of occurrences)
    splits.set(path, splitValid(path, list, diff))

  const seen = new Set<string>()
  const reconcileLeaf = <T extends DiffGroupLeaf>(leaf: T): T => {
    const filePaths = leaf.filePaths.filter((path) => {
      if (!validPaths.has(path))
        return false
      if (splits.get(path))
        return true
      if (seen.has(path))
        return false
      seen.add(path)
      return true
    })
    const kept = new Set(filePaths)
    const leafSplits = leaf.splits?.filter(split => kept.has(split.path) && splits.get(split.path))
    return keepOwnNotes({ ...leaf, filePaths, splits: leafSplits?.length ? leafSplits : undefined })
  }

  const groups: DiffGroup[] = []
  for (const group of analysis.groups) {
    const root = reconcileLeaf(group)
    const children = (group.children ?? [])
      .map(reconcileLeaf)
      .filter(child => child.filePaths.length > 0)
    if (root.filePaths.length === 0 && children.length === 0)
      continue
    groups.push({ ...root, children: children.length ? children : undefined })
  }

  return groups
}

/** Snapshots of every split file, keyed by the path the groups name them with. */
function snapshotSplitFiles(diff: DiffsPayload, groups: DiffGroup[]): Record<string, SplitFileSnapshot> | undefined {
  const filesByPath = new Map(diff.files.map(file => [file.path, file]))
  const splitFiles: Record<string, SplitFileSnapshot> = {}
  const visit = (leaf: DiffGroupLeaf) => {
    for (const split of leaf.splits ?? []) {
      if (splitFiles[split.path])
        continue
      const file = filesByPath.get(split.path)
      if (file)
        splitFiles[split.path] = { sha: file.sha, hunkHashes: hunkFingerprints(file) }
    }
  }
  for (const group of groups) {
    visit(group)
    ;(group.children ?? []).forEach(visit)
  }
  return Object.keys(splitFiles).length > 0 ? splitFiles : undefined
}

/** `model` is the `provider/model-id` stamp, so a result from a local agent CLI needs no `ResolvedModel`. */
export function toGroupedResult(diff: DiffsPayload, analysis: Analysis, model: string, locale: Locale): GroupedResult {
  const groups = reconcile(diff, analysis)
  const core: GroupedResultCore = {
    overallSummary: analysis.overallSummary,
    groups,
    schemaVersion: LLM_SCHEMA_VERSION,
    splitFiles: snapshotSplitFiles(diff, groups),
  }
  return { ...normalizeGroupedResult('llm', core, model), locale }
}

export function modelStamp(resolved: ResolvedModel): string {
  return `${resolved.model.provider}/${resolved.model.id}`
}

/** `locale` is both the language the summaries are written in and the stamp on the result. */
export async function runLlmAnalysis(diff: DiffsPayload, resolved: ResolvedModel, locale: Locale, options?: LlmAnalyzeOptions): Promise<{ result: GroupedResult, transcript: AgentMessage[] }> {
  const { analysis, transcript } = await runAgent(diff, resolved, locale, options)
  return { result: toGroupedResult(diff, analysis, modelStamp(resolved), locale), transcript }
}

/**
 * Incremental re-analysis (`plans/13`): folds what a saved result no longer covers into
 * it and re-stamps everything (fresh `splitFiles` snapshots, new `generatedAt`). The
 * transcript starts a new chat session - the old one's view of the diff is stale.
 */
export async function runLlmDeltaAnalysis(diff: DiffsPayload, resolved: ResolvedModel, locale: Locale, base: GroupedResult, options?: LlmAnalyzeOptions): Promise<{ result: GroupedResult, transcript: AgentMessage[] }> {
  const { analysis, transcript } = await runDeltaAgent(diff, resolved, locale, base, options)
  return { result: toGroupedResult(diff, analysis, modelStamp(resolved), locale), transcript }
}
