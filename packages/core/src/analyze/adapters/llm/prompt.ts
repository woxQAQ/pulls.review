import type { Locale } from '../../../locales'
import type { GroupedResult } from '../../../types/analyze'
import type { DiffsPayload, FileChange } from '../../../types/diff'
import type { RealignedLeaf, RealignResult } from '../../slices'
import picomatch from 'picomatch'
import { promptLanguageName } from '../../../locales'
import { realignGroups } from '../../slices'
import { GENERATED_PATTERNS } from '../rule-based/rules'

const isGeneratedPath = picomatch(GENERATED_PATTERNS)

/** Renders a set of files as compact diff text for a prompt - the model-facing view of a patch. */
export function renderFilesAsText(files: FileChange[]): string {
  return files.map((file) => {
    const rename = file.previousPath ? ` (renamed from ${file.previousPath})` : ''
    const header = `### ${file.path}${rename} [${file.status}, +${file.additions}/-${file.deletions}]`
    if (file.isBinary)
      return `${header}\n(binary file, no diff shown)`
    if (file.truncated)
      return `${header}\n(diff too large, omitted)`
    // Lockfiles/build output are rarely worth reviewing line-by-line and can be huge -
    // omitting their diff body saves tokens without losing anything a reviewer needs.
    if (isGeneratedPath(file.path))
      return `${header}\n(generated file, diff omitted to save tokens)`
    const body = file.hunks.map((hunk, index) => `[hunk ${index}] ${hunk.header}\n${hunk.patch}`).join('\n')
    return `${header}\n${body}`
  }).join('\n\n')
}

export const INLINE_DIFF_CHAR_LIMIT = 200_000

const ROLE_SECTION = `<role>
You organize a GitHub pull request's changed files into review groups, so a reviewer can read the PR feature by feature instead of file by file.
</role>

<grouping_principles>
- Group by intent, not by directory. One feature touching several modules is ONE group.
- Keep files whole. Split a file across groups (with "splits") only when it demonstrably mixes two independent intents - e.g. a barrel index file or a schema touched by two features. A split must declare disjoint hunks that together cover the file's hunks exactly once, citing them as the [hunk N] numbers shown in the diffs.
- Keep groups flat. Use "children" only when a group is too large to read in one pass (more than 15 files) and splits into clearly distinct sub-areas. Never create a single-file child or a group with only one child.
- Use the fewest groups that still separate independent intents. A typical PR has 1-5 groups.
- Tests, stories and fixtures usually go in a group of their own, separate from the code they cover.
- Order groups by review priority: the core change first, supporting changes next, mechanical changes (lockfiles, generated files, formatting) last.
- Every path in the manifest goes into exactly one group or child.
- Commit messages, when listed, hint at the author's intents. Group by the final change, not by commit: fixup and WIP commits often mix concerns.
</grouping_principles>`

const OUTPUT_SECTION = `<output>
- "summary" and "overallSummary" explain the intent, not the mechanics, in 1-3 sentences of Markdown. Take the intent from the PR description and commit messages when they state one. Bad: \"Adds a retry option to the HTTP client and wires it through config.\" Good: \"Flaky CI calls kept aborting the sync job; this retries them with backoff.\" For mechanical groups (lockfiles, generated files), a plain what is fine - do not invent a motive.
- "key" is short, stable kebab-case. "label" is at most 4 words.
- "fileNotes", "lineNotes" and "critical" are optional and sparing. Add a note only where it saves the reviewer time - non-obvious logic, a subtle behavior change, a risk - never to explain the obvious. Mark "critical" only what deserves extra care; most groups and files are not critical.
- Write "label", "summary", "overallSummary" and note "text" in the language named at the end of the user message. Keep code, paths and identifiers as they are.
</output>`

