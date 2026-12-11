<script setup lang="ts">
import type { AgentMessage } from '@earendil-works/pi-agent-core'
import ActionButton from '@antfu/design/components/Action/ActionButton.vue'
import FeedbackEmptyState from '@antfu/design/components/Feedback/FeedbackEmptyState.vue'
import { Markdown } from '@comark/vue'
import { useResizeObserver } from '@vueuse/core'
import { computed, ref, useTemplateRef } from 'vue'
import { buildAnalysisTimeline } from './analysis-timeline'
import AnalysisThinkingBlock from './AnalysisThinkingBlock.vue'
import AnalysisToolCard from './AnalysisToolCard.vue'

const props = defineProps<{
  messages: AgentMessage[]
  isRunning: boolean
  progressMessage?: string
  checkpointSavedAt?: number
  checkpointStep?: number
}>()

const entries = computed(() => buildAnalysisTimeline(props.messages, props.isRunning))

const listEl = useTemplateRef<HTMLDivElement>('listEl')
const contentEl = useTemplateRef<HTMLDivElement>('contentEl')
const stuckToBottom = ref(true)

function onScroll() {
  const el = listEl.value
  if (el)
    stuckToBottom.value = el.scrollHeight - el.scrollTop - el.clientHeight < 48
}

function jumpToBottom() {
  stuckToBottom.value = true
  if (listEl.value)
    listEl.value.scrollTop = listEl.value.scrollHeight
}

useResizeObserver(contentEl, () => {
  if (stuckToBottom.value && listEl.value)
    listEl.value.scrollTop = listEl.value.scrollHeight
})

const formattedCheckpointTime = computed(() => {
  if (!props.checkpointSavedAt)
    return ''
  return new Date(props.checkpointSavedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
})
</script>

<template>
  <div class="relative min-h-0 flex flex-1 flex-col overflow-hidden border border-base rounded-lg bg-base">
    <div
      ref="listEl"
      class="min-h-64 min-w-0 flex-1 overflow-y-auto overscroll-contain p-4"
      @scroll="onScroll"
    >
      <div ref="contentEl" class="flex flex-col gap-2.5">
        <FeedbackEmptyState
          v-if="entries.length === 0 && !isRunning"
          icon="i-ph:sparkle-duotone"
          :title="$t('analyze.emptyTitle')"
        >
          <template #hint>
            {{ $t('analyze.emptyHint') }}
          </template>
        </FeedbackEmptyState>

        <template v-for="entry in entries" :key="entry.id">
          <AnalysisThinkingBlock
            v-if="entry.kind === 'thinking'"
            :text="entry.text"
            :streaming="entry.streaming"
          />

          <AnalysisToolCard
            v-else-if="entry.kind === 'tool'"
            :category="entry.category"
            :name="entry.name"
            :title="entry.title"
            :summary="entry.summary"
            :paths="entry.paths"
            :input-preview="entry.inputPreview"
            :output-preview="entry.outputPreview"
            :status="entry.status"
            :duration-ms="entry.durationMs"
            :error="entry.error"
          />

          <div
            v-else-if="entry.kind === 'validation'"
            class="flex items-start gap-2 border rounded-lg px-3 py-2 text-xs"
            :class="entry.ok
              ? 'border-green-500/30 bg-green-500/8 text-green-700 dark:text-green-400'
              : 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-400'"
          >
            <span
              :class="entry.ok ? 'i-ph:check-circle-duotone' : 'i-ph:warning-duotone'"
              class="mt-0.5 shrink-0 text-sm"
              aria-hidden="true"
            />
            <span class="whitespace-pre-wrap break-words">{{ entry.message }}</span>
          </div>

          <div
            v-else-if="entry.kind === 'assistantError'"
            class="flex items-start gap-2 border border-red-500/30 rounded-lg bg-red-500/8 px-3 py-2 text-xs text-red-600 dark:text-red-400"
          >
            <span class="i-ph:warning-circle-duotone mt-0.5 shrink-0 text-sm" aria-hidden="true" />
            <span class="whitespace-pre-wrap break-words">{{ entry.message }}</span>
          </div>

          <div v-else-if="entry.kind === 'text'" class="bg-raised/30 border border-base rounded-lg px-3 py-2.5 text-sm">
            <Suspense>
              <Markdown :value="entry.text" :streaming="entry.streaming" class="chat-markdown min-w-0" />
            </Suspense>
          </div>
        </template>

        <div
          v-if="checkpointSavedAt && !isRunning"
          class="my-1 flex items-center gap-2 text-xs op-mute"
        >
          <span class="bg-border h-px flex-1" />
          <span class="i-ph:bookmark-simple-duotone shrink-0 text-sm" aria-hidden="true" />
          <span>{{ $t('analyze.checkpointSaved', { step: checkpointStep ?? 0, time: formattedCheckpointTime }) }}</span>
          <span class="bg-border h-px flex-1" />
        </div>

        <div v-if="isRunning" class="flex items-center gap-2 px-1 pt-1 text-xs op-fade" role="status">
          <span class="i-ph:spinner-duotone animate-spin text-sm text-primary-500" aria-hidden="true" />
          <span>{{ progressMessage ?? $t('analyze.starting') }}</span>
        </div>
      </div>
    </div>

    <div v-if="!stuckToBottom && entries.length > 0" class="pointer-events-none absolute bottom-3 right-4">
      <ActionButton
        class="pointer-events-auto shadow-md"
        size="sm"
        icon="i-ph:arrow-down"
        @click="jumpToBottom"
      >
        {{ $t('analyze.jumpToLatest') }}
      </ActionButton>
    </div>
  </div>
</template>
