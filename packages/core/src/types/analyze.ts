import type { DiffsPayload } from './diff'
import * as v from 'valibot'
import { DiffSideSchema } from './comment-threads'

export const GroupSourceSchema = v.picklist([
  'none',
  'rule-based',
  'llm',
  'web-llm',
])
export type GroupSource = v.InferOutput<typeof GroupSourceSchema>

/**
 * Which part of the system a group touches - one axis, language-agnostic, so the view
 * can give every group a recognizable icon and color. Deliberately not the nature of
 * the change (feature/fix/refactor): groups already partition the PR by intent.
 */
export const DiffCategorySchema = v.picklist([
  'ui',
  'api',
  'core',
  'data',
  'cli',
  'security',
  'tests',
  'docs',
  'examples',
  'deps',
  'build',
  'scripts',
  'config',
  'i18n',
  'assets',
  'other',
])
export type DiffCategory = v.InferOutput<typeof DiffCategorySchema>

const CATEGORY_GUIDE = [
  'ui: components, views, styles, layout.',
  'api: endpoints, handlers, contracts between services or packages, third-party integrations.',
  'core: domain/business logic and internal modules; use only when ui/api/data/cli don\'t fit.',
  'data: schemas, migrations, models, queries, storage.',
  'cli: command-line entry points, arg parsing, terminal output.',
  'security: auth, permissions, secrets handling, input validation.',
  'tests: tests, fixtures, snapshots, stories, benchmarks.',
  'docs: README, guides, changelog, comment-only edits.',
  'examples: examples, playgrounds, demos.',
  'deps: dependency bumps, lockfiles.',
  'build: bundler/compiler/toolchain config, package manifests.',
  'scripts: dev and one-off scripts, automation under bin/ or tools/.',
  'config: runtime config, env, feature flags, linter config, CI/CD, deployment, containers, IaC.',
  'i18n: translations, locales.',
  'assets: images, fonts, static files.',
  'other: generated/vendored code or anything that fits nothing above.',
].join(' ')

/**
 * Optional explanations the model attaches to a file in its group, or to one line of it.
 * Line sides use pierre's vocabulary like review threads do: `additions` lines are
 * numbered by the new file, `deletions` lines by the old one.
 */
const noteText = v.pipe(v.string(), v.description('1-2 sentences explaining what a reviewer would otherwise have to work out: non-obvious logic, a subtle behavior change, a risk. Rendered as Markdown.'))
const noteCritical = v.optional(v.pipe(v.boolean(), v.description('Set only when the reviewer should take extra care here: security, data loss, hard to revert, easy to get wrong.')))

export const FileNoteSchema = v.object({
  path: v.pipe(v.string(), v.description('A path from this group\'s filePaths.')),
  text: noteText,
  critical: noteCritical,
})
export type FileNote = v.InferOutput<typeof FileNoteSchema>

export const LineNoteSchema = v.object({
  path: v.pipe(v.string(), v.description('A path from this group\'s filePaths.')),
  side: v.pipe(DiffSideSchema, v.description('"additions" for a line that is new or unchanged in the new file, "deletions" for a removed line.')),
  line: v.pipe(v.number(), v.description('Line number as counted in the hunk headers: new-file numbering for "additions", old-file numbering for "deletions".')),
  text: noteText,
  critical: noteCritical,
})
export type LineNote = v.InferOutput<typeof LineNoteSchema>

/**
 * Leaf group shape (no further nesting), reused for both root groups and their children,
 * which structurally enforces the "max depth 2" decision rather than relying on convention.
 *
 * Field `description`s double as the llm adapter's field-level instructions - the model
 * sees them directly in the `submit_grouping` tool's parameter schema, so `prompt.ts` only
 * needs high-level framing, not a restatement of these per-field rules.
 */
/**
 * A file this group holds only part of: which of the file's hunks belong here, by index
 * into `FileChange.hunks` (numbered `[hunk N]` in the diffs the model reads). A file is
 * "split" when two or more leaves each declare a disjoint slice of it; together the
 * slices must cover every hunk exactly once.
 */
