<script setup lang="ts">
import type { FileListLayout } from '../../state/file-list'
import type { DiffsStore } from '../../stores/types'
import type { ResolvedNote, ResolvedSlice } from './group-utils'
import DisplayFileIcon from '@antfu/design/components/Display/DisplayFileIcon.vue'
import DisplayFilePath from '@antfu/design/components/Display/DisplayFilePath.vue'
import { useVirtualizer } from '@tanstack/vue-virtual'
import { computed, useTemplateRef } from 'vue'
import CriticalMark from './CriticalMark.vue'
import DiffStats from './DiffStats.vue'
import { fileRows } from './file-rows'
import FileStatus from './FileStatus.vue'
import { fileIsCritical, markSlicesReviewed, sliceIsReviewed } from './group-utils'
import { sliceReviewStatus } from './review-status'
import ReviewCheckbox from './ReviewCheckbox.vue'
import { isTestFile } from './test-files'
import TestMark from './TestMark.vue'

const props = defineProps<{
  store: DiffsStore
  slices: ResolvedSlice[]
  /** Analysis notes by slice key, for the critical marker. */
  notes?: Map<string, ResolvedNote[]>
  /** Paths the analysis named that have since left the diff, shown as removed. */
  missing?: string[]
  /** Keys of the slices currently scrolled into view. */
  filesVisible: string[]
  layout: FileListLayout
}>()

const emit = defineEmits<{
  navigate: [key: string]
}>()

const rows = computed(() => fileRows(props.slices, props.missing ?? [], props.layout))

function folderStatus(slices: ResolvedSlice[]): 'reviewed' | 'partial' | 'unreviewed' {
  const reviewedCount = slices.filter(slice => sliceIsReviewed(slice, props.store)).length
  if (reviewedCount === 0)
    return 'unreviewed'
  return reviewedCount === slices.length ? 'reviewed' : 'partial'
}

function rowClass(slice: ResolvedSlice | undefined): string {
  if (!slice)
    return ''
  if (props.filesVisible.includes(slice.key))
    return 'bg-active'
  return isTestFile(slice.file.path) ? 'bg-green:8' : ''
}

const scrollElRef = useTemplateRef<HTMLDivElement>('scrollEl')

const virtualizer = useVirtualizer(computed(() => ({
  count: rows.value.length,
  getScrollElement: () => scrollElRef.value,
  estimateSize: () => 24,
  overscan: 10,
})))
</script>

<template>
  <div ref="scrollEl" class="overflow-auto">
    <div :style="{ height: `${virtualizer.getTotalSize()}px`, position: 'relative' }">
      <div
        v-for="row in virtualizer.getVirtualItems().map(item => ({ item, row: rows[item.index]! }))"
        :key="row.row.key"
        class="flex items-center gap-1.5 rounded text-sm"
        :class="rowClass(row.row.slice)"
        :style="{
          position: 'absolute',
          top: 0,
          left: 0,
          width: '100%',
          height: `${row.item.size}px`,
          transform: `translateY(${row.item.start}px)`,
          paddingLeft: `${0.5 + row.row.depth}em`,
        }"
      >
        <template v-if="row.row.type === 'folder'">
          <ReviewCheckbox
            :status="folderStatus(row.row.slices!)"
            :aria-label="$t('file.markFolderReviewed', { name: row.row.name })"
            @update="markSlicesReviewed(store, row.row.slices!, $event)"
          />
          <DisplayFileIcon directory :path="row.row.name" class="op-fade" />
          <span class="truncate op-fade">{{ row.row.name }}</span>
        </template>
        <template v-else-if="row.row.slice">
          <ReviewCheckbox
            :status="sliceReviewStatus(store, row.row.slice)"
            :aria-label="$t('file.markReviewed')"
            @update="markSlicesReviewed(store, [row.row.slice], $event)"
          />
          <button
            type="button"
            class="min-w-0 flex flex-1 items-center gap-1.5 text-left"
            :title="sliceReviewStatus(store, row.row.slice) === 'changed' ? $t('file.changedSinceReviewed') : undefined"
            @click="emit('navigate', row.row.slice.key)"
          >
            <DisplayFilePath :path="row.row.name" :dim="layout === 'list'" class="min-w-0 flex-1" />
            <span
              v-if="row.row.slice.hunks"
              class="shrink-0 text-xs op-fade"
              :title="$t('file.hunkSliceTitle')"
            >{{ $t('file.hunkSlice', { count: row.row.slice.hunks.length, total: row.row.slice.file.hunks.length }) }}</span>
            <TestMark v-if="isTestFile(row.row.slice.file.path)" class="text-sm" />
            <CriticalMark v-if="fileIsCritical(notes?.get(row.row.slice.key))" class="text-sm" />
            <DiffStats :additions="row.row.slice.added" :deletions="row.row.slice.deleted" />
            <FileStatus :status="row.row.slice.file.status" />
          </button>
        </template>
        <template v-else-if="row.row.type === 'missing'">
          <span class="w-4 shrink-0" aria-hidden="true" />
          <span class="min-w-0 flex flex-1 items-center gap-1.5 op-50" :title="$t('file.noLongerInDiff')">
            <DisplayFilePath :path="row.row.name" :dim="layout === 'list'" class="min-w-0 flex-1 line-through" />
            <span class="shrink-0 text-xs">{{ $t('file.removed') }}</span>
          </span>
        </template>
      </div>
    </div>
  </div>
</template>
