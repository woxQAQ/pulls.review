import type { AgentTool } from '@earendil-works/pi-agent-core'
import type { Tool } from '@earendil-works/pi-ai'
import type { GroupedResult } from '../../../types/analyze'
import type { DiffsPayload } from '../../../types/diff'
import type { Analysis } from './schema'
import { toJsonSchema } from '@valibot/to-json-schema'
import * as v from 'valibot'
import { realignGroups } from '../../slices'
import { AnalysisSchema } from './schema'
import { describeCoverageIssues, findCoverageIssues } from './tools'

/**
 * Incremental re-analysis (`plans/13-hunk-level-grouping.md`): when a saved grouping
 * no longer covers the live diff, the model gets the current group skeleton plus only
 * the uncovered changes (the dirty set), and answers with a *delta* - assignments of
 * dirty files/hunks onto existing or new groups - instead of resubmitting the whole
 * grouping. The merge happens in code, so unchanged files and their notes never pass
 * through the model (and can't be dropped or reworded by it).
 */

export const DeltaFileSchema = v.object({
  path: v.pipe(v.string(), v.description('A path from the CHANGES section of the prompt.')),
  hunks: v.optional(v.pipe(v.array(v.number()), v.description('For a changed split file: the dirty hunk indices this group takes. Absent = the whole file (only for a NEW file).'))),
})

export const DeltaGroupSchema = v.object({
  key: v.pipe(v.string(), v.description('The key of an existing group or child to add the changes to, or a new kebab-case key to create one.')),
  label: v.optional(v.pipe(v.string(), v.description('Required when key is a new group. At most 4 words.'))),
  category: v.optional(v.pipe(v.string(), v.description('Required when key is a new group. One of the categories from the system prompt.'))),
  summary: v.optional(v.pipe(v.string(), v.description('Replaces the group\'s summary when the change alters what the group is about. Omit otherwise.'))),
  files: v.pipe(v.array(DeltaFileSchema), v.description('The dirty files/hunks this group takes. Every change listed in the prompt must be assigned exactly once across all groups.')),
})

export const GroupingDeltaSchema = v.object({
  overallSummary: v.optional(v.pipe(v.string(), v.description('Replaces the overall summary when the changes alter the PR\'s shape. Omit otherwise.'))),
  groups: v.pipe(v.array(DeltaGroupSchema), v.description('Assignments of the dirty changes onto groups. May be empty only if every change belongs to a removed file.')),
})
export type GroupingDelta = v.InferOutput<typeof GroupingDeltaSchema>

/** The same shape as JSON Schema, for an agent CLI that answers with a delta instead of calling a tool. */
export function groupingDeltaJsonSchema() {
  return toJsonSchema(GroupingDeltaSchema)
}

/** Mutable bookkeeping for a delta validation pass. */
interface DeltaCheck {
  diff: DiffsPayload
  dirtyFiles: Set<string>
  dirtyHunks: Map<string, Set<number>>
  issues: string[]
  /** Whole-file assignments made so far, and per-path hunk assignments. */
  assignedFiles: Set<string>
  assignedHunks: Map<string, Set<number>>
}

/** Records a hunk assignment, flagging repeats. */
function claimHunk(check: DeltaCheck, path: string, index: number): void {
  const seen = check.assignedHunks.get(path) ?? new Set()
  if (seen.has(index))
    check.issues.push(`${path}: hunk ${index} is assigned twice.`)
  seen.add(index)
  check.assignedHunks.set(path, seen)
}

/** A dirty split file may only receive its dirty hunks, never a whole-file claim. */
function checkChangedFile(check: DeltaCheck, file: GroupingDelta['groups'][number]['files'][number], dirty: Set<number>): void {
  const wanted = [...dirty].sort((a, b) => a - b).join(', ')
  if (file.hunks === undefined) {
    check.issues.push(`${file.path}: the file is already grouped; assign only its dirty hunks (${wanted}), not the whole file.`)
    return
  }
  for (const index of file.hunks) {
    if (!dirty.has(index))
      check.issues.push(`${file.path}: hunk ${index} is not one of its dirty hunks (${wanted}).`)
    else
      claimHunk(check, file.path, index)
  }
}

