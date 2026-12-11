import type { RealignedLeaf, SliceAssignment } from '@pulls.review/core/analyze'
import type { DirtySet, DiffCategory, DiffGroupLeaf, DiffSide, FileChange, GroupedResult, LineNote } from '@pulls.review/core/types'
import { realignGroups } from '@pulls.review/core/analyze'
import { hunkFingerprint } from '@pulls.review/core/types'
import { t } from '../../i18n'

/** A note resolved against its slice: `anchor` is set only for a line note whose line a shown hunk covers. */
export interface ResolvedNote {
  text: string
  critical: boolean
  anchor?: { side: DiffSide, line: number }
}

/**
 * What a group actually renders of one file: the whole file, or - when the analysis
 * split the file across groups - only the hunks it owns (`plans/13`). `key` is unique
 * per page and is what scroll anchors, collapse state and review marks key on, since a
 * split file's `sha` appears once per group that holds a piece of it.
 */
export interface ResolvedSlice {
  /** `${file.sha}` for a whole file, `${file.sha}:${hunks.join('.')}` for a slice. */
  key: string
  file: FileChange
  /** Live hunk indices, ascending; absent = the whole file. */
  hunks?: number[]
  /** Content fingerprints of the slice's hunks - the ids its review marks are stored under. */
  hunkHashes?: string[]
  added: number
  deleted: number
}

export interface ResolvedGroup {
  key: string
  label: string
  summary?: string
  category: DiffCategory
  /** Flagged by the analysis itself, or carrying a critical note on one of its files. */
  critical: boolean
  slices: ResolvedSlice[]
  /** Notes by slice key; slices without notes have no entry. */
  notes: Map<string, ResolvedNote[]>
  /** Paths the analysis named that are no longer in the diff, rendered as removed. */
  missing: string[]
  added: number
  deleted: number
}

export interface ResolvedGroupWithChildren extends ResolvedGroup {
  children: ResolvedGroup[]
}

function sliceStats(file: FileChange, hunks?: number[]): { added: number, deleted: number } {
  if (!hunks)
    return { added: file.additions, deleted: file.deletions }
  let added = 0
  let deleted = 0
  for (const index of hunks) {
    for (const line of file.hunks[index]?.patch.split('\n') ?? []) {
      if (line.startsWith('+'))
        added++
      else if (line.startsWith('-'))
        deleted++
    }
  }
  return { added, deleted }
}

function toResolvedSlice(assignment: SliceAssignment): ResolvedSlice {
  const { file, hunks } = assignment
  const stats = sliceStats(file, hunks)
  if (!hunks)
    return { key: file.sha, file, ...stats }
  return {
    key: `${file.sha}:${hunks.join('.')}`,
    file,
    hunks,
    hunkHashes: hunks.map(index => hunkFingerprint(file.hunks[index]!.patch)),
    ...stats,
  }
}

function hunkShowsLine(hunks: FileChange['hunks'], side: DiffSide, line: number, only?: Set<number>): boolean {
  return hunks.some((hunk, index) => {
    if (only && !only.has(index))
      return false
    const [start, count] = side === 'additions' ? [hunk.newStart, hunk.newLines] : [hunk.oldStart, hunk.oldLines]
    return line >= start && line < start + count
  })
}

function resolveLineNote(note: LineNote, slice: ResolvedSlice): ResolvedNote {
  const resolved: ResolvedNote = { text: note.text, critical: note.critical ?? false }
  if (hunkShowsLine(slice.file.hunks, note.side, note.line, slice.hunks ? new Set(slice.hunks) : undefined))
    resolved.anchor = { side: note.side, line: note.line }
  return resolved
}

export function fileIsCritical(notes: ResolvedNote[] | undefined): boolean {
  return notes?.some(note => note.critical) ?? false
}

function toResolvedGroup(leaf: Pick<DiffGroupLeaf, 'key' | 'label' | 'summary' | 'category' | 'critical'>, slices: ResolvedSlice[], notes: Map<string, ResolvedNote[]>, missing: string[]): ResolvedGroup {
  return {
    key: leaf.key,
    label: leaf.label,
    summary: leaf.summary,
    category: leaf.category ?? 'other', // results stored before the field existed
    critical: (leaf.critical ?? false) || [...notes.values()].some(fileIsCritical),
    slices,
    notes,
    missing,
    added: slices.reduce((sum, slice) => sum + slice.added, 0),
    deleted: slices.reduce((sum, slice) => sum + slice.deleted, 0),
  }
}

function resolveLeaf(realigned: RealignedLeaf): ResolvedGroup {
  const { leaf } = realigned
  const slices = realigned.slices.map(toResolvedSlice)
  const notes = new Map<string, ResolvedNote[]>()
  const sliceFor = (path: string) => slices.find(slice => slice.file.path === path || slice.file.previousPath === path)
  function attach(path: string, resolve: (slice: ResolvedSlice) => ResolvedNote) {
    const slice = sliceFor(path)
    if (slice)
      notes.set(slice.key, [...notes.get(slice.key) ?? [], resolve(slice)])
  }
  for (const note of leaf.fileNotes ?? [])
    attach(note.path, () => ({ text: note.text, critical: note.critical ?? false }))
  for (const note of leaf.lineNotes ?? [])
    attach(note.path, slice => resolveLineNote(note, slice))
  return toResolvedGroup(leaf, slices, notes, realigned.missing)
}

