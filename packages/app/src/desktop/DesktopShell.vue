<script setup lang="ts">
import type { Project } from './mygo'
import ActionIconButton from '@antfu/design/components/Action/ActionIconButton.vue'
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRouter } from 'vue-router'
import { useAppContext } from '../app-context'
import { desktopBridge, errorMessage } from './bridge'
import { activateProject, activeProjectID, pinProject, projects, projectsLoaded, removeProject } from './projects'

/**
 * The desktop app's frame: the project rail on the left, the page on the right. It is the
 * app's whole navigation - there is no landing page, because a first launch's job is to get
 * a repository into this list, and every later launch restores the one that was open.
 */
const router = useRouter()
const { t } = useI18n()
const { analysisRuns } = useAppContext()
const busy = ref(false)
const error = ref<string>()
const backgroundRunningCount = computed(() => analysisRuns?.runningCount() ?? 0)

const rail = computed(() => projects.value)

/** The system's own picker: the app never asks the user to type a path it could not verify. */
async function open() {
  busy.value = true
  error.value = undefined
  try {
    const project = await desktopBridge.projects.pickAndAdd()
    if (!project)
      return
    await activateProject(desktopBridge, project.id)
    await router.push('/')
  }
  catch (err) {
    error.value = `${t('desktop.rail.open')} ${errorMessage(err)}`
  }
  finally {
    busy.value = false
  }
}

async function show(project: Project) {
  if (project.missing)
    return
  await activateProject(desktopBridge, project.id)
  await router.push('/')
}

async function togglePin(project: Project) {
  await pinProject(desktopBridge, project.id, !project.pinned)
}

/** Forgets the project, never anything on disk; a removed project's cache stays in its repo. */
async function forget(project: Project) {
  await removeProject(desktopBridge, project.id)
  if (!activeProjectID.value)
    await router.push('/')
}
</script>

<template>
  <!-- The window scrolls, never an inner container: the diff page's virtualizer reads
       `window.scrollY`, so an `overflow` wrapper here would freeze its render window. -->
  <div class="min-h-screen flex bg-base color-base">
    <aside class="bg-raised/40 sticky top-0 h-screen w-64 flex shrink-0 flex-col border-r border-base">
      <div class="flex items-center gap-2 px-3 py-3">
        <span class="text-sm font-medium">pulls.review</span>
        <span
          v-if="backgroundRunningCount > 0"
          class="flex items-center gap-1 rounded-full bg-primary-500/15 px-1.5 py-0.5 text-[11px] text-primary-600 dark:text-primary-400"
          :title="$t('analyze.runningBackground', { n: backgroundRunningCount }, backgroundRunningCount)"
        >
          <span class="i-ph:spinner-duotone animate-spin text-xs" aria-hidden="true" />
          <span class="font-mono">{{ backgroundRunningCount }}</span>
        </span>
        <span class="flex-1" />
        <ActionIconButton
          icon="i-ph:folder-plus-duotone"
          :label="$t('desktop.rail.open')"
          :tooltip="$t('desktop.rail.open')"
          compact
          :disabled="busy"
          @click="open"
        />
      </div>

      <p v-if="error" class="px-3 pb-2 text-xs color-warning">
        {{ error }}
      </p>

      <p v-if="!projectsLoaded" class="px-3 py-2 text-xs op-fade">
        {{ $t('desktop.rail.loading') }}
      </p>

      <div v-else-if="!rail.length" class="flex flex-col gap-2 px-3 py-6 text-sm">
        <p class="color-muted">
          {{ $t('desktop.rail.empty') }}
        </p>
        <p class="text-xs op-fade">
          {{ $t('desktop.rail.emptyHint') }}
        </p>
      </div>

      <nav class="flex-1 overflow-y-auto px-1.5 py-1">
        <div
          v-for="project in rail"
          :key="project.id"
          class="group relative flex flex-col gap-0.5 rounded-md px-2 py-1.5 transition hover:bg-hover"
          :class="project.id === activeProjectID ? 'bg-hover' : ''"
        >
          <button
            type="button"
            class="w-full flex items-center gap-1.5 text-left text-sm outline-none"
            :disabled="project.missing"
            :title="project.missing ? $t('desktop.rail.missing') : project.path"
            @click="show(project)"
          >
            <span
              class="shrink-0"
              :class="project.missing ? 'i-ph:warning-duotone color-warning' : 'i-ph:git-branch-duotone op-fade'"
              aria-hidden="true"
            />
            <span class="truncate" :class="project.missing ? 'op-fade line-through' : ''">{{ project.name }}</span>
            <span v-if="project.github" class="i-ph:github-logo-duotone shrink-0 text-xs op-fade" aria-hidden="true" />
          </button>
          <div class="flex items-center gap-1.5 pl-5 text-xs op-fade">
            <span class="truncate font-mono">{{ project.currentBranch || $t('desktop.rail.detached') }}</span>
            <span v-if="project.dirtyFiles" class="shrink-0 rounded-full bg-warning-500/15 px-1.5 color-warning">
              {{ project.dirtyFiles }}
            </span>
            <span v-if="project.worktrees.length > 1" class="shrink-0">
              {{ $t('desktop.rail.checkouts', { n: project.worktrees.length }) }}
            </span>
          </div>
          <div class="absolute right-1 top-1 hidden items-center gap-0.5 group-hover:flex">
            <ActionIconButton
              :icon="project.pinned ? 'i-ph:push-pin-fill' : 'i-ph:push-pin-duotone'"
              :label="project.pinned ? $t('desktop.rail.unpin') : $t('desktop.rail.pin')"
              compact
              @click.stop="togglePin(project)"
            />
            <ActionIconButton
              icon="i-ph:x-duotone"
              :label="$t('desktop.rail.remove')"
              compact
              @click.stop="forget(project)"
            />
          </div>
        </div>
      </nav>
    </aside>

    <div class="min-w-0 flex-1">
      <RouterView />
    </div>
  </div>
</template>
