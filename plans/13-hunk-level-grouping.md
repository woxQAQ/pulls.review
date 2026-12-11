# Plan 13: Hunk-level grouping and incremental re-analysis

Status: **built**. The pierre spike landed as a test in `file-diff-input.test.ts`:
`processFile` with a subset of hunks plus full `oldFile`/`newFile` renders exactly the
given hunks at their real line numbers with `isPartial` false, so highlighting and
expansion keep working. One caveat it confirmed: expanding the collapsed gap between two
hunks of a slice reads from the full contents, which include other slices' changes -
acceptable, since expansion is an explicit per-click ask for surrounding lines.

## Scope

Let the `llm` adapter split one file's hunks across different groups (a
`schema.ts` whose hunks belong to two features), and let a saved grouping be
brought back in sync after new commits through an incremental re-analysis
instead of a full rerun. These two halves ship as one design: hunk-level
grouping without incremental re-analysis degrades on the first pushed commit,
and incremental re-analysis needs the hunk fingerprints this plan introduces
to know what changed.

The grouping unit becomes a **slice** — a file, or a subset of its hunks —
end to end: schema, coverage validation, reconciliation, rendering, review
marks. `rule-based` and `none` keep producing whole-file groups unchanged.

### Problem

Groups reference whole files (`filePaths`), but intent does not follow file
boundaries: one file routinely mixes two concerns (a fix hunk next to a
refactor hunk, a barrel `index.ts` touched by every feature). The reviewer
reads such a file inside whichever group claimed it, with the other concern's
hunks as noise — or duplicated mentally across groups.

Today a stale result degrades gracefully because paths are stable identities.
Hunks have no stable identity: indices shift when commits land. So hunk-level
grouping is only as good as its answer to "the file changed since analysis" —
which this plan answers with content fingerprints plus a user-triggered
incremental re-analysis, not with silent heuristics alone.

### Success criteria

- The model MAY split a file across groups; files it doesn't split behave
  exactly as today (schema, marks, rendering, sharing).
- After new commits: hunks whose content is unchanged keep their group;
  new/changed hunks and new files surface in `Uncategorized`, with a
  structured dirty set driving an "update analysis" action.
- One incremental run folds the dirty set back into the grouping without a
  full rerun; a large rewrite still offers full re-analysis.
- Reviewed state is per slice: marking one slice reviewed never collapses or
  checks off another slice of the same file.
- Old cached/shared results still load; new shared results still parse in old
  clients (a split file renders whole in each participating group).
- Failures still surface as `llm.error`; nothing synthetic is ever stored
  under `llm`.

## Decisions

| Topic | Decision |
| --- | --- |
| Split granularity | Hunk index within `FileChange.hunks`; the model cites indices, never `@@` headers |
| Schema | Keep `filePaths` complete on every group; add optional `splits` per leaf. Forward-compatible with old readers |
| Hunk identity | Content hash of `hunk.patch`, stamped per split file at analysis time (`splitFiles`) |
| Stale reconciliation | Match by file `sha` first, then by hunk hash; unmatched hunks fall to `Uncategorized`, never silently into a neighbor group |
| Reviewed marks | Whole-file marks stay `review:{fileSha}`; slices mark per hunk content fingerprint, `review:hunk:{hunkHash}` - keying on the file sha would orphan marks on every commit |
| Incremental analysis | User-triggered, stateless delta prompt (not the chat transcript); merged in code and re-validated for full coverage |
| Phasing | None: grouping, reconciliation fallback, `FileSlice`, and incremental re-analysis land together |

## Schema (`core/types/analyze.ts`)

Additive only — every new field is optional, so old cached entries and old
shared comments validate unchanged, and `schemaVersion` is not bumped (nothing
breaks; old results are valid whole-file groupings).

```ts
// On SubmittedGroupLeafSchema / DiffGroupLeafSchema:
splits: v.optional(v.array(v.object({
  path: v.string(),        // must also appear in this leaf's filePaths
  hunks: v.array(v.number()), // indices into FileChange.hunks, ascending, unique
})))
```

A leaf holding part of a file lists the path in `filePaths` **and** carries a
`splits` entry naming its hunks. `filePaths` therefore stays a complete
partition witness for old readers: a split file appears in every participating
group, and an old client renders it whole in each — degraded, never broken.
Valibot's object parsing strips the unknown `splits`/`splitFiles` fields there.

The **result** (not the model) records what a split file looked like at
analysis time, stamped by the adapter from the diff it already holds:

