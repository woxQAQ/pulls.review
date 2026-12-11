import type { AgentMessage } from '@earendil-works/pi-agent-core'
import type { AgentRunOptions, TurnOutcome } from './run'
import { randomUUID } from 'node:crypto'
import { buildAgentDeltaSystemPrompt, buildAnalysisPrompt, buildDeltaPrompt, checkAnswer, checkDeltaAnswer, toGroupedResult } from '@pulls.review/core/llm'
import { AGENT_SESSION_LOST } from '@pulls.review/core/local-rpc'
import { AgentRunError, parseJsonAnswer, runTurn, systemPromptFor, writePatch } from './run'

/** The accepted grouping, or what to tell the agent to fix (`@pulls.review/core/llm` owns the check). */
export { checkAnswer }

function resolveFirstPrompt(defaultPrompt: string, patchPath: string, cliName: string, resume: AgentRunOptions['resume']): { prompt: string, nativeSessionId?: string } {
  if (resume?.agent?.agent === cliName && resume.agent.id) {
    const prompt = resume.prompt
      ? `${resume.prompt}\n\nThe current patch file is at ${patchPath}.`
      : `Continue your analysis from where you stopped. The current patch file is at ${patchPath}.`
    return { prompt, nativeSessionId: resume.agent.id }
  }
  if (resume?.fallbackPrompt)
    return { prompt: `${resume.fallbackPrompt}\n\nCurrent patch file: ${patchPath}` }
  return { prompt: defaultPrompt }
}

async function runFirstTurn(
  options: AgentRunOptions,
  system: string,
  firstPrompt: string,
  nativeSessionId: string | undefined,
  patchPath: string,
  transcript: AgentMessage[],
): Promise<TurnOutcome> {
  const { cli, cwd, model, patchDir, emit, signal, resume } = options
  const turn = { emit, signal, cwd, model, step: 1 }
  if (!nativeSessionId)
    return runTurn(cli, { cwd, system, prompt: firstPrompt, model, sessionDir: patchDir }, transcript, turn)
  try {
    return await runTurn(cli, { cwd, system, prompt: firstPrompt, model, resume: nativeSessionId, sessionDir: patchDir }, transcript, turn)
  }
  catch (err) {
    if (!(err instanceof AgentRunError && err.code === AGENT_SESSION_LOST && resume?.fallbackPrompt))
      throw err
    const fallback = `${resume.fallbackPrompt}\n\nCurrent patch file: ${patchPath}`
    transcript.push({ role: 'user', content: fallback, timestamp: Date.now() })
    return runTurn(cli, { cwd, system, prompt: fallback, model, sessionDir: patchDir }, transcript, turn)
  }
}

/**
 * Analyzes a diff through an agent CLI the way `runAgent` does through a model: the same
 * prompt, the patch on disk instead of `read_diffs`, a JSON answer instead of
 * `submit_grouping`, and one retry when the grouping misses or invents paths. With
 * `base` set it runs an incremental re-analysis (`plans/13`): a delta prompt and a
 * delta answer merged back into the full grouping in code. With `resume` set it
 * attempts Tier 1 native CLI session resume and falls back to Tier 2 summary-seeded
 * analysis when the session is gone (`plans/14`).
 */
export async function runAgentAnalysis(options: AgentRunOptions): Promise<void> {
  const { cli, model, diff, locale, cwd, patchDir, emit, signal, base, resume } = options
  const { patchPath, cleanup } = await writePatch(patchDir, randomUUID(), diff)
  try {
    const repository = diff.ref.kind === 'local'
    const system = base
      ? buildAgentDeltaSystemPrompt({ patchPath, repository })
      : systemPromptFor(diff, patchPath)
    const defaultPrompt = base ? buildDeltaPrompt(diff, base, locale) : buildAnalysisPrompt(diff, locale)
    const check = (answer: unknown) => base ? checkDeltaAnswer(diff, base, answer) : checkAnswer(diff, answer)
    const { prompt: firstPrompt, nativeSessionId } = resolveFirstPrompt(defaultPrompt, patchPath, cli.name, resume)

    const transcript: AgentMessage[] = [
      { role: 'system', content: system, timestamp: Date.now() },
      { role: 'user', content: firstPrompt, timestamp: Date.now() },
    ]
    emit({ kind: 'messages', messages: [...transcript] })

    let outcome = await runFirstTurn(options, system, firstPrompt, nativeSessionId, patchPath, transcript)
    let answer = check(outcome.final?.structured ?? parseJsonAnswer(outcome.final?.text))
    if ('fix' in answer) {
      if (!outcome.session)
        throw new AgentRunError(answer.fix)
      transcript.push({ role: 'user', content: answer.fix, timestamp: Date.now() })
      const retry = await runTurn(cli, { cwd, system, prompt: answer.fix, model, resume: outcome.session.id, sessionDir: patchDir }, transcript, { emit, signal, cwd, model, step: 2 })
      outcome = { session: retry.session ?? outcome.session, final: retry.final }
      answer = check(outcome.final?.structured ?? parseJsonAnswer(outcome.final?.text))
      if ('fix' in answer)
        throw new AgentRunError(answer.fix)
    }
    emit({ kind: 'progress', progress: { step: 2, kind: 'organizing' } })
    const stamp = `${cli.name}/${outcome.session?.model ?? model ?? 'default'}`
    emit({ kind: 'result', result: toGroupedResult(diff, answer.analysis, stamp, locale) })
    emit({ kind: 'end', stopReason: 'done', agent: outcome.session })
  }
  finally {
    await cleanup()
  }
}
