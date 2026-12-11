import type { AgentMessage } from '@earendil-works/pi-agent-core'
import type { AnalysisCheckpoint } from '@pulls.review/core/cache'
import type { DiffsPayload, GroupedResult } from '@pulls.review/core/types'
import type { Meta, StoryObj } from '@storybook/vue3-vite'
import { fauxAssistantMessage, fauxText, fauxToolCall } from '@earendil-works/pi-ai'
import { createMockDiffsStore } from '../../stores/mock-diffs-store'
import AnalysisWorkspace from './AnalysisWorkspace.vue'

const meta: Meta<typeof AnalysisWorkspace> = {
  title: 'Diff/AnalysisWorkspace',
  component: AnalysisWorkspace,
}
export default meta

type Story = StoryObj<typeof AnalysisWorkspace>

const sampleDiff: DiffsPayload = {
  ref: { kind: 'github-pr', owner: 'antfu', repo: 'pulls.review', number: '42' },
  title: 'feat: resumable AI analysis workspace',
  head: { ref: 'feat/resume', sha: 'head-2' },
  base: { ref: 'main', sha: 'base-1' },
  files: [
    { path: 'packages/core/src/cache/analysis-checkpoints.ts', status: 'added', additions: 42, deletions: 0, sha: 'sha-1', isBinary: false, hunks: [] },
    { path: 'packages/core/src/analyze/adapters/llm/resume.ts', status: 'added', additions: 120, deletions: 0, sha: 'sha-2', isBinary: false, hunks: [] },
    { path: 'packages/app/src/components/diff/AnalysisWorkspace.vue', status: 'added', additions: 210, deletions: 0, sha: 'sha-3', isBinary: false, hunks: [] },
  ],
}

const readCall = fauxToolCall('read_diffs', { paths: ['packages/core/src/cache/analysis-checkpoints.ts'] })
const bashCall = {
  type: 'toolCall' as const,
  id: 'tc-bash',
  name: 'bash',
  arguments: {
    title: 'Inspect git diff stats',
    kind: 'execute',
    inputPreview: 'git diff --stat main...HEAD',
    status: 'completed',
    outputPreview: '3 files changed, 372 insertions(+)',
  },
}
const submitCall = fauxToolCall('submit_grouping', { groups: [] })

const transcript: AgentMessage[] = [
  { role: 'system', content: 'You group pull request diffs.', timestamp: 0 },
  { role: 'user', content: 'Manifest…', timestamp: 0 },
  fauxAssistantMessage([
    { type: 'thinking', thinking: 'Reviewing checkpoint storage and resume sanitization first to see if they belong in one core group.' },
    readCall,
    bashCall,
  ], { stopReason: 'toolUse' }),
  { role: 'toolResult', toolCallId: readCall.id, toolName: 'read_diffs', content: [{ type: 'text', text: '### packages/core/src/cache/analysis-checkpoints.ts\n+export function createAnalysisCheckpoints() {}' }], isError: false, timestamp: 100 },
  { role: 'toolResult', toolCallId: bashCall.id, toolName: 'bash', content: [{ type: 'text', text: '3 files changed, 372 insertions(+)' }], isError: false, timestamp: 200 },
  fauxAssistantMessage([submitCall], { stopReason: 'toolUse' }),
  { role: 'toolResult', toolCallId: submitCall.id, toolName: 'submit_grouping', content: [{ type: 'text', text: 'Missing paths: packages/app/src/components/diff/AnalysisWorkspace.vue\nFix these and call submit_grouping again.' }], isError: true, timestamp: 300 },
]

const sampleCheckpoint: AnalysisCheckpoint = {
  version: 1,
  diffKey: 'github:antfu/pulls.review#42',
  headSha: 'head-1',
  fileShas: {
    'packages/core/src/cache/analysis-checkpoints.ts': 'sha-1',
    'packages/core/src/analyze/adapters/llm/resume.ts': 'sha-2',
    'packages/app/src/components/diff/AnalysisWorkspace.vue': 'sha-3',
  },
  mode: 'full',
  locale: 'en',
  runnerKind: 'acp',
  modelStamp: 'claude-code/sonnet',
  status: 'paused',
  phase: 'exploring',
  step: 3,
  startedAt: Date.now() - 28_000,
  updatedAt: Date.now() - 2_000,
  elapsedMs: 26_000,
  messages: transcript,
  ledger: {
    turn: 3,
    charsRead: 42_000,
    readPaths: ['packages/core/src/cache/analysis-checkpoints.ts'],
    submitAttempts: 1,
    steered: false,
    nudged: false,
  },
}