```ts
// On GroupedResultCoreSchema, absent when nothing is split:
splitFiles: v.optional(v.record(v.string(), v.object({
  sha: v.string(),          // FileChange.sha at analysis time
  hunkHashes: v.array(v.string()), // per-hunk content hash, parallel to hunks
})))
```

The model never sees or computes hashes; `toGroupedResult` derives them. The
`filePaths` field description (which doubles as model instruction) is
reworded: every path appears in exactly one group or child, **unless** it is
split, in which case every group holding part of it lists it and declares its
hunks in `splits`.

`rule-based`/`none` never emit `splits`; their output shape is untouched.

## Coverage validation (`llm/tools.ts`, `llm/index.ts`)

`findCoverageIssues` and the adapter's `reconcile` (currently "first group
wins" dedup) both become split-aware. The rules, checked against the diff:

- A path with no `splits` entry anywhere appears in exactly one leaf.
- A path with `splits` appears in two or more leaves; every occurrence
  declares disjoint hunk sets, and their union covers **all** indices of the
  file's current `hunks` (a split that drops a hunk is rejected, not silently
  absorbed — that is what keeps "nothing silently dropped" true at submit
  time, with `Uncategorized` remaining only the reconciliation-time fallback).
- `splits` entries naming a path outside `filePaths`, out-of-range or
  duplicated indices are validation errors worded for the model to fix.

`reconcile` stops dropping repeated paths wholesale: it drops unknown paths,
invalid split declarations (falling that occurrence back to whole-file only
when it is the sole occurrence), and overlapping hunks (first leaf wins per
hunk), then re-checks coverage. `update_grouping` in chat runs the same
validation.

## Reconciliation: slices and the dirty set (`group-utils.ts`)

`resolveGroups` becomes slice-producing. A **resolved slice** is
`{ file, hunkIndices }` — `hunkIndices` absent means whole file — and
`ResolvedGroup.files` becomes `ResolvedGroup.slices`. For each split file:

1. `file.sha === splitFiles[path].sha` → apply the stored indices (fast path).
2. Otherwise hash the live hunks and match against `hunkHashes`: each leaf
   keeps the hunks whose hashes still match, remapped to live indices.
3. Live hunks that match nothing (new or edited content) go to
   `Uncategorized` as a partial slice — together with new files, as today.
   A group whose hunks all vanished keeps the path in `missing`, as today.

`resolveGroups` additionally returns a structured `dirty` set — new files,
vanished paths, and per-file unmatched hunk indices — which the header banner
and the incremental runner both consume. This is the same "never silently
drop, reconcile at view time" contract as today, one level down.

## `FileSlice` through the view

One file appearing in two groups breaks a quiet invariant: `file.sha` is no
longer unique on the page. Every place keyed by it moves to a **slice key**
(`{file.sha}` for whole files, `{file.sha}:{indices}` for slices):

- `scrollToFile`'s `[data-file-start="…"]` anchor, `FileDiff`'s
  `collapseState`, and the notes map (`group-utils`) key by slice.
- Slice stats: `added`/`deleted` are recomputed from the slice's hunks, so a
  split file's lines are not double-counted across groups.
- `lineNotes` attach to the slice whose hunks contain the note's line; a note
  on a line no slice shows renders at file level, as today. Review comment
  threads route by line range the same way — no thread renders twice.
- `FileDiff` receives a slice and builds its patch from only those hunks
  (`buildUnifiedDiffText` already iterates `file.hunks`; filtering is
  mechanical). Whole-file highlighting (`needsFullFileToHighlight`) still
  applies to slices.

`@pierre/diffs` spike **before** building on it: `processFile` with a subset
of hunks plus full `oldFile`/`newFile` must be verified for expand-context
line offsets and highlighting, in a unit test, not assumed.

## Slice-level review marks (`core/cache/review-marks.ts`)

The per-file mark survives untouched: `review:{fileSha}` still keys whole
files, and a file split only in analysis but unmarked keeps today's behavior.
A **slice** is marked per hunk hash: `review:{fileSha}:{hunkHash}`. A slice
reads as reviewed when every hunk hash in it is marked; a split file counts as
reviewed (for `changedSinceReviewed` and group progress) when all its slices
are. Editing a hunk changes its hash and drops exactly that hunk's mark — the
per-file `sha` rule replayed at hunk granularity, which is precisely the "I
already read this part" semantic.

`FileReviewState` gains an optional `hunk` field rather than a new key shape
parser; `prune` walks slice keys from cached results' `splitFiles` alongside
file shas.

## Prompt and tools (`llm/prompt.ts`)