export const AGENT_SYSTEM_PROMPT = `${ROLE_SECTION}

<workflow>
1. Read the manifest and form a grouping hypothesis from paths and hunk headers. Use the PR description and commit messages to understand why these changes exist.
2. Call read_diffs only where the hypothesis is uncertain, or where a change looks risky enough to deserve a note. Batch paths into one call. Never read [generated] or [binary] paths.
3. Call submit_grouping once. If it returns an error, fix exactly what it names and call it again.
</workflow>

${OUTPUT_SECTION}`

export interface CliAgentPromptOptions {
  /** Where the full patch was written for the agent to open. */
  patchPath: string
  /** Whether the agent runs inside the repository the diff is from, so it may open full files. */
  repository: boolean
}

/**
 * The system prompt for a local agent CLI (`plans/11-local-agents.md`), which has its own
 * file tools instead of `read_diffs` and answers with JSON instead of calling `submit_grouping`.
 */
export function buildCliAgentSystemPrompt({ patchPath, repository }: CliAgentPromptOptions): string {
  const files = repository
    ? `Open files in the repository when the hunks are not enough to tell what a change is for. Never modify anything.`
    : `The patch is all there is: the repository is not checked out here.`
  return `${ROLE_SECTION}

<workflow>
1. Read the manifest and form a grouping hypothesis from paths and hunk headers. Use the PR description and commit messages to understand why these changes exist.
2. The full patch is at ${patchPath}; read it (or parts of it) only where the hypothesis is uncertain, or where a change looks risky enough to deserve a note. ${files} Never read [generated] or [binary] paths.
3. Finish by answering with the grouping as JSON matching the schema, and nothing else.
</workflow>

${OUTPUT_SECTION}`
}

export const DELTA_SYSTEM_PROMPT = `<role>
You maintain an existing grouping of a GitHub pull request's changed files. The pull request gained new commits since the grouping was made; you assign only what changed, keeping the reviewer's existing mental model intact.
</role>

<workflow>
1. Read the current grouping skeleton and the CHANGES list. Every change must end up assigned exactly once.
2. Prefer the group a change's neighbors already belong to: for a changed split file, the prompt names the groups its unchanged hunks are in. Create a new group only when a change is clearly a new intent.
3. Call read_diffs for any changed file you cannot place confidently from its path and hunk headers alone.
4. Call submit_delta once. If it returns an error, fix exactly what it names and call it again.
</workflow>

${OUTPUT_SECTION}`

export const CHAT_SYSTEM_SECTION = `<chat>
The grouping has been submitted and the reviewer is now asking follow-up questions about this pull request.
- Always reply in the same natural language as the user's latest message, whatever language the diffs, summaries and earlier messages are in. Keep code, paths and identifiers as they are.
- Answer from the diffs. Call read_diffs when you need a file you have not seen or whose diff was omitted.
- Call update_grouping only when the user asks to change the grouping. Send the complete new grouping; every manifest path must appear exactly once.
- Be concise; use Markdown and reference files by path.
</chat>`

/** The chat rules for a local agent CLI: the grouping update is a fenced JSON block, not a tool call. */
export const CLI_AGENT_CHAT_SECTION = `<chat>
The grouping has been submitted and the reviewer is now asking follow-up questions about this pull request.
- Always reply in the same natural language as the user's latest message, whatever language the diffs, summaries and earlier messages are in. Keep code, paths and identifiers as they are.
- Answer from the patch; read it again when you need a file you have not seen.
- Only when the user asks to change the grouping, end your reply with one fenced \`\`\`json block holding the complete new grouping in the same schema as before; every manifest path must appear exactly once. Otherwise, include no JSON.
- Be concise; use Markdown and reference files by path.
</chat>`

const STATUS_LETTERS: Record<FileChange['status'], string> = {
  added: 'A',
  removed: 'D',
  modified: 'M',
  renamed: 'R',
  copied: 'C',
}

