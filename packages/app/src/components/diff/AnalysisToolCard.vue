<script setup lang="ts">
import type { ToolCategory, ToolStatus } from './analysis-timeline'
import DisplayDuration from '@antfu/design/components/Display/DisplayDuration.vue'
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'

const props = defineProps<{
  category: ToolCategory
  name: string
  title: string
  summary: string
  paths: string[]
  inputPreview?: string
  outputPreview?: string
  status: ToolStatus
  durationMs?: number
  error?: string
}>()

const { t } = useI18n()
const expanded = ref(props.status === 'failed')

const categoryIcon = computed(() => {
  switch (props.category) {
    case 'read': return 'i-ph:file-code-duotone'
    case 'search': return 'i-ph:magnifying-glass-duotone'
    case 'command': return 'i-ph:terminal-window-duotone'
    case 'grouping': return 'i-ph:tree-structure-duotone'
    default: return 'i-ph:wrench-duotone'
  }
})

const statusIcon = computed(() => {
  if (props.status === 'running')
    return 'i-ph:spinner-duotone animate-spin text-primary-500'
  if (props.status === 'failed')
    return 'i-ph:warning-circle-duotone text-red-500'
  return 'i-ph:check-circle-duotone text-green-600 dark:text-green-400'
})

const displayLabel = computed(() => {
  if (props.name === 'read_diffs')
    return t('chat.readFiles', { n: props.paths.length }, props.paths.length)
  if (props.name === 'submit_grouping' || props.name === 'submit_delta')
    return t('chat.submittingGrouping')
  if (props.name === 'update_grouping')
    return t('chat.updatingGrouping')
  return props.title || props.name
})

const hasDetails = computed(() =>
  Boolean(props.inputPreview || props.outputPreview || props.error || props.paths.length > 1),
)
</script>

<template>
  <div
    class="border rounded-lg transition-colors"
    :class="status === 'failed' ? 'border-red-500/35 bg-red-500/5' : 'border-base bg-base'"
  >
    <component
      :is="hasDetails ? 'button' : 'div'"
      :type="hasDetails ? 'button' : undefined"
      class="w-full flex items-center gap-2 px-3 py-2 text-left text-xs"
      :class="hasDetails ? 'cursor-pointer hover:bg-hover/60' : ''"
      :aria-expanded="hasDetails ? expanded : undefined"
      @click="hasDetails && (expanded = !expanded)"
    >
      <span :class="statusIcon" class="shrink-0 text-sm" aria-hidden="true" />
      <span :class="categoryIcon" class="shrink-0 text-sm op-fade" aria-hidden="true" />
      <span class="shrink-0 color-base font-medium">
        {{ displayLabel }}
      </span>
      <span
        v-if="summary && summary !== displayLabel"
        class="min-w-0 flex-1 truncate font-mono op-fade"
        :title="summary"
      >
        {{ summary }}
      </span>
      <span v-else class="flex-1" />
      <DisplayDuration v-if="durationMs !== undefined && durationMs > 0" :ms="durationMs" class="shrink-0 text-[11px] op-mute" />
      <span
        v-if="hasDetails"
        :class="expanded ? 'i-ph:caret-up' : 'i-ph:caret-down'"
        class="shrink-0 op-mute"
        aria-hidden="true"
      />
    </component>

    <div v-if="expanded && hasDetails" class="flex flex-col gap-2 border-t border-base px-3 py-2.5 text-xs">
      <div v-if="paths.length > 0" class="flex flex-wrap gap-1">
        <span
          v-for="path in paths"
          :key="path"
          class="max-w-full truncate border border-base rounded bg-code px-1.5 py-0.5 text-[11px] font-mono"
          :title="path"
        >
          {{ path }}
        </span>
      </div>

      <div v-if="inputPreview && !(paths.length === 1 && inputPreview === paths[0])" class="flex flex-col gap-1">
        <span class="text-[11px] font-medium op-mute">{{ $t('analyze.toolInput') }}</span>
        <pre class="max-h-40 overflow-auto whitespace-pre-wrap break-all border border-base rounded bg-code p-2 text-[11px] font-mono">{{ inputPreview }}</pre>
      </div>

      <div v-if="error" class="flex flex-col gap-1">
        <span class="text-[11px] text-red-600 font-medium dark:text-red-400">{{ $t('analyze.toolError') }}</span>
        <pre class="max-h-48 overflow-auto whitespace-pre-wrap break-words border border-red-500/25 rounded bg-red-500/5 p-2 text-[11px] text-red-600 font-mono dark:text-red-400">{{ error }}</pre>
      </div>

      <div v-else-if="outputPreview" class="flex flex-col gap-1">
        <span class="text-[11px] font-medium op-mute">{{ $t('analyze.toolOutput') }}</span>
        <pre class="max-h-56 overflow-auto whitespace-pre-wrap break-words border border-base rounded bg-code p-2 text-[11px] font-mono op-fade">{{ outputPreview }}</pre>
      </div>
    </div>
  </div>
</template>
