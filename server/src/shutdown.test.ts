import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import { closeInOrder, startShutdownDeadlines } from './shutdown.ts'

test('某一步收尾失败时，后面的步骤仍按顺序执行', async t => {
  const failures = t.mock.method(console, 'error', () => undefined)
  const closed: string[] = []
  await closeInOrder([
    ['first', async () => { closed.push('first') }],
    ['broken', async () => { throw new Error('CONNECTION_DESTROYED') }],
    ['absent', () => undefined],
    ['last', () => { closed.push('last') }],
  ])
  assert.deepEqual(closed, ['first', 'last'])
  assert.match(String(failures.mock.calls[0]?.arguments[0]), /broken/)
})

test('到时限先强制结束连接池，仍没结束再以 0 退出；取消后都不触发', async t => {
  t.mock.method(console, 'error', () => undefined)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const calls: string[] = []
  const database = { end: async (options?: { timeout?: number }) => { calls.push(`end ${options?.timeout}`) } }
  const start = () => startShutdownDeadlines(database, { databaseMs: 100, hardMs: 200, exit: code => { calls.push(`exit ${code}`) } })
  start()
  t.mock.timers.tick(99)
  assert.deepEqual(calls, [])
  t.mock.timers.tick(1)
  assert.deepEqual(calls, ['end 0'])
  t.mock.timers.tick(100)
  assert.deepEqual(calls, ['end 0', 'exit 0'])
  start().cancel()
  t.mock.timers.tick(200)
  assert.equal(calls.length, 2)
})

test('main.ts 先收尾执行中的任务，再等过期数据清理：清理可能很久，会耽误任务写入终态', () => {
  const source = readFileSync(new URL('./main.ts', import.meta.url), 'utf8')
  const position = (step: string) => {
    const index = source.indexOf(`['${step}', () =>`)
    assert.notEqual(index, -1, `缺少收尾步骤 ${step}`)
    return index
  }
  for (const cleanup of ['notification retention', 'error record retention']) {
    assert.ok(position('orchestration') < position(cleanup))
    assert.ok(position(cleanup) < position('database'))
  }
})
