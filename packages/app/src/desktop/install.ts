import type { App } from 'vue'
import type { Router, RouteRecordRaw } from 'vue-router'
import type { AcpAgents } from './acp-agents'
import type { DesktopBridge } from './bridge'
import type { DownloadProgress } from './mygo'
import { Channel } from 'mygo-runtime'
import { browserLlmRunner } from '../analyze/browser-llm-runner'
import { installAppContext } from '../app-context'
import { localRpcKey } from '../local/local-rpc-key'
import { localRoutes } from '../local/pages'
import { routes } from '../source-routes'
import { acpAgentsKey } from './acp-agents'
import { acpAgents, acpModels, createAcpRunner, loadAcpAgents } from './acp-runner'
import { desktopBridge, desktopEvents } from './bridge'
import { cacheFor, GLOBAL_SCOPE } from './cache'
import { activateProject, activeProjectID, loadProjects, refreshActiveProject } from './projects'
import { createDesktopRpc } from './rpc'
import { createDesktopCredentials } from './storage'

/**
 * Wires a `PR_DESKTOP` build to the Go backend (`plans/12-mygo-desktop-acp.md`). The page is
 * still the same app: `DiffsPage`, the stores and `@pulls.review/core` do the reviewing, and
 * everything a browser cannot do - `git`, the project registry, credentials, coding agents -
 * arrives through bound methods instead of HTTP.
 *
 * What this replaces from the site's build: the landing page (the rail and the project home
 * are the entry) and the devframe client (`pages-local`'s pages keep their RPC-shaped calls
 * through `createDesktopRpc`).
 */
export async function installDesktop(app: App, router: Router, bridge: DesktopBridge = desktopBridge): Promise<void> {
  installAppContext(app, {
    // Read through a getter: a local diff's cache belongs to its repository, and the active
    // project decides that. GitHub diffs fall back to the app's own directory.
    get cache() {
      return cacheFor(bridge, activeProjectID.value || GLOBAL_SCOPE)
    },
    credentials: createDesktopCredentials(bridge),
    // Any provider other than the ACP agent still runs in the page, with a key from Settings.
    llm: createAcpRunner(bridge, browserLlmRunner),
  })
  app.provide(acpAgentsKey, createAcpAgents(bridge))
  // `pages-local`'s diff page talks to this exactly as it talks to the CLI's server.
  app.provide(localRpcKey, createDesktopRpc(bridge, () => activeProjectID.value))

  const home = () => import('./pages/ProjectHome.vue')
  // A review replaces the home inside the shell, so the rail never remounts.
  const review = () => import('../pages-local/diff.vue')
  router.addRoute({
    path: '/',
    component: () => import('./DesktopShell.vue'),
    children: asChildren([
      { path: '', name: 'project-home', component: home },
      ...localRoutes(review),
      // The site's GitHub pages: a pull request is reviewable here too, with the same token.
      { path: '/gh/:owner/:repo', component: () => import('../pages-web/gh/[owner]/[repo]/index.vue') },
      ...routes(() => import('../pages-web/gh/[owner]/[repo]/diff.vue')),
    ]),
  })

  // The registry read and the agent list owe each other nothing; boot waits for both at once.
  await Promise.all([loadProjects(bridge), loadAcpAgents(bridge)])
  subscribe(bridge, router)
}

/** Children of the shell are relative paths; the site's route tables are written absolute. */
function asChildren(routes: RouteRecordRaw[]): RouteRecordRaw[] {
  return routes.map(route => ({ ...route, path: route.path.replace(/^\//, '') }))
}

function createAcpAgents(bridge: DesktopBridge): AcpAgents {
  return {
    agents: acpAgents,
    models: agent => acpModels(bridge, agent),
    async refreshRegistry() {
      await bridge.acp.refreshRegistry()
      await loadAcpAgents(bridge)
    },
    async install(agent: string, onProgress: (step: DownloadProgress) => void) {
      await bridge.acp.installAgent(agent, new Channel<DownloadProgress>(onProgress))
      // The list says how each agent runs: the one just downloaded is now a managed build.
      await loadAcpAgents(bridge)
    },
    async clearCache(agent) {
      await bridge.acp.clearAgentCache(agent)
      await loadAcpAgents(bridge)
    },
    saveCustom: async (agent) => {
      await bridge.acp.saveCustomAgent(agent)
      await loadAcpAgents(bridge)
    },
    deleteCustom: async (id) => {
      await bridge.acp.deleteCustomAgent(id)
      await loadAcpAgents(bridge)
    },
  }
}

/**
 * The backend's two events. A repository changing under the window is a refresh, never a
 * silent re-analysis; a project the launch named is shown, at the target it asked for.
 */
function subscribe(bridge: DesktopBridge, router: Router): void {
  desktopEvents.repoChanged.on(({ projectId }) => {
    // The watcher only watches the project on screen; anything else is not ours to reload.
    if (projectId && projectId !== activeProjectID.value)
      return
    refreshActiveProject(bridge)
  })
  desktopEvents.openProject.on(async ({ projectId, target }) => {
    await loadProjects(bridge)
    await activateProject(bridge, projectId)
    await router.push(await targetRoute(bridge, projectId, target))
  })
}

/**
 * Where a launch's target belongs. A launch names a repository and maybe what to look at:
 * the uncommitted changes (`worktree`), a range, a branch, or a commit. Anything unresolvable
 * falls back to the project's home rather than an error page - the launch still did its job.
 */
async function targetRoute(bridge: DesktopBridge, projectID: string, target: string): Promise<string> {
  if (!target)
    return '/'
  if (target === 'worktree')
    return '/worktree'
  const encoded = encodeURI(target).replaceAll('#', '%23')
  if (target.includes('..'))
    return `/compare/${encoded}`
  try {
    return await bridge.git.isBranch(projectID, target) ? `/branch/${encoded}` : `/commit/${encoded}`
  }
  catch {
    return '/'
  }
}
