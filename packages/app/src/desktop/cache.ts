import type { CacheRepositories } from '@pulls.review/core/cache'
import type { DesktopBridge } from './bridge'
import { createCacheRepositories } from '@pulls.review/core/cache'
import { createStorage } from 'unstorage'
import { createDesktopDriver } from './storage'

/**
 * The desktop app's caches, one per directory: a project's (inside its git directory, shared
 * by its worktrees) and the app's own for diffs that belong to no checkout - GitHub pull
 * requests, mostly.
 *
 * Memoized because a `CacheRepositories` holds a budget and its own counters: rebuilding one
 * per read would lose them, and unstorage drivers are cheap but not free.
 */
const caches = new Map<string, CacheRepositories>()

/** The scope a diff belongs to: its project, or `GLOBAL_SCOPE`. */
export function cacheFor(bridge: DesktopBridge, scope: string): CacheRepositories {
  const existing = caches.get(scope)
  if (existing)
    return existing
  // The desktop cache has no quota to fit: eviction is the user's own, from Settings or by
  // removing the repository. `undefined` budget keeps `createDiffCache` from trimming.
  const created = createCacheRepositories(createStorage({ driver: createDesktopDriver(bridge, scope) }))
  caches.set(scope, created)
  return created
}

/** The app's own directory, for a diff with no repository behind it. */
export const GLOBAL_SCOPE = 'global'
