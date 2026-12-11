import type { DiffGroup, DiffGroupLeaf, DirtySet, SplitFileSnapshot } from '../types/analyze'
import type { FileChange } from '../types/diff'
import { hunkFingerprints } from '../types/diff'

/**
 * A file - or a subset of its hunks - assigned to one group leaf after the analysis
 * has been reconciled with the live diff. `hunks` absent means the whole file.
 */
export interface SliceAssignment {
  file: FileChange
  /** Live hunk indices, ascending. Absent: the whole file belongs to the group. */
  hunks?: number[]
}

export interface RealignedLeaf {
  leaf: DiffGroupLeaf
  slices: SliceAssignment[]
  /** Paths the analysis named that are no longer in the diff. */
  missing: string[]
}

export interface RealignResult {
  /** Parallel to the input groups: each root leaf with its children. */
  groups: { leaf: RealignedLeaf, children: RealignedLeaf[] }[]
  /** Slices no group covers: whole files the analysis omitted, plus the unmatched (dirty) hunks of split files. */
  uncategorized: SliceAssignment[]
  dirty: DirtySet
}

interface Occurrence {
  /** Root group index and, for a child, its index - the leaf's address in `groups`. */
  at: [number] | [number, number]
  /** The leaf's declared hunk indices for this path, if it holds a slice. */
  hunks?: number[]
}

/**
 * A path's split is honored only when every occurrence declares a slice and the slices
 * partition the snapshot's hunks exactly. Anything less (a whole-file claim mixed in, a
 * gap, an overlap, an out-of-range index) degrades to "first occurrence keeps the whole
 * file" - the analysis was malformed, and a whole file in one group is the honest shape.
 */
function validSplit(occurrences: Occurrence[], snapshot: SplitFileSnapshot | undefined): boolean {
  if (!snapshot || occurrences.length < 2)
    return false
  const covered = new Set<number>()
  for (const occurrence of occurrences) {
    if (!occurrence.hunks || occurrence.hunks.length === 0)
      return false
    for (const index of occurrence.hunks) {
      if (!Number.isInteger(index) || index < 0 || index >= snapshot.hunkHashes.length || covered.has(index))
        return false
      covered.add(index)
    }
  }
  return covered.size === snapshot.hunkHashes.length
}

/**
 * Maps a leaf's stored hunk indices onto the live file: directly when the file is
 * untouched since the analysis, else by matching hunk fingerprints (an edited hunk
 * above only shifts line numbers, not content). Returns the live indices this leaf
 * keeps; live hunks no leaf matches are reported through `claim` as dirty.
 */
function matchHunks(storedIndices: number[], snapshot: SplitFileSnapshot, file: FileChange): number[] {
  if (file.sha === snapshot.sha)
    return [...storedIndices].sort((a, b) => a - b)
  const liveHashes = hunkFingerprints(file)
  const taken = new Set<number>()
  const matched: number[] = []
  for (const stored of storedIndices) {
    const wanted = snapshot.hunkHashes[stored]
    const live = liveHashes.findIndex((hash, index) => hash === wanted && !taken.has(index))
    if (live !== -1) {
      taken.add(live)
      matched.push(live)
    }
  }
  return matched.sort((a, b) => a - b)
}

function leafAt(groups: DiffGroup[], at: [number] | [number, number]): DiffGroupLeaf {
  const [root, child] = at
  return child === undefined ? groups[root]! : groups[root]!.children![child]!
}

interface RealignContext {
  result: RealignResult
  realignedAt: (at: [number] | [number, number]) => RealignedLeaf
  resolveFile: (path: string) => FileChange | undefined
  claimed: Set<FileChange>
  claimedHunks: Map<FileChange, Set<number>>
}

