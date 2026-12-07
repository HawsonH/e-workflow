import type { Page } from 'playwright'
import { describe, expect, it, vi } from 'vitest'
import { waitForAntibot } from '../apps/server/src/ozon-image-runner'

function fakePage(states: { title: string; body: string }[]): Page {
  let index = 0
  return {
    title: async () => states[Math.min(index, states.length - 1)].title,
    locator: () => ({ innerText: async () => states[Math.min(index++, states.length - 1)].body }),
  } as unknown as Page
}

describe('Ozon challenge handling', () => {
  it('waits for an automatic challenge without focusing', async () => {
    const focus = vi.fn()
    await waitForAntibot(fakePage([{ title: 'Antibot Challenge Page', body: '' }, { title: 'Ozon', body: '' }]), Date.now() + 5000, new AbortController().signal, undefined, focus)
    expect(focus).not.toHaveBeenCalled()
  })

  it('focuses once for a slider and continues after it clears', async () => {
    const focus = vi.fn()
    await waitForAntibot(fakePage([{ title: 'Antibot Captcha', body: '请拖动滑块' }, { title: 'Antibot Captcha', body: '请拖动滑块' }, { title: 'Ozon', body: '' }]), Date.now() + 5000, new AbortController().signal, undefined, focus)
    expect(focus).toHaveBeenCalledTimes(1)
  })
})
