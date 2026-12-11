import type { AgentMessage } from '@earendil-works/pi-agent-core'
import type {
  AnalysisCheckpoint,
  AnalysisLedgerSnapshot,
  AnalysisPhase,
  AnalysisPlanEntry,
  AnalysisUsage,
  CacheRepositories,
  LlmSession,
} from '@pulls.review/core/cache'
import type { AgentSessionRef, DiffsPayload, GroupedResult } from '@pulls.review/core/types'
import type { LlmRunner } from '../analyze/llm-runner'
import type { AnalysisRunState, LlmProgress } from './types'
import { shallowReactive } from 'vue'
import { describeProgress, localizeError } from '../i18n/core-messages'
import { settings } from '../state/settings'

export interface ManagedRunCallbacks {
  onComplete?: (result: GroupedResult, session: LlmSession) => void | Promise<void>
}

export interface ManagedAnalysisRun {
  readonly diffKey: string
  runState: AnalysisRunState
  phase: AnalysisPhase | undefined
  mode: 'full' | 'delta'
  isResumed: boolean
  step: number
  progress: LlmProgress | undefined
  transcript: AgentMessage[]
  plan: AnalysisPlanEntry[]
  usage: AnalysisUsage | undefined
  modelStamp: string | undefined
  runnerKind: 'browser' | 'cli' | 'acp'
  startedAt: number
  elapsedMs: number
  error: Error | undefined
  checkpoint: AnalysisCheckpoint | undefined
  result: GroupedResult | undefined
  session: LlmSession | undefined
}

export interface StartManagedRunInput {
  diffKey: string
  diff: DiffsPayload
  cache: CacheRepositories
  runner: LlmRunner
  incremental?: { base: GroupedResult }
  resume?: { checkpoint: AnalysisCheckpoint, driftNote?: string }
  callbacks?: ManagedRunCallbacks
}

interface InternalRunHandle {
  state: ManagedAnalysisRun
  controller?: AbortController
  promise?: Promise<void>
  tickTimer?: ReturnType<typeof setInterval>
  saveTimer?: ReturnType<typeof setTimeout>
  pausing: boolean
  discarding: boolean
  cache: CacheRepositories
  diff: DiffsPayload
  locale: string
  deltaBase?: GroupedResult
  agent?: AgentSessionRef
  ledger?: AnalysisLedgerSnapshot
  pendingFix?: string
  baseElapsedMs: number
  segmentStart: number
  listeners: Set<ManagedRunCallbacks>
}

export interface AnalysisRunManager {
  /** Reactive map of active and recently finished/paused runs, keyed by `cacheKey`. */
  readonly runs: Map<string, ManagedAnalysisRun>
  /** Number of currently running background analyses across all diffs. */
  runningCount: () => number
  /** Whether a given diff key currently has a running analysis. */
  isRunning: (diffKey: string) => boolean
  /** Returns the reactive run state for `diffKey`, if any. */
  get: (diffKey: string) => ManagedAnalysisRun | undefined
  /** Subscribes a mounted store to completion updates; returns an unsubscribe handle. */
  attach: (diffKey: string, callbacks: ManagedRunCallbacks) => () => void
  /** Starts a fresh, incremental, or resumed analysis for `diffKey` (parallel across different keys). */
  start: (input: StartManagedRunInput) => Promise<void>
  /** Pauses a running analysis and persists its checkpoint immediately. */
  pause: (diffKey: string) => Promise<void>
  /** Aborts a running analysis cleanly (leaves `error` unset). */
  abort: (diffKey: string, options?: { discard?: boolean }) => void
  /** Clears an in-memory paused/failed run and deletes its persisted checkpoint. */
  discard: (diffKey: string, cache: CacheRepositories) => Promise<void>
}

const CHECKPOINT_DEBOUNCE_MS = 400

function progressPhase(kind: 'thinking' | 'reading' | 'organizing'): AnalysisPhase {
  if (kind === 'organizing')
    return 'organizing'
  return 'exploring'
}

/**
 * App-scoped manager for parallel AI analysis runs (`plans/14-ai-analysis-redesign-and-resume.md`).
 * Decouples run lifetime from component scopes so navigating between PRs, commits or projects
 * detaches the view without aborting the run, and re-entering reattaches live.
 */
