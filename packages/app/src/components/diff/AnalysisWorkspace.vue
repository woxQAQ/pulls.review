<script setup lang="ts">
import type { DiffsStore } from '../../stores/types'
import ActionButton from '@antfu/design/components/Action/ActionButton.vue'
import DisplayBadge from '@antfu/design/components/Display/DisplayBadge.vue'
import { Markdown } from '@comark/vue'
import { useEventListener } from '@vueuse/core'
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import AnalysisTelemetrySidebar from './AnalysisTelemetrySidebar.vue'
import AnalysisTimeline from './AnalysisTimeline.vue'

const props = defineProps<{
  store: DiffsStore
}>()

const emit = defineEmits<{
  close: []
  viewResult: []
}>()

const { t } = useI18n()
const llm = computed(() => props.store.llm!)

useEventListener(document, 'keydown', (event: KeyboardEvent) => {
  if (event.key === 'Escape')
    emit('close')
})

const modeBadge = computed(() => {
  if (llm.value.isResumed)
    return { text: t('analyze.mode.resumed'), color: 'blue' }
  if (llm.value.mode === 'delta')
    return { text: t('analyze.mode.delta'), color: 'purple' }
  return { text: t('analyze.mode.full'), color: false as const }
})

const phases = computed(() => {
  const current = llm.value.runState === 'completed'
    ? 3
    : llm.value.phase === 'organizing' || llm.value.phase === 'validating'
      ? 2
      : llm.value.phase === 'exploring'
        ? 1
        : 0
  return [
    { key: 'connecting', label: t('analyze.phase.connecting') },
    { key: 'exploring', label: t('analyze.phase.exploring') },
    { key: 'organizing', label: t('analyze.phase.organizing') },
    { key: 'done', label: t('analyze.phase.done') },
  ].map((step, index) => ({
    ...step,
    state: index < current || (llm.value.runState === 'completed' && index === 3)
      ? 'done'
      : index === current && llm.value.isAnalyzing
        ? 'active'
        : index === current && (llm.value.runState === 'paused' || llm.value.runState === 'failed')
          ? 'paused'
          : 'pending',
  }))
})

const drift = computed(() => llm.value.canResume ? llm.value.resumeDrift : undefined)
const driftFileCount = computed(() => drift.value ? drift.value.added.length + drift.value.modified.length + drift.value.removed.length : 0)

async function handleViewResult() {
  if (props.store.aiResult)
    await props.store.setAnalyzeMode(props.store.aiResult.source)
  emit('viewResult')
}
</script>

