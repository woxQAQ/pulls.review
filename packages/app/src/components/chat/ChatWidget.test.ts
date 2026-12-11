import type { DragHold } from '../../composables/useDragResize'
import { shallowMount } from '@vue/test-utils'
import { afterEach, describe, expect, it } from 'vitest'
import { i18n } from '../../i18n'
import { createMockDiffsStore } from '../../stores/mock-diffs-store'
import { diffsColumnHoldKey } from '../diff/diffs-column-hold'
import ChatWidget from './ChatWidget.vue'

const wrappers: ReturnType<typeof shallowMount>[] = []

afterEach(() => {
  wrappers.splice(0).forEach(wrapper => wrapper.unmount())
})

function mountDockedChat(hold: DragHold | undefined) {
  const wrapper = shallowMount(ChatWidget, {
    props: { store: createMockDiffsStore({ chatMessages: [] }), docked: true, open: true },
    global: {
      plugins: [i18n],
      provide: hold ? { [diffsColumnHoldKey as symbol]: hold } : {},
    },
    attachTo: document.body,
  })
  wrappers.push(wrapper)
  const handle = wrapper.get('[role="separator"]').element as HTMLElement
  handle.setPointerCapture = () => {}
  const fire = (type: string) =>
    handle.dispatchEvent(new PointerEvent(type, { clientX: 600, pointerId: 1, button: 0, bubbles: true, cancelable: true }))
  return { fire }
}

describe('docked chat panel resize', () => {
  it('holds the diffs column still while the divider is dragged', () => {
    const events: string[] = []
    const { fire } = mountDockedChat({
      hold: () => void events.push('hold'),
      release: () => void events.push('release'),
    })
    fire('pointerdown')
    expect(events).toEqual(['hold'])
    fire('pointerup')
    expect(events).toEqual(['hold', 'release'])
  })

  it('drags without a diffs column around it', () => {
    const { fire } = mountDockedChat(undefined)
    expect(() => {
      fire('pointerdown')
      fire('pointerup')
    }).not.toThrow()
  })
})
