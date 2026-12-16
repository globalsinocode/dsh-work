import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isManualSchedule } from './project-task-schedule-kind.ts'

test('没有存执行规则按手动处理；每天、每周不是手动', () => {
  assert.equal(isManualSchedule(null), true)
  assert.equal(isManualSchedule(undefined), true)
  assert.equal(isManualSchedule({}), true)
  assert.equal(isManualSchedule({ kind: 'manual' }), true)
  assert.equal(isManualSchedule({ kind: 'daily' }), false)
  assert.equal(isManualSchedule({ kind: 'weekly' }), false)
})