export const GroupFileSplitSchema = v.object({
  path: v.pipe(v.string(), v.description('A path from this group\'s filePaths.')),
  hunks: v.pipe(v.array(v.number()), v.description('Hunk indices this group owns, as numbered [hunk N] in the diff text. Ascending, unique, in range.')),
})
export type GroupFileSplit = v.InferOutput<typeof GroupFileSplitSchema>

export const SubmittedGroupLeafSchema = v.object({
  key: v.pipe(v.string(), v.description('Stable, short, kebab-case-ish id, e.g. "docs" or "feature-a".')),
  label: v.pipe(v.string(), v.description('Short, human-readable display name for this group.')),
  summary: v.optional(v.pipe(v.string(), v.description('Concise explanation of the intention of this group (why over what). Rendered as Markdown.'))), // populated only when an llm/web-llm adapter has run
  category: v.pipe(DiffCategorySchema, v.description(`Which part of the system this group touches. ${CATEGORY_GUIDE}`)),
  filePaths: v.pipe(v.array(v.string()), v.description('File paths belonging directly to this group (not to a child). Every file path given to you MUST end up in exactly one group or child - never omitted. Exception: a file that mixes two independent intents MAY be split - then every group holding part of it lists the path here AND declares its hunks in "splits".')), // references into DiffsPayload.files by path
  splits: v.optional(v.pipe(v.array(GroupFileSplitSchema), v.description('Declare only for a file this group holds part of. Split sparingly: keep files whole unless one file demonstrably mixes two independent intents. Across all groups, a split file\'s hunks must be covered exactly once.'))),
  critical: v.optional(v.pipe(v.boolean(), v.description('Set only when the whole group deserves extra reviewer care (security, data loss, hard to revert). Most groups are not critical.'))),
  fileNotes: v.optional(v.pipe(v.array(FileNoteSchema), v.description('Optional notes about a whole file. Add one only where it saves the reviewer time; never explain the obvious. Most files need none.'))),
  lineNotes: v.optional(v.pipe(v.array(LineNoteSchema), v.description('Optional notes about one specific line. Same bar as fileNotes; prefer a line note when the point is about one spot in the diff.'))),
})

/**
 * The stored/shared shape: results cached or shared before `category` existed lack it,
 * so only the llm adapter's tool schema (`SubmittedGroupLeafSchema`) requires it. The
 * view falls back to 'other'.
 */
export const DiffGroupLeafSchema = v.object({
  ...SubmittedGroupLeafSchema.entries,
  category: v.optional(SubmittedGroupLeafSchema.entries.category),
})
export type DiffGroupLeaf = v.InferOutput<typeof DiffGroupLeafSchema>

/** Adds the single allowed nesting level to a leaf shape (depth capped at 2 total: root -> children). */
export function withChildren<const TEntries extends v.ObjectEntries>(leaf: v.ObjectSchema<TEntries, undefined>) {
  return v.object({
    ...leaf.entries,
    children: v.optional(v.pipe(v.array(leaf), v.description('Rarely needed; omit by default. One extra level of nesting, only to split a very large group into clearly distinct sub-areas. Children cannot have children of their own.'))),
  })
}

export const DiffGroupSchema = withChildren(DiffGroupLeafSchema)
export type DiffGroup = v.InferOutput<typeof DiffGroupSchema>

/**
 * What a split file looked like when the analysis ran: its `FileChange.sha` and the
 * per-hunk fingerprints (`hunkFingerprint`), parallel to its `hunks`. Stamped by the
 * adapter from the diff it analyzed - the model never sees or computes these. At view
 * time they let `resolveGroups` keep unchanged hunks in their groups after new commits,
 * and name what no longer matches (the dirty set) for an incremental re-analysis.
 */
export const SplitFileSnapshotSchema = v.object({
  sha: v.string(),
  hunkHashes: v.array(v.string()),
})
export type SplitFileSnapshot = v.InferOutput<typeof SplitFileSnapshotSchema>

/**
 * What a saved analysis no longer covers of the diff it is viewed with: the input to an
 * incremental re-analysis (`plans/13-hunk-level-grouping.md`). Computed by realignment,
 * never stored - it is only ever the distance between a live diff and a kept result.
 */
