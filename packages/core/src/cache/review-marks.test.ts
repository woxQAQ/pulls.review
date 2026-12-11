import { createStorage } from 'unstorage'
import memoryDriver from 'unstorage/drivers/memory'
import { beforeEach, describe, expect, it } from 'vitest'
import { createReviewMarks } from './review-marks'

let marks: ReturnType<typeof createReviewMarks>

beforeEach(() => {
  marks = createReviewMarks(createStorage({ driver: memoryDriver() }))
})

describe('review marks', () => {
  it('marks and reads back reviewed shas', async () => {
    await marks.set(['sha-a', 'sha-c'], true)
    expect(await marks.get(['sha-a', 'sha-b', 'sha-c'])).toEqual(new Set(['sha-a', 'sha-c']))
  })

  it('unmarks a reviewed sha', async () => {
    await marks.set(['sha-a'], true)
    await marks.set(['sha-a'], false)
    expect((await marks.get(['sha-a'])).size).toBe(0)
  })

  it('prunes review marks whose sha is no longer referenced by any cached diff', async () => {
    await marks.set(['sha-a', 'sha-b'], true)
    await marks.prune(new Set(['sha-a']))
    expect(await marks.get(['sha-a', 'sha-b'])).toEqual(new Set(['sha-a']))
  })

  it('marks and reads back slice ids, and prunes them by hunk hash', async () => {
    await marks.setSlices(['h1', 'h2'], true)
    expect(await marks.getSlices(['h1', 'h3', 'h2'])).toEqual(new Set(['h1', 'h2']))

    await marks.setSlices(['h2'], false)
    expect(await marks.getSlices(['h1', 'h2'])).toEqual(new Set(['h1']))

    // A slice mark is content-addressed: it survives while any kept diff (or analysis
    // snapshot) still contains that hunk, regardless of file shas.
    await marks.prune(new Set(), new Set(['h1']))
    expect(await marks.getSlices(['h1', 'h2'])).toEqual(new Set(['h1']))
    // A caller that never produced slice marks leaves them alone.
    await marks.prune(new Set())
    expect(await marks.getSlices(['h1'])).toEqual(new Set(['h1']))
  })
})
