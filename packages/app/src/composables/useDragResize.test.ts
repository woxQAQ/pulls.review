import type { DragHold } from './useDragResize'
import { describe, expect, it } from 'vitest'
import { nextTick, ref, watchEffect } from 'vue'
import { useDragResize } from './useDragResize'

/** Lets the drag's next frame - and the render it schedules - run. */
async function frame() {
  await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
  await nextTick()
}

function setup(renderedWidth: number, edge?: 'left' | 'right', hold?: DragHold) {
  const target = document.createElement('div')
  target.getBoundingClientRect = () => ({ width: renderedWidth }) as DOMRect
  const handle = document.createElement('div')
  handle.setPointerCapture = () => {}
  const width = ref<number | null>(null)
  const drag = useDragResize({ target: () => target, width, min: 200, max: () => 600, edge, hold })
  handle.addEventListener('pointerdown', event => drag.onPointerDown(event as PointerEvent))
  const fire = (type: string, clientX: number, init: PointerEventInit = {}) =>
    handle.dispatchEvent(new PointerEvent(type, { clientX, pointerId: 1, button: 0, ...init }))
  return { width, drag, fire }
}

describe('useDragResize', () => {
  it('starts from the rendered width and follows the pointer', async () => {
    const { width, drag, fire } = setup(300)
    fire('pointerdown', 100)
    // The drag renders from the width the target already has, so nothing jumps.
    expect(drag.width.value).toBe(300)
    expect(drag.resizing.value).toBe(true)
    fire('pointermove', 150.4)
    await frame()
    expect(drag.width.value).toBe(350)
    // Nothing is remembered until the drag settles.
    expect(width.value).toBeNull()
    fire('pointerup', 150)
    expect(drag.resizing.value).toBe(false)
    expect(width.value).toBe(350)
    expect(drag.width.value).toBe(350)
  })

  it('commits at most once per frame, however fast the pointer reports', async () => {
    const { drag, fire } = setup(300)
    let commits = 0
    watchEffect(() => {
      // Touch the rendered width so the effect re-runs on every commit.
      void drag.width.value
      commits++
    })
    fire('pointerdown', 100)
    await frame()
    const started = commits
    for (const x of [110, 120, 130, 140, 150])
      fire('pointermove', x)
    await frame()
    expect(commits - started).toBe(1)
    expect(drag.width.value).toBe(350)
  })

  it('widens toward the left from a left-edge handle', async () => {
    const { drag, fire } = setup(300, 'left')
    fire('pointerdown', 100)
    fire('pointermove', 60)
    await frame()
    expect(drag.width.value).toBe(340)
    fire('pointermove', 130)
    await frame()
    expect(drag.width.value).toBe(270)
  })

  it('clamps to min and max', async () => {
    const { drag, fire } = setup(300)
    fire('pointerdown', 100)
    fire('pointermove', -1000)
    await frame()
    expect(drag.width.value).toBe(200)
    fire('pointermove', 1000)
    await frame()
    expect(drag.width.value).toBe(600)
  })

  it('stops following the pointer once released', async () => {
    const { width, drag, fire } = setup(300)
    fire('pointerdown', 100)
    fire('pointermove', 120)
    await frame()
    fire('pointerup', 120)
    fire('pointermove', 400)
    await frame()
    expect(drag.width.value).toBe(320)
    expect(width.value).toBe(320)
  })

  it('ends the drag when the pointer is cancelled', async () => {
    const { width, drag, fire } = setup(300)
    fire('pointerdown', 100)
    fire('pointermove', 160)
    await frame()
    fire('pointercancel', 160)
    expect(drag.resizing.value).toBe(false)
    expect(width.value).toBe(360)
    // The next hover over the handle must not resize anything.
    fire('pointermove', 500)
    await frame()
    expect(drag.width.value).toBe(360)
  })

  it('ignores a drag that never moved', async () => {
    const { width, drag, fire } = setup(300)
    fire('pointerdown', 100)
    fire('pointerup', 100)
    expect(width.value).toBeNull()
    expect(drag.width.value).toBeNull()
  })

  it('ignores secondary buttons', () => {
    const { drag, fire } = setup(300)
    fire('pointerdown', 100, { button: 2 })
    expect(drag.resizing.value).toBe(false)
  })

  it('holds a neighbouring pane for exactly the length of the drag', async () => {
    const events: string[] = []
    const hold: DragHold = {
      hold: () => void events.push('hold'),
      release: () => void events.push('release'),
    }
    const { fire } = setup(300, undefined, hold)
    fire('pointerdown', 100)
    fire('pointermove', 140)
    await frame()
    expect(events).toEqual(['hold'])
    fire('pointerup', 140)
    expect(events).toEqual(['hold', 'release'])
  })

  it('releases the neighbouring pane when the pointer is cancelled', async () => {
    const events: string[] = []
    const hold: DragHold = {
      hold: () => void events.push('hold'),
      release: () => void events.push('release'),
    }
    const { fire } = setup(300, undefined, hold)
    fire('pointerdown', 100)
    fire('pointermove', 140)
    await frame()
    fire('pointercancel', 140)
    expect(events).toEqual(['hold', 'release'])
  })
})
