import type { InjectionKey } from 'vue'
import type { DragHold } from '../../composables/useDragResize'
import { inject } from 'vue'

/**
 * The diffs column holds the width its content had when a divider in its row starts to
 * move. Resizing that column re-wraps every wrapped line of every file - tens of
 * milliseconds per frame on a large PR - while the diffs only need their real width once
 * the drag settles. A handle inside the column (`DiffGroup`) holds its own pane; panes
 * beside it take this hold instead, because dragging them narrows the column just the
 * same.
 */
export const diffsColumnHoldKey: InjectionKey<DragHold> = Symbol('diffs-column-hold')

export function useDiffsColumnHold(): DragHold | undefined {
  return inject(diffsColumnHoldKey, undefined)
}