/** A new file may be taken whole or split across groups covering every hunk. */
function checkNewFile(check: DeltaCheck, file: GroupingDelta['groups'][number]['files'][number]): void {
  if (file.hunks === undefined) {
    if (check.assignedFiles.has(file.path) || check.assignedHunks.has(file.path))
      check.issues.push(`${file.path}: assigned more than once.`)
    check.assignedFiles.add(file.path)
    return
  }
  const total = check.diff.files.find(f => f.path === file.path)?.hunks.length ?? 0
  for (const index of file.hunks) {
    if (!Number.isInteger(index) || index < 0 || index >= total)
      check.issues.push(`${file.path}: hunk ${index} is out of range (the file has ${total} hunks).`)
    else
      claimHunk(check, file.path, index)
  }
  if (check.assignedFiles.has(file.path))
    check.issues.push(`${file.path}: assigned both as a whole file and by hunks.`)
}

/** Every dirty item must be accounted for exactly once across the delta. */
function checkDirtyCoverage(check: DeltaCheck): void {
  for (const path of check.dirtyFiles) {
    if (check.assignedFiles.has(path))
      continue
    const total = check.diff.files.find(f => f.path === path)!.hunks.length
    const assigned = check.assignedHunks.get(path)
    if (!assigned || assigned.size !== total)
      check.issues.push(`${path}: a new file, not fully assigned - assign it whole or split it across groups covering every hunk.`)
  }
  for (const [path, dirty] of check.dirtyHunks) {
    const unassigned = [...dirty].filter(index => !check.assignedHunks.get(path)?.has(index))
    if (unassigned.length > 0)
      check.issues.push(`${path}: dirty hunks ${unassigned.sort((a, b) => a - b).join(', ')} are not assigned to any group.`)
  }
}

/** Model-readable problems with a delta, `undefined` when it applies cleanly. */
export function describeDeltaIssues(
  diff: DiffsPayload,
  base: GroupedResult,
  delta: GroupingDelta,
): string[] {
  const realigned = realignGroups(base.groups, diff.files, base.splitFiles)
  const knownKeys = new Set<string>()
  for (const group of base.groups) {
    knownKeys.add(group.key)
    for (const child of group.children ?? [])
      knownKeys.add(child.key)
  }

  const check: DeltaCheck = {
    diff,
    dirtyFiles: new Set(realigned.dirty.newFiles),
    dirtyHunks: new Map(realigned.dirty.changedHunks.map(entry => [entry.path, new Set(entry.hunks)])),
    issues: [],
    assignedFiles: new Set(),
    assignedHunks: new Map(),
  }

  for (const group of delta.groups) {
    if (!knownKeys.has(group.key) && (!group.label || !group.category))
      check.issues.push(`Group "${group.key}": a new group needs both "label" and "category".`)
    for (const file of group.files) {
      if (check.dirtyFiles.has(file.path))
        checkNewFile(check, file)
      else if (check.dirtyHunks.has(file.path))
        checkChangedFile(check, file, check.dirtyHunks.get(file.path)!)
      else
        check.issues.push(`${file.path}: not one of the changed files - only the files/hunks listed under CHANGES can be assigned.`)
    }
  }
  checkDirtyCoverage(check)
  return check.issues
}

/**
 * Folds a validated delta into the base grouping, producing a complete `Analysis`
 * (the same shape `submit_grouping` yields, so the standard reconcile/coverage/stamp
 * pipeline applies unchanged). Notes of files whose hunks changed are dropped - their
 * line numbers may have shifted; the delta rebuilds them only where it reassigns.
 */
