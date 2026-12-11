import type { FileChange } from '@pulls.review/core/types'
import type { DiffsStore } from '../../stores/types'
import type { ResolvedSlice } from './group-utils'
import { sliceIsReviewed } from './group-utils'

/** `changed`: reviewed at an earlier sha that later commits replaced, not yet re-marked. */
export type ReviewStatus = 'reviewed' | 'changed' | 'unreviewed'

export function reviewStatus(store: Pick<DiffsStore, 'reviewed' | 'changedSinceReviewed'>, file: FileChange): ReviewStatus {
  if (store.reviewed.has(file.sha))
    return 'reviewed'
  return store.changedSinceReviewed.has(file.path) ? 'changed' : 'unreviewed'
}

/** A slice reads reviewed when its whole file is marked or every one of its hunks is. */
export function sliceReviewStatus(store: Pick<DiffsStore, 'reviewed' | 'reviewedHunks' | 'changedSinceReviewed'>, slice: ResolvedSlice): ReviewStatus {
  if (sliceIsReviewed(slice, store))
    return 'reviewed'
  return store.changedSinceReviewed.has(slice.file.path) ? 'changed' : 'unreviewed'
}
