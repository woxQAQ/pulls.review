<script setup lang="ts">
import type { DiffsStore } from '../../stores/types'
import DisplayBadge from '@antfu/design/components/Display/DisplayBadge.vue'
import DisplayDuration from '@antfu/design/components/Display/DisplayDuration.vue'
import DisplayNumber from '@antfu/design/components/Display/DisplayNumber.vue'
import DisplayProgressBar from '@antfu/design/components/Display/DisplayProgressBar.vue'
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { extractInspectedPaths } from './analysis-timeline'

const props = defineProps<{
  store: DiffsStore
}>()

const { t } = useI18n()

const llm = computed(() => props.store.llm!)
const files = computed(() => props.store.diff?.files ?? [])
const knownPaths = computed(() => new Set(files.value.map(file => file.path)))

const inspectedPaths = computed(() => {
  const fromTranscript = extractInspectedPaths(llm.value.transcript, knownPaths.value)
  for (const path of llm.value.checkpoint?.ledger?.readPaths ?? []) {
    if (knownPaths.value.has(path))
      fromTranscript.add(path)
  }
  return fromTranscript
})

const coverageRatio = computed(() => files.value.length === 0 ? 0 : inspectedPaths.value.size / files.value.length)

const readBudgetChars = computed(() => llm.value.checkpoint?.ledger?.charsRead ?? 0)
const readBudgetRatio = computed(() => Math.min(1, readBudgetChars.value / 200_000))

const statusMeta = computed(() => {
  switch (llm.value.runState) {
    case 'running': return { text: t('analyze.state.running'), color: 'blue', icon: 'i-ph:spinner-duotone animate-spin' }
    case 'paused': return { text: t('analyze.state.paused'), color: 'amber', icon: 'i-ph:pause-circle-duotone' }
    case 'failed': return { text: t('analyze.state.failed'), color: 'red', icon: 'i-ph:warning-circle-duotone' }
    case 'completed': return { text: t('analyze.state.completed'), color: 'green', icon: 'i-ph:check-circle-duotone' }
    default: return { text: t('analyze.state.idle'), color: false as const, icon: 'i-ph:circle-duotone' }
  }
})

function planIcon(status?: string) {
  if (status === 'completed')
    return 'i-ph:check-circle-duotone text-green-600 dark:text-green-400'
  if (status === 'in_progress')
    return 'i-ph:spinner-duotone animate-spin text-primary-500'
  return 'i-ph:circle op-mute'
}
</script>

<template>
  <aside class="flex flex-col gap-3">
    <section class="bg-raised/30 flex flex-col gap-2.5 border border-base rounded-lg p-3.5 text-xs">
      <div class="flex items-center justify-between gap-2">
        <span class="color-base font-semibold">{{ $t('analyze.overview') }}</span>
        <DisplayBadge :text="statusMeta.text" :color="statusMeta.color" :icon="statusMeta.icon" />
      </div>

      <dl class="grid grid-cols-2 gap-x-3 gap-y-2">
        <div class="flex flex-col gap-0.5">
          <dt class="op-mute">
            {{ $t('analyze.elapsed') }}
          </dt>
          <dd class="color-base font-medium">
            <DisplayDuration v-if="llm.elapsedMs > 0" :ms="llm.elapsedMs" />
            <span v-else class="font-mono op-fade">0s</span>
          </dd>
        </div>

        <div class="flex flex-col gap-0.5">
          <dt class="op-mute">
            {{ $t('analyze.steps') }}
          </dt>
          <dd class="color-base font-medium font-mono">
            {{ llm.step }}
          </dd>
        </div>

        <div v-if="llm.modelStamp" class="col-span-2 flex flex-col gap-0.5">
          <dt class="op-mute">
            {{ $t('analyze.model') }}
          </dt>
          <dd class="truncate color-base font-mono" :title="llm.modelStamp">
            {{ llm.modelStamp }}
          </dd>
        </div>

        <template v-if="llm.usage">
          <div class="flex flex-col gap-0.5">
            <dt class="op-mute">
              {{ $t('analyze.tokensIn') }}
            </dt>
            <dd class="color-base">
              <DisplayNumber :value="llm.usage.input" />
            </dd>
          </div>
          <div class="flex flex-col gap-0.5">
            <dt class="op-mute">
              {{ $t('analyze.tokensOut') }}
            </dt>
            <dd class="color-base">
              <DisplayNumber :value="llm.usage.output" />
            </dd>
          </div>
          <div v-if="llm.usage.cacheRead > 0" class="flex flex-col gap-0.5">
            <dt class="op-mute">
              {{ $t('analyze.tokensCached') }}
            </dt>
            <dd class="color-base">
              <DisplayNumber :value="llm.usage.cacheRead" />
            </dd>
          </div>
          <div v-if="llm.usage.costTotal > 0" class="flex flex-col gap-0.5">
            <dt class="op-mute">
              {{ $t('analyze.cost') }}
            </dt>
            <dd class="color-base font-mono">
              ${{ llm.usage.costTotal.toFixed(4) }}
            </dd>
          </div>
        </template>
      </dl>

      <div v-if="readBudgetChars > 0" class="flex flex-col gap-1 border-t border-base pt-2">
        <div class="flex items-center justify-between op-mute">
          <span>{{ $t('analyze.readBudget') }}</span>
          <span class="font-mono">{{ Math.round(readBudgetRatio * 100) }}%</span>
        </div>
        <DisplayProgressBar :value="readBudgetRatio" :height="4" />
      </div>
    </section>

    <section v-if="llm.plan.length > 0" class="bg-raised/30 flex flex-col gap-2 border border-base rounded-lg p-3.5 text-xs">
      <span class="color-base font-semibold">{{ $t('analyze.plan') }}</span>
      <ul class="flex flex-col gap-1.5">
        <li v-for="(item, index) in llm.plan" :key="index" class="flex items-start gap-2">
          <span :class="planIcon(item.status)" class="mt-0.5 shrink-0 text-sm" aria-hidden="true" />
          <span :class="item.status === 'completed' ? 'op-fade line-through' : 'color-base'">
            {{ item.content }}
          </span>
        </li>
      </ul>
    </section>

    <section v-if="files.length > 0" class="bg-raised/30 flex flex-col gap-2 border border-base rounded-lg p-3.5 text-xs">
      <div class="flex items-center justify-between gap-2">
        <span class="color-base font-semibold">{{ $t('analyze.fileCoverage') }}</span>
        <span class="font-mono op-fade">{{ inspectedPaths.size }} / {{ files.length }}</span>
      </div>
      <DisplayProgressBar :value="coverageRatio" :height="4" />
      <ul class="max-h-60 flex flex-col gap-1 overflow-y-auto pt-1">
        <li
          v-for="file in files"
          :key="file.path"
          class="flex items-center gap-1.5 truncate text-[11px] font-mono"
          :class="inspectedPaths.has(file.path) ? 'color-base' : 'op-mute'"
          :title="file.path"
        >
          <span
            :class="inspectedPaths.has(file.path) ? 'i-ph:check-circle-duotone text-green-600 dark:text-green-400' : 'i-ph:dot'"
            class="shrink-0 text-xs"
            aria-hidden="true"
          />
          <span class="truncate">{{ file.path }}</span>
        </li>
      </ul>
    </section>
  </aside>
</template>
