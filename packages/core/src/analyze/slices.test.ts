import type { DiffGroup } from '../types/analyze'
import type { FileChange } from '../types/diff'
import { describe, expect, it } from 'vitest'
import { hunkFingerprints } from '../types/diff'
import { realignGroups } from './slices'

function hunk(patch: string, index: number): FileChange['hunks'][number] {
  return { header: `@@ -${index * 10 + 1},1 +${index * 10 + 1},1 @@`, oldStart: index * 10 + 1, oldLines: 1, newStart: index * 10 + 1, newLines: 1, patch }
}

function file(overrides: Partial<FileChange> & { path: string }): FileChange {
  return {
    status: 'modified',
    additions: 1,
    deletions: 0,
    isBinary: false,
    sha: overrides.path,
    hunks: [hunk('a', 0)],
    ...overrides,
  }
}

function group(key: string, filePaths: string[], splits?: { path: string, hunks: number[] }[]): DiffGroup {
  return { key, label: key, category: 'core', filePaths, splits }
}

describe('realignGroups', () => {
  it('resolves whole-file membership by path, and a rename by its previous path', () => {
    const files = [file({ path: 'a.ts' }), file({ path: 'b.ts', previousPath: 'old-b.ts' })]
    const result = realignGroups([group('g', ['a.ts', 'old-b.ts'])], files)
    expect(result.groups[0]!.leaf.slices.map(slice => slice.file.path)).toEqual(['a.ts', 'b.ts'])
    expect(result.groups[0]!.leaf.slices.every(slice => slice.hunks === undefined)).toBe(true)
    expect(result.dirty).toEqual({ newFiles: [], removedPaths: [], changedHunks: [] })
  })

  it('collects unclaimed files into uncategorized and the dirty set', () => {
    const files = [file({ path: 'a.ts' }), file({ path: 'new.ts' })]
    const result = realignGroups([group('g', ['a.ts', 'gone.ts'])], files)
    expect(result.groups[0]!.leaf.missing).toEqual(['gone.ts'])
    expect(result.uncategorized.map(slice => slice.file.path)).toEqual(['new.ts'])
    expect(result.dirty).toEqual({ newFiles: ['new.ts'], removedPaths: ['gone.ts'], changedHunks: [] })
  })

  it('applies stored hunk indices directly when the file sha still matches', () => {
    const split = file({ path: 's.ts', hunks: [hunk('a', 0), hunk('b', 1), hunk('c', 2)] })
    const groups = [
      group('g1', ['s.ts'], [{ path: 's.ts', hunks: [0, 2] }]),
      group('g2', ['s.ts'], [{ path: 's.ts', hunks: [1] }]),
    ]
    const snapshot = { 's.ts': { sha: split.sha, hunkHashes: hunkFingerprints(split) } }
    const result = realignGroups(groups, [split], snapshot)
    expect(result.groups[0]!.leaf.slices).toEqual([{ file: split, hunks: [0, 2] }])
    expect(result.groups[1]!.leaf.slices).toEqual([{ file: split, hunks: [1] }])
    expect(result.dirty.changedHunks).toEqual([])
    expect(result.uncategorized).toEqual([])
  })

  it('realigns by hunk fingerprint when the file changed, reporting unmatched hunks as dirty', () => {
    const before = file({ path: 's.ts', sha: 'sha-before', hunks: [hunk('a', 0), hunk('b', 1)] })
    // hunk 'a' edited to 'a2', hunk 'b' untouched, new hunk 'd' appended.
    const after = file({ path: 's.ts', sha: 'sha-after', hunks: [hunk('a2', 0), hunk('b', 1), hunk('d', 2)] })
    const groups = [
      group('g1', ['s.ts'], [{ path: 's.ts', hunks: [0] }]),
      group('g2', ['s.ts'], [{ path: 's.ts', hunks: [1] }]),
    ]
    const snapshot = { 's.ts': { sha: before.sha, hunkHashes: hunkFingerprints(before) } }
    const result = realignGroups(groups, [after], snapshot)
    // g1's hunk 'a' no longer matches; g2 keeps 'b' at its live index.
    expect(result.groups[0]!.leaf.slices).toEqual([])
    expect(result.groups[1]!.leaf.slices).toEqual([{ file: after, hunks: [1] }])
    expect(result.dirty.changedHunks).toEqual([{ path: 's.ts', hunks: [0, 2] }])
    expect(result.uncategorized).toEqual([{ file: after, hunks: [0, 2] }])
  })

  it('degrades a malformed split to whole-file first-leaf-wins', () => {
    const split = file({ path: 's.ts', hunks: [hunk('a', 0), hunk('b', 1)] })
    const groups = [
      group('g1', ['s.ts'], [{ path: 's.ts', hunks: [0] }]),
      group('g2', ['s.ts']), // whole-file claim mixed into a split
    ]
    const snapshot = { 's.ts': { sha: split.sha, hunkHashes: hunkFingerprints(split) } }
    const result = realignGroups(groups, [split], snapshot)
    expect(result.groups[0]!.leaf.slices).toEqual([{ file: split }])
    expect(result.groups[1]!.leaf.slices).toEqual([])
    expect(result.dirty.changedHunks).toEqual([])
  })

  it('treats a removed file as missing without claiming hunks', () => {
    const files = [file({ path: 'other.ts' })]
    const groups = [
      group('g1', ['gone.ts'], [{ path: 'gone.ts', hunks: [0] }]),
      group('g2', ['gone.ts'], [{ path: 'gone.ts', hunks: [1] }]),
    ]
    const snapshot = { 'gone.ts': { sha: 'x', hunkHashes: ['h0', 'h1'] } }
    const result = realignGroups(groups, files, snapshot)
    expect(result.groups[0]!.leaf.missing).toEqual(['gone.ts'])
    expect(result.dirty.removedPaths).toEqual(['gone.ts'])
    expect(result.dirty.newFiles).toEqual(['other.ts'])
  })
})