- `read_diffs` output and the inline `---DIFFS---` section prefix each hunk
  with its index (`[hunk 2] @@ …`); the manifest's per-file line gains a hunk
  count so the model knows what a split must cover before reading.
- `AGENT_SYSTEM_PROMPT`'s grouping principles gain one rule, stated as a
  strong default: **keep files whole; split only when one file demonstrably
  mixes two independent intents** (a barrel file, a schema touched by two
  features), and a split must cover every hunk of the file exactly once.
- The CLI agent prompt and the ACP path reuse the same schema and validation
  (`checkAnswer`), so they gain splits with no transport change.

## Incremental re-analysis

A saved `llm` result whose `resolveGroups` dirty set is non-empty offers
**Update analysis (N changes)** next to the existing full re-analyze; when the
dirty share is large (files touched > ~40% — tune in the store, not the
prompt) the UI steers to full re-analysis instead. Never automatic: the
no-paid-rerun-on-refetch invariant stands.

The run is a fresh, stateless agent call in core — not the chat transcript
(shared results have no session, and resubmitting the whole grouping is wasted
output):

- **Input**: the current group skeleton (keys, labels, summaries; no unchanged
  diffs), the dirty set, and for each dirty file the groups its *unchanged*
  hunks currently belong to — so a small fix is not torn out of its group.
  `read_diffs` stays available for context.
- **Output**: a delta — dirty items assigned to existing `group.key`s or new
  groups, refreshed summaries/notes for affected groups only, optional
  `overallSummary` update, empty-group cleanup. New schema
  `GroupingDeltaSchema`, submitted via a `submit_delta` tool.
- **Merge in code**, then the same full-coverage validation as a fresh
  analysis; a delta that fails validation is returned to the model like a
  bad `submit_grouping`. Two hard rules: `lineNotes` of any file whose `sha`
  changed are discarded and rebuilt by the delta (line numbers shift), and the
  delta may reference existing groups only by `key` (stable-key semantics
  already hold).

Interface: `LlmRunner.analyze` gains the incremental context as an optional
option (`{ base: GroupedResult, dirty: DirtySet }`), so the browser runner,
the CLI's `local-agent` runner, and the desktop ACP path share the one core
implementation (`buildDeltaPrompt`, delta merge, validation) — no per-runner
forks. The result is stored like any `llm` result: fresh `splitFiles`
fingerprints, `generatedAt` updated, transcript replaced (a delta run starts
a new session).

## Compatibility matrix

| Reader \ Writer | Old result (no `splits`) | New result |
| --- | --- | --- |
| New app | Loads; whole-file groups as today | Full slice behavior |
| Old app / embed | — | Parses (`splits` stripped); split file renders whole in each of its groups |
| Old cached entry | Valid; `schemaVersion` unchanged | — |

## Testing

- `processFile` subset-hunks spike (above) first.
- Co-located unit tests per the invariant: schema round-trips (old/new), split
  coverage validation (gaps, overlaps, out-of-range), `reconcile` split rules,
  fingerprint realignment (unchanged hunks keep groups, edited hunks go dirty,
  appended hunks go dirty), slice stats/notes/thread routing, slice review
  marks (mark one slice, the other stays unread; edit one hunk, only its mark
  drops), delta merge + validation.
- Stories: a synthetic fixture with one file split across two groups, one
  stale result mid-realignment, one dirty banner state.

## Task breakdown

1. `types/analyze.ts`: `splits`, `splitFiles`, fingerprint stamping in
   `toGroupedResult`; schema descriptions reworded.
2. `tools.ts` / `index.ts`: split-aware coverage validation and `reconcile`.
3. `prompt.ts`: hunk indices in `read_diffs`/inline diffs, manifest hunk
   counts, splitting rule.
4. `group-utils.ts`: slices, realignment, `dirty` set.
5. View: slice keys through `FileDiff`/`DiffGroup`/scroll/collapse/notes/
   stats/threads; pierre spike test.
6. `review-marks.ts` + store: slice marks, `changedSinceReviewed`, prune.
7. Core delta analysis (`GroupingDeltaSchema`, `submit_delta`, prompt, merge)
   and the `LlmRunner.analyze` option; banner UI with the full/incremental
   choice.
8. i18n strings, fixtures, stories; update `.agents/01-architecture.md`
   (AnalyzeAdapter and canonical-structure sections) where the contract moved.

## Out of scope

- `rule-based`/`none` splitting (globs can't see intent).
- Automatic re-analysis on refetch (paid calls stay user-triggered).
- Hunk-level *review threads* UI beyond routing existing threads to slices.
- Splitting binary or `truncated` files (no hunks to split).
