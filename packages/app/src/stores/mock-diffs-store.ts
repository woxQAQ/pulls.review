import type { AgentMessage } from '@earendil-works/pi-agent-core'
import type { AnalysisCheckpoint, AnalysisPhase, AnalysisPlanEntry, AnalysisUsage } from '@pulls.review/core/cache'
import type { CheckpointDrift } from '@pulls.review/core/llm'
import type { CommentThread, DiffsPayload, DirtySet, GroupedResult, GroupSource, PendingReview, ReviewDraftTarget, ReviewSummary, ReviewVerdict } from '@pulls.review/core/types'
import type { ResolvedSlice } from '../components/diff/group-utils'
import type { AnalysisRunState, DiffsStore, DiffsStoreReviews, DiffsStoreShared, LlmProgress, SharedAnalysisCandidate } from './types'
import { computed, reactive, ref, shallowRef } from 'vue'
import { EMPTY_DIRTY, resolveGroups } from '../components/diff/group-utils'

export interface MockReviewsInput {
  threads?: CommentThread[]
  summaries?: ReviewSummary[]
  pendingReview?: PendingReview
  canWrite?: boolean
  viewerLogin?: string
  showThreads?: boolean
  writeBlockedReason?: string
}

let nextMockCommentId = 1_000_000

/**
 * In-memory `DiffsStoreReviews` mirroring `createReviewsStore`: mutations edit
 * local arrays so Storybook stories stay interactive without any network.
 */
export function createMockReviewsStore(input: MockReviewsInput = {}): DiffsStoreReviews {
  const threads = ref(input.threads ?? [])
  const summaries = ref(input.summaries ?? [])
  const pendingReview = ref(input.pendingReview)
  const viewerLogin = input.viewerLogin ?? 'octocat'
  // A local ref, like the mock's `layout` - stories never touch the persisted singleton.
  const showThreads = ref(input.showThreads ?? true)

  const pendingCommentCount = computed(() =>
    threads.value.reduce((count, thread) => count + thread.comments.filter(comment => comment.pending).length, 0))

  function mockComment(body: string, pending: boolean) {
    return {
      id: nextMockCommentId++,
      author: { login: viewerLogin },
      body,
      createdAt: new Date().toISOString(),
      pending,
    }
  }

  return reactive({
    threads,
    summaries,
    pendingReview,
    pendingCommentCount,
    isLoading: false,
    viewerLogin,
    canWrite: input.canWrite ?? true,
    writeBlockedReason: input.writeBlockedReason,
    showThreads,
    setShowThreads: (value: boolean) => { showThreads.value = value },
    load: async () => {},
    addComment: async (target: ReviewDraftTarget, body: string, mode: 'single' | 'review') => {
      if (mode === 'review' && !pendingReview.value)
        pendingReview.value = { id: 1, nodeId: 'PRR_mock', body: '' }
      threads.value = [...threads.value, {
        rootId: nextMockCommentId,
        path: target.path,
        side: target.side,
        line: target.line,
        startLine: target.startLine,
        startSide: target.startSide,
        outdated: false,
        pending: mode === 'review',
        comments: [mockComment(body, mode === 'review')],
      }]
    },
    reply: async (rootCommentId: number, body: string) => {
      threads.value = threads.value.map(thread => thread.rootId === rootCommentId
        ? { ...thread, comments: [...thread.comments, mockComment(body, false)] }
        : thread)
    },
    editComment: async (commentId: number, body: string) => {
      threads.value = threads.value.map(thread => ({
        ...thread,
        comments: thread.comments.map(comment => comment.id === commentId ? { ...comment, body } : comment),
      }))
    },
    deleteComment: async (commentId: number) => {
      threads.value = threads.value
        .map(thread => ({ ...thread, comments: thread.comments.filter(comment => comment.id !== commentId) }))
        .filter(thread => thread.comments.length > 0)
    },
    resolveThread: async (threadId: string) => {
      threads.value = threads.value.map(thread => thread.threadId === threadId ? { ...thread, resolved: true } : thread)
    },
    submitReview: async (_verdict: ReviewVerdict, _body: string) => {
      threads.value = threads.value.map(thread => ({
        ...thread,
        pending: false,
        comments: thread.comments.map(comment => ({ ...comment, pending: false })),
      }))
      pendingReview.value = undefined
    },
    discardPendingReview: async () => {
      threads.value = threads.value.filter(thread => !thread.pending)
      pendingReview.value = undefined
    },
  }) as DiffsStoreReviews
}

