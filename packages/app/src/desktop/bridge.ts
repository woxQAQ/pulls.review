import { AcpService, CredentialsService, events, GitService, ProjectService, StorageService } from './mygo'

/**
 * The generated client (`mygo.ts`, written by `mygo generate` from the Go services) is the
 * wire contract: bound methods return Go's own types. This module is the one place the app
 * touches it directly, so everything above takes a small interface instead (tests and
 * storybook pass fakes) and the "where does this come from" question has one answer.
 */

/** The Go methods the desktop app's data layer needs. Numbers are milliseconds/bytes, paths absolute. */
export interface DesktopBridge {
  projects: {
    list: typeof ProjectService.list
    add: typeof ProjectService.add
    pickAndAdd: typeof ProjectService.pickAndAdd
    remove: typeof ProjectService.remove
    pin: typeof ProjectService.pin
    setActive: typeof ProjectService.setActive
    setWorktree: typeof ProjectService.setWorktree
    githubRemote: typeof ProjectService.githubRemote
  }
  git: {
    repoInfo: typeof GitService.repoInfo
    repoRoot: typeof GitService.repoRoot
    resolveAndDiff: typeof GitService.resolveAndDiff
    fingerprint: typeof GitService.fingerprint
    loadFile: typeof GitService.loadFile
    isBranch: typeof GitService.isBranch
  }
  storage: {
    get: typeof StorageService.get
    set: typeof StorageService.set
    remove: typeof StorageService.remove
    keys: typeof StorageService.keys
  }
  credentials: {
    githubToken: typeof CredentialsService.githubToken
    refresh: typeof CredentialsService.refresh
  }
  /** The ACP client; `prompt` streams its turn through a channel. */
  acp: {
    listAgents: typeof AcpService.listAgents
    refreshRegistry: typeof AcpService.refreshRegistry
    installAgent: typeof AcpService.installAgent
    clearAgentCache: typeof AcpService.clearAgentCache
    saveCustomAgent: typeof AcpService.saveCustomAgent
    deleteCustomAgent: typeof AcpService.deleteCustomAgent
    open: typeof AcpService.open
    probe: typeof AcpService.probe
    prompt: typeof AcpService.prompt
    cancel: typeof AcpService.cancel
    close: typeof AcpService.close
  }
}

/** The app's own backend, as `installDesktop` provides it. */
export const desktopBridge: DesktopBridge = {
  projects: {
    list: ProjectService.list,
    add: ProjectService.add,
    pickAndAdd: ProjectService.pickAndAdd,
    remove: ProjectService.remove,
    pin: ProjectService.pin,
    setActive: ProjectService.setActive,
    setWorktree: ProjectService.setWorktree,
    githubRemote: ProjectService.githubRemote,
  },
  git: {
    repoInfo: GitService.repoInfo,
    repoRoot: GitService.repoRoot,
    resolveAndDiff: GitService.resolveAndDiff,
    fingerprint: GitService.fingerprint,
    loadFile: GitService.loadFile,
    isBranch: GitService.isBranch,
  },
  storage: {
    get: StorageService.get,
    set: StorageService.set,
    remove: StorageService.remove,
    keys: StorageService.keys,
  },
  credentials: {
    githubToken: CredentialsService.githubToken,
    refresh: CredentialsService.refresh,
  },
  acp: AcpService,
}

/**
 * The code a failed run carries. Go errors reach the page as their message alone, so the
 * backend puts a stable code in front: `[agent-session-lost] Claude no longer has …`.
 */
export function errorCode(error: unknown): string | undefined {
  const message = error instanceof Error ? error.message : String(error)
  const match = /^\[([a-z0-9-]+)\]/.exec(message)
  return match?.[1]
}

/**
 * The message of an error without the `[code]` prefix, for showing to a reviewer: the code
 * is for the app to branch on, not something to read.
 */
export function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return message.replace(/^\[[a-z0-9-]+\]\s*/, '')
}

/** Go's `nil` slice and `nil` string cross as `null`; the page wants neither. */
export function listOf<T>(value: T[] | null | undefined): T[] {
  return value ?? []
}

/** The backend's events, typed; `installDesktop` subscribes once and fans out to the stores. */
export const desktopEvents = {
  repoChanged: events.repoChanged,
  openProject: events.openProject,
}
