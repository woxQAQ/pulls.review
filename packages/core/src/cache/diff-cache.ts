import type { Storage } from 'unstorage'
import type { GroupedResult } from '../types/analyze'
import type { ReviewData } from '../types/comment-threads'
import type { DiffsPayload, FileChange } from '../types/diff'
import type { AnalysisCheckpoints } from './analysis-checkpoints'
import type { ReviewMarks } from './review-marks'
import type { LlmSession, PersistedGroupSource, PrCacheBody, PrCacheEntry, PrCacheMeta } from './schema'
import * as v from 'valibot'
import { hunkFingerprints } from '../types/diff'
import { isListed } from '../types/source'
import { SLICE_MARKS_PREFIX } from './review-marks'
import { PrCacheBodySchema, PrCacheMetaSchema } from './schema'

const META_PREFIX = 'pr-meta:'
const BODY_PREFIX = 'pr-body:'
/** Entries from before the meta/body split: never readable again, so eviction drops them. */
const LEGACY_PREFIX = 'pr:'
export const DEFAULT_MAX_BUDGET_BYTES = 200 * 1024 * 1024
export const DEFAULT_MAX_ENTRY_COUNT = 200

export interface CacheBudget {
  maxBytes?: number
  maxEntries?: number
}

export interface DiffCache {
  get: (key: string) => Promise<PrCacheEntry | undefined>
  /** Writes a whole entry as given, replacing what was there. */
  put: (entry: PrCacheEntry) => Promise<void>
  /**
   * Stores a freshly fetched diff under `key`, keeping whatever the existing entry
   * already holds (AI analyses, chat session, review data, shared comment): those
   * were paid for and stay useful against a newer diff via `resolveGroups`.
   */
  putDiff: (key: string, diff: DiffsPayload, headSha: string) => Promise<PrCacheEntry>
  touch: (key: string) => Promise<void>
  setChangedSinceReviewed: (key: string, paths: string[]) => Promise<void>
  setAnalyzedResult: (key: string, source: PersistedGroupSource, result: GroupedResult, analyzedHeadSha?: string) => Promise<void>
  setLlmSession: (key: string, session: LlmSession | undefined) => Promise<void>
  setSharedComment: (key: string, sharedComment: PrCacheEntry['sharedComment']) => Promise<void>
  setReviewData: (key: string, reviews: ReviewData) => Promise<void>
  /** Most-recently-viewed first. Reads metadata only. */
  listRecent: (limit: number) => Promise<PrCacheMeta[]>
  /** Whole entries whose metadata matches; only those bodies are read. */
  listMatching: (match: (meta: PrCacheMeta) => boolean) => Promise<PrCacheEntry[]>
}

/** Rough approximation of an entry's on-disk footprint, used for LRU budget accounting. */
export function computeEntrySizeBytes(diff: DiffsPayload, analyzedBy: PrCacheBody['analyzedBy'], llmSession?: PrCacheBody['llmSession'] | LlmSession): number {
  return new TextEncoder().encode(JSON.stringify({ diff, analyzedBy, llmSession })).length
}

function split(entry: PrCacheEntry): { meta: PrCacheMeta, body: PrCacheBody } {
  const { diff, analyzedBy, reviews, llmSession, analyzedHeadSha, ...rest } = entry
  const meta: PrCacheMeta = {
    ...rest,
    ref: diff.ref,
    title: diff.title,
    label: diff.label,
    url: diff.url,
    pullRequestState: diff.pullRequest?.state,
    additions: diff.files.reduce((sum, file) => sum + file.additions, 0),
    deletions: diff.files.reduce((sum, file) => sum + file.deletions, 0),
    fileShas: diff.files.map(file => file.sha),
    analyzedHeadSha,
  }
  return { meta, body: { diff, analyzedBy, reviews, llmSession } }
}

function join(meta: PrCacheMeta, body: PrCacheBody): PrCacheEntry {
  const { key, headSha, lastViewedAt, sizeBytes, sharedComment, changedSinceReviewed, analyzedHeadSha } = meta
  return { key, headSha, lastViewedAt, sizeBytes, sharedComment, changedSinceReviewed, analyzedHeadSha, ...body }
}

/**
 * Cached diffs, split into a `pr-meta:*` and a `pr-body:*` document per key so
 * eviction and listing never load whole diffs. Writes to one key run one at a
 * time, so overlapping read-modify-writes (a review refetch next to a shared-result
 * load) can't drop each other's changes.
 */
