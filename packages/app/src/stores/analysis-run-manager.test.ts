import type { AgentMessage } from '@earendil-works/pi-agent-core'
import type { DiffsPayload, GroupedResult } from '@pulls.review/core/types'
import type { LlmRunner } from '../analyze/llm-runner'
import { createCacheRepositories } from '@pulls.review/core/cache'
import { createStorage } from 'unstorage'
import { describe, expect, it, vi } from 'vitest'
import { createAnalysisRunManager } from './analysis-run-manager'

function makeDiff(id: string): DiffsPayload {
  return {
    ref: { kind: 'github-pr', owner: 'o', repo: 'r', number: id },
    title: `PR #${id}`,
    head: { ref: 'feat', sha: `sha-${id}` },
    base: { ref: 'main', sha: 'base' },
    files: [{
      path: 'src/a.ts',
      status: 'modified',
      additions: 2,
      deletions: 1,
      sha: `file-${id}`,
      isBinary: false,
      hunks: [],
    }],
  }
}

function makeResult(summary = 'Summary'): GroupedResult {
  return {
    source: 'llm',
    overallSummary: summary,
    groups: [{ key: 'core', label: 'Core', category: 'core', filePaths: ['src/a.ts'] }],
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    model: 'anthropic/claude-sonnet-4-5',
  }
}

describe('createAnalysisRunManager', () => {
  it('runs multiple diffs in parallel and persists results independently', async () => {
    const cache = createCacheRepositories(createStorage())
    const manager = createAnalysisRunManager()
    const diff1 = makeDiff('1')
    const diff2 = makeDiff('2')
    await cache.diffs.putDiff('github:o/r#1', diff1, 'sha-1')
    await cache.diffs.putDiff('github:o/r#2', diff2, 'sha-2')

    const resolvers = new Map<string, (value: { result: GroupedResult, transcript: AgentMessage[] }) => void>()
    const runner: LlmRunner = {
      isSetup: () => true,
      describeChoice: () => ({ runnerKind: 'browser', modelStamp: 'anthropic/claude-sonnet-4-5' }),
      analyze: (diff, options) => new Promise((resolve) => {
        options.onProgress?.({ step: 1, kind: 'thinking' })
        resolvers.set(diff.title, resolve)
      }),
      chat: async () => [],
    }

    const p1 = manager.start({ diffKey: 'github:o/r#1', diff: diff1, cache, runner })
    const p2 = manager.start({ diffKey: 'github:o/r#2', diff: diff2, cache, runner })

    expect(manager.runningCount()).toBe(2)
    expect(manager.isRunning('github:o/r#1')).toBe(true)
    expect(manager.isRunning('github:o/r#2')).toBe(true)

    resolvers.get('PR #1')!({ result: makeResult('PR 1'), transcript: [{ role: 'user', content: 'hi', timestamp: 0 }] })
    await p1
    expect(manager.runningCount()).toBe(1)
    expect(manager.get('github:o/r#1')?.runState).toBe('completed')

    resolvers.get('PR #2')!({ result: makeResult('PR 2'), transcript: [{ role: 'user', content: 'hi', timestamp: 0 }] })
    await p2
    expect(manager.runningCount()).toBe(0)
    expect((await cache.diffs.get('github:o/r#1'))?.analyzedBy.llm?.overallSummary).toBe('PR 1')
    expect((await cache.diffs.get('github:o/r#2'))?.analyzedBy.llm?.overallSummary).toBe('PR 2')
  })

  it('persists a paused checkpoint on pause and clears it once resumed to completion', async () => {
    const cache = createCacheRepositories(createStorage())
    const manager = createAnalysisRunManager()
    const diff = makeDiff('1')
    await cache.diffs.putDiff('github:o/r#1', diff, 'sha-1')

    const analyzeMock = vi.fn()
    analyzeMock.mockImplementationOnce((_diff: DiffsPayload, options: Parameters<LlmRunner['analyze']>[1]) => {
      options.onProgress?.({ step: 2, kind: 'reading', paths: ['src/a.ts'] })
      options.onTranscript?.([{ role: 'user', content: 'analyze', timestamp: 0 }])
      options.onCheckpoint?.({ step: 2, ledger: { turn: 2, charsRead: 50, readPaths: ['src/a.ts'], submitAttempts: 0, steered: false, nudged: false } })
      return new Promise((_, reject) => {
        options.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
      })
    })
    analyzeMock.mockImplementationOnce(async (_diff: DiffsPayload, options: Parameters<LlmRunner['analyze']>[1]) => {
      expect(options.resume?.checkpoint.step).toBe(2)
      expect(options.resume?.checkpoint.ledger?.readPaths).toEqual(['src/a.ts'])
      return { result: makeResult('Resumed'), transcript: [{ role: 'user', content: 'analyze', timestamp: 0 }] }
    })

    const runner: LlmRunner = {
      isSetup: () => true,
      describeChoice: () => ({ runnerKind: 'browser', modelStamp: 'anthropic/claude-sonnet-4-5' }),
      analyze: analyzeMock,
      chat: async () => [],
    }

    const first = manager.start({ diffKey: 'github:o/r#1', diff, cache, runner })
    await manager.pause('github:o/r#1')
    await first

    expect(manager.get('github:o/r#1')?.runState).toBe('paused')
    const saved = await cache.analysisCheckpoints.get('github:o/r#1')
    expect(saved?.status).toBe('paused')
    expect(saved?.step).toBe(2)
    expect(saved?.ledger?.readPaths).toEqual(['src/a.ts'])

    await manager.start({ diffKey: 'github:o/r#1', diff, cache, runner, resume: { checkpoint: saved! } })
    expect(manager.get('github:o/r#1')?.runState).toBe('completed')
    expect(await cache.analysisCheckpoints.get('github:o/r#1')).toBeUndefined()
  })

  it('notifies newly attached listeners when a background run completes after detach', async () => {
    const cache = createCacheRepositories(createStorage())
    const manager = createAnalysisRunManager()
    const diff = makeDiff('9')
    await cache.diffs.putDiff('github:o/r#9', diff, 'sha-9')

    let finish!: (value: { result: GroupedResult, transcript: AgentMessage[] }) => void
    const runner: LlmRunner = {
      isSetup: () => true,
      analyze: () => new Promise(resolve => finish = resolve),
      chat: async () => [],
    }

    const onFirstComplete = vi.fn()
    const runPromise = manager.start({ diffKey: 'github:o/r#9', diff, cache, runner, callbacks: { onComplete: onFirstComplete } })
    // Simulate first view detaching and second view reattaching before completion.
    const onSecondComplete = vi.fn()
    const detachSecond = manager.attach('github:o/r#9', { onComplete: onSecondComplete })

    finish({ result: makeResult('Done in background'), transcript: [] })
    await runPromise
    detachSecond()

    expect(onFirstComplete).toHaveBeenCalledTimes(1)
    expect(onSecondComplete).toHaveBeenCalledTimes(1)
  })
})
