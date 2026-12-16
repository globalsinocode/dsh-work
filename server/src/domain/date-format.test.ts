import test from 'node:test'
import assert from 'node:assert/strict'

import {
  formatHourMinuteZh,
  formatIsoDateInTimezone,
  formatMonthDayTimeZh,
  getCachedDateTimeFormat,
} from './date-format.ts'

test('reused zh-CN formatters match fresh Intl.DateTimeFormat and toLocaleTimeString output', () => {
  const samples = [
    new Date('2026-01-05T00:05:00.000Z'),
    new Date('2026-06-15T12:30:45.000Z'),
    new Date('2026-12-31T23:59:59.000Z'),
  ]
  for (const sample of samples) {
    assert.equal(
      formatMonthDayTimeZh(sample),
      new Intl.DateTimeFormat('zh-CN', {
        month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
      }).format(sample),
    )
    assert.equal(
      formatHourMinuteZh(sample),
      sample.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }),
    )
    assert.equal(
      formatIsoDateInTimezone(sample, 'Asia/Shanghai'),
      new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
      }).format(sample),
    )
  }
})

test('getCachedDateTimeFormat returns the same instance for identical keys', () => {
  const first = getCachedDateTimeFormat('test:utc', 'en-US', { timeZone: 'UTC', hour: '2-digit' })
  const second = getCachedDateTimeFormat('test:utc', 'en-US', { timeZone: 'UTC', hour: '2-digit' })
  assert.equal(first, second)
})