<template>
  <section
    class="mxa max-w-500 min-h-full w-full flex flex-col gap-4 px-4 py-4"
    :aria-label="$t('analyze.statusTitle')"
  >
    <!-- Workspace header -->
    <div class="flex flex-wrap items-center justify-between gap-3 border-b border-base pb-3">
      <div class="min-w-0 flex flex-wrap items-center gap-2">
        <ActionButton size="sm" icon="i-ph:arrow-left" @click="emit('close')">
          {{ $t('analyze.backToDiff') }}
        </ActionButton>
        <div class="bg-border h-4 w-px" aria-hidden="true" />
        <span class="i-ph:sparkle-duotone text-base text-primary-500" aria-hidden="true" />
        <h2 class="text-base color-base font-semibold">
          {{ $t('analyze.statusTitle') }}
        </h2>
        <DisplayBadge :text="modeBadge.text" :color="modeBadge.color" />
        <span
          v-if="llm.modelStamp"
          class="max-w-64 truncate border border-base rounded bg-code px-2 py-0.5 text-xs font-mono op-fade"
          :title="llm.modelStamp"
        >
          {{ llm.modelStamp }}
        </span>
      </div>

      <div class="flex flex-wrap items-center gap-2">
        <template v-if="llm.isAnalyzing">
          <ActionButton size="sm" variant="primary" icon="i-ph:pause-duotone" @click="llm.pause()">
            {{ $t('analyze.pause') }}
          </ActionButton>
          <ActionButton size="sm" icon="i-ph:stop-duotone" @click="llm.abort()">
            {{ $t('common.abort') }}
          </ActionButton>
        </template>

        <template v-else-if="llm.canResume">
          <ActionButton
            v-if="!drift?.hasDrift"
            size="sm"
            variant="primary"
            icon="i-ph:play-duotone"
            @click="llm.resume()"
          >
            {{ $t('analyze.resume') }}
          </ActionButton>
          <ActionButton
            size="sm"
            :variant="drift?.severe ? 'primary' : undefined"
            icon="i-ph:arrow-clockwise-duotone"
            @click="llm.reanalyze()"
          >
            {{ $t('analyze.startFresh') }}
          </ActionButton>
          <ActionButton size="sm" variant="text" icon="i-ph:trash-duotone" @click="llm.discardCheckpoint()">
            {{ $t('analyze.discardCheckpoint') }}
          </ActionButton>
        </template>

        <template v-else-if="llm.runState === 'completed' && store.aiResult">
          <ActionButton size="sm" variant="primary" icon="i-ph:tree-structure-duotone" @click="handleViewResult">
            {{ $t('analyze.viewResult') }}
          </ActionButton>
          <ActionButton size="sm" icon="i-ph:arrow-clockwise-duotone" @click="llm.reanalyze()">
            {{ $t('analyze.reanalyze') }}
          </ActionButton>
        </template>

        <template v-else>
          <ActionButton size="sm" variant="primary" icon="i-ph:sparkle-duotone" @click="llm.reanalyze()">
            {{ $t('common.rerun') }}
          </ActionButton>
        </template>
      </div>
    </div>

    <!-- Phase stepper -->
    <ol class="grid grid-cols-2 gap-2 sm:grid-cols-4">
      <li
        v-for="(stepItem, index) in phases"
        :key="stepItem.key"
        class="flex items-center gap-2 border rounded-lg px-3 py-2 text-xs transition-colors"
        :class="stepItem.state === 'active'
          ? 'border-primary-500/40 bg-primary-500/8 color-base font-medium'
          : stepItem.state === 'done'
            ? 'border-base bg-raised/40 color-base'
            : stepItem.state === 'paused'
              ? 'border-amber-500/35 bg-amber-500/8 text-amber-700 dark:text-amber-400 font-medium'
              : 'border-base bg-base op-mute'"
      >
        <span
          class="shrink-0 text-sm"
          :class="stepItem.state === 'done'
            ? 'i-ph:check-circle-duotone text-green-600 dark:text-green-400'
            : stepItem.state === 'active'
              ? 'i-ph:spinner-duotone animate-spin text-primary-500'
              : stepItem.state === 'paused'
                ? 'i-ph:pause-circle-duotone text-amber-600 dark:text-amber-400'
                : 'i-ph:circle'"
          aria-hidden="true"
        />
        <span class="truncate">{{ index + 1 }}. {{ stepItem.label }}</span>
      </li>
    </ol>

    <!-- Drift warning banner when resuming after diff or locale changed -->
    <div
      v-if="drift?.hasDrift"
      class="flex flex-wrap items-center justify-between gap-3 border border-amber-500/35 rounded-lg bg-amber-500/10 px-3.5 py-2.5 text-sm text-amber-700 dark:text-amber-400"
    >
      <div class="flex items-start gap-2">
        <span class="i-ph:warning-duotone mt-0.5 shrink-0 text-base" aria-hidden="true" />
        <div class="flex flex-col gap-0.5">
          <span class="font-medium">
            {{ drift.localeChanged ? $t('analyze.driftLocaleTitle') : $t('analyze.driftTitle', { n: driftFileCount }) }}
          </span>
          <span class="text-xs op-fade">
            {{ drift.severe ? $t('analyze.driftSevereHint') : $t('analyze.driftMinorHint') }}
          </span>
        </div>
      </div>
      <div class="flex flex-wrap items-center gap-2">
        <ActionButton
          size="sm"
          :variant="drift.severe ? undefined : 'primary'"
          icon="i-ph:play-duotone"
          @click="llm.resume({ acceptDrift: true })"
        >
          {{ $t('analyze.resumeWithChanges') }}
        </ActionButton>
        <ActionButton
          size="sm"
          :variant="drift.severe ? 'primary' : undefined"
          icon="i-ph:arrow-clockwise-duotone"
          @click="llm.reanalyze()"
        >
          {{ $t('analyze.startFresh') }}
        </ActionButton>
      </div>
    </div>

    <!-- Error banner -->
    <div
      v-if="llm.error"
      class="flex items-start gap-2.5 border border-red-500/35 rounded-lg bg-red-500/8 px-3.5 py-2.5 text-sm text-red-600 dark:text-red-400"
    >
      <span class="i-ph:warning-circle-duotone mt-0.5 shrink-0 text-base" aria-hidden="true" />
      <div class="min-w-0 flex-1 break-words">
        {{ llm.error.message }}
      </div>
    </div>

    <!-- Completion summary card -->
    <div
      v-if="llm.runState === 'completed' && store.aiResult"
      class="flex flex-wrap items-start justify-between gap-3 border border-green-500/30 rounded-lg bg-green-500/8 px-4 py-3"
    >
      <div class="min-w-0 flex flex-1 flex-col gap-1">
        <div class="flex items-center gap-2 text-sm text-green-700 font-semibold dark:text-green-400">
          <span class="i-ph:check-circle-duotone text-base" aria-hidden="true" />
          <span>{{ $t('analyze.completedTitle', { n: store.aiResult.groups.length }, store.aiResult.groups.length) }}</span>
        </div>
        <Suspense v-if="store.aiResult.overallSummary">
          <Markdown :value="store.aiResult.overallSummary" class="chat-markdown text-xs color-base op-fade" />
        </Suspense>
      </div>
      <ActionButton size="sm" variant="primary" icon="i-ph:tree-structure-duotone" @click="handleViewResult">
        {{ $t('analyze.viewResult') }}
      </ActionButton>
    </div>

    <!-- Main 2-column body -->
    <div class="min-h-0 flex flex-1 flex-col gap-4 lg:flex-row">
      <AnalysisTimeline
        :messages="llm.transcript"
        :is-running="llm.isAnalyzing"
        :progress-message="llm.progress?.message"
        :checkpoint-saved-at="llm.checkpoint?.updatedAt"
        :checkpoint-step="llm.checkpoint?.step"
      />
      <AnalysisTelemetrySidebar class="shrink-0 lg:w-80 xl:w-96" :store="store" />
    </div>
  </section>
</template>
