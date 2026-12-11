import type { FileChange } from '@pulls.review/core/types'
import type { ResolvedSlice } from './group-utils'
import { describe, expect, it } from 'vitest'
import { fileRows } from './file-rows'

function file(path: string): FileChange {
  return { path, status: 'modified', additions: 1, deletions: 1, isBinary: false, sha: path, hunks: [] }
}

/** A whole-file slice, as `resolveGroups` wraps files no analysis split. */
function slice(path: string): ResolvedSlice {
  const f = file(path)
  return { key: f.sha, file: f, added: f.additions, deleted: f.deletions }
}

function outline(rows: ReturnType<typeof fileRows>) {
  return rows.map(row => `${'  '.repeat(row.depth)}${row.type === 'folder' ? `${row.name}/` : row.name}`)
}

describe('fileRows', () => {
  it('keeps the diff order in the tree, placing each folder where its first file appears', () => {
    const files = ['z.ts', 'src/b.ts', 'docs/x.md', 'src/a.ts'].map(slice)

    expect(outline(fileRows(files, ['old.ts'], 'tree'))).toEqual([
      'z.ts',
      'src/',
      '  b.ts',
      '  a.ts',
      'docs/',
      '  x.md',
      'old.ts',
    ])
  })

  it('collapses single-child folder chains', () => {
    expect(outline(fileRows(['a/b/c.ts', 'a/b/d.ts'].map(slice), [], 'tree'))).toEqual([
      'a/b/',
      '  c.ts',
      '  d.ts',
    ])
  })

  it('lists full paths flat in the exact diff order', () => {
    const rows = fileRows(['z.ts', 'src/b.ts', 'docs/x.md', 'src/a.ts'].map(slice), ['old.ts'], 'list')

    expect(outline(rows)).toEqual(['z.ts', 'src/b.ts', 'docs/x.md', 'src/a.ts', 'old.ts'])
    expect(rows.at(-1)!.type).toBe('missing')
  })
})