/** Resolves every occurrence of one path: missing, whole-file first-wins, or a valid split. */
function assignPath(path: string, list: Occurrence[], splitFiles: Record<string, SplitFileSnapshot> | undefined, ctx: RealignContext): void {
  const { result, realignedAt, resolveFile, claimed, claimedHunks } = ctx
  const file = resolveFile(path)
  if (!file) {
    for (const { at } of list)
      realignedAt(at).missing.push(path)
    result.dirty.removedPaths.push(path)
    return
  }
  const snapshot = splitFiles?.[path]
  if (!validSplit(list, snapshot)) {
    // Whole-file membership (or a malformed split): the first leaf keeps the file.
    realignedAt(list[0]!.at).slices.push({ file })
    claimed.add(file)
    return
  }

  claimed.add(file)
  const liveClaimed = new Set<number>()
  for (const { at, hunks } of list) {
    const matched = matchHunks(hunks!, snapshot!, file)
    matched.forEach(index => liveClaimed.add(index))
    if (matched.length > 0)
      realignedAt(at).slices.push({ file, hunks: matched })
  }
  claimedHunks.set(file, liveClaimed)
}

/** Files and hunks no group covers: uncategorized slices plus the dirty entries for them. */
function collectUncovered(files: FileChange[], ctx: RealignContext): void {
  const { result, claimed, claimedHunks } = ctx
  for (const file of files) {
    if (!claimed.has(file)) {
      result.uncategorized.push({ file })
      result.dirty.newFiles.push(file.path)
      continue
    }
    const liveClaimed = claimedHunks.get(file)
    if (!liveClaimed)
      continue
    const unmatched = file.hunks.map((_, index) => index).filter(index => !liveClaimed.has(index))
    if (unmatched.length > 0) {
      result.uncategorized.push({ file, hunks: unmatched })
      result.dirty.changedHunks.push({ path: file.path, hunks: unmatched })
    }
  }
}

/**
 * Reconciles an analysis' file/slice membership against the diff it is viewed with,
 * which may be newer than the one it was computed from. Whole-file membership resolves
 * by path (a rename is found by its `previousPath`); a split file resolves hunk by hunk
 * against its `SplitFileSnapshot`. Nothing is silently dropped: unresolved paths are
 * `missing`, unclaimed files and unmatched hunks land in `uncategorized` and `dirty`.
 */
export function realignGroups(
  groups: DiffGroup[],
  files: FileChange[],
  splitFiles?: Record<string, SplitFileSnapshot>,
): RealignResult {
  const byPath = new Map(files.map(file => [file.path, file]))
  const byPreviousPath = new Map(files.flatMap(file => file.previousPath ? [[file.previousPath, file] as const] : []))

  // Index every occurrence of each path, roots and children alike.
  const occurrences = new Map<string, Occurrence[]>()
  const leaves: ([number] | [number, number])[] = []
  groups.forEach((group, root) => {
    leaves.push([root])
    ;(group.children ?? []).forEach((_, child) => leaves.push([root, child]))
  })
  for (const at of leaves) {
    const leaf = leafAt(groups, at)
    const splitByPath = new Map((leaf.splits ?? []).map(split => [split.path, split.hunks]))
    for (const path of leaf.filePaths) {
      const list = occurrences.get(path) ?? []
      list.push({ at, hunks: splitByPath.get(path) })
      occurrences.set(path, list)
    }
  }

  const result: RealignResult = {
    groups: groups.map(group => ({
      leaf: { leaf: group, slices: [], missing: [] },
      children: (group.children ?? []).map(child => ({ leaf: child, slices: [], missing: [] })),
    })),
    uncategorized: [],
    dirty: { newFiles: [], removedPaths: [], changedHunks: [] },
  }
  const ctx: RealignContext = {
    result,
    realignedAt: at => at.length === 1 ? result.groups[at[0]!]!.leaf : result.groups[at[0]!]!.children[at[1]!]!,
    resolveFile: path => byPath.get(path) ?? byPreviousPath.get(path),
    claimed: new Set(),
    claimedHunks: new Map(),
  }

  for (const [path, list] of occurrences)
    assignPath(path, list, splitFiles, ctx)
  collectUncovered(files, ctx)

  return result
}
