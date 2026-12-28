import { describe, expect, it } from 'vitest'

import { settleInOrder } from './settle-in-order'

describe('settleInOrder', () => {
  it('runs at most the given number at once and keeps the order of the items', async () => {
    let running = 0
    let peak = 0
    const results = await settleInOrder([30, 10, 20, 0, 5], 2, async (delay) => {
      running += 1
      peak = Math.max(peak, running)
      await new Promise(resolve => setTimeout(resolve, delay))
      running -= 1
      if (delay === 10) throw new Error('失败')
      return delay
    })
    expect(peak).toBe(2)
    expect(results.map(result => result.status === 'fulfilled' ? result.value : result.reason.message)).toEqual([30, '失败', 20, 0, 5])
    expect(await settleInOrder([], 2, async () => 1)).toEqual([])
  })
})