function buildHunkContextTag(file: FileChange): string {
  const contexts: string[] = []
  for (const hunk of file.hunks) {
    const parts = hunk.header.split('@@')
    const context = parts.length >= 3 ? parts[2]!.trim() : ''
    if (!context || contexts.includes(context))
      continue
    contexts.push(context)
    if (contexts.length === 3)
      break
  }
  return contexts.map(context => `@@ ${context}`).join(' / ')
}

function buildManifestFileLine(file: FileChange): string {
  const basename = file.path.slice(file.path.lastIndexOf('/') + 1)
  const rename = file.previousPath ? ` (from ${file.previousPath})` : ''
  const fields = [`${basename}${rename}`, STATUS_LETTERS[file.status], `+${file.additions}/-${file.deletions}`]
  if (file.hunks.length > 1)
    fields.push(`${file.hunks.length} hunks`)
  const tag = isGeneratedPath(file.path) ? '[generated]' : file.isBinary ? '[binary]' : buildHunkContextTag(file)
  if (tag)
    fields.push(tag)
  return fields.join('  ')
}

export function buildManifest(files: FileChange[]): string {
  const byDir = new Map<string, FileChange[]>()
  for (const file of [...files].sort((a, b) => a.path.localeCompare(b.path))) {
    const dir = file.path.slice(0, file.path.lastIndexOf('/') + 1)
    const group = byDir.get(dir) ?? []
    group.push(file)
    byDir.set(dir, group)
  }
  const lines: string[] = []
  for (const dir of [...byDir.keys()].sort()) {
    if (dir)
      lines.push(dir)
    for (const file of byDir.get(dir)!)
      lines.push(dir ? `  ${buildManifestFileLine(file)}` : buildManifestFileLine(file))
  }
  return lines.join('\n')
}

/** Skeleton line for one leaf: which files and slices it currently holds of the live diff. */
function skeletonLines(realigned: RealignResult): string[] {
  const lines: string[] = []
  const visit = (leaf: RealignedLeaf, depth: number) => {
    const indent = '  '.repeat(depth)
    lines.push(`${indent}- "${leaf.leaf.key}" ${leaf.leaf.label}${leaf.leaf.summary ? ` - ${leaf.leaf.summary}` : ''}`)
    for (const slice of leaf.slices) {
      const parts = slice.hunks
        ? ` [hunks ${slice.hunks.join(', ')} of ${slice.file.hunks.length}]`
        : ''
      lines.push(`${indent}  ${slice.file.path}${parts}`)
    }
    for (const path of leaf.missing)
      lines.push(`${indent}  ${path} (no longer in the diff)`)
  }
  for (const group of realigned.groups) {
    visit(group.leaf, 0)
    group.children.forEach(child => visit(child, 1))
  }
  return lines
}

/** The first user message of an incremental re-analysis: skeleton plus dirty set. */
export function buildDeltaPrompt(diff: DiffsPayload, base: GroupedResult, locale: Locale): string {
  const realigned = realignGroups(base.groups, diff.files, base.splitFiles)
  const filesByPath = new Map(diff.files.map(file => [file.path, file]))
  const parts = [`PR title: ${diff.title}`]
  parts.push(`---CURRENT GROUPING---\n${skeletonLines(realigned).join('\n')}`)

  const changes: string[] = []
  if (realigned.dirty.newFiles.length > 0) {
    changes.push('New files (assign each whole, or split one across groups covering every hunk):')
    for (const path of realigned.dirty.newFiles) {
      const file = filesByPath.get(path)!
      changes.push(`  ${path}  ${STATUS_LETTERS[file.status]}  +${file.additions}/-${file.deletions}${file.hunks.length > 1 ? `  ${file.hunks.length} hunks` : ''}`)
    }
  }
  if (realigned.dirty.changedHunks.length > 0) {
    changes.push('Changed split files (assign each listed hunk; unchanged hunks stay where they are):')
    for (const entry of realigned.dirty.changedHunks) {
      const file = filesByPath.get(entry.path)!
      const homes = realigned.groups
        .flatMap(group => [group.leaf, ...group.children])
        .flatMap(leaf => leaf.slices
          .filter(slice => slice.file === file && slice.hunks)
          .map(slice => `"${leaf.leaf.key}" holds hunks ${slice.hunks!.join(', ')}`))
      changes.push(`  ${entry.path}  dirty hunks: ${entry.hunks.join(', ')}${homes.length ? `; ${homes.join('; ')}` : ''}`)
    }
  }
  if (realigned.dirty.removedPaths.length > 0)
    changes.push(`Removed paths (already dropped; assign nothing): ${realigned.dirty.removedPaths.join(', ')}`)
  parts.push(`---CHANGES SINCE THE ANALYSIS---\n${changes.join('\n')}`)

  const dirtyPaths = [...realigned.dirty.newFiles, ...realigned.dirty.changedHunks.map(entry => entry.path)]
  const diffsText = renderFilesAsText(dirtyPaths.map(path => filesByPath.get(path)!))
  if (diffsText.length <= INLINE_DIFF_CHAR_LIMIT)
    parts.push(`---DIFFS--- (the changed files' full diffs; reference hunks by their [hunk N] numbers)\n${diffsText}`)
  parts.push(`Respond and categorize in ${promptLanguageName(locale)}.`)
  return parts.join('\n\n')
}

