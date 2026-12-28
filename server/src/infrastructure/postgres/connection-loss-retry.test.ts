import assert from 'node:assert/strict'
import { test } from 'node:test'

import { ConnectionLossRetry, isConnectionLoss } from './connection-loss-retry.ts'

const failure = (code: string) => Object.assign(new Error(code), { code })

test('只有断线与数据库暂不可用才算可重试；连接池已关闭、业务错误不算', () => {
  for (const code of ['CONNECTION_CLOSED', 'ECONNREFUSED', '57P01', '57P03', '08006']) assert.equal(isConnectionLoss(failure(code)), true, code)
  for (const code of ['CONNECTION_ENDED', 'CONNECTION_DESTROYED', '08P01', '57014', '23505']) assert.equal(isConnectionLoss(failure(code)), false, code)
  for (const error of [new Error('没有错误码'), null, undefined]) assert.equal(isConnectionLoss(error), false)
})

test('断线时重做直到成功，其他错误原样抛出', async () => {
  const retry = new ConnectionLossRetry()
  let calls = 0
  assert.equal(await retry.run('写入', async () => { calls += 1; if (calls < 3) throw failure('ECONNREFUSED'); return 'ok' }), 'ok')
  assert.equal(calls, 3)
  await assert.rejects(retry.run('写入', async () => { calls += 1; throw failure('23505') }), { code: '23505' })
  assert.equal(calls, 4)
})

test('停机：正在等待的立即放弃；之后仍执行一次，确认数据库不可用后不再逐条尝试', async () => {
  const retry = new ConnectionLossRetry()
  let calls = 0
  const down = async () => { calls += 1; throw failure('ECONNREFUSED') }
  const waiting = retry.run('写入', down)
  await new Promise(resolve => setTimeout(resolve, 20))
  retry.stop()
  await assert.rejects(waiting, { code: 'ECONNREFUSED' })
  await assert.rejects(retry.run('写入', down), { code: 'ECONNREFUSED' })
  assert.equal(calls, 1)

  const reachable = new ConnectionLossRetry()
  reachable.stop()
  assert.equal(await reachable.run('写入', async () => 'ok'), 'ok', '停机时数据库可用，仍要写完')
})