export function createAnalysisRunManager(): AnalysisRunManager {
  const runs = shallowReactive(new Map<string, ManagedAnalysisRun>())
  const handles = new Map<string, InternalRunHandle>()

  const keysByHandle = new WeakMap<InternalRunHandle, string>()
  function keyOf(handle: InternalRunHandle): string {
    return keysByHandle.get(handle) ?? handle.state.diffKey
  }

  function fileShasOf(diff: DiffsPayload): Record<string, string> {
    const shas: Record<string, string> = {}
    for (const file of diff.files)
      shas[file.path] = file.sha
    return shas
  }

  function makeCheckpoint(handle: InternalRunHandle, status: AnalysisCheckpoint['status'], error?: Error): AnalysisCheckpoint {
    const { state } = handle
    return {
      version: 1,
      diffKey: keyOf(handle),
      headSha: handle.diff.head?.sha ?? '',
      fileShas: fileShasOf(handle.diff),
      mode: state.mode,
      deltaBase: handle.deltaBase,
      locale: handle.locale,
      runnerKind: state.runnerKind,
      modelStamp: state.modelStamp ?? 'unknown',
      status,
      phase: state.phase ?? 'exploring',
      step: state.step,
      startedAt: state.startedAt,
      updatedAt: Date.now(),
      elapsedMs: state.elapsedMs,
      messages: [...state.transcript],
      ledger: handle.ledger,
      agent: handle.agent,
      plan: state.plan.length ? [...state.plan] : undefined,
      usage: state.usage,
      pendingFix: handle.pendingFix,
      error: error ? { message: error.message, retryable: true } : undefined,
    }
  }

  function clearTimers(handle: InternalRunHandle) {
    if (handle.tickTimer) {
      clearInterval(handle.tickTimer)
      handle.tickTimer = undefined
    }
    if (handle.saveTimer) {
      clearTimeout(handle.saveTimer)
      handle.saveTimer = undefined
    }
  }

  function refreshElapsed(handle: InternalRunHandle) {
    if (handle.state.runState === 'running')
      handle.state.elapsedMs = handle.baseElapsedMs + Math.max(0, Date.now() - handle.segmentStart)
  }

  async function persistCheckpoint(handle: InternalRunHandle, status: AnalysisCheckpoint['status'], error?: Error) {
    if (handle.discarding)
      return
    if (handle.saveTimer) {
      clearTimeout(handle.saveTimer)
      handle.saveTimer = undefined
    }
    refreshElapsed(handle)
    const checkpoint = makeCheckpoint(handle, status, error)
    handle.state.checkpoint = checkpoint
    try {
      await handle.cache.analysisCheckpoints.set(keyOf(handle), checkpoint)
    }
    catch {
      // Non-fatal: storage failures must never crash an active analysis turn.
    }
  }

  function schedulePersist(handle: InternalRunHandle) {
    if (handle.discarding || handle.state.runState !== 'running')
      return
    if (handle.saveTimer)
      return
    handle.saveTimer = setTimeout(() => {
      handle.saveTimer = undefined
      if (handle.state.runState === 'running')
        void persistCheckpoint(handle, 'running')
    }, CHECKPOINT_DEBOUNCE_MS)
  }

  function attach(diffKey: string, callbacks: ManagedRunCallbacks): () => void {
    const handle = handles.get(diffKey)
    if (handle)
      handle.listeners.add(callbacks)
    return () => {
      handles.get(diffKey)?.listeners.delete(callbacks)
    }
  }

  async function start(input: StartManagedRunInput): Promise<void> {
    const { diffKey, diff, cache, runner, incremental, resume, callbacks } = input
    const existing = handles.get(diffKey)
    if (existing?.state.runState === 'running' && existing.promise) {
      if (callbacks)
        existing.listeners.add(callbacks)
      return existing.promise
    }

    const choice = runner.describeChoice?.()
    const checkpoint = resume?.checkpoint
    const mode: 'full' | 'delta' = incremental ? 'delta' : (checkpoint?.mode ?? 'full')
    const deltaBase = incremental?.base ?? checkpoint?.deltaBase
    const now = Date.now()
    const baseElapsedMs = checkpoint?.elapsedMs ?? 0

    const state = shallowReactive<ManagedAnalysisRun>({
      diffKey,
      runState: 'running',
      phase: 'connecting',
      mode,
      isResumed: !!checkpoint,
      step: checkpoint?.step ?? 0,
      progress: undefined,
      transcript: checkpoint ? [...checkpoint.messages] : [],
      plan: checkpoint?.plan ? [...checkpoint.plan] : [],
      usage: checkpoint?.usage,
      modelStamp: choice?.modelStamp ?? checkpoint?.modelStamp,
      runnerKind: choice?.runnerKind ?? checkpoint?.runnerKind ?? 'browser',
      startedAt: checkpoint?.startedAt ?? now,
      elapsedMs: baseElapsedMs,
      error: undefined,
      checkpoint,
      result: undefined,
      session: undefined,
    })

    const controller = new AbortController()
    const listeners = new Set<ManagedRunCallbacks>()
    if (callbacks)
      listeners.add(callbacks)

    const handle: InternalRunHandle = {
      state,
      controller,
      pausing: false,
      discarding: false,
      cache,
      diff,
      locale: settings.value.locale,
      deltaBase,
      agent: checkpoint?.agent,
      ledger: checkpoint?.ledger,
      pendingFix: checkpoint?.pendingFix,
      baseElapsedMs,
      segmentStart: now,
      listeners,
    }
    keysByHandle.set(handle, diffKey)
    handles.set(diffKey, handle)
    runs.set(diffKey, state)

    handle.tickTimer = setInterval(refreshElapsed, 1000, handle)

    const runPromise = (async () => {
      try {
        const { result, transcript: messages, agent } = await runner.analyze(diff, {
          onProgress: (next) => {
            state.step = Math.max(state.step, next.step)
            state.phase = progressPhase(next.kind)
            state.progress = { step: next.step, message: describeProgress(next) }
          },
          onTranscript: (next) => {
            state.transcript = next
            schedulePersist(handle)
          },
          onPlan: (entries) => {
            state.plan = entries
            schedulePersist(handle)
          },
          onUsage: (usage) => {
            state.usage = usage
          },
          onSession: (sessionAgent) => {
            handle.agent = sessionAgent
            if (sessionAgent.model && !state.modelStamp)
              state.modelStamp = `${sessionAgent.agent}/${sessionAgent.model}`
            void persistCheckpoint(handle, 'running')
          },
          onCheckpoint: (patch) => {
            if (patch.step !== undefined)
              state.step = Math.max(state.step, patch.step)
            if (patch.phase)
              state.phase = patch.phase
            if (patch.messages)
              state.transcript = patch.messages
            if (patch.plan)
              state.plan = patch.plan
            if (patch.usage)
              state.usage = patch.usage
            if (patch.agent)
              handle.agent = patch.agent
            if (patch.ledger)
              handle.ledger = patch.ledger
            if (patch.pendingFix !== undefined)
              handle.pendingFix = patch.pendingFix
            schedulePersist(handle)
          },
          signal: controller.signal,
          incremental: deltaBase ? { base: deltaBase } : undefined,
          resume,
        })

        if (controller.signal.aborted)
          return

        refreshElapsed(handle)
        clearTimers(handle)
        const session: LlmSession = { messages, chatStartIndex: messages.length, agent: agent ?? handle.agent }
        state.transcript = messages
        state.modelStamp = result.model ?? state.modelStamp
        state.result = result
        state.session = session
        state.checkpoint = undefined
        state.progress = undefined
        state.error = undefined
        state.runState = 'completed'

        await cache.diffs.setAnalyzedResult(diffKey, 'llm', result, diff.head?.sha)
        await cache.diffs.setLlmSession(diffKey, session)
        await cache.analysisCheckpoints.delete(diffKey)

        for (const listener of [...handle.listeners])
          await listener.onComplete?.(result, session)
      }
      catch (err) {
        refreshElapsed(handle)
        clearTimers(handle)
        state.progress = undefined
        if (controller.signal.aborted) {
          if (handle.discarding) {
            state.runState = 'idle'
            state.checkpoint = undefined
            await cache.analysisCheckpoints.delete(diffKey)
          }
          else if (handle.pausing || state.transcript.length > 0 || handle.agent) {
            state.runState = 'paused'
            await persistCheckpoint(handle, 'paused')
          }
          else {
            state.runState = 'idle'
          }
          return
        }
        const localized = localizeError(err)
        state.error = localized
        state.runState = 'failed'
        if (state.transcript.length > 0 || handle.agent || handle.pendingFix)
          await persistCheckpoint(handle, 'failed', localized)
      }
      finally {
        clearTimers(handle)
        if (handle.controller === controller) {
          handle.controller = undefined
          handle.promise = undefined
        }
      }
    })()

    handle.promise = runPromise
    return runPromise
  }

  async function pause(diffKey: string): Promise<void> {
    const handle = handles.get(diffKey)
    if (!handle || handle.state.runState !== 'running')
      return
    handle.pausing = true
    handle.controller?.abort()
    refreshElapsed(handle)
    clearTimers(handle)
    handle.state.progress = undefined
    handle.state.error = undefined
    handle.state.runState = 'paused'
    await persistCheckpoint(handle, 'paused')
  }

  function abort(diffKey: string, options?: { discard?: boolean }): void {
    const handle = handles.get(diffKey)
    if (!handle)
      return
    if (options?.discard)
      handle.discarding = true
    handle.controller?.abort()
    clearTimers(handle)
    handle.state.progress = undefined
    if (options?.discard) {
      handle.state.runState = 'idle'
      handle.state.checkpoint = undefined
      void handle.cache.analysisCheckpoints.delete(diffKey)
    }
  }

  async function discard(diffKey: string, cache: CacheRepositories): Promise<void> {
    const handle = handles.get(diffKey)
    if (handle) {
      handle.discarding = true
      handle.controller?.abort()
      clearTimers(handle)
      handles.delete(diffKey)
    }
    runs.delete(diffKey)
    await cache.analysisCheckpoints.delete(diffKey)
  }

  return {
    runs,
    runningCount: () => [...runs.values()].filter(run => run.runState === 'running').length,
    isRunning: diffKey => runs.get(diffKey)?.runState === 'running',
    get: diffKey => runs.get(diffKey),
    attach,
    start,
    pause,
    abort,
    discard,
  }
}