export interface DirtySet {
  /** Paths in the diff no group names (added by later commits, or omitted by the model). */
  newFiles: string[]
  /** Paths the analysis named that have left the diff. */
  removedPaths: string[]
  /** Split files with live hunk indices no group's snapshot matched (new or edited hunks). */
  changedHunks: { path: string, hunks: number[] }[]
}

export function dirtySetSize(dirty: DirtySet): number {
  return dirty.newFiles.length + dirty.removedPaths.length + dirty.changedHunks.reduce((n, entry) => n + entry.hunks.length, 0)
}

export function isDirtySetEmpty(dirty: DirtySet): boolean {
  return dirtySetSize(dirty) === 0
}

/**
 * What an adapter itself decides by analyzing the diff. `source` (which adapter ran)
 * and `generatedAt` (when) are invocation metadata the caller already knows - not
 * something the adapter decides - so they're stamped on separately to normalize this
 * into the full `GroupedResultSchema` below, instead of every adapter repeating them.
 */
export const GroupedResultCoreSchema = v.object({
  overallSummary: v.optional(v.pipe(v.string(), v.description('Short paragraph summarizing the whole PR for a reviewer, rendered as Markdown.'))), // only when an 'llm' or 'web-llm' adapter has run
  groups: v.array(DiffGroupSchema),
  schemaVersion: v.number(), // bump on breaking shape changes, used for cache invalidation
  /** Snapshots of the files any group splits, keyed by the path the group names. */
  splitFiles: v.optional(v.record(v.string(), SplitFileSnapshotSchema)),
})
export type GroupedResultCore = v.InferOutput<typeof GroupedResultCoreSchema>

export const GroupedResultSchema = v.object({
  ...GroupedResultCoreSchema.entries,
  source: GroupSourceSchema,
  generatedAt: v.string(),
  /** `provider/model-id` that produced an llm/web-llm result. */
  model: v.optional(v.string()),
  /** Login of the user whose shared PR comment this result was loaded from (see plans/07). */
  sharedBy: v.optional(v.string()),
  /** BCP 47 tag of the language the summaries were written in; absent on rule-based results and on llm results from before the setting existed. */
  locale: v.optional(v.string()),
})
export type GroupedResult = v.InferOutput<typeof GroupedResultSchema>

/** Stamps the invocation metadata an adapter doesn't decide onto its analysis. */
export function normalizeGroupedResult(source: GroupSource, core: GroupedResultCore, model?: string): GroupedResult {
  return { ...core, source, generatedAt: new Date().toISOString(), model }
}

/** What the llm adapter is doing, by agent turn; the caller renders it in its own words. */
export const AnalyzeProgressSchema = v.variant('kind', [
  v.object({ step: v.number(), kind: v.literal('thinking') }),
  v.object({ step: v.number(), kind: v.literal('reading'), paths: v.array(v.string()) }),
  v.object({ step: v.number(), kind: v.literal('organizing') }),
])
export type AnalyzeProgress = v.InferOutput<typeof AnalyzeProgressSchema>

/**
 * A conversation held by an agent on the user's machine, valid only there: a coding agent
 * CLI the `pulls.review` server runs (`plans/11-local-agents.md`, `protocol: 'cli'`), or
 * one the desktop app drives over ACP (`plans/12-mygo-desktop-acp.md`, `'acp'`).
 */
export const AgentSessionRefSchema = v.object({
  /** The agent's id: a CLI name, an ACP registry id, or a custom agent's id. */
  agent: v.string(),
  id: v.string(),
  /** The model the agent reported, when it did. */
  model: v.optional(v.string()),
  /** How to reach the conversation again; absent on sessions stored before ACP existed (CLI). */
  protocol: v.optional(v.picklist(['cli', 'acp'])),
})
export type AgentSessionRef = v.InferOutput<typeof AgentSessionRefSchema>
export interface AnalyzeOptions { onProgress?: (progress: AnalyzeProgress) => void, signal?: AbortSignal }

export interface AnalyzeAdapter {
  readonly id: GroupSource // 'none' | 'rule-based' | 'llm' | 'web-llm'
  readonly available: boolean // none/rule-based: always true; llm: true once a key is configured; web-llm: true once a local model is loaded
  analyze: (diff: DiffsPayload, options?: AnalyzeOptions) => Promise<GroupedResult>
}
