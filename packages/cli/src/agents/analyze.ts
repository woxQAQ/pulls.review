import type { AgentMessage } from '@earendil-works/pi-agent-core'
import type { AgentRunOptions } from './run'
import { randomUUID } from 'node:crypto'
import { buildAgentDeltaSystemPrompt, buildAnalysisPrompt, buildDeltaPrompt, checkAnswer, checkDeltaAnswer, toGroupedResult } from '@pulls.review/core/llm'
import { AgentRunError, parseJsonAnswer, runTurn, systemPromptFor, writePatch } from './run'

/** The accepted grouping, or what to tell the agent to fix (`@pulls.review/core/llm` owns the check). */
export { checkAnswer }

/**
 * Analyzes a diff through an agent CLI the way `runAgent` does through a model: the same
 * prompt, the patch on disk instead of `read_diffs`, a JSON answer instead of
 * `submit_grouping`, and one retry when the grouping misses or invents paths. With
 * `base` set it runs an incremental re-analysis (`plans/13`): a delta prompt and a
 * delta answer merged back into the full grouping in code.
 */
export async function runAgentAnalysis({ cli, model, diff, locale, cwd, patchDir, emit, signal, base }: AgentRunOptions): Promise<void> {
  const { patchPath, cleanup } = await writePatch(patchDir, randomUUID(), diff)
  try {
    const repository = diff.ref.kind === 'local'
    const system = base
      ? buildAgentDeltaSystemPrompt({ patchPath, repository })
      : systemPromptFor(diff, patchPath)
    const prompt = base ? buildDeltaPrompt(diff, base, locale) : buildAnalysisPrompt(diff, locale)
    const check = (answer: unknown) => base ? checkDeltaAnswer(diff, base, answer) : checkAnswer(diff, answer)
    const transcript: AgentMessage[] = [
      { role: 'system', content: system, timestamp: Date.now() },
      { role: 'user', content: prompt, timestamp: Date.now() },
    ]
    emit({ kind: 'messages', messages: [...transcript] })
    const turn = { emit, signal, cwd, model }

    let outcome = await runTurn(cli, { cwd, system, prompt, model, sessionDir: patchDir }, transcript, { ...turn, step: 1 })
    let answer = check(outcome.final?.structured ?? parseJsonAnswer(outcome.final?.text))
    if ('fix' in answer) {
      if (!outcome.session)
        throw new AgentRunError(answer.fix)
      transcript.push({ role: 'user', content: answer.fix, timestamp: Date.now() })
      const retry = await runTurn(cli, { cwd, system, prompt: answer.fix, model, resume: outcome.session.id, sessionDir: patchDir }, transcript, { ...turn, step: 2 })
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
