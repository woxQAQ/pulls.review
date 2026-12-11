<script setup lang="ts">
import type { DiffsStore } from '../../stores/types'
import ActionButton from '@antfu/design/components/Action/ActionButton.vue'
import DisplayDuration from '@antfu/design/components/Display/DisplayDuration.vue'
import { computed } from 'vue'

const props = defineProps<{
  store: DiffsStore
}>()

const emit = defineEmits<{
  open: []
}>()

const llm = computed(() => props.store.llm!)
const visible = computed(() => llm.value.isAnalyzing || llm.value.canResume || llm.value.error !== undefined)

async function quickResume() {
  if (llm.value.resumeDrift?.hasDrift) {
    emit('open')
    return
  }
  emit('open')
  await llm.value.resume()
}
</script>

<template>
  <div
    v-if="visible"
    class="flex flex-wrap items-center justify-between gap-3 border rounded-lg px-3.5 py-2 text-sm"
    :class="llm.error && !llm.isAnalyzing
      ? 'border-red-500/30 bg-red-500/8 text-red-700 dark:text-red-400'
      : llm.canResume
        ? 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-400'
        : 'border-blue-500/30 bg-blue-500/10 text-blue-700 dark:text-blue-400'"
  >
    <div class="min-w-0 flex flex-1 items-center gap-2">
      <span
        class="shrink-0 text-base"
        :class="llm.isAnalyzing
          ? 'i-ph:spinner-duotone animate-spin'
          : llm.error
            ? 'i-ph:warning-circle-duotone'
            : 'i-ph:pause-circle-duotone'"
        aria-hidden="true"
      />
      <span v-if="llm.isAnalyzing" class="min-w-0 truncate">
        {{ llm.progress?.message ?? $t('analyze.starting') }}
      </span>
      <span v-else-if="llm.error" class="min-w-0 truncate">
        {{ llm.error.message }}
      </span>
      <span v-else-if="llm.canResume" class="min-w-0 truncate">
        {{ $t('analyze.pausedBanner', { step: llm.step }) }}
      </span>
      <DisplayDuration
        v-if="llm.elapsedMs > 0"
        :ms="llm.elapsedMs"
        class="shrink-0 text-xs op-fade"
      />
    </div>

    <div class="flex shrink-0 items-center gap-1.5">
      <template v-if="llm.isAnalyzing">
        <ActionButton size="sm" variant="primary" icon="i-ph:arrows-out-simple-duotone" @click="emit('open')">
          {{ $t('analyze.openWorkspace') }}
        </ActionButton>
        <ActionButton size="sm" icon="i-ph:pause-duotone" @click="llm.pause()">
          {{ $t('analyze.pause') }}
        </ActionButton>
      </template>

      <template v-else-if="llm.canResume">
        <ActionButton size="sm" variant="primary" icon="i-ph:play-duotone" @click="quickResume">
          {{ $t('analyze.resume') }}
        </ActionButton>
        <ActionButton size="sm" @click="emit('open')">
          {{ $t('analyze.openWorkspace') }}
        </ActionButton>
        <ActionButton size="sm" variant="text" @click="llm.discardCheckpoint()">
          {{ $t('common.dismiss') }}
        </ActionButton>
      </template>

      <template v-else>
        <ActionButton size="sm" variant="primary" icon="i-ph:arrow-clockwise-duotone" @click="emit('open'); llm.reanalyze()">
          {{ $t('common.rerun') }}
        </ActionButton>
        <ActionButton size="sm" @click="emit('open')">
          {{ $t('analyze.openWorkspace') }}
        </ActionButton>
      </template>
    </div>
  </div>
</template>
