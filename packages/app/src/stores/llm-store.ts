import type { AgentMessage } from '@earendil-works/pi-agent-core'
import type { AnalysisCheckpoint, AnalysisPhase, AnalysisPlanEntry, AnalysisUsage, CacheRepositories, LlmSession } from '@pulls.review/core/cache'
import type { CheckpointDrift } from '@pulls.review/core/llm'
import type { DiffsPayload, GroupedResult } from '@pulls.review/core/types'
import type { Ref } from 'vue'
import type { LlmRunner } from '../analyze/llm-runner'
import type { AnalysisRunManager } from './analysis-run-manager'
import type { AnalysisRunState, DiffsStoreLlm, LlmProgress } from './types'
import { computeCheckpointDrift, formatDriftNote } from '@pulls.review/core/llm'
import { computed, getCurrentScope, onScopeDispose, reactive, watch } from 'vue'
import { useLlmChat } from '../composables/useLlmChat'
import { settings } from '../state/settings'
import { createAnalysisRunManager } from './analysis-run-manager'

export interface LlmStoreOptions {
  cache: CacheRepositories
  /** Where the model runs (the browser, or the `pulls.review` server's local agent). */
  runner: LlmRunner
  /** App-scoped parallel run manager; falls back to an isolated one in unit tests. */
  runs?: AnalysisRunManager
  diff: Ref<DiffsPayload | undefined>
  /** The analysis transcript the chat continues from; `createDiffsStore` owns it because it is loaded from and reset with the PR cache entry. */
  session: Ref<LlmSession | undefined>
  /** Persisted incomplete checkpoint loaded from `cache.analysisCheckpoints`. */
  checkpoint: Ref<AnalysisCheckpoint | undefined>
  /** PR cache key of the loaded diff; unset until the diff loads. */
  getCacheKey: () => string | undefined
  /** The current AI result, when one exists - the base an incremental update folds into. */
  getAiResult: () => GroupedResult | undefined
  /** Publishes a fresh AI result as `analyzedBy.llm`. */
  setResult: (result: GroupedResult) => void
  /** Switches the view onto the `llm` grouping once a run has finished. */
  showLlmResult: () => Promise<void>
}

/**
 * The LLM sub-store behind `DiffsStore.llm` - analysis runs, hot reattach, checkpointing,
 * resume, and follow-up chat. Only ever loaded by `createDiffsStore` via `import()` behind
 * `import.meta.env.PR_LLM`, so a build with the flag off ships none of it.
 */