export interface MockSharedInput {
  candidates?: SharedAnalysisCandidate[]
  notice?: string
  canShare?: boolean
  isSharing?: boolean
  error?: Error
  ownComment?: { id: number, url: string }
  viewerLogin?: string
}

/** In-memory `DiffsStoreShared`: `load`/`share` only flip local state. */
export function createMockSharedStore(input: MockSharedInput, applyResult: (result: GroupedResult) => void): DiffsStoreShared {
  const candidates = ref(input.candidates ?? [])
  const notice = ref(input.notice)
  const ownComment = ref(input.ownComment)
  return reactive({
    candidates,
    notice,
    viewerLogin: input.viewerLogin ?? 'octocat',
    canShare: input.canShare ?? true,
    isSharing: input.isSharing ?? false,
    error: input.error,
    ownComment,
    dismiss: () => {
      candidates.value = []
      notice.value = undefined
    },
    load: async (login: string) => {
      const candidate = candidates.value.find(entry => entry.login === login)
      if (candidate)
        applyResult({ ...candidate.result, sharedBy: login })
      candidates.value = []
      notice.value = undefined
    },
    share: async () => {
      ownComment.value = { id: 1, url: 'https://github.com/owner/repo/pull/1#issuecomment-1' }
    },
  }) as DiffsStoreShared
}

function inferMockRunState(input: {
  llmRunState?: AnalysisRunState
  isAnalyzing?: boolean
  llmError?: Error
  llmCheckpoint?: AnalysisCheckpoint
  grouped?: GroupedResult
}): AnalysisRunState {
  if (input.llmRunState)
    return input.llmRunState
  if (input.isAnalyzing)
    return 'running'
  if (input.llmError)
    return 'failed'
  if (input.llmCheckpoint)
    return 'paused'
  return input.grouped?.source === 'llm' ? 'completed' : 'idle'
}

/**
 * In-memory `DiffsStore` for Storybook stories and tests: same interface as
 * `createDiffsStore`, but never touches cache/network/providers/adapters. `load`/
 * `refresh` are no-ops since the data is already seeded; `reanalyze` just exposes the
 * seeded grouping as `aiResult` rather than calling the real `llm` adapter.
 */
