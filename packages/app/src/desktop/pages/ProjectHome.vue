<script setup lang="ts">
import type { RefSuggestion } from '../../components/RefAutocomplete.vue'
import ActionButton from '@antfu/design/components/Action/ActionButton.vue'
import FeedbackEmptyState from '@antfu/design/components/Feedback/FeedbackEmptyState.vue'
import FeedbackLoading from '@antfu/design/components/Feedback/FeedbackLoading.vue'
import { computed, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import DiffPill from '../../components/DiffPill.vue'
import RefAutocomplete from '../../components/RefAutocomplete.vue'
import { useDocumentTitle } from '../../composables/useDocumentTitle'
import { routeForPage } from '../../local/pages'
import { desktopBridge } from '../bridge'
import {
  activeGithub,
  activeProject,
  loadRepoInfo,
  pickRepository,
  projectsLoaded,
  repoInfo,
  repoInfoError,
  repoInfoLoading,
  switchWorktree,
  worktrees,
} from '../projects'

/**
 * A project's home: what a launch lands on. It answers "what can I review here" in one
 * screen - the uncommitted changes, every branch against the default one, the recent
 * commits, the checkouts - and hands off to the diff page, which is the same page a GitHub
 * pull request opens (`plans/12-mygo-desktop-acp.md`).
 */
const router = useRouter()

/** Branches listed; the rest stay reachable by typing them into the compare form. */
const BRANCH_LIMIT = 12

const project = computed(() => activeProject.value)
const info = computed(() => repoInfo.value)
const github = computed(() => activeGithub.value)
const busy = ref(false)

const base = ref('')
const head = ref('')
const suggestions = computed<RefSuggestion[]>(() => [
  ...(info.value?.branches ?? []).map(name => ({ name, kind: 'branch' as const })),
  ...(info.value?.tags ?? []).map(name => ({ name, kind: 'tag' as const })),
])
const branches = computed(() => (info.value?.branches ?? [])
  .filter(name => name !== info.value?.defaultBranch?.name && name !== info.value?.currentBranch)
  .slice(0, BRANCH_LIMIT))
const commits = computed(() => (info.value?.commits ?? []).slice(0, 8))

onMounted(async () => {
  if (!project.value)
    return
  await loadRepoInfo(desktopBridge)
  base.value ||= info.value?.defaultBranch?.ref ?? ''
  head.value ||= info.value?.currentBranch ?? ''
})

/** The first launch: the system's picker, because a path typed by hand is a path not checked. */
const opening = ref(false)

async function open() {
  opening.value = true
  try {
    const picked = await pickRepository(desktopBridge)
    if (picked)
      await loadRepoInfo(desktopBridge)
  }
  finally {
    opening.value = false
  }
}

async function refresh() {
  await loadRepoInfo(desktopBridge)
}

async function openWorktree() {
  await refresh()
  await router.push(routeForPage({ kind: 'worktree' }))
}

function compare() {
  if (!base.value.trim() || !head.value.trim())
    return
  void router.push(routeForPage({ kind: 'compare', range: `${base.value.trim()}...${head.value.trim()}` }))
}

async function useContext(path: string) {
  if (!project.value)
    return
  busy.value = true
  try {
    await switchWorktree(desktopBridge, project.value.id, path)
  }
  finally {
    busy.value = false
  }
}

useDocumentTitle(() => project.value?.name)
</script>

<template>
  <div class="min-h-full flex flex-col">
    <!-- Nothing is open yet: one thing to do, and no chrome pretending otherwise. -->
    <template v-if="projectsLoaded && !project">
      <div class="mxa max-w-lg w-full flex flex-1 flex-col items-center justify-center gap-3 px-6 py-16 text-center">
        <span class="i-ph:git-branch-duotone text-3xl op-fade" aria-hidden="true" />
        <h1 class="text-lg font-medium">
          {{ $t('desktop.rail.empty') }}
        </h1>
        <p class="text-sm op-fade">
          {{ $t('desktop.rail.emptyHint') }}
        </p>
        <ActionButton variant="primary" icon="i-ph:folder-open-duotone" :disabled="opening" @click="open">
          {{ $t('desktop.rail.open') }}
        </ActionButton>
      </div>
    </template>

    <template v-else>
      <header class="flex flex-col gap-2 border-b border-base px-6 py-4">
        <div class="flex items-center gap-2">
          <h1 class="truncate text-lg font-medium">
            {{ project?.name ?? '' }}
          </h1>
          <span v-if="project?.currentBranch" class="rounded-full bg-hover px-2 py-0.5 text-xs font-mono op-fade">
            {{ project.currentBranch }}
          </span>
          <span class="flex-1" />
          <ActionButton icon="i-ph:arrows-clockwise-duotone" :disabled="repoInfoLoading" @click="refresh">
            {{ $t('desktop.home.refresh') }}
          </ActionButton>
        </div>
        <p class="truncate text-xs font-mono op-fade">
          {{ project?.path }}
        </p>
      </header>

      <div v-if="repoInfoLoading && !info" class="p-6">
        <FeedbackLoading :text="$t('desktop.home.loading')" />
      </div>

      <FeedbackEmptyState v-else-if="repoInfoError" icon="i-ph:warning-duotone" :title="$t('desktop.home.failed')">
        <template #hint>
          {{ repoInfoError }}
        </template>
        <template #actions>
          <ActionButton variant="primary" @click="refresh">
            {{ $t('common.retry') }}
          </ActionButton>
        </template>
      </FeedbackEmptyState>

      <div v-else class="flex flex-col gap-8 px-6 py-6">
        <!-- The two things a review usually starts from: what is uncommitted, and what a
           branch adds since it forked from the default one. -->
        <section class="flex flex-wrap items-center gap-2">
          <DiffPill :to="routeForPage({ kind: 'worktree' })" :parent="$t('desktop.home.workingTree')" :title="$t('desktop.home.workingTree')">
            <span v-if="info?.dirtyFiles" class="rounded-full bg-warning-500/15 px-1.5 text-xs color-warning">
              {{ info.dirtyFiles }}
            </span>
          </DiffPill>
          <DiffPill
            v-if="info?.defaultBranch && info.currentBranch && info.currentBranch !== info.defaultBranch.name"
            :to="routeForPage({ kind: 'branch', branch: info.currentBranch })"
            :parent="info.currentBranch"
          >
            <span class="text-xs op-fade">{{ $t('desktop.home.against', { base: info.defaultBranch.ref }) }}</span>
          </DiffPill>
          <ActionButton variant="text" icon="i-ph:git-diff-duotone" @click="openWorktree">
            {{ $t('desktop.home.workingTree') }}
          </ActionButton>
        </section>

        <section class="flex flex-col gap-3">
          <h2 class="text-xs font-mono op-fade">
            {{ $t('desktop.home.compare') }}
          </h2>
          <form class="max-w-2xl flex items-stretch gap-2" @submit.prevent="compare">
            <RefAutocomplete v-model="base" :suggestions="suggestions" :placeholder="$t('desktop.home.base')" icon="i-ph:git-branch-duotone" class="flex-1" />
            <span class="self-center font-mono op-fade" aria-hidden="true">...</span>
            <RefAutocomplete v-model="head" :suggestions="suggestions" :placeholder="$t('desktop.home.head')" class="flex-1" />
            <ActionButton
              type="submit"
              variant="primary"
              icon="i-ph:arrow-right-bold"
              :disabled="!base.trim() || !head.trim()"
            >
              {{ $t('desktop.home.compare') }}
            </ActionButton>
          </form>
        </section>

        <section class="flex flex-col gap-3">
          <h2 class="text-xs font-mono op-fade">
            {{ $t('desktop.home.branches') }}
          </h2>
          <div v-if="!branches.length" class="text-sm op-fade">
            {{ $t('desktop.home.branchesEmpty') }}
          </div>
          <div v-else class="flex flex-wrap gap-2">
            <DiffPill
              v-for="branch in branches"
              :key="branch"
              :to="routeForPage({ kind: 'branch', branch })"
              :parent="branch"
            >
              <span v-if="info?.defaultBranch" class="text-xs op-fade">
                {{ $t('desktop.home.against', { base: info.defaultBranch.ref }) }}
              </span>
            </DiffPill>
          </div>
        </section>

        <section class="flex flex-col gap-3">
          <h2 class="text-xs font-mono op-fade">
            {{ $t('desktop.home.commits') }}
          </h2>
          <div v-if="!commits.length" class="text-sm op-fade">
            {{ $t('desktop.home.commitsEmpty') }}
          </div>
          <ul v-else class="flex flex-col">
            <li v-for="commit in commits" :key="commit.sha">
              <RouterLink
                :to="routeForPage({ kind: 'commit', sha: commit.sha })"
                class="flex items-baseline gap-2 rounded-md px-2 py-1.5 text-sm transition hover:bg-hover"
              >
                <span class="shrink-0 text-xs font-mono op-fade">{{ commit.sha.slice(0, 7) }}</span>
                <span class="truncate">{{ commit.message.split('\n')[0] }}</span>
              </RouterLink>
            </li>
          </ul>
        </section>

        <section v-if="worktrees.length > 1" class="flex flex-col gap-3">
          <h2 class="text-xs font-mono op-fade">
            {{ $t('desktop.home.checkouts') }}
          </h2>
          <ul class="flex flex-col">
            <li v-for="worktree in worktrees" :key="worktree.path">
              <button
                type="button"
                class="w-full flex items-baseline gap-2 rounded-md px-2 py-1.5 text-left text-sm transition hover:bg-hover"
                :class="worktree.path === project?.path ? 'bg-hover' : ''"
                :disabled="busy || worktree.path === project?.path"
                @click="useContext(worktree.path)"
              >
                <span class="i-ph:git-branch-duotone shrink-0 op-fade" aria-hidden="true" />
                <span class="shrink-0 text-xs font-mono">{{ worktree.branch || worktree.head?.slice(0, 7) }}</span>
                <span class="truncate text-xs op-fade">{{ worktree.path }}</span>
              </button>
            </li>
          </ul>
        </section>

        <section class="flex flex-col gap-3">
          <h2 class="text-xs font-mono op-fade">
            {{ $t('desktop.home.github') }}
          </h2>
          <div v-if="github" class="flex flex-wrap items-center gap-2">
            <ActionButton
              variant="primary"
              icon="i-ph:git-pull-request-duotone"
              @click="router.push(`/gh/${github.owner}/${github.repo}`)"
            >
              {{ $t('desktop.home.pullRequests') }}
            </ActionButton>
            <a
              :href="`https://github.com/${github.owner}/${github.repo}`"
              target="_blank"
              rel="noopener"
              class="text-sm text-primary hover:underline"
            >{{ $t('desktop.home.openOnGithub', { repo: `${github.owner}/${github.repo}` }) }}</a>
          </div>
          <p v-else class="max-w-xl text-sm op-fade">
            {{ $t('desktop.home.noGithub') }}
          </p>
        </section>
      </div>
    </template>

    <span class="flex-1" />
  </div>
</template>
