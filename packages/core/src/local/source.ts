import type { Commit, DiffsPayload } from '../types/diff'
import type { DiffSource } from '../types/source'
import type { LocalTarget } from './target'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { devNull, tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { serializeRef } from '../types/source'
import { git, tryGit } from './git'
import { composeLocalPayload, localDiffEnds, WORKTREE_PREFIX } from './payload'
import { parseTarget } from './target'

/** Pinned so `patch-parser` always reads the same shape: no colors, no external tools, plain prefixes, full blob shas. */
const DIFF_ARGS = ['-c', 'core.quotePath=false', 'diff', '--no-color', '--no-ext-diff', '--src-prefix=a/', '--dst-prefix=b/', '--full-index', '-M']
interface Resolved {
  base: string
  /** `undefined` for the working tree. */
  head?: string
  title: string
  commits: Commit[]
}

async function revParse(root: string, rev: string): Promise<string> {
  return (await git(root, ['rev-parse', '--verify', `${rev}^{commit}`])).trim()
}

async function emptyTree(root: string): Promise<string> {
  return (await git(root, ['hash-object', '-t', 'tree', devNull])).trim()
}

/** `base..head`, oldest first; `%x00`/`%x1e` keep multi-line messages intact. */
async function commitsBetween(root: string, range: string[]): Promise<Commit[]> {
  const log = await git(root, ['log', '--reverse', '--format=%H%x00%an%x00%aI%x00%B%x1e', ...range, '--'])
  return log.split('\x1E').map(entry => entry.trim()).filter(Boolean).map((entry) => {
    const [sha = '', name = '', date = '', message = ''] = entry.split('\0')
    return { sha, message: message.trim(), author: { name }, date }
  })
}

async function resolveTarget(root: string, target: LocalTarget, text: string): Promise<Resolved> {
  switch (target.kind) {
    case 'worktree': {
      const head = await tryGit(root, ['rev-parse', '--verify', '-q', 'HEAD'])
      return { base: head?.trim() || await emptyTree(root), title: 'Working tree', commits: [] }
    }
    case 'commit': {
      const sha = await revParse(root, target.rev)
      const parent = (await tryGit(root, ['rev-parse', '--verify', '-q', `${sha}^`]))?.trim()
      const commits = await commitsBetween(root, ['-1', sha])
      return { base: parent || await emptyTree(root), head: sha, title: commits[0]?.message.split('\n')[0] ?? text, commits }
    }
    case 'range': {
      const head = await revParse(root, target.head)
      const base = target.mergeBase
        ? (await git(root, ['merge-base', await revParse(root, target.base), head])).trim()
        : await revParse(root, target.base)
      return { base, head, title: text, commits: await commitsBetween(root, [`${base}..${head}`]) }
    }
  }
}

/**
 * The working tree against `base`, untracked files included.
 *
 * The index is a throwaway one read from `base` itself, never a copy of the user's: git
 * trusts a copied entry's stat cache, and a worktree file that shares the cached size and
 * timestamps can then be reported as unchanged (the diff comes back empty). Reading the base
 * commit leaves no stat data at all, so every path is compared by content. Untracked files
 * are marked intent-to-add so they show up as additions; tracked ones are left alone, since
 * `-N` on a modification would hide it instead.
 */
async function worktreeDiff(root: string, base: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'pulls-review-'))
  try {
    const env = { GIT_INDEX_FILE: join(dir, 'index') }
    await git(root, ['read-tree', base], { env })
    const untracked = (await git(root, ['ls-files', '--others', '--exclude-standard', '-z'], { env }))
      .split('\0')
      .filter(Boolean)
    if (untracked.length)
      await git(root, ['add', '--intent-to-add', '--', ...untracked], { env })
    return await git(root, [...DIFF_ARGS, base, '--'], { env })
  }
  finally {
    await rm(dir, { recursive: true, force: true })
  }
}

export interface LocalSourceOptions {
  /** Any directory inside the repository. */
  cwd: string
  /** Git revision syntax (see plans/04); `''` is the working tree. */
  target: string
}

/** A local diff can always be refreshed and expanded to full files. */
export type LocalSource = DiffSource & Required<Pick<DiffSource, 'fingerprint' | 'loadFile'>>

/** A local repository through `git` (Node only). No reviews or sharing: a local diff has no review lifecycle. */
export function createLocalSource({ cwd, target }: LocalSourceOptions): LocalSource {
  const parsed = parseTarget(target)
  const root = git(cwd, ['rev-parse', '--show-toplevel']).then(out => out.trim())

  async function diffText(resolved: Resolved): Promise<string> {
    return resolved.head
      ? git(await root, [...DIFF_ARGS, resolved.base, resolved.head, '--'])
      : worktreeDiff(await root, resolved.base)
  }

  async function resolvedDiff(): Promise<{ repo: string, rawDiff: string, resolved: Resolved }> {
    const repo = await root
    const resolved = await resolveTarget(repo, parsed, target)
    return { repo, resolved, rawDiff: await diffText(resolved) }
  }

  return {
    key: async () => serializeRef({ kind: 'local', repo: await root, target }),
    async fetch(): Promise<DiffsPayload> {
      const { repo, resolved, rawDiff } = await resolvedDiff()
      return composeLocalPayload(repo, target, { ...resolved, rawDiff })
    },
    async fingerprint() {
      const { resolved, rawDiff } = await resolvedDiff()
      // A commit's sha is the probe; only the working tree needs its diff hashed.
      return resolved.head ?? (await localDiffEnds(target, { base: resolved.base, rawDiff })).head.sha
    },
    async loadFile(path, sha) {
      const repo = await root
      if (sha.startsWith(WORKTREE_PREFIX)) {
        // `path` may come from a browser over RPC: never read outside the repository.
        const inside = relative(repo, resolve(repo, path))
        if (!inside || inside.startsWith('..') || isAbsolute(inside))
          return undefined
        return readFile(join(repo, path), 'utf8').catch(() => undefined)
      }
      if (await tryGit(repo, ['cat-file', '-e', `${sha}:${path}`]) === undefined)
        return undefined
      return git(repo, ['cat-file', 'blob', `${sha}:${path}`])
    },
  }
}