/**
 * The system prompt for an incremental re-analysis through a local agent CLI
 * (`plans/13`): the delta role, the patch on disk instead of `read_diffs`, and a JSON
 * delta answer instead of `submit_delta`.
 */
export function buildCliAgentDeltaSystemPrompt({ patchPath, repository }: CliAgentPromptOptions): string {
  const files = repository
    ? `Open files in the repository when the hunks are not enough to tell what a change is for. Never modify anything.`
    : `The patch is all there is: the repository is not checked out here.`
  return `<role>
You maintain an existing grouping of a GitHub pull request's changed files. The pull request gained new commits since the grouping was made; you assign only what changed, keeping the reviewer's existing mental model intact.
</role>

<workflow>
1. Read the current grouping skeleton and the CHANGES list. Every change must end up assigned exactly once.
2. Prefer the group a change's neighbors already belong to: for a changed split file, the prompt names the groups its unchanged hunks are in. Create a new group only when a change is clearly a new intent.
3. The full patch is at ${patchPath}; read the changed files there when you cannot place them from paths and hunk headers alone. ${files}
4. Finish by answering with the delta as JSON matching the schema, and nothing else.
</workflow>

${OUTPUT_SECTION}`
}

/** The first user message. Stays English whatever `locale` is; only the closing instruction names the output language. */
export function buildAnalysisPrompt(diff: DiffsPayload, locale: Locale): string {
  const parts = [`PR title: ${diff.title}`]
  if (diff.url)
    parts.push(`PR link: ${diff.url}`)
  if (diff.description)
    parts.push(`---DESCRIPTION---\n${diff.description}`)
  // A single commit adds nothing the title and description don't already say.
  if (diff.commits && diff.commits.length > 1)
    parts.push(`---COMMITS--- (${diff.commits.length}, oldest first)\n${diff.commits.map(commit => `${commit.sha.slice(0, 7)} ${commit.message.split('\n', 1)[0]}`).join('\n')}`)
  const totalAdditions = diff.files.reduce((sum, file) => sum + file.additions, 0)
  const totalDeletions = diff.files.reduce((sum, file) => sum + file.deletions, 0)
  parts.push(`---MANIFEST--- (${diff.files.length} files, +${totalAdditions}/-${totalDeletions})\n${buildManifest(diff.files)}`)
  const diffsText = renderFilesAsText(diff.files)
  if (diffsText.length <= INLINE_DIFF_CHAR_LIMIT)
    parts.push(`---DIFFS--- (all diffs included; you may submit directly)\n${diffsText}`)
  parts.push(`Respond and categorize in ${promptLanguageName(locale)}.`)
  return parts.join('\n\n')
}