export function createDiffCache(storage: Storage, reviewMarks: ReviewMarks, budget: CacheBudget = {}, analysisCheckpoints?: AnalysisCheckpoints): DiffCache {
  const maxBytes = budget.maxBytes ?? DEFAULT_MAX_BUDGET_BYTES
  const maxEntries = budget.maxEntries ?? DEFAULT_MAX_ENTRY_COUNT
  const queues = new Map<string, Promise<unknown>>()

  function exclusive<T>(key: string, task: () => Promise<T>): Promise<T> {
    const run = (queues.get(key) ?? Promise.resolve()).then(task, task)
    const settled = run.catch(() => {})
    queues.set(key, settled)
    void settled.then(() => {
      if (queues.get(key) === settled)
        queues.delete(key)
    })
    return run
  }

  async function getMeta(key: string): Promise<PrCacheMeta | undefined> {
    const result = v.safeParse(PrCacheMetaSchema, await storage.getItem(`${META_PREFIX}${key}`))
    return result.success ? result.output : undefined
  }

  async function getBody(key: string): Promise<PrCacheBody | undefined> {
    const result = v.safeParse(PrCacheBodySchema, await storage.getItem(`${BODY_PREFIX}${key}`))
    return result.success ? result.output : undefined
  }

  async function get(key: string): Promise<PrCacheEntry | undefined> {
    const [meta, body] = await Promise.all([getMeta(key), getBody(key)])
    // A missing half, or a corrupt / previous-shape one, is a cache miss rather than a crash.
    return meta && body ? join(meta, body) : undefined
  }

  async function write(entry: PrCacheEntry): Promise<void> {
    const { meta, body } = split(entry)
    await Promise.all([
      storage.setItem(`${META_PREFIX}${entry.key}`, meta),
      storage.setItem(`${BODY_PREFIX}${entry.key}`, body),
    ])
  }

  function updateMeta(key: string, patch: (meta: PrCacheMeta) => PrCacheMeta): Promise<void> {
    return exclusive(key, async () => {
      const meta = await getMeta(key)
      if (meta)
        await storage.setItem(`${META_PREFIX}${key}`, patch(meta))
    })
  }

  function updateBody(key: string, patch: (body: PrCacheBody) => PrCacheBody): Promise<void> {
    return exclusive(key, async () => {
      const body = await getBody(key)
      if (body)
        await storage.setItem(`${BODY_PREFIX}${key}`, patch(body))
    })
  }

  async function listMetas(): Promise<PrCacheMeta[]> {
    const keys = await storage.getKeys(META_PREFIX)
    const metas: PrCacheMeta[] = []
    for (const { value } of await storage.getItems(keys)) {
      const result = v.safeParse(PrCacheMetaSchema, value)
      if (result.success)
        metas.push(result.output)
    }
    return metas
  }

  async function enforceBudget(): Promise<void> {
    const legacy = await storage.getKeys(LEGACY_PREFIX)
    await Promise.all(legacy.map(key => storage.removeItem(key)))

    const sorted = (await listMetas()).sort((a, b) => b.lastViewedAt - a.lastViewedAt)
    let totalBytes = 0
    const kept: PrCacheMeta[] = []
    const evicted: PrCacheMeta[] = []
    for (const [index, meta] of sorted.entries()) {
      totalBytes += meta.sizeBytes
      if (index < maxEntries && totalBytes <= maxBytes)
        kept.push(meta)
      else
        evicted.push(meta)
    }
    if (evicted.length === 0)
      return

    await Promise.all(evicted.flatMap(meta => [
      storage.removeItem(`${META_PREFIX}${meta.key}`),
      storage.removeItem(`${BODY_PREFIX}${meta.key}`),
    ]))

    // Slice marks key on hunk content, not file shas, so pruning them needs the kept
    // entries' hunk fingerprints and their analyses' snapshots - bodies are read only
    // when slice marks exist at all (a plain eviction stays metadata-only).
    const hunkHashes = (await storage.getKeys(SLICE_MARKS_PREFIX)).length > 0
      ? await collectHunkHashes(kept)
      : undefined
    await reviewMarks.prune(new Set(kept.flatMap(meta => meta.fileShas)), hunkHashes)
    if (analysisCheckpoints)
      await analysisCheckpoints.prune(new Set(kept.map(meta => meta.key)))
  }

  /** Every hunk fingerprint a kept entry still references, from its diff and its analyses' snapshots. */
  async function collectHunkHashes(kept: PrCacheMeta[]): Promise<Set<string>> {
    const hashes = new Set<string>()
    for (const meta of kept) {
      const body = await getBody(meta.key)
      if (!body)
        continue
      for (const file of body.diff.files)
        hunkFingerprints(file).forEach(hash => hashes.add(hash))
      for (const result of Object.values(body.analyzedBy)) {
        for (const snapshot of Object.values(result?.splitFiles ?? {}))
          snapshot.hunkHashes.forEach(hash => hashes.add(hash))
      }
    }
    return hashes
  }

  /**
   * Paths of `diff` that were reviewed but have since changed: a whole-file mark on
   * the previous `sha`, or - for a split file - a slice mark whose hunk no longer
   * exists in the new version (edited away or reverted), plus the still-present paths
   * already flagged on `existing`. A flag only clears when the user marks the file
   * again (`setChangedSinceReviewed`), not by further commits.
   */
  async function changedSinceReviewed(existing: PrCacheEntry, diff: DiffsPayload): Promise<string[]> {
    const previousByPath = new Map(existing.diff.files.map(file => [file.path, file]))
    const flagged = new Set(existing.changedSinceReviewed)
    const changed = diff.files.filter((file) => {
      const previous = previousByPath.get(file.path)
      return previous !== undefined && previous.sha !== file.sha
    })
    if (changed.length === 0)
      return diff.files.filter(file => flagged.has(file.path)).map(file => file.path)

    const reviewed = await reviewMarks.get(changed.map(file => previousByPath.get(file.path)!.sha))
    const reviewedSlices = await reviewMarks.getSlices(changed.flatMap(file => hunkFingerprints(previousByPath.get(file.path)!)))
    return diff.files
      .filter(file => wasReviewedBefore(file, { previousByPath, flagged, reviewed, reviewedSlices }))
      .map(file => file.path)
  }

  /** The file's earlier version was reviewed and later commits replaced it. */
  function wasReviewedBefore(file: FileChange, ctx: {
    previousByPath: Map<string, FileChange>
    flagged: Set<string>
    reviewed: Set<string>
    reviewedSlices: Set<string>
  }): boolean {
    if (ctx.flagged.has(file.path))
      return true
    const previous = ctx.previousByPath.get(file.path)
    if (!previous || previous.sha === file.sha)
      return false
    if (ctx.reviewed.has(previous.sha))
      return true
    // A marked hunk of the previous version no longer exists in the new one.
    const liveHashes = new Set(hunkFingerprints(file))
    return hunkFingerprints(previous).some(hash => ctx.reviewedSlices.has(hash) && !liveHashes.has(hash))
  }

  return {
    get,
    async put(entry) {
      await exclusive(entry.key, () => write(entry))
      await enforceBudget()
    },
    async putDiff(key, diff, headSha) {
      const entry = await exclusive(key, async () => {
        const existing = await get(key)
        const analyzedBy = existing?.analyzedBy ?? {}
        const next: PrCacheEntry = {
          ...existing,
          key,
          diff,
          headSha,
          analyzedBy,
          lastViewedAt: Date.now(),
          sizeBytes: computeEntrySizeBytes(diff, analyzedBy, existing?.llmSession),
          changedSinceReviewed: existing ? await changedSinceReviewed(existing, diff) : [],
        }
        await write(next)
        return next
      })
      await enforceBudget()
      return entry
    },
    touch: key => updateMeta(key, meta => ({ ...meta, lastViewedAt: Date.now() })),
    setChangedSinceReviewed: (key, paths) => updateMeta(key, meta => ({ ...meta, changedSinceReviewed: paths })),
    setSharedComment: (key, sharedComment) => updateMeta(key, meta => ({ ...meta, sharedComment })),
    /**
     * Records the result and the head commit it analyzed. `putDiff` keeps both across a
     * refetch, so the stored head is what lets the view say the analysis is behind.
     */
    async setAnalyzedResult(key, source, result, analyzedHeadSha) {
      await exclusive(key, async () => {
        const entry = await get(key)
        if (!entry)
          return
        const analyzedBy = { ...entry.analyzedBy, [source]: result }
        await write({ ...entry, analyzedBy, analyzedHeadSha: analyzedHeadSha ?? entry.analyzedHeadSha })
      })
      await enforceBudget()
    },
    setReviewData: (key, reviews) => updateBody(key, body => ({ ...body, reviews })),
    async setLlmSession(key, session) {
      await exclusive(key, async () => {
        const entry = await get(key)
        if (!entry)
          return
        // The persisted session keeps only the fields the schema checks; `AgentMessage` is wider.
        const llmSession = session as PrCacheBody['llmSession']
        await write({ ...entry, llmSession, sizeBytes: computeEntrySizeBytes(entry.diff, entry.analyzedBy, llmSession) })
      })
      await enforceBudget()
    },
    async listRecent(limit) {
      return (await listMetas()).filter(meta => isListed(meta.ref)).sort((a, b) => b.lastViewedAt - a.lastViewedAt).slice(0, limit)
    },
    async listMatching(match) {
      const metas = (await listMetas()).filter(match)
      const entries = await Promise.all(metas.map(async (meta) => {
        const body = await getBody(meta.key)
        return body && join(meta, body)
      }))
      return entries.filter(entry => entry !== undefined)
    },
  }
}
