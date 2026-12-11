import type { DiffGroup, FileChange, GroupedResult } from '@pulls.review/core/types'
import { describe, expect, it } from 'vitest'
import { hunkFingerprint } from '@pulls.review/core/types'
import { countGroupFiles, countGroupStats, fileIsCritical, groupIsCritical, resolveGroups } from './group-utils'

function file(path: string, previousPath?: string): FileChange {
  return { path, previousPath, status: previousPath ? 'renamed' : 'modified', additions: 2, deletions: 1, isBinary: false, sha: path, hunks: [] }
}

function asResult(groups: DiffGroup[], splitFiles?: GroupedResult['splitFiles']): GroupedResult {
  return { source: 'llm', generatedAt: 'now', schemaVersion: 1, groups, splitFiles }
}

/** Unlike `file()`: hunks carry real patch text, as a split file's always do. */
function hunk(patch: string, index: number): FileChange['hunks'][number] {
  return { header: `@@ -${index * 10 + 1},2 +${index * 10 + 1},2 @@`, oldStart: index * 10 + 1, oldLines: 2, newStart: index * 10 + 1, newLines: 2, patch }
}

describe('resolveGroups', () => {
  it('resolves paths into files and totals their counts, without an Uncategorized group when everything is covered', () => {
    const { groups } = resolveGroups(
      asResult([{ key: 'a', label: 'A', filePaths: ['x.ts'], children: [{ key: 'a-1', label: 'A1', filePaths: ['y.ts'] }] }]),
      [file('x.ts'), file('y.ts')],
    )

    expect(groups.map(group => group.key)).toEqual(['a'])
    expect(groups[0]!.slices.map(slice => slice.file.path)).toEqual(['x.ts'])
    expect(groups[0]!.children[0]!.slices.map(slice => slice.file.path)).toEqual(['y.ts'])
    expect(groups[0]!.missing).toEqual([])
    expect(countGroupFiles(groups[0]!)).toBe(2)
    expect(countGroupStats(groups[0]!)).toEqual({ added: 4, deleted: 2 })
  })

  it('falls back to the "other" category for groups stored before the field existed, and for Uncategorized', () => {
    const { groups } = resolveGroups(
      asResult([{ key: 'a', label: 'A', filePaths: ['x.ts'], children: [{ key: 'a-1', label: 'A1', category: 'tests', filePaths: ['y.ts'] }] }]),
      [file('x.ts'), file('y.ts'), file('new.ts')],
    )

    expect(groups.map(group => group.category)).toEqual(['other', 'other'])
    expect(groups[0]!.children[0]!.category).toBe('tests')
  })

  it('collects files no group names into a trailing Uncategorized group', () => {
    const { groups, dirty } = resolveGroups(
      asResult([{ key: 'a', label: 'A', filePaths: ['x.ts'] }]),
      [file('x.ts'), file('new.ts')],
    )

    expect(groups.map(group => group.key)).toEqual(['a', 'uncategorized'])
    expect(groups[1]!.label).toBe('Uncategorized')
    expect(groups[1]!.slices.map(slice => slice.file.path)).toEqual(['new.ts'])
    expect(dirty.newFiles).toEqual(['new.ts'])
  })

  it('keeps paths that left the diff as missing, and still renders a group whose files are all gone', () => {
    const { groups } = resolveGroups(
      asResult([{ key: 'a', label: 'A', filePaths: ['gone.ts'], children: [{ key: 'a-1', label: 'A1', filePaths: ['also-gone.ts'] }] }]),
      [file('x.ts')],
    )

    expect(groups[0]!.slices).toEqual([])
    expect(groups[0]!.missing).toEqual(['gone.ts'])
    expect(groups[0]!.children[0]!.missing).toEqual(['also-gone.ts'])
    expect(countGroupFiles(groups[0]!)).toBe(0)
    expect(groups[1]!.key).toBe('uncategorized')
  })

  it('finds a renamed file by the path the analysis knew it under', () => {
    const { groups } = resolveGroups(
      asResult([{ key: 'a', label: 'A', filePaths: ['old.ts'] }]),
      [file('new.ts', 'old.ts')],
    )

    expect(groups).toHaveLength(1)
    expect(groups[0]!.slices.map(slice => slice.file.path)).toEqual(['new.ts'])
    expect(groups[0]!.missing).toEqual([])
  })

  it('gives a duplicated whole-file claim to the first group rather than rendering it twice', () => {
    const { groups } = resolveGroups(
      asResult([{ key: 'a', label: 'A', filePaths: ['x.ts'] }, { key: 'b', label: 'B', filePaths: ['x.ts'] }]),
      [file('x.ts')],
    )

    expect(groups.map(group => group.slices.length)).toEqual([1, 0])
  })
})

