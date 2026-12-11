import type { ComputedRef, Ref } from 'vue'
import { tryOnScopeDispose } from '@vueuse/core'
import { computed, ref } from 'vue'

/**
 * A pane beside the one being resized whose layout must hold still for the length of a
 * drag - the diffs column, whose every wrapped line would otherwise re-wrap on every
 * frame (see `components/diff/diffs-column-hold.ts`).
 */
export interface DragHold {
  /** Called once, before the first frame of a drag. */
  hold: () => void
  /** Called once, however the drag ends. */
  release: () => void
}

export interface DragResizeOptions {
  /** The element being resized; a drag starts from its rendered width. */
  target: () => HTMLElement | null | undefined
  /** The width to remember; written once, when a drag settles, never per frame. */
  width: Ref<number | null>
  min: number
  /** Read once, when a drag starts. */
  max: () => number
  /** The target's edge the handle sits on; dragging away from the target widens it. */
  edge?: 'left' | 'right'
  /** A pane beside the target that is kept from reflowing while the drag runs. */
  hold?: DragHold
}

export interface DragResize {
  /**
   * The width to render: the remembered one, or the one a running drag has reached.
   * A drag moves it at most once per frame, and the remembered width follows when the
   * drag settles - so a page that reflows on width changes reflows per frame and per
   * release, not per pointer event.
   */
  width: ComputedRef<number | null>
  /** True for the length of a drag. */
  resizing: Ref<boolean>
  onPointerDown: (event: PointerEvent) => void
}

/**
 * Drag-to-resize through a handle on the target's `edge` (right by default): bind
 * `onPointerDown` to the handle.
 */
export function useDragResize({ target, width, min, max, edge = 'right', hold }: DragResizeOptions): DragResize {
  const direction = edge === 'right' ? 1 : -1
  const resizing = ref(false)
  /** The width a running drag has reached; `null` outside a drag. */
  const draggingWidth = ref<number | null>(null)
  const renderedWidth = computed(() => draggingWidth.value ?? width.value)

  let startX = 0
  let latestX = 0
  let startWidth = 0
  let maxWidth = 0
  let frame = 0
  let handle: HTMLElement | undefined

  function apply() {
    frame = 0
    draggingWidth.value = Math.round(Math.min(Math.max(startWidth + (latestX - startX) * direction, min), maxWidth))
  }

  function schedule() {
    frame ||= requestAnimationFrame(apply)
  }

  function settle() {
    if (!resizing.value)
      return
    if (frame) {
      cancelAnimationFrame(frame)
      // The pointer's last position had not been applied yet.
      apply()
    }
    // A click that never moved is not a resize: leave the remembered width alone.
    if (latestX !== startX)
      width.value = draggingWidth.value
    draggingWidth.value = null
    resizing.value = false
    hold?.release()
    detach()
  }

  function detach() {
    handle?.removeEventListener('pointermove', onPointerMove)
    handle?.removeEventListener('pointerup', onPointerUp)
    handle?.removeEventListener('pointercancel', settle)
    handle?.removeEventListener('lostpointercapture', settle)
    handle = undefined
  }

  function onPointerMove(event: PointerEvent) {
    latestX = event.clientX
    // Pointers report faster than frames - a 1000 Hz mouse delivers ~16 events per
    // frame - and every commit measures and re-renders the page. Collapse them into
    // one commit per frame.
    schedule()
  }

  function onPointerUp(event: PointerEvent) {
    latestX = event.clientX
    settle()
  }

  function onPointerDown(event: PointerEvent) {
    // Secondary buttons open menus; a drag that is already running owns the pointer.
    if (event.button !== 0 || resizing.value)
      return
    event.preventDefault()
    startX = event.clientX
    latestX = startX
    // The rendered width, not the stored one: nothing is stored before the first drag,
    // and a since-narrowed window may cap what is.
    startWidth = target()!.getBoundingClientRect().width
    maxWidth = max()
    // Before anything moves: whatever must not reflow measures itself against the
    // layout the user is looking at.
    hold?.hold()
    // Rendering starts from the width the target already has, so a caller can pair it
    // with measurements taken before the first move and nothing jumps.
    draggingWidth.value = Math.round(startWidth)
    resizing.value = true
    handle = event.currentTarget as HTMLElement
    handle.setPointerCapture(event.pointerId)
    handle.addEventListener('pointermove', onPointerMove)
    handle.addEventListener('pointerup', onPointerUp)
    // A cancelled pointer or a lost capture ends the drag like a release would;
    // without them the listeners outlive the drag and the next hover resizes.
    handle.addEventListener('pointercancel', settle)
    handle.addEventListener('lostpointercapture', settle)
  }

  tryOnScopeDispose(() => {
    if (frame)
      cancelAnimationFrame(frame)
    if (resizing.value)
      hold?.release()
    detach()
  })

  return { width: renderedWidth, resizing, onPointerDown }
}
