import type { AgentMessage } from '@earendil-works/pi-agent-core'
import type { AnalysisCheckpoint } from '../../../cache/schema'
import type { DiffsPayload } from '../../../types/diff'
import { fauxAssistantMessage, fauxText, fauxToolCall } from '@earendil-works/pi-ai'
import { describe, expect, it } from 'vitest'
import {
  buildFallbackResumePrompt,
  buildSessionContinuePrompt,
  computeCheckpointDrift,
  formatDriftNote,
  sanitizeMessagesForResume,
  sumTranscriptUsage,
} from './resume'

function makeDiff(files: { path: string, sha: string }[], headSha = 'head-1'): DiffsPayload {
  return {
    ref: { kind: 'github-pr', owner: 'o', repo: 'r', number: '1' },
    title: 'PR',
    head: { ref: 'feat', sha: headSha },
    base: { ref: 'main', sha: 'base-1' },
    files: files.map(file => ({
      path: file.path,
      status: 'modified',
      additions: 1,
      deletions: 0,
      sha: file.sha,
      isBinary: false,
      hunks: [],
    })),
  }
}

function makeCheckpoint(overrides: Partial<AnalysisCheckpoint> = {}): AnalysisCheckpoint {
  return {
    version: 1,
    diffKey: 'github:o/r#1',
    headSha: 'head-1',
    fileShas: { 'a.ts': 'sha-a', 'b.ts': 'sha-b', 'c.ts': 'sha-c' },
    mode: 'full',
    locale: 'en',
    runnerKind: 'browser',
    modelStamp: 'anthropic/claude-sonnet-4-5',
    status: 'paused',
    phase: 'exploring',
    step: 2,
    startedAt: 100,
    updatedAt: 200,
    elapsedMs: 100,
    messages: [],
    ...overrides,
  }
}

describe('computeCheckpointDrift', () => {
  it('reports no drift when head, file shas, and locale match', () => {
    const diff = makeDiff([
      { path: 'a.ts', sha: 'sha-a' },
      { path: 'b.ts', sha: 'sha-b' },
      { path: 'c.ts', sha: 'sha-c' },
    ])
    const drift = computeCheckpointDrift(makeCheckpoint(), diff, 'en')
    expect(drift.hasDrift).toBe(false)
    expect(drift.severe).toBe(false)
    expect(formatDriftNote(drift)).toBeUndefined()
  })

  it('classifies minor drift vs severe drift accurately', () => {
    const minorDiff = makeDiff([
      { path: 'a.ts', sha: 'sha-a-2' },
      { path: 'b.ts', sha: 'sha-b' },
      { path: 'c.ts', sha: 'sha-c' },
    ], 'head-2')
    const minor = computeCheckpointDrift(makeCheckpoint(), minorDiff, 'en')
    expect(minor.hasDrift).toBe(true)
    expect(minor.severe).toBe(false)
    expect(minor.modified).toEqual(['a.ts'])
    expect(formatDriftNote(minor)).toContain('Modified files')

    const majorDiff = makeDiff([
      { path: 'a.ts', sha: 'sha-a-2' },
      { path: 'b.ts', sha: 'sha-b-2' },
      { path: 'd.ts', sha: 'sha-d' },
    ], 'head-3')
    const major = computeCheckpointDrift(makeCheckpoint(), majorDiff, 'en')
    expect(major.severe).toBe(true)
    expect(major.added).toEqual(['d.ts'])
    expect(major.removed).toEqual(['c.ts'])

    const localeDrift = computeCheckpointDrift(makeCheckpoint(), minorDiff, 'zh-CN')
    expect(localeDrift.localeChanged).toBe(true)
    expect(localeDrift.severe).toBe(true)
  })
})

