import type { AnalysisCheckpoint } from './schema'
import { createStorage } from 'unstorage'
import { describe, expect, it } from 'vitest'
import { ANALYSIS_CHECKPOINT_PREFIX, createAnalysisCheckpoints } from './analysis-checkpoints'

function makeCheckpoint(diffKey: string): AnalysisCheckpoint {
  return {
    version: 1,
    diffKey,
    headSha: 'abc123',
    fileShas: { 'src/a.ts': 'sha-a' },
    mode: 'full',
    locale: 'en',
    runnerKind: 'browser',
    modelStamp: 'anthropic/claude-sonnet-4-5',
    status: 'paused',
    phase: 'exploring',
    step: 3,
    startedAt: 1000,
    updatedAt: 2000,
    elapsedMs: 1000,
    messages: [{ role: 'user', content: 'analyze', timestamp: 1000 }],
    ledger: {
      turn: 3,
      charsRead: 4200,
      readPaths: ['src/a.ts'],
      submitAttempts: 0,
      steered: false,
      nudged: false,
    },
  }
}

describe('createAnalysisCheckpoints', () => {
  it('stores, reads, and deletes checkpoints under their own prefix', async () => {
    const storage = createStorage()
    const repo = createAnalysisCheckpoints(storage)
    const checkpoint = makeCheckpoint('github:o/r#1')

    await repo.set(checkpoint.diffKey, checkpoint)
    expect(await storage.getKeys(ANALYSIS_CHECKPOINT_PREFIX)).toHaveLength(1)
    expect(await repo.get(checkpoint.diffKey)).toEqual(checkpoint)

    await repo.delete(checkpoint.diffKey)
    expect(await repo.get(checkpoint.diffKey)).toBeUndefined()
  })

  it('treats corrupt entries as misses rather than throwing', async () => {
    const storage = createStorage()
    const repo = createAnalysisCheckpoints(storage)
    await storage.setItem(`${ANALYSIS_CHECKPOINT_PREFIX}github:o/r#1`, { version: 99, broken: true })
    expect(await repo.get('github:o/r#1')).toBeUndefined()
  })

  it('prunes checkpoints whose diff keys were evicted', async () => {
    const storage = createStorage()
    const repo = createAnalysisCheckpoints(storage)
    await repo.set('github:o/r#1', makeCheckpoint('github:o/r#1'))
    await repo.set('github:o/r#2', makeCheckpoint('github:o/r#2'))

    await repo.prune(new Set(['github:o/r#2']))
    expect(await repo.get('github:o/r#1')).toBeUndefined()
    expect(await repo.get('github:o/r#2')).toBeDefined()
  })
})