export function mergeDelta(base: GroupedResult, diff: DiffsPayload, delta: GroupingDelta): Analysis {
  const realigned = realignGroups(base.groups, diff.files, base.splitFiles)
  const changedFiles = new Set(realigned.dirty.changedHunks.map(entry => entry.path))

  interface LeafDraft {
    key: string
    label: string
    category?: string
    summary?: string
    critical?: boolean
    /** Whole-file paths and per-path hunk slices, keyed by path. */
    whole: string[]
    slices: Map<string, number[]>
    children: LeafDraft[]
  }

  const drafts = new Map<string, LeafDraft>()
  function draftLeaf(realignedLeaf: (typeof realigned.groups)[number]['leaf']): LeafDraft {
    const { leaf } = realignedLeaf
    const draft: LeafDraft = {
      key: leaf.key,
      label: leaf.label,
      category: leaf.category,
      // A changed file's summary may describe hunks that moved; keep it unless the delta replaces it.
      summary: leaf.summary,
      critical: leaf.critical,
      whole: [],
      slices: new Map(),
      children: [],
    }
    for (const slice of realignedLeaf.slices) {
      if (slice.hunks)
        draft.slices.set(slice.file.path, slice.hunks)
      else
        draft.whole.push(slice.file.path)
    }
    // Paths that left the diff stay listed; `reconcile` drops them downstream.
    for (const path of realignedLeaf.missing)
      draft.whole.push(path)
    drafts.set(draft.key, draft)
    return draft
  }

  const roots: LeafDraft[] = realigned.groups.map((group) => {
    const root = draftLeaf(group.leaf)
    root.children = group.children.map(draftLeaf)
    return root
  })

  for (const deltaGroup of delta.groups) {
    let draft = drafts.get(deltaGroup.key)
    if (!draft) {
      draft = {
        key: deltaGroup.key,
        label: deltaGroup.label!,
        category: deltaGroup.category,
        summary: deltaGroup.summary,
        whole: [],
        slices: new Map(),
        children: [],
      }
      drafts.set(draft.key, draft)
      roots.push(draft)
    }
    else if (deltaGroup.summary !== undefined) {
      draft.summary = deltaGroup.summary
    }
    for (const file of deltaGroup.files) {
      if (file.hunks === undefined) {
        if (!draft.whole.includes(file.path) && !draft.slices.has(file.path))
          draft.whole.push(file.path)
      }
      else {
        draft.slices.set(file.path, [...draft.slices.get(file.path) ?? [], ...file.hunks].sort((a, b) => a - b))
        draft.whole = draft.whole.filter(path => path !== file.path)
      }
    }
  }

  const toLeaf = (draft: LeafDraft) => ({
    key: draft.key,
    label: draft.label,
    ...(draft.summary !== undefined ? { summary: draft.summary } : {}),
    // Results stored before `category` existed lack it; the submitted schema requires it.
    category: (draft.category ?? 'other') as Analysis['groups'][number]['category'],
    filePaths: [...draft.whole, ...draft.slices.keys()],
    ...(draft.slices.size > 0
      ? { splits: [...draft.slices].map(([path, hunks]) => ({ path, hunks })) }
      : {}),
    ...(draft.critical !== undefined ? { critical: draft.critical } : {}),
    // Notes of files whose hunks shifted are stale; everything else carries over.
    ...notesOf(base, draft.key, changedFiles),
  })

  return {
    overallSummary: delta.overallSummary ?? base.overallSummary ?? '',
    groups: roots
      .map(draft => ({
        ...toLeaf(draft),
        children: draft.children.length > 0 ? draft.children.map(toLeaf) : undefined,
      }))
      .filter(group => group.filePaths.length > 0 || (group.children?.length ?? 0) > 0),
  } as Analysis
}

/** A leaf's file/line notes minus the ones on files whose hunks changed. */
function notesOf(base: GroupedResult, key: string, changedFiles: Set<string>) {
  const leaf = base.groups.find(group => group.key === key)
    ?? base.groups.flatMap(group => group.children ?? []).find(child => child.key === key)
  if (!leaf)
    return {}
  const fileNotes = leaf.fileNotes?.filter(note => !changedFiles.has(note.path))
  const lineNotes = leaf.lineNotes?.filter(note => !changedFiles.has(note.path))
  return {
    ...(fileNotes?.length ? { fileNotes } : {}),
    ...(lineNotes?.length ? { lineNotes } : {}),
  }
}

const DELTA_FIX = 'Fix these and call submit_delta again.'

/** Validates a delta and, when it applies, stores the merged full grouping on the ledger. */
export function createSubmitDeltaTool(
  diff: DiffsPayload,
  base: GroupedResult,
  ledger: { submitAttempts: number, result?: Analysis },
): AgentTool {
  return {
    name: 'submit_delta',
    label: 'Submit delta',
    description: 'Submit the assignments of the listed changes onto groups.',
    parameters: toJsonSchema(GroupingDeltaSchema) as Tool['parameters'],
    execute: async (_toolCallId, rawParams) => {
      ledger.submitAttempts += 1
      const parsed = v.safeParse(GroupingDeltaSchema, rawParams)
      if (!parsed.success)
        throw new Error(v.summarize(parsed.issues))

      const issues = describeDeltaIssues(diff, base, parsed.output)
      if (issues.length > 0 && ledger.submitAttempts < 2)
        throw new Error([...issues, DELTA_FIX].join('\n'))

      const merged = mergeDelta(base, diff, parsed.output)
      // The merged grouping must cover the whole live diff, exactly once.
      const coverage = describeCoverageIssues(findCoverageIssues(diff, v.parse(AnalysisSchema, merged)), DELTA_FIX)
      if (coverage && ledger.submitAttempts < 2)
        throw new Error(coverage)

      ledger.result = merged
      return {
        content: [{ type: 'text', text: 'Grouping updated.' }],
        details: merged,
        terminate: true,
      }
    },
  }
}
