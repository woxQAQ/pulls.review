import type { GroupedResult } from '../../../types/analyze'
import type { DiffsPayload, FileChange } from '../../../types/diff'
import type { Analysis } from './schema'
import { describe, expect, it } from 'vitest'
import { hunkFingerprint } from '../../../types/diff'
import { createSubmitDeltaTool, describeDeltaIssues, mergeDelta } from './delta'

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

function diffWithFiles(files: FileChange[]): DiffsPayload {
  return { ref: { kind: 'github-pr', owner: 'o', repo: 'r', number: '1' }, title: 'T', files }
}

function baseResult(overrides?: Partial<GroupedResult>): GroupedResult {
  return {
    source: 'llm',
    generatedAt: 'then',
    schemaVersion: 1,
    groups: [{ key: 'g1', label: 'Core', category: 'core', filePaths: ['a.ts'] }],
    ...overrides,
  }
}

describe('describeDeltaIssues', () => {
  const diff = diffWithFiles([file({ path: 'a.ts' }), file({ path: 'new.ts', status: 'added' })])

  it('accepts a delta that assigns every dirty file once', () => {
    const delta = { groups: [{ key: 'g1', files: [{ path: 'new.ts' }] }] }
    expect(describeDeltaIssues(diff, baseResult(), delta)).toEqual([])
  })

  it('rejects assigning files that are not dirty, and dirty files left unassigned', () => {
    const delta = { groups: [{ key: 'g1', files: [{ path: 'a.ts' }] }] }
    const issues = describeDeltaIssues(diff, baseResult(), delta)
    expect(issues.some(line => line.includes('a.ts: not one of the changed files'))).toBe(true)
    expect(issues.some(line => line.includes('new.ts: a new file, not fully assigned'))).toBe(true)
  })

  it('rejects a new group without label and category', () => {
    const delta = { groups: [{ key: 'fresh', files: [{ path: 'new.ts' }] }] }
    expect(describeDeltaIssues(diff, baseResult(), delta).some(line => line.includes('fresh'))).toBe(true)
  })

  it('rejects whole-file claims on a changed split file and unassigned dirty hunks', () => {
    const before = file({ path: 's.ts', sha: 's1', hunks: [hunk('a', 0), hunk('b', 1)] })
    const after = file({ path: 's.ts', sha: 's2', hunks: [hunk('a2', 0), hunk('b', 1)] })
    const diff = diffWithFiles([after])
    const base = baseResult({
      groups: [
        { key: 'g1', label: 'A', category: 'core', filePaths: ['s.ts'], splits: [{ path: 's.ts', hunks: [0] }] },
        { key: 'g2', label: 'B', category: 'core', filePaths: ['s.ts'], splits: [{ path: 's.ts', hunks: [1] }] },
      ],
      splitFiles: { 's.ts': { sha: before.sha, hunkHashes: before.hunks.map(h => hunkFingerprint(h.patch)) } },
    })

    const wholeClaim = { groups: [{ key: 'g1', files: [{ path: 's.ts' }] }] }
    expect(describeDeltaIssues(diff, base, wholeClaim).some(line => line.includes('assign only its dirty hunks'))).toBe(true)

    const wrongHunk = { groups: [{ key: 'g1', files: [{ path: 's.ts', hunks: [1] }] }] }
    const issues = describeDeltaIssues(diff, base, wrongHunk)
    expect(issues.some(line => line.includes('hunk 1 is not one of its dirty hunks'))).toBe(true)

    const assigned = { groups: [{ key: 'g1', files: [{ path: 's.ts', hunks: [0] }] }] }
    expect(describeDeltaIssues(diff, base, assigned)).toEqual([])
  })
})

describe('mergeDelta', () => {
  it('adds new files to existing groups and creates new ones, overriding summaries', () => {
    const diff = diffWithFiles([file({ path: 'a.ts' }), file({ path: 'new.ts', status: 'added' })])
    const delta = {
      overallSummary: 'now with more',
      groups: [
        { key: 'g1', summary: 'updated', files: [] },
        { key: 'docs', label: 'Docs', category: 'docs', files: [{ path: 'new.ts' }] },
      ],
    }
    const merged = mergeDelta(baseResult(), diff, delta)
    expect(merged.overallSummary).toBe('now with more')
    expect(merged.groups.map(group => group.key)).toEqual(['g1', 'docs'])
    expect(merged.groups[0]).toMatchObject({ summary: 'updated', filePaths: ['a.ts'] })
    expect(merged.groups[1]).toMatchObject({ label: 'Docs', category: 'docs', filePaths: ['new.ts'] })
  })

  it('unions reassigned hunks into a split file\'s existing slice and drops its stale notes', () => {
    const before = file({ path: 's.ts', sha: 's1', hunks: [hunk('a', 0), hunk('b', 1)] })
    const after = file({ path: 's.ts', sha: 's2', hunks: [hunk('a2', 0), hunk('b', 1)] })
    const diff = diffWithFiles([after, file({ path: 'keep.ts' })])
    const base = baseResult({
      groups: [
        { key: 'g1', label: 'A', category: 'core', filePaths: ['s.ts', 'keep.ts'], splits: [{ path: 's.ts', hunks: [0] }], lineNotes: [{ path: 's.ts', side: 'additions', line: 1, text: 'stale' }], fileNotes: [{ path: 'keep.ts', text: 'fresh' }] },
        { key: 'g2', label: 'B', category: 'core', filePaths: ['s.ts'], splits: [{ path: 's.ts', hunks: [1] }] },
      ],
      splitFiles: { 's.ts': { sha: before.sha, hunkHashes: before.hunks.map(h => hunkFingerprint(h.patch)) } },
    })
    const delta = { groups: [{ key: 'g2', files: [{ path: 's.ts', hunks: [0] }] }] }
    const merged = mergeDelta(base, diff, delta)
    const g1 = merged.groups.find(group => group.key === 'g1')!
    const g2 = merged.groups.find(group => group.key === 'g2')!
    expect(g2.splits).toEqual([{ path: 's.ts', hunks: [0, 1] }])
    // g1 lost its slice of s.ts but keeps its untouched file, whose note survives;
    // the line note on the changed file is dropped (its line numbers shifted).
    expect(g1.filePaths).toEqual(['keep.ts'])
    expect(g1.splits).toBeUndefined()
    expect(g1.lineNotes).toBeUndefined()
    expect(g1.fileNotes).toEqual([{ path: 'keep.ts', text: 'fresh' }])
  })
})

describe('createSubmitDeltaTool', () => {
  it('rejects once with named issues, accepts a clean retry, and reports the merged grouping', async () => {
    const diff = diffWithFiles([file({ path: 'a.ts' }), file({ path: 'new.ts', status: 'added' })])
    const ledger: { submitAttempts: number, result?: Analysis } = { submitAttempts: 0 }
    const tool = createSubmitDeltaTool(diff, baseResult(), ledger)

    await expect(tool.execute('id', { groups: [] })).rejects.toThrow('new.ts')
    expect(ledger.result).toBeUndefined()

    const result = await tool.execute('id', { groups: [{ key: 'g1', files: [{ path: 'new.ts' }] }] })
    expect(result.terminate).toBe(true)
    expect(ledger.result!.groups[0]!.filePaths).toEqual(['a.ts', 'new.ts'])
  })
})
