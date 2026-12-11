import type { FileListLayout } from '../../state/file-list'
import type { ResolvedSlice } from './group-utils'

export interface FileRow {
  key: string
  depth: number
  type: 'folder' | 'file' | 'missing'
  name: string
  slice?: ResolvedSlice
  /** Folder rows only: every slice nested under it, for the folder-level checkbox. */
  slices?: ResolvedSlice[]
}

/**
 * Flattens a group's slices into sidebar rows, keeping the order the diffs render in.
 * A tree can't always match it exactly - a folder shows up where its first file
 * does, gathering the rest of its files in - while the list matches it one to one.
 * Missing paths have no place in that order, so they trail at the end.
 */
export function fileRows(slices: ResolvedSlice[], missing: string[], layout: FileListLayout): FileRow[] {
  const leaves = [
    // Within one group a path appears at most once, so it still keys the row.
    ...slices.map(slice => ({ path: slice.file.path, slice })),
    ...missing.map(path => ({ path, slice: undefined })),
  ]

  if (layout === 'list') {
    return leaves.map(({ path, slice }) => slice
      ? { key: `file:${path}`, depth: 0, type: 'file', name: path, slice }
      : { key: `missing:${path}`, depth: 0, type: 'missing', name: path })
  }

  interface Node { name: string, children: Map<string, Node>, slice?: ResolvedSlice, missing?: boolean }
  const root: Node = { name: '', children: new Map() }

  for (const { path, slice } of leaves) {
    const segments = path.split('/')
    let node = root
    for (let i = 0; i < segments.length - 1; i++) {
      const segment = segments[i]!
      let child = node.children.get(segment)
      if (!child) {
        child = { name: segment, children: new Map() }
        node.children.set(segment, child)
      }
      node = child
    }
    node.children.set(`\0file:${path}`, { name: segments[segments.length - 1]!, children: new Map(), slice, missing: !slice })
  }

  function collectSlices(node: Node): ResolvedSlice[] {
    const result: ResolvedSlice[] = []
    for (const child of node.children.values())
      result.push(...(child.slice ? [child.slice] : collectSlices(child)))
    return result
  }

  const result: FileRow[] = []
  function walk(node: Node, depth: number, pathPrefix: string) {
    for (const [key, child] of node.children) {
      if (child.slice) {
        result.push({ key: `file:${child.slice.file.path}`, depth, type: 'file', name: child.name, slice: child.slice })
        continue
      }
      if (child.missing) {
        result.push({ key: `missing:${pathPrefix}${child.name}`, depth, type: 'missing', name: child.name })
        continue
      }

      // Collapse a chain of single-child folders into one row, e.g.
      // `src` -> `components` -> (diff, bar) renders as a single `src/components` row.
      let name = child.name
      let tail = child
      let prefix = `${pathPrefix}${key}/`
      while (tail.children.size === 1) {
        const [onlyKey, onlyChild] = [...tail.children.entries()][0]!
        if (onlyChild.slice || onlyChild.missing)
          break
        name += `/${onlyChild.name}`
        tail = onlyChild
        prefix += `${onlyKey}/`
      }
      result.push({ key: `folder:${prefix}`, depth, type: 'folder', name, slices: collectSlices(tail) })
      walk(tail, depth + 1, prefix)
    }
  }
  walk(root, 0, '')
  return result
}
