import type { LocalRpc } from '../local/connection'
import type { DesktopBridge } from './bridge'
import { LOCAL_RPC } from '@pulls.review/core/local-rpc'
import { createDesktopSource } from './source'

/**
 * The `pulls.review` CLI's `LocalRpc` contract, answered by the desktop app's backend.
 *
 * `pages-local`'s pages and `rpc-backends` were written against the server's RPC: the same
 * names, the same payloads, the same answers. Re-implementing those pages for a second
 * transport would have meant two diff pages to keep in step, so instead this maps each RPC
 * call onto the bound method that does the same thing. The one cast is the cost of the two
 * transports sharing a page; every value it returns is built by the same core function the
 * RPC version returns.
 */
export function createDesktopRpc(bridge: DesktopBridge, projectID: () => string): LocalRpc {
  /** A source for the page's target: the desktop one, whose `git` runs in the backend. */
  const sourceFor = (target: string) => createDesktopSource(bridge, projectID(), Promise.resolve(target))

  async function dispatch(name: string, payload: Record<string, unknown>): Promise<unknown> {
    const project = projectID()
    switch (name) {
      case LOCAL_RPC.repoInfo:
        return await bridge.git.repoInfo(project)
      case LOCAL_RPC.sourceKey:
        return await sourceFor(String(payload.target ?? '')).key()
      case LOCAL_RPC.sourceFetch:
        return await sourceFor(String(payload.target ?? '')).fetch()
      case LOCAL_RPC.sourceFingerprint:
        return await sourceFor(String(payload.target ?? '')).fingerprint()
      case LOCAL_RPC.sourceLoadFile:
        return await sourceFor(String(payload.target ?? '')).loadFile(String(payload.path), String(payload.sha))
      case LOCAL_RPC.storageGetItem:
        return await bridge.storage.get(project, String(payload.key))
      case LOCAL_RPC.storageSetItem:
        return await bridge.storage.set(project, String(payload.key), String(payload.value))
      case LOCAL_RPC.storageRemoveItem:
        return await bridge.storage.remove(project, String(payload.key))
      case LOCAL_RPC.storageGetKeys:
        return await bridge.storage.keys(project, String(payload.base ?? ''))
      case LOCAL_RPC.githubToken:
        return await bridge.credentials.githubToken()
      default:
        // The agent RPCs belong to the CLI's per-CLI adapters; the desktop app runs its
        // agents over ACP instead (`acp-runner.ts`).
        throw new Error(`The desktop app does not answer ${name}: agents run over ACP.`)
    }
  }

  return { call: dispatch } as LocalRpc
}
