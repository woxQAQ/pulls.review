import type { GroupedResult } from '../../../types/analyze'
import type { DiffsPayload } from '../../../types/diff'
import * as v from 'valibot'
import { describeDeltaIssues, groupingDeltaJsonSchema, GroupingDeltaSchema, mergeDelta } from './delta'
import { buildCliAgentDeltaSystemPrompt, buildCliAgentSystemPrompt } from './prompt'
import { analysisJsonSchema, AnalysisSchema } from './schema'
import { describeCoverageIssues, findCoverageIssues } from './tools'

/**
 * The halfway house between a coding agent and the analyzer, shared by the two transports
 * that use it: the `pulls.review` CLI's agent CLIs (`plans/11-local-agents.md`) and the
 * desktop app's ACP agents (`plans/12-mygo-desktop-acp.md`). Both hand the agent a patch
 * file and ask for a fenced JSON grouping; both validate the answer the same way, so an
 * agent cannot behave differently because of how it was started.
 */

/** What a rejected answer is told, after the concrete problem. */
export const RETRY_FIX = 'Fix these and answer again with the complete grouping as JSON.'

/**
 * The system prompt an agent gets for an analysis: the role, the patch's location, the
 * workflow, and the JSON Schema its answer must match.
 */
export function buildAgentSystemPrompt(options: { patchPath: string, repository: boolean, extra?: string }): string {
  const extra = options.extra ? `\n\n${options.extra}` : ''
  return `${buildCliAgentSystemPrompt(options)}${extra}\n\n<schema>\nThe grouping JSON must match this JSON Schema:\n${JSON.stringify(analysisJsonSchema())}\n</schema>`
}

/** The accepted grouping, or what to tell the agent to fix. */
export function checkAnswer(diff: DiffsPayload, answer: unknown): { analysis: v.InferOutput<typeof AnalysisSchema> } | { fix: string } {
  const parsed = v.safeParse(AnalysisSchema, answer)
  if (!parsed.success)
    return { fix: `The answer is not a valid grouping: ${v.summarize(parsed.issues)}\n${RETRY_FIX}` }
  const fix = describeCoverageIssues(findCoverageIssues(diff, parsed.output), RETRY_FIX)
  return fix ? { fix } : { analysis: parsed.output }
}

/**
 * The system prompt for an incremental re-analysis through an agent CLI: the delta role
 * and workflow, the patch's location, and the delta's JSON Schema.
 */
export function buildAgentDeltaSystemPrompt(options: { patchPath: string, repository: boolean }): string {
  return `${buildCliAgentDeltaSystemPrompt(options)}\n\n<schema>\nThe delta JSON must match this JSON Schema:\n${JSON.stringify(groupingDeltaJsonSchema())}\n</schema>`
}

/** The accepted delta, already merged into the full grouping, or what to tell the agent to fix. */
export function checkDeltaAnswer(diff: DiffsPayload, base: GroupedResult, answer: unknown): { analysis: v.InferOutput<typeof AnalysisSchema> } | { fix: string } {
  const parsed = v.safeParse(GroupingDeltaSchema, answer)
  if (!parsed.success)
    return { fix: `The answer is not a valid delta: ${v.summarize(parsed.issues)}\n${RETRY_FIX}` }
  const issues = describeDeltaIssues(diff, base, parsed.output)
  if (issues.length > 0)
    return { fix: [...issues, RETRY_FIX].join('\n') }
  const merged = v.safeParse(AnalysisSchema, mergeDelta(base, diff, parsed.output))
  if (!merged.success)
    return { fix: `The merged grouping is invalid: ${v.summarize(merged.issues)}\n${RETRY_FIX}` }
  const fix = describeCoverageIssues(findCoverageIssues(diff, merged.output), RETRY_FIX)
  return fix ? { fix } : { analysis: merged.output }
}

const JSON_FENCE = /```(?:json)?\n([\s\S]*?)\n```/g

/** The last fenced ```json block in an answer, parsed; else the whole text when it is JSON. */
export function parseJsonAnswer(text: string | undefined): unknown {
  if (!text)
    return undefined
  const candidate = [...text.matchAll(JSON_FENCE)].at(-1)?.[1] ?? text
  try {
    return JSON.parse(candidate)
  }
  catch {
    return undefined
  }
}

/** The last fenced JSON block, without it: the reply as the transcript shows it. */
export function withoutJsonFence(text: string): string {
  const last = [...text.matchAll(JSON_FENCE)].at(-1)
  return last ? `${text.slice(0, last.index)}${text.slice(last.index + last[0].length)}`.trim() : text
}