describe('resolveGroups splits', () => {
  const split = { ...file('s.ts'), hunks: [hunk('+a\n-b', 0), hunk('+c', 1), hunk('-d', 2)] }

  function splitResult(): GroupedResult {
    return asResult([
      { key: 'a', label: 'A', filePaths: ['s.ts'], splits: [{ path: 's.ts', hunks: [0, 2] }] },
      { key: 'b', label: 'B', filePaths: ['s.ts'], splits: [{ path: 's.ts', hunks: [1] }] },
    ], { 's.ts': { sha: split.sha, hunkHashes: split.hunks.map(h => hunkFingerprint(h.patch)) } })
  }

  it('renders each group only the hunks it owns, with per-slice keys and stats', () => {
    const { groups, dirty } = resolveGroups(splitResult(), [split])

    expect(groups).toHaveLength(2)
    const [a, b] = groups
    expect(a!.slices[0]).toMatchObject({ key: `${split.sha}:0.2`, hunks: [0, 2], added: 1, deleted: 2 })
    expect(b!.slices[0]).toMatchObject({ key: `${split.sha}:1`, hunks: [1], added: 1, deleted: 0 })
    expect(a!.added).toBe(1)
    expect(dirty.changedHunks).toEqual([])
  })

  it('routes a line note only to the slice whose hunks show its line', () => {
    const result = splitResult()
    result.groups[0]!.lineNotes = [{ path: 's.ts', side: 'additions', line: 11, text: 'mine' }]
    result.groups[1]!.lineNotes = [{ path: 's.ts', side: 'additions', line: 11, text: 'not shown' }]
    const { groups } = resolveGroups(result, [split])

    // Line 11 sits in hunk 1 (newStart 11), which group b owns - group a's slice can't anchor it.
    expect(groups[0]!.notes.get(`${split.sha}:0.2`)).toEqual([{ text: 'mine', critical: false }])
    expect(groups[1]!.notes.get(`${split.sha}:1`)).toEqual([{ text: 'not shown', critical: false, anchor: { side: 'additions', line: 11 } }])
  })
})

describe('resolveGroups notes', () => {
  const hunkEntry = { header: '@@ -10,3 +20,5 @@', oldStart: 10, oldLines: 3, newStart: 20, newLines: 5, patch: '' }
  const changed: FileChange = { ...file('x.ts'), hunks: [hunkEntry] }

  it('attaches file and line notes to their file, anchoring a line a hunk shows on either side', () => {
    const [group] = resolveGroups(
      asResult([{ key: 'a', label: 'A', filePaths: ['x.ts'], fileNotes: [
        { path: 'x.ts', text: 'whole file' },
      ], lineNotes: [
        { path: 'x.ts', side: 'additions', line: 22, text: 'new line' },
        { path: 'x.ts', side: 'deletions', line: 11, text: 'old line', critical: true },
      ] }]),
      [changed],
    ).groups

    expect(group!.notes.get('x.ts')).toEqual([
      { text: 'whole file', critical: false },
      { text: 'new line', critical: false, anchor: { side: 'additions', line: 22 } },
      { text: 'old line', critical: true, anchor: { side: 'deletions', line: 11 } },
    ])
    expect(fileIsCritical(group!.notes.get('x.ts'))).toBe(true)
  })

  it('renders a line note whose line no hunk shows as a file-level note instead of losing it', () => {
    const [group] = resolveGroups(
      asResult([{ key: 'a', label: 'A', filePaths: ['x.ts'], lineNotes: [{ path: 'x.ts', side: 'additions', line: 99, text: 'off-screen' }] }]),
      [changed],
    ).groups

    expect(group!.notes.get('x.ts')).toEqual([{ text: 'off-screen', critical: false }])
  })

  it('drops notes on paths that left the diff and finds a renamed file by its old path', () => {
    const [group] = resolveGroups(
      asResult([{ key: 'a', label: 'A', filePaths: ['old.ts', 'gone.ts'], fileNotes: [
        { path: 'old.ts', text: 'renamed' },
        { path: 'gone.ts', text: 'vanished' },
      ] }]),
      [file('new.ts', 'old.ts')],
    ).groups

    expect([...group!.notes.keys()]).toEqual(['new.ts'])
  })

  it('derives criticality from the group flag, a critical note, or a critical child', () => {
    const { groups } = resolveGroups(asResult([
      { key: 'flagged', label: 'F', critical: true, filePaths: ['x.ts'] },
      { key: 'noted', label: 'N', filePaths: ['y.ts'], fileNotes: [{ path: 'y.ts', text: 'careful', critical: true }] },
      { key: 'parent', label: 'P', filePaths: [], children: [{ key: 'child', label: 'C', critical: true, filePaths: ['z.ts'] }] },
      { key: 'plain', label: 'Q', filePaths: ['w.ts'], fileNotes: [{ path: 'w.ts', text: 'fyi' }] },
    ]), [file('x.ts'), file('y.ts'), file('z.ts'), file('w.ts')])

    expect(groups.map(group => group.critical)).toEqual([true, true, false, false])
    expect(groups.map(groupIsCritical)).toEqual([true, true, true, false])
  })
})
