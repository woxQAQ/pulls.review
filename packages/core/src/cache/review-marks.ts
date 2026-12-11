import type { Storage } from 'unstorage'
import type { FileReviewState } from './schema'
import * as v from 'valibot'
import { FileReviewStateSchema } from './schema'

const REVIEW_KEY_PREFIX = 'review:'
const SLICE_KEY_PREFIX = 'review:hunk:'
/** Exported for the diff cache, which checks whether any exist before paying for body reads at eviction. */
export const SLICE_MARKS_PREFIX = SLICE_KEY_PREFIX

function reviewKey(sha: string): string {
  return `${REVIEW_KEY_PREFIX}${sha}`
}

/**
 * A slice mark's storage key: the hunk's content fingerprint alone (`hunk:{hash}`),
 * not tied to the file's sha - the whole point is that a hunk the reviewer has read
 * stays marked across commits that don't touch its content (see plans/13).
 */
function sliceKey(hunkHash: string): string {
  return `${SLICE_KEY_PREFIX}${hunkHash}`
}

export interface ReviewMarks {
  get: (shas: string[]) => Promise<Set<string>>
  set: (shas: string[], reviewed: boolean) => Promise<void>
  /** Slice marks, by hunk fingerprint (`hunkFingerprint`); only split files produce them. */
  getSlices: (hunkHashes: string[]) => Promise<Set<string>>
  setSlices: (hunkHashes: string[], reviewed: boolean) => Promise<void>
  /**
   * Drops marks nothing references any more: a whole-file mark whose sha no cached diff
   * lists, a slice mark whose hunk hash is in no kept diff (or its analyses' snapshots).
   * `remainingHunkHashes` may be omitted by callers that never produced slice marks.
   */
  prune: (remainingShas: Set<string>, remainingHunkHashes?: Set<string>) => Promise<void>
}

export function createReviewMarks(storage: Storage): ReviewMarks {
  async function getMarked(ids: string[], keyOf: (id: string) => string): Promise<Set<string>> {
    if (ids.length === 0)
      return new Set()
    const reviewed = new Set<string>()
    for (const { value } of await storage.getItems(ids.map(keyOf))) {
      const result = v.safeParse(FileReviewStateSchema, value)
      // A corrupt or previous-shape entry is treated as not-reviewed rather than throwing.
      if (result.success)
        reviewed.add(result.output.sha)
    }
    return reviewed
  }

  async function setMarked(ids: string[], reviewed: boolean, keyOf: (id: string) => string): Promise<void> {
    const reviewedAt = Date.now()
    await Promise.all(ids.map(id => reviewed
      ? storage.setItem(keyOf(id), { sha: id, reviewedAt } satisfies FileReviewState)
      : storage.removeItem(keyOf(id))))
  }

  return {
    get: shas => getMarked(shas, reviewKey),
    set: (shas, reviewed) => setMarked(shas, reviewed, reviewKey),
    getSlices: hashes => getMarked(hashes, sliceKey),
    setSlices: (hashes, reviewed) => setMarked(hashes, reviewed, sliceKey),
    async prune(remainingShas, remainingHunkHashes) {
      const keys = await storage.getKeys(REVIEW_KEY_PREFIX)
      const orphaned = keys.filter((key) => {
        if (key.startsWith(SLICE_KEY_PREFIX))
          return remainingHunkHashes ? !remainingHunkHashes.has(key.slice(SLICE_KEY_PREFIX.length)) : false
        return !remainingShas.has(key.slice(REVIEW_KEY_PREFIX.length))
      })
      await Promise.all(orphaned.map(key => storage.removeItem(key)))
    },
  }
}
