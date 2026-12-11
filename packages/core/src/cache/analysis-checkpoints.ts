import type { Storage } from 'unstorage'
import type { AnalysisCheckpoint } from './schema'
import * as v from 'valibot'
import { AnalysisCheckpointSchema } from './schema'

export const ANALYSIS_CHECKPOINT_PREFIX = 'analysis-checkpoint:'

export interface AnalysisCheckpoints {
  get: (key: string) => Promise<AnalysisCheckpoint | undefined>
  set: (key: string, checkpoint: AnalysisCheckpoint) => Promise<void>
  delete: (key: string) => Promise<void>
  /** Drops checkpoints whose diff was evicted from `DiffCache`. */
  prune: (keptDiffKeys: Set<string>) => Promise<void>
}

/**
 * Persisted mid-run analysis checkpoints (`plans/14-ai-analysis-redesign-and-resume.md`),
 * stored separately from `pr-body:*` so turn-by-turn saves never rewrite the full diff.
 */
export function createAnalysisCheckpoints(storage: Storage): AnalysisCheckpoints {
  return {
    async get(key) {
      const result = v.safeParse(AnalysisCheckpointSchema, await storage.getItem(`${ANALYSIS_CHECKPOINT_PREFIX}${key}`))
      return result.success ? result.output as AnalysisCheckpoint : undefined
    },
    async set(key, checkpoint) {
      await storage.setItem(`${ANALYSIS_CHECKPOINT_PREFIX}${key}`, checkpoint)
    },
    async delete(key) {
      await storage.removeItem(`${ANALYSIS_CHECKPOINT_PREFIX}${key}`)
    },
    async prune(keptDiffKeys) {
      const keys = await storage.getKeys(ANALYSIS_CHECKPOINT_PREFIX)
      if (keys.length === 0)
        return
      const items = await storage.getItems(keys)
      const orphaned = items
        .filter(({ value }) => {
          const parsed = v.safeParse(AnalysisCheckpointSchema, value)
          return !parsed.success || !keptDiffKeys.has(parsed.output.diffKey)
        })
        .map(({ key }) => key)
      await Promise.all(orphaned.map(key => storage.removeItem(key)))
    },
  }
}