export function createLlmStore(opts: LlmStoreOptions): DiffsStoreLlm {
  const runs = opts.runs ?? createAnalysisRunManager()
  const isSetup = computed(() => opts.runner.isSetup())

  const activeRun = computed(() => {
    const key = opts.getCacheKey()
    return key ? runs.get(key) : undefined
  })

  async function setSession(session: LlmSession) {
    opts.session.value = session
    const key = opts.getCacheKey()
    if (key)
      await opts.cache.diffs.setLlmSession(key, session)
  }

  async function setResult(result: GroupedResult) {
    opts.setResult(result)
    const key = opts.getCacheKey()
    if (key)
      await opts.cache.diffs.setAnalyzedResult(key, 'llm', result, opts.diff.value?.head?.sha)
  }

  const callbacks = {
    async onComplete(result: GroupedResult, session: LlmSession) {
      opts.setResult(result)
      opts.session.value = session
      opts.checkpoint.value = undefined
      await opts.showLlmResult()
    },
  }

  const chat = useLlmChat({
    runner: opts.runner,
    diff: opts.diff,
    session: opts.session,
    onSessionChange: setSession,
    onGroupingUpdate: setResult,
  })

  // Reattach whenever the loaded diff key changes, and detach on unmount WITHOUT aborting
  // the background run (`plans/14-ai-analysis-redesign-and-resume.md`).
  let detach: (() => void) | undefined
  watch(() => opts.getCacheKey(), (key) => {
    detach?.()
    detach = key ? runs.attach(key, callbacks) : undefined
  }, { immediate: true })
  if (getCurrentScope()) {
    onScopeDispose(() => {
      detach?.()
      detach = undefined
      chat.stop()
    })
  }

  const checkpoint = computed<AnalysisCheckpoint | undefined>(() => {
    const run = activeRun.value
    if (run)
      return run.checkpoint
    return opts.checkpoint.value
  })

  const runState = computed<AnalysisRunState>(() => {
    const run = activeRun.value
    if (run)
      return run.runState
    const saved = opts.checkpoint.value
    if (saved)
      return saved.status === 'failed' ? 'failed' : 'paused'
    if (opts.getAiResult() || opts.session.value)
      return 'completed'
    return 'idle'
  })

  const isAnalyzing = computed(() => runState.value === 'running')

  const phase = computed<AnalysisPhase | undefined>(() => {
    if (activeRun.value)
      return activeRun.value.phase
    return opts.checkpoint.value?.phase
  })

  const mode = computed<'full' | 'delta'>(() => {
    if (activeRun.value)
      return activeRun.value.mode
    return opts.checkpoint.value?.mode ?? 'full'
  })

  const isResumed = computed(() => activeRun.value?.isResumed ?? false)

  const step = computed(() => {
    if (activeRun.value)
      return activeRun.value.step
    return opts.checkpoint.value?.step ?? 0
  })

  const elapsedMs = computed(() => {
    if (activeRun.value)
      return activeRun.value.elapsedMs
    return opts.checkpoint.value?.elapsedMs ?? 0
  })

  const plan = computed<AnalysisPlanEntry[]>(() => {
    if (activeRun.value)
      return activeRun.value.plan
    return opts.checkpoint.value?.plan ?? []
  })

  const usage = computed<AnalysisUsage | undefined>(() => {
    if (activeRun.value)
      return activeRun.value.usage
    return opts.checkpoint.value?.usage
  })

  const modelStamp = computed<string | undefined>(() => {
    if (activeRun.value?.modelStamp)
      return activeRun.value.modelStamp
    if (opts.checkpoint.value?.modelStamp)
      return opts.checkpoint.value.modelStamp
    return opts.getAiResult()?.model ?? opts.runner.describeChoice?.()?.modelStamp
  })

  const progress = computed<LlmProgress | undefined>(() => activeRun.value?.progress)

  const transcript = computed<AgentMessage[]>(() => {
    const run = activeRun.value
    if (run && (run.runState === 'running' || run.transcript.length > 0))
      return run.transcript
    if (opts.checkpoint.value?.messages.length)
      return opts.checkpoint.value.messages
    if (opts.session.value)
      return opts.session.value.messages.slice(0, opts.session.value.chatStartIndex)
    return []
  })

  const error = computed<Error | undefined>(() => {
    const run = activeRun.value
    if (run)
      return run.error
    const saved = opts.checkpoint.value
    if (saved?.status === 'failed' && saved.error)
      return new Error(saved.error.message)
    return undefined
  })

  const resumeDrift = computed<CheckpointDrift | undefined>(() => {
    const saved = checkpoint.value
    const currentDiff = opts.diff.value
    if (!saved || !currentDiff)
      return undefined
    return computeCheckpointDrift(saved, currentDiff, settings.value.locale)
  })

  const canResume = computed(() =>
    !isAnalyzing.value
    && checkpoint.value !== undefined
    && (runState.value === 'paused' || runState.value === 'failed'),
  )

  const hasTrace = computed(() =>
    isAnalyzing.value
    || checkpoint.value !== undefined
    || transcript.value.length > 0
    || error.value !== undefined,
  )

  function run(opts2?: { incremental?: { base: GroupedResult }, resume?: { checkpoint: AnalysisCheckpoint, driftNote?: string } }) {
    const currentDiff = opts.diff.value
    const key = opts.getCacheKey()
    if (!currentDiff || !key)
      return Promise.resolve()
    chat.stop()
    if (!opts2?.resume)
      opts.checkpoint.value = undefined
    return runs.start({
      diffKey: key,
      diff: currentDiff,
      cache: opts.cache,
      runner: opts.runner,
      incremental: opts2?.incremental,
      resume: opts2?.resume,
      callbacks,
    })
  }

  async function reanalyze() {
    await run()
  }

  /**
   * Incremental re-analysis (`plans/13`): folds what the saved result no longer covers
   * into it. Falls back to a full run when there is no `llm` result to build on.
   */
  async function update() {
    const base = opts.getAiResult()
    await run(base?.source === 'llm' ? { incremental: { base } } : undefined)
  }

  async function pause() {
    chat.stop()
    const key = opts.getCacheKey()
    if (!key)
      return
    await runs.pause(key)
    opts.checkpoint.value = runs.get(key)?.checkpoint
  }

  async function resume(options?: { acceptDrift?: boolean }) {
    const saved = checkpoint.value
    const currentDiff = opts.diff.value
    if (!saved || !currentDiff)
      return
    const drift = computeCheckpointDrift(saved, currentDiff, settings.value.locale)
    if (drift.hasDrift && !options?.acceptDrift)
      return
    const driftNote = drift.hasDrift ? formatDriftNote(drift) : undefined
    await run({
      incremental: saved.mode === 'delta' && saved.deltaBase ? { base: saved.deltaBase } : undefined,
      resume: { checkpoint: saved, driftNote },
    })
  }

  async function discardCheckpoint() {
    const key = opts.getCacheKey()
    opts.checkpoint.value = undefined
    if (key)
      await runs.discard(key, opts.cache)
  }

  function abort() {
    chat.stop()
    const key = opts.getCacheKey()
    if (key)
      runs.abort(key, { discard: true })
    opts.checkpoint.value = undefined
  }

  return reactive({
    isSetup,
    isAnalyzing,
    runState,
    phase,
    mode,
    isResumed,
    step,
    elapsedMs,
    plan,
    usage,
    modelStamp,
    checkpoint,
    canResume,
    resumeDrift,
    hasTrace,
    progress,
    transcript,
    error,
    reanalyze,
    update,
    pause,
    resume,
    discardCheckpoint,
    chat: reactive(chat),
    abort,
  }) as DiffsStoreLlm
}
