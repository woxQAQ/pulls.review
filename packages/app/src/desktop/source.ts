import type { LocalResolvedDiff } from '@pulls.review/core/local-payload'
import type { DiffSource } from '@pulls.review/core/types'
import type { DesktopBridge } from './bridge'
import { composeLocalPayload, WORKTREE_PREFIX } from '@pulls.review/core/local-payload'
import { serializeRef } from '@pulls.review/core/types'

/**
 * A local diff whose `git` runs in the desktop app's Go backend: the backend resolves the
 * target and returns git's own output, and this composes the payload with the same
 * `composeLocalPayload` the CLI's Node source uses. Parsing, truncation and the working
 * tree's synthetic sha therefore stay in `@pulls.review/core` - the app parses what the
 * backend ran, never a second parser's idea of it.
 */
export function createDesktopSource(
  bridge: DesktopBridge,
  projectID: string,
  target: Promise<string>,
): DiffSource & Required<Pick<DiffSource, 'fingerprint' | 'loadFile'>> {
  /** The backend answers per registered project, so the page never names a path itself. */
  async function resolved(): Promise<{ repo: string, target: string, resolved: LocalResolvedDiff }> {
    const asked = await target
    const diff = await bridge.git.resolveAndDiff(projectID, asked)
    if (!diff)
      throw new Error(`No such project: ${projectID}`)
    const { repo, base, head, title, commits, rawDiff, probe } = diff
    return { repo, target: asked, resolved: { base, head: head || undefined, title, commits, rawDiff, probe: probe || undefined } }
  }

  return {
    async key() {
      // A key names the repository and the target as written: no `git` has to run for
      // that, and certainly not a whole diff.
      return serializeRef({ kind: 'local', repo: await bridge.git.repoRoot(projectID), target: await target })
    },
    async fetch() {
      const { repo, target: asked, resolved: result } = await resolved()
      return composeLocalPayload(repo, asked, result)
    },
    async fingerprint() {
      return await bridge.git.fingerprint(projectID, await target)
    },
    async loadFile(path, sha) {
      // The backend refuses a path outside the repository, and reads the working tree's
      // side from disk; a payload's blob sha is read from git.
      const content = await bridge.git.loadFile(projectID, path, sha)
      return content ?? undefined
    },
  }
}

/** Whether a payload's sha is the working tree's synthetic one, whose file is on disk. */
export { WORKTREE_PREFIX }
