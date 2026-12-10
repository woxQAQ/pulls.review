import type { Credentials } from '@pulls.review/core/types'
import type { Driver } from 'unstorage'
import type { DesktopBridge } from './bridge'

/**
 * The desktop app's cache as an unstorage driver: the same `CacheRepositories` the site runs
 * on IndexedDB run on these calls unchanged.
 *
 * `scope` is which directory the app writes to - a project's (inside its git directory, so
 * every worktree of one repository shares it and one removed worktree cannot take the
 * cache with it) or `'global'` for a diff that belongs to no checkout, such as a GitHub pull
 * request opened from a URL.
 */
export function createDesktopDriver(bridge: DesktopBridge, scope: string): Driver {
  return {
    name: 'pulls-review-desktop',
    async hasItem(key) {
      return (await bridge.storage.get(scope, key)) !== null
    },
    async getItem(key) {
      return await bridge.storage.get(scope, key)
    },
    async setItem(key, value) {
      await bridge.storage.set(scope, key, value)
    },
    async removeItem(key) {
      await bridge.storage.remove(scope, key)
    },
    async getKeys(base) {
      return (await bridge.storage.keys(scope, base))
    },
  }
}

/**
 * The GitHub token from the backend: `GITHUB_TOKEN`, `GH_TOKEN`, or `gh auth login`'s. The
 * app has no account system and stores no token of its own, so this is the whole of it -
 * and Settings' token field only applies when the backend found none.
 */
export function createDesktopCredentials(bridge: DesktopBridge): Credentials {
  return {
    async githubToken() {
      return (await bridge.credentials.githubToken()) ?? undefined
    },
  }
}