export interface ResolvedGroups {
  groups: ResolvedGroupWithChildren[]
  /**
   * What the result no longer covers of the live diff: new files, removed paths and
   * unmatched hunks of split files. Drives the "update analysis" affordance.
   */
  dirty: DirtySet
}

export const EMPTY_DIRTY: DirtySet = { newFiles: [], removedPaths: [], changedHunks: [] }

/**
 * Reconciles an analysis against the diff it's viewed with, which may be newer than
 * the one it was computed from (new commits, or a shared/partial result). The hunk-level
 * matching lives in core's `realignGroups`; here slices gain their view shape (keys,
 * stats, notes) and whatever no group covers becomes a trailing "Uncategorized" group,
 * so nothing is silently dropped from the view.
 */
export function resolveGroups(result: GroupedResult, files: FileChange[]): ResolvedGroups {
  const realigned = realignGroups(result.groups, files, result.splitFiles)

  const resolvedGroups = realigned.groups.map(group => ({
    ...resolveLeaf(group.leaf),
    children: group.children.map(resolveLeaf),
  }))

  if (realigned.uncategorized.length > 0) {
    resolvedGroups.push({
      ...toResolvedGroup(
        { key: 'uncategorized', label: t('group.uncategorized'), summary: t('group.uncategorizedSummary'), category: 'other' },
        realigned.uncategorized.map(toResolvedSlice),
        new Map(),
        [],
      ),
      children: [],
    })
  }
  return { groups: resolvedGroups, dirty: realigned.dirty }
}

export function countGroupFiles(group: ResolvedGroupWithChildren): number {
  return group.slices.length + group.children.reduce((n, child) => n + child.slices.length, 0)
}

/** A chapter is critical when it or any of its children is. */
export function groupIsCritical(group: ResolvedGroupWithChildren): boolean {
  return group.critical || group.children.some(child => child.critical)
}

/** Where reviewed state lives: whole-file marks by sha, slice marks by hunk fingerprint. */
export interface ReviewedState {
  reviewed: Set<string>
  reviewedHunks: Set<string>
}

const fileFingerprints = new WeakMap<FileChange, string[]>()
/** A file's per-hunk fingerprints, memoized - the same FileChange is re-read every render. */
export function liveHunkFingerprints(file: FileChange): string[] {
  let hashes = fileFingerprints.get(file)
  if (!hashes) {
    hashes = file.hunks.map(hunk => hunkFingerprint(hunk.patch))
    fileFingerprints.set(file, hashes)
  }
  return hashes
}

/** A slice is reviewed when its file is marked whole, or every one of its hunks is marked. */
export function sliceIsReviewed(slice: ResolvedSlice, state: ReviewedState): boolean {
  if (state.reviewed.has(slice.file.sha))
    return true
  if (!slice.hunkHashes)
    return false
  return slice.hunkHashes.length > 0 && slice.hunkHashes.every(hash => state.reviewedHunks.has(hash))
}

/**
 * Whether a file counts as reviewed independent of any grouping: marked whole, or -
 * when an analysis split it and every hunk got marked through its slices - in effect.
 */
export function fileIsReviewed(file: FileChange, state: ReviewedState): boolean {
  if (state.reviewed.has(file.sha))
    return true
  if (file.hunks.length === 0)
    return false
  return liveHunkFingerprints(file).every(hash => state.reviewedHunks.has(hash))
}

/** Share of a group's slices (its own and its children's) marked reviewed; an empty group counts as done. */
export function groupProgress(group: ResolvedGroupWithChildren, state: ReviewedState): number {
  const slices = [...group.slices, ...group.children.flatMap(child => child.slices)]
  if (slices.length === 0)
    return 1
  return slices.filter(slice => sliceIsReviewed(slice, state)).length / slices.length
}

/** Totals a group's own +/- counts with its children's, for display alongside `countGroupFiles`. */
export function countGroupStats(group: ResolvedGroupWithChildren): { added: number, deleted: number } {
  return {
    added: group.added + group.children.reduce((n, child) => n + child.added, 0),
    deleted: group.deleted + group.children.reduce((n, child) => n + child.deleted, 0),
  }
}

/** Marks slices reviewed the way each is keyed: whole files by sha, partial slices by hunk fingerprint. */
export async function markSlicesReviewed(
  store: {
    setReviewed: (shas: string[], reviewed: boolean) => Promise<void> | void
    setSlicesReviewed: (slices: ResolvedSlice[], reviewed: boolean) => Promise<void> | void
  },
  slices: ResolvedSlice[],
  reviewed: boolean,
): Promise<void> {
  const whole = slices.filter(slice => !slice.hunks)
  const partial = slices.filter(slice => slice.hunks)
  if (whole.length > 0)
    await store.setReviewed(whole.map(slice => slice.file.sha), reviewed)
  if (partial.length > 0)
    await store.setSlicesReviewed(partial, reviewed)
}