const completedResult: GroupedResult = {
  source: 'llm',
  overallSummary: 'Introduces a full-page AI analysis workspace and resumable checkpoint persistence across browser, CLI, and ACP runners.',
  groups: [
    { key: 'checkpointing', label: 'Checkpoint & Resume Core', category: 'core', filePaths: ['packages/core/src/cache/analysis-checkpoints.ts', 'packages/core/src/analyze/adapters/llm/resume.ts'] },
    { key: 'workspace-ui', label: 'Analysis Workspace UI', category: 'ui', filePaths: ['packages/app/src/components/diff/AnalysisWorkspace.vue'] },
  ],
  schemaVersion: 1,
  generatedAt: new Date().toISOString(),
  model: 'claude-code/sonnet',
}

export const Running: Story = {
  args: {
    store: createMockDiffsStore({
      diff: sampleDiff,
      isAnalyzing: true,
      llmPhase: 'exploring',
      llmStep: 3,
      llmElapsedMs: 24_500,
      llmModelStamp: 'claude-code/sonnet',
      llmProgress: { step: 3, message: 'Reading 1 file: packages/core/src/analyze/adapters/llm/resume.ts' },
      llmPlan: [
        { content: 'Scan manifest and changed files', status: 'completed' },
        { content: 'Inspect checkpoint store and resume logic', status: 'in_progress' },
        { content: 'Produce final grouped summary', status: 'pending' },
      ],
      llmUsage: { input: 14_200, output: 1_180, cacheRead: 8_400, cacheWrite: 0, totalTokens: 23_780, costTotal: 0.0312 },
      llmTranscript: [...transcript, fauxAssistantMessage([fauxText('Re-checking the UI workspace component before submitting.')], { stopReason: 'pending' })],
    }),
  },
}

export const PausedResumable: Story = {
  args: {
    store: createMockDiffsStore({
      diff: sampleDiff,
      llmRunState: 'paused',
      llmPhase: 'exploring',
      llmStep: 3,
      llmElapsedMs: 26_000,
      llmModelStamp: 'claude-code/sonnet',
      llmCheckpoint: sampleCheckpoint,
      llmTranscript: transcript,
    }),
  },
}

export const PausedWithDrift: Story = {
  args: {
    store: createMockDiffsStore({
      diff: sampleDiff,
      llmRunState: 'paused',
      llmPhase: 'exploring',
      llmStep: 3,
      llmElapsedMs: 26_000,
      llmModelStamp: 'claude-code/sonnet',
      llmCheckpoint: sampleCheckpoint,
      llmResumeDrift: {
        headChanged: true,
        added: [],
        modified: ['packages/core/src/analyze/adapters/llm/resume.ts'],
        removed: [],
        ratio: 0.33,
        localeChanged: false,
        hasDrift: true,
        severe: false,
      },
      llmTranscript: transcript,
    }),
  },
}

export const FailedResumable: Story = {
  args: {
    store: createMockDiffsStore({
      diff: sampleDiff,
      llmRunState: 'failed',
      llmError: new Error('429 Too Many Requests: rate limit exceeded'),
      llmCheckpoint: { ...sampleCheckpoint, status: 'failed' },
      llmTranscript: transcript,
    }),
  },
}

export const Completed: Story = {
  args: {
    store: createMockDiffsStore({
      diff: sampleDiff,
      grouped: completedResult,
      llmRunState: 'completed',
      llmElapsedMs: 31_400,
      llmStep: 4,
      llmModelStamp: 'claude-code/sonnet',
      llmUsage: { input: 18_400, output: 2_050, cacheRead: 11_000, cacheWrite: 0, totalTokens: 31_450, costTotal: 0.045 },
      llmTranscript: transcript,
    }),
  },
}
