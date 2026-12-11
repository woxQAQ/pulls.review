<script setup lang="ts">
import { computed, ref } from 'vue'

const props = defineProps<{
  text: string
  streaming?: boolean
}>()

const expanded = ref(false)

const preview = computed(() => {
  const line = props.text.trim().split('\n').find(item => item.trim().length > 0) ?? ''
  return line.length > 140 ? `${line.slice(0, 140)}…` : line
})
</script>

<template>
  <div class="bg-raised/50 border border-base rounded-lg">
    <button
      type="button"
      class="hover:bg-hover/60 w-full flex items-center gap-2 px-3 py-2 text-left text-xs transition-colors"
      :aria-expanded="expanded"
      @click="expanded = !expanded"
    >
      <span
        :class="streaming ? 'i-ph:spinner-duotone animate-spin text-primary-500' : 'i-ph:brain-duotone op-mute'"
        class="shrink-0 text-sm"
        aria-hidden="true"
      />
      <span class="shrink-0 color-base font-medium">
        {{ streaming ? $t('analyze.thinkingLive') : $t('analyze.thoughtLabel') }}
      </span>
      <span v-if="!expanded && preview" class="min-w-0 flex-1 truncate op-fade">
        {{ preview }}
      </span>
      <span v-else class="flex-1" />
      <span class="shrink-0 text-[11px] font-mono op-mute">
        {{ text.length }}
      </span>
      <span
        :class="expanded ? 'i-ph:caret-up' : 'i-ph:caret-down'"
        class="shrink-0 op-mute"
        aria-hidden="true"
      />
    </button>

    <div
      v-if="expanded"
      class="max-h-72 overflow-y-auto whitespace-pre-wrap break-words border-t border-base px-3 py-2.5 text-xs leading-relaxed op-fade"
    >
      {{ text }}
    </div>
  </div>
</template>
