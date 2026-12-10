import type { Commit, DiffsPayload } from '../types/diff'
import { computeContentHash, parsePatch } from '../patch-parser'
import { parseTarget } from './target'

/**
 * Turning git's own output into a `DiffsPayload` is pure: `git` is the only thing that
 * needs a machine with the repository on it, so a host that runs it elsewhere (the
 * desktop app's Go backend) composes the same payload through this module instead of a
 * second parser. Browser-safe.
 */

/** A file's patch past this is dropped to its counts; the full file can still be loaded. */
export const MAX_PATCH_BYTES = 512 * 1024
/** The working tree has no sha; its side of a diff is named by a hash of the diff itself. */
export const WORKTREE_PREFIX = 'worktree:'

/** What `git` reported about a resolved target, before anything is parsed. */
export interface LocalResolvedDiff {
  /** The commit a target is reviewed against (the empty tree's sha for an unborn HEAD). */
  base: string
  /** The commit under review; absent for the working tree. */
  head?: string
  title: string
  /** Oldest first. */
  commits: Commit[]
  /** `git diff` output with the flags `source.ts` pins. */
  rawDiff: string
  /**
   * The working tree's cheap identity (see `worktreeProbe` in `source.ts`): the base plus
   * `git status` with each named path's size and mtime. Hashing this names the working
   * tree's side instead of hashing the whole diff, so a staleness check never runs one.
   * Absent only from hosts older than this field, which fall back to hashing the diff.
   */
  probe?: string
}

/** How a diff's two sides are named in the payload and, for the head, in a fingerprint. */
export interface LocalDiffEnds {
  base: { sha: string, ref: string }
  head: { sha: string, ref: string }
}

/** Drops the hunks of every chunk past `MAX_PATCH_BYTES`, keeping its header and line counts. */
export function truncateLargeChunks(text: string): { text: string, truncated: Map<number, { additions: number, deletions: number }> } {
  const truncated = new Map<number, { additions: number, deletions: number }>()
  const chunks = text.split(/(?=^diff --git )/m).filter(chunk => chunk.trim())
  const kept = chunks.map((chunk, index) => {
    if (chunk.length <= MAX_PATCH_BYTES)
      return chunk
    const lines = chunk.split('\n')
    const firstHunk = lines.findIndex(line => line.startsWith('@@ '))
    const body = lines.slice(firstHunk)
    truncated.set(index, {
      additions: body.filter(line => line.startsWith('+')).length,
      deletions: body.filter(line => line.startsWith('-')).length,
    })
    return `${lines.slice(0, firstHunk).join('\n')}\n`
  })
  return { text: kept.join(''), truncated }
}

/**
 * Both sides of a local diff as they are named. The working tree has no commit, so its
 * identity is the base it is compared with plus the diff itself - a new commit can leave
 * the remaining diff text unchanged. The payload's `head.sha` and the source's
 * `fingerprint()` are this same value, which is what makes a cached diff's staleness
 * check a cheap string comparison.
 */
export async function localDiffEnds(target: string, resolved: Omit<LocalResolvedDiff, 'title' | 'commits'>): Promise<LocalDiffEnds> {
  const parsed = parseTarget(target)
  return {
    base: { sha: resolved.base, ref: parsed.kind === 'range' ? parsed.base : resolved.base.slice(0, 7) },
    head: {
      sha: resolved.head ?? `${WORKTREE_PREFIX}${await computeContentHash(resolved.probe ?? `${resolved.base}\n${resolved.rawDiff}`)}`,
      ref: parsed.kind === 'range' ? parsed.head : parsed.kind === 'commit' ? parsed.rev : 'working tree',
    },
  }
}

/** A resolved local diff as the canonical payload the view, the cache and the adapters read. */
export async function composeLocalPayload(repo: string, target: string, resolved: LocalResolvedDiff): Promise<DiffsPayload> {
  const { text, truncated } = truncateLargeChunks(resolved.rawDiff)
  const files = (await parsePatch(text)).map((file, index) => {
    const counts = truncated.get(index)
    return counts ? { ...file, ...counts, truncated: true as const } : file
  })
  const parsed = parseTarget(target)
  return {
    ref: { kind: 'local', repo, target },
    title: resolved.title,
    label: parsed.kind === 'commit' ? target : undefined,
    ...(await localDiffEnds(target, resolved)),
    commits: resolved.commits,
    files,
  }
}
