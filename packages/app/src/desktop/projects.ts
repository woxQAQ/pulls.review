import type { DesktopBridge } from './bridge'
import type { Project, RepoInfo, State } from './mygo'
import { computed, ref, shallowRef } from 'vue'
import { errorMessage, listOf } from './bridge'

/**
 * The project rail's state: the repositories the app remembers, which one the window
 * shows, and what that repository currently looks like.
 *
 * It is a module-level singleton like `state/settings.ts`: the rail, the home page and the
 * Settings modal all read the same list, and the app has one window. Every mutation goes
 * through the backend, which is the only writer of `projects.json` - the page never edits
 * the list locally and hopes the two agree.
 */

/** The whole registry as the rail shows it; empty until the first `load`. */
const state = shallowRef<State>({ active: '', projects: [] })
const loaded = ref(false)
/** The active project's `git` facts, refetched when the repository changes under us. */
const info = shallowRef<RepoInfo | null>(null)
const infoLoading = ref(false)
const infoError = ref<string>()

export const projects = computed(() => state.value.projects)
export const projectsLoaded = computed(() => loaded.value)
export const activeProjectID = computed(() => state.value.active)
export const activeProject = computed(() => state.value.projects.find(project => project.id === state.value.active))
export const repoInfo = computed(() => info.value)
export const repoInfoLoading = computed(() => infoLoading.value)
export const repoInfoError = computed(() => infoError.value)

/** A pinned project stays on top; the rest keep the backend's most-recently-used order. */
export const sortedProjects = computed(() => [
  ...state.value.projects.filter(project => project.pinned),
  ...state.value.projects.filter(project => !project.pinned),
])

function adopt(next: State | null): void {
  state.value = next ?? { active: '', projects: [] }
  loaded.value = true
}

export async function loadProjects(bridge: DesktopBridge): Promise<void> {
  adopt(await bridge.projects.list())
}

/** Reads the active project's branches, commits and worktrees for the home page and the rail. */
export async function loadRepoInfo(bridge: DesktopBridge): Promise<void> {
  const id = state.value.active
  if (!id) {
    info.value = null
    return
  }
  infoLoading.value = true
  infoError.value = undefined
  try {
    info.value = await bridge.git.repoInfo(id)
  }
  catch (error) {
    infoError.value = errorMessage(error)
  }
  finally {
    infoLoading.value = false
  }
}

/** A trailing debounce for file-watch bursts: one read per burst, not per event. */
let refreshTimer: ReturnType<typeof setTimeout> | undefined

/**
 * The file watcher's "something changed" read. It refreshes only the active project -
 * the watcher watches nothing else, so no other rail entry can have moved - and patches
 * the rail from the same read, rather than re-describing every registered project per
 * save (each describe is a dozen `git` runs, and editors save in bursts).
 */
export function refreshActiveProject(bridge: DesktopBridge): void {
  clearTimeout(refreshTimer)
  refreshTimer = setTimeout(() => {
    refreshTimer = undefined
    void loadRepoInfo(bridge).then(() => {
      const current = info.value
      if (!current)
        return
      state.value = {
        ...state.value,
        projects: state.value.projects.map(project => project.id === state.value.active
          ? {
              ...project,
              currentBranch: current.currentBranch,
              defaultBranch: current.defaultBranch,
              dirtyFiles: current.dirtyFiles,
              github: current.github,
              worktrees: listOf(current.worktrees),
            }
          : project),
      }
    })
  }, 250)
}

/** Adds (or switches to) a repository and makes it the one on screen. */
export async function openRepository(bridge: DesktopBridge, path: string): Promise<Project | null> {
  const project = await bridge.projects.add(path)
  if (!project)
    return null
  await loadProjects(bridge)
  await activateProject(bridge, project.id)
  return project
}

/** Asks for a directory with the system's own picker; `null` when the user cancels. */
export async function pickRepository(bridge: DesktopBridge): Promise<Project | null> {
  const project = await bridge.projects.pickAndAdd()
  if (!project)
    return null
  await loadProjects(bridge)
  await activateProject(bridge, project.id)
  return project
}

export async function activateProject(bridge: DesktopBridge, id: string): Promise<void> {
  const project = await bridge.projects.setActive(id)
  if (!project) {
    await loadProjects(bridge)
    return
  }
  // The backend answers with the refreshed entry, so the rail updates without a second read.
  state.value = { active: project.id, projects: state.value.projects.map(item => item.id === project.id ? project : item) }
  if (!state.value.projects.some(item => item.id === project.id))
    await loadProjects(bridge)
  await loadRepoInfo(bridge)
}

/** Reviews another worktree of the same repository: the project is the repository, not the checkout. */
export async function switchWorktree(bridge: DesktopBridge, projectID: string, path: string): Promise<void> {
  await bridge.projects.setWorktree(projectID, path)
  await loadProjects(bridge)
  await loadRepoInfo(bridge)
}

export async function removeProject(bridge: DesktopBridge, id: string): Promise<void> {
  await bridge.projects.remove(id)
  await loadProjects(bridge)
  if (state.value.active === id || !state.value.active)
    info.value = null
  await loadRepoInfo(bridge)
}

export async function pinProject(bridge: DesktopBridge, id: string, pinned: boolean): Promise<void> {
  await bridge.projects.pin(id, pinned)
  await loadProjects(bridge)
}

/** The GitHub repository the active project's remotes point at, when they point at one. */
export const activeGithub = computed(() => activeProject.value?.github ?? info.value?.github ?? null)

/** Worktrees of the active project, as `git worktree list` reports them. */
export const worktrees = computed(() => listOf(info.value?.worktrees))