describe('sanitizeMessagesForResume', () => {
  it('drops a trailing pending or aborted text-only assistant turn and keeps the preceding user/toolResult', () => {
    const messages: AgentMessage[] = [
      { role: 'system', content: 'sys', timestamp: 0 },
      { role: 'user', content: 'analyze', timestamp: 1 },
      fauxAssistantMessage(fauxText('half written'), { stopReason: 'pending' }),
    ]
    const cleaned = sanitizeMessagesForResume(messages)
    expect(cleaned).toHaveLength(2)
    expect(cleaned.at(-1)?.role).toBe('user')
  })

  it('synthesizes interrupted tool results for unanswered tool calls', () => {
    const call1 = fauxToolCall('read_diffs', { paths: ['a.ts'] })
    const call2 = fauxToolCall('read_diffs', { paths: ['b.ts'] })
    const messages: AgentMessage[] = [
      { role: 'user', content: 'analyze', timestamp: 1 },
      fauxAssistantMessage([call1, call2], { stopReason: 'toolUse' }),
      { role: 'toolResult', toolCallId: call1.id, toolName: 'read_diffs', content: [{ type: 'text', text: 'ok' }], isError: false, timestamp: 2 },
    ]
    const cleaned = sanitizeMessagesForResume(messages)
    expect(cleaned).toHaveLength(4)
    expect(cleaned[3]).toMatchObject({ role: 'toolResult', toolCallId: call2.id, toolName: 'read_diffs', isError: true })
  })

  it('appends a continuation user turn when ending on a completed assistant message or pendingFix', () => {
    const messages: AgentMessage[] = [
      { role: 'user', content: 'analyze', timestamp: 1 },
      fauxAssistantMessage(fauxText('I have reviewed the files.'), { stopReason: 'stop' }),
    ]
    const cleaned = sanitizeMessagesForResume(messages)
    expect(cleaned.at(-1)).toMatchObject({ role: 'user' })

    const withFix = sanitizeMessagesForResume(messages, { pendingFix: 'Missing paths: c.ts', driftNote: 'Added files: d.ts' })
    expect(withFix.at(-1)).toMatchObject({
      role: 'user',
      content: expect.stringContaining('Missing paths: c.ts'),
    })
    expect((withFix.at(-1) as { content: string }).content).toContain('Added files: d.ts')
  })
})

describe('session and fallback resume prompts', () => {
  it('builds a concise continuation prompt for Tier 1 native session resume', () => {
    const prompt = buildSessionContinuePrompt({ pendingFix: 'Fix missing path a.ts', patchPath: '/tmp/p.patch' })
    expect(prompt).toContain('/tmp/p.patch')
    expect(prompt).toContain('Fix missing path a.ts')
  })

  it('distills prior files and thoughts into a Tier 2 fallback resume prompt', () => {
    const checkpoint = makeCheckpoint({
      ledger: { turn: 2, charsRead: 100, readPaths: ['a.ts'], submitAttempts: 0, steered: false, nudged: false },
      messages: [
        fauxAssistantMessage([
          { type: 'thinking', thinking: 'a.ts belongs with auth.' },
          fauxToolCall('Read', { file_path: 'b.ts' }),
        ], { stopReason: 'toolUse' }),
      ],
      pendingFix: 'Missing paths: c.ts',
    })
    const prompt = buildFallbackResumePrompt(checkpoint, { basePrompt: 'PR title: test', patchPath: '/tmp/p.patch' })
    expect(prompt).toContain('a.ts, b.ts')
    expect(prompt).toContain('a.ts belongs with auth.')
    expect(prompt).toContain('Missing paths: c.ts')
  })
})

describe('sumTranscriptUsage', () => {
  it('aggregates usage across assistant messages and returns undefined when zero', () => {
    expect(sumTranscriptUsage([fauxAssistantMessage(fauxText('hi'))])).toBeUndefined()
    const msg = fauxAssistantMessage(fauxText('hi'))
    msg.usage = { input: 100, output: 50, cacheRead: 20, cacheWrite: 10, totalTokens: 180, cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 } }
    expect(sumTranscriptUsage([msg, msg])).toEqual({
      input: 200,
      output: 100,
      cacheRead: 40,
      cacheWrite: 20,
      totalTokens: 360,
      costTotal: 0.006,
    })
  })
})
