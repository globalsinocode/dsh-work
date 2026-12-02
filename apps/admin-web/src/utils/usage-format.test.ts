import { describe, expect, it } from 'vitest'

import { isTrendTick, pageName, percent, successText, trendTickStep } from './usage-format'

describe('usage format', () => {
  it('spaces trend ticks by range and always marks the last day (UO3)', () => {
    expect([7, 30, 90].map(trendTickStep)).toEqual([1, 5, 15])
    const ticks = (days: number, multiple = 1) => Array.from({ length: days }, (_, index) => index).filter(index => isTrendTick(index, days, multiple))
    expect(ticks(7)).toEqual([0, 1, 2, 3, 4, 5, 6])
    expect(ticks(30)).toEqual([4, 9, 14, 19, 24, 29])
    expect(ticks(90)).toEqual([14, 29, 44, 59, 74, 89])
    expect(ticks(30, 2)).toEqual([9, 19, 29])
  })

  it('formats shares, success rates and page names', () => {
    expect(percent(1, 3)).toBe('33%')
    expect(percent(1, 0)).toBe('0%')
    expect(successText({ runs: 10, succeededRuns: 9, finishedRuns: 10 })).toBe('10（90%）')
    expect(successText({ runs: 2, succeededRuns: 0, finishedRuns: 0 })).toBe('2')
    expect(pageName('workbench')).toBe('新对话')
    expect(pageName('unknown-route')).toBe('unknown-route')
    expect(pageName(null)).toBe('—')
  })
})
