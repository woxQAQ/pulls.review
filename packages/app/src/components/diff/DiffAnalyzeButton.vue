<script setup lang="ts">
import type { DiffsStore } from '../../stores/types'
import ActionButton from '@antfu/design/components/Action/ActionButton.vue'
import ActionIconButton from '@antfu/design/components/Action/ActionIconButton.vue'
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { openSettings } from '../../state/settingsModal'

const props = defineProps<{
  store: DiffsStore
  document?: Document | ShadowRoot
  analysisOpen?: boolean
}>()

const emit = defineEmits<{
  openAnalysis: []
}>()

const { t } = useI18n()

// Only rendered when `store.llm` is set - `DiffsHeader` gates on it.
const llm = computed(() => props.store.llm!)
const hasAiResult = computed(() => props.store.aiResult !== undefined)
// Running, paused/resumable, or failed: clicking opens the dedicated full-page analysis view.
const hasActiveStatus = computed(() => llm.value.isAnalyzing || llm.value.canResume || llm.value.error !== undefined)
const canViewTrace = computed(() => !hasActiveStatus.value && llm.value.hasTrace && hasAiResult.value)

const icon = computed(() => {
  if (llm.value.isAnalyzing)
    return 'i-ph:spinner-duotone animate-spin'
  if (llm.value.canResume)
    return 'i-ph:play-circle-duotone text-amber-600 dark:text-amber-400'
  if (llm.value.error)
    return `i-ph:warning-circle-duotone ${hasAiResult.value ? 'text-red-500' : 'text-red-100'}`
  return 'i-ph:sparkle-duotone'
})

const label = computed(() => {
  if (llm.value.isAnalyzing)
    return t('analyze.analyzing')
  if (llm.value.canResume)
    return t('analyze.resume')
  if (llm.value.error)
    return t('analyze.failed')
  return hasAiResult.value ? t('analyze.reanalyze') : t('analyze.withAi')
})

const title = computed(() => {
  if (llm.value.isAnalyzing)
    return llm.value.progress?.message ?? t('analyze.analyzing')
  if (llm.value.canResume)
    return t('analyze.pausedBanner', { step: llm.value.step })
  if (llm.value.error)
    return t('analyze.failedTitle', { message: llm.value.error.message })
  return undefined
})

function onClick() {
  emit('openAnalysis')
  if (!hasActiveStatus.value)
    void llm.value.reanalyze()
}
</script>

<template>
  <ActionButton
    v-if="!llm.isSetup"
    class="shrink-0 text-xs shadow"
    size="sm"
    icon="i-ph:key-duotone"
    variant="primary"
    @click="openSettings('ai')"
  >
    {{ $t('analyze.setupKeys') }}
  </ActionButton>
  <div v-else class="flex shrink-0 items-center gap-1">
    <ActionButton
      v-if="!hasAiResult || hasActiveStatus || store.analyzeMode !== 'rule-based'"
      class="shrink-0 text-xs"
      :variant="hasAiResult && !llm.canResume ? 'text' : 'primary'"
      :icon="icon"
      :title="title"
      @click="onClick"
    >
      {{ label }}
    </ActionButton>
    <ActionIconButton
      v-if="canViewTrace && !analysisOpen"
      compact
      icon="i-ph:clock-counter-clockwise-duotone"
      :label="$t('analyze.viewTrace')"
      :tooltip="$t('analyze.viewTrace')"
      @click="emit('openAnalysis')"
    />
  </div>
</template>
