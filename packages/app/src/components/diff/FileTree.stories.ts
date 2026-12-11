import type { Meta, StoryObj } from '@storybook/vue3-vite'
import partiallyReviewed from '../../../test/fixtures/synthetic/partially-reviewed.json'
import zeroFiles from '../../../test/fixtures/synthetic/zero-files.json'
import type { ResolvedSlice } from './group-utils'
import { createMockDiffsStore } from '../../stores/mock-diffs-store'
import FileTree from './FileTree.vue'

/** Whole-file slices, as `resolveGroups` wraps files no analysis split. */
function slices(files: any[]): ResolvedSlice[] {
  return files.map(file => ({ key: file.sha, file, added: file.additions, deleted: file.deletions }))
}

const meta: Meta<typeof FileTree> = {
  title: 'Diff/FileTree',
  component: FileTree,
  args: { filesVisible: [], layout: 'tree' },
}
export default meta

type Story = StoryObj<typeof FileTree>

export const Default: Story = {
  args: { slices: slices(partiallyReviewed.diff.files as any), store: createMockDiffsStore({ reviewed: partiallyReviewed.reviewedShas }) },
}

export const ChangedSinceReviewed: Story = {
  args: { slices: slices(partiallyReviewed.diff.files as any), store: createMockDiffsStore({ reviewed: partiallyReviewed.reviewedShas, changedSinceReviewed: ['src/b.ts'] }) },
}

/** A file carrying a critical analysis note gets the warning mark next to its name. */
export const Critical: Story = {
  args: {
    slices: slices(partiallyReviewed.diff.files as any),
    notes: new Map([[(partiallyReviewed.diff.files[0] as any).sha, [{ text: 'Careful here.', critical: true }]]]),
    store: createMockDiffsStore({}),
  },
}

export const List: Story = {
  args: { ...Default.args, layout: 'list' },
}

export const Empty: Story = {
  args: { slices: slices(zeroFiles.diff.files as any), store: createMockDiffsStore({}) },
}