export function createMockDiffsStore(input: {
  diff?: DiffsPayload
  grouped?: GroupedResult
  reviewed?: Iterable<string>
  /** Hunk fingerprints marked as reviewed, for stories of split files (plans/13). */
  reviewedHunks?: Iterable<string>
  /** Paths flagged as reviewed-then-changed (see `DiffsStore.changedSinceReviewed`). */
  changedSinceReviewed?: Iterable<string>
  isLoading?: boolean
  error?: Error
  isStale?: boolean
  /** Renders the "analyzed before the latest commits" state (`DiffsStore.analysisStale`). */
  analysisStale?: boolean
  isSetup?: boolean
  llm?: boolean
  isAnalyzing?: boolean
  llmRunState?: AnalysisRunState
  llmPhase?: AnalysisPhase
  llmMode?: 'full' | 'delta'
  llmResumed?: boolean
  llmStep?: number
  llmElapsedMs?: number
  llmPlan?: AnalysisPlanEntry[]
  llmUsage?: AnalysisUsage
  llmModelStamp?: string
  llmCheckpoint?: AnalysisCheckpoint
  llmResumeDrift?: CheckpointDrift
  llmProgress?: LlmProgress
  llmTranscript?: AgentMessage[]
  llmError?: Error
  chatMessages?: AgentMessage[]
  chatStreaming?: boolean
  chatError?: Error
  chatAvailable?: boolean
  layout?: 'split' | 'unified'
  /** Enables the reviews sub-store (absent = a source with no review lifecycle). */
  reviews?: MockReviewsInput
  /** Enables the shared-analysis sub-store (absent = a source with no PR comments). */
  shared?: MockSharedInput
  /** Enables "load full file": every file loads these contents (absent = a source that can't, like a paste). */
  fileContent?: { old?: string, new?: string }
  /** Defaults to a live source, as most stories render a GitHub PR. */
  canRefresh?: boolean
  auth?: 'github-token'
}): DiffsStore {
  const llmEnabled = input.llm ?? true
  const { fileContent } = input

  const diff = ref(input.diff)
  const grouped = ref(input.grouped)
  const isLoading = ref(input.isLoading ?? false)
  const error = ref(input.error)
  const isStale = ref(input.isStale ?? false)
  const reviewed = ref(new Set(input.reviewed ?? []))
  const reviewedHunks = ref(new Set(input.reviewedHunks ?? []))
  const changedSinceReviewed = ref(new Set(input.changedSinceReviewed ?? []))
  const analyzeMode = ref<GroupSource>(grouped.value?.source ?? (llmEnabled ? 'llm' : 'rule-based'))
  const isAnalyzing = ref(input.isAnalyzing ?? false)
  const llmRunState = ref<AnalysisRunState>(inferMockRunState(input))
  const llmPhase = ref<AnalysisPhase | undefined>(input.llmPhase ?? (input.isAnalyzing ? 'exploring' : undefined))
  const llmMode = ref<'full' | 'delta'>(input.llmMode ?? 'full')
  const llmResumed = ref(input.llmResumed ?? false)
  const llmStep = ref(input.llmStep ?? input.llmProgress?.step ?? 0)
  const llmElapsedMs = ref(input.llmElapsedMs ?? 0)
  const llmPlan = ref<AnalysisPlanEntry[]>(input.llmPlan ?? [])
  const llmUsage = ref<AnalysisUsage | undefined>(input.llmUsage)
  const llmModelStamp = ref<string | undefined>(input.llmModelStamp ?? grouped.value?.model)
  const llmCheckpoint = ref<AnalysisCheckpoint | undefined>(input.llmCheckpoint)
  const llmResumeDrift = ref<CheckpointDrift | undefined>(input.llmResumeDrift)
  const llmProgress = ref(input.llmProgress)
  const llmTranscript = shallowRef(input.llmTranscript ?? [])
  const llmError = ref(input.llmError)
  const canResume = computed(() => !isAnalyzing.value && llmCheckpoint.value !== undefined && (llmRunState.value === 'paused' || llmRunState.value === 'failed'))
  const hasTrace = computed(() => isAnalyzing.value || llmCheckpoint.value !== undefined || llmTranscript.value.length > 0 || llmError.value !== undefined)
  const hasAiResult = ref(grouped.value?.source === 'llm')
  const isSetup = computed(() => input.isSetup ?? true)
  const aiResult = computed(() => hasAiResult.value ? grouped.value : undefined)
  // A story can show the "analyzed before the latest commits" state without faking the cache.
  const analysisStale = input.analysisStale ?? false
  const groups = computed(() => diff.value && grouped.value ? resolveGroups(grouped.value, diff.value.files).groups : [])
  // A local ref, not the app's real `state/layout.ts` singleton - a story/test's layout
  // choice shouldn't leak into (or be affected by) the real app's persisted preference.
  const layout = ref(input.layout ?? 'unified')

  const chatMessages = shallowRef(input.chatMessages ?? [])
  const chat = reactive({
    available: input.chatAvailable ?? true,
    messages: chatMessages,
    isStreaming: input.chatStreaming ?? false,
    error: input.chatError,
    async send(text: string) {
      chatMessages.value = [...chatMessages.value, { role: 'user', content: text, timestamp: Date.now() }]
    },
    async retry() {},
    stop() {},
    async clear() {},
  })

  async function load() {}
  async function refresh() {}

  async function setReviewed(shas: string[], isReviewed: boolean) {
    const next = new Set(reviewed.value)
    for (const sha of shas)
      isReviewed ? next.add(sha) : next.delete(sha)
    reviewed.value = next
    const touched = new Set(shas)
    const remaining = new Set(changedSinceReviewed.value)
    for (const file of diff.value?.files ?? []) {
      if (touched.has(file.sha))
        remaining.delete(file.path)
    }
    changedSinceReviewed.value = remaining
  }

  async function setSlicesReviewed(slices: ResolvedSlice[], isReviewed: boolean) {
    const next = new Set(reviewedHunks.value)
    for (const slice of slices) {
      for (const hash of slice.hunkHashes ?? [])
        isReviewed ? next.add(hash) : next.delete(hash)
    }
    reviewedHunks.value = next
  }

  async function setAnalyzeMode(mode: GroupSource) {
    analyzeMode.value = mode
  }

  async function reanalyze() {
    llmError.value = undefined
    llmCheckpoint.value = undefined
    llmRunState.value = 'completed'
    hasAiResult.value = true
    analyzeMode.value = 'llm'
  }

  const update = reanalyze

  async function pause() {
    isAnalyzing.value = false
    llmRunState.value = 'paused'
    llmProgress.value = undefined
  }

  async function resume() {
    llmError.value = undefined
    llmRunState.value = 'completed'
    llmCheckpoint.value = undefined
    hasAiResult.value = true
    analyzeMode.value = 'llm'
  }

  async function discardCheckpoint() {
    llmCheckpoint.value = undefined
    llmError.value = undefined
    llmRunState.value = hasAiResult.value ? 'completed' : 'idle'
  }

  function abort() {
    isAnalyzing.value = false
    llmProgress.value = undefined
    llmRunState.value = hasAiResult.value ? 'completed' : 'idle'
  }

  const ui = reactive({
    layout,
    setLayout: (mode: 'split' | 'unified') => { layout.value = mode },
  })

  return reactive({
    diff,
    grouped,
    isLoading,
    error,
    isStale,
    reviewed,
    reviewedHunks,
    changedSinceReviewed,
    groups,
    dirty: EMPTY_DIRTY as DirtySet,
    aiResult,
    analysisStale,
    analyzeMode,
    setAnalyzeMode,
    ui,
    llm: llmEnabled
      ? reactive({
          isSetup,
          isAnalyzing,
          runState: llmRunState,
          phase: llmPhase,
          mode: llmMode,
          isResumed: llmResumed,
          step: llmStep,
          elapsedMs: llmElapsedMs,
          plan: llmPlan,
          usage: llmUsage,
          modelStamp: llmModelStamp,
          checkpoint: llmCheckpoint,
          canResume,
          resumeDrift: llmResumeDrift,
          hasTrace,
          progress: llmProgress,
          transcript: llmTranscript,
          error: llmError,
          reanalyze,
          update,
          pause,
          resume,
          discardCheckpoint,
          abort,
          chat,
        })
      : undefined,
    reviews: input.reviews ? createMockReviewsStore(input.reviews) : undefined,
    shared: input.shared
      ? createMockSharedStore(input.shared, (result) => {
          grouped.value = result
          hasAiResult.value = true
          analyzeMode.value = result.source
        })
      : undefined,
    fileContent: fileContent && { load: async () => fileContent },
    canRefresh: input.canRefresh ?? true,
    auth: input.auth,
    load,
    refresh,
    setReviewed,
    setSlicesReviewed,
  }) as DiffsStore
}
