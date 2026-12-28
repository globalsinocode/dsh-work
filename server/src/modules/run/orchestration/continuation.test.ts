import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { PostgresConversationRepository } from '../../workbench/application/postgres-conversation-repository.ts'
import { withContinuationOutputs, type ContinuationBounds } from './continuation.ts'

function port(outputs: string[]): Pick<PostgresConversationRepository, 'getRunAssistantOutputs'> {
  return {
    getRunAssistantOutputs: async () => outputs.map(content => ({ role: 'assistant' as const, content })),
  }
}

function bounds(maxChars: number, maxMessages = 50): ContinuationBounds {
  return { maxMessages, maxChars, keepFirst: true }
}

const message = (role: 'user' | 'assistant', content: string) => ({ role, content })

test('续写超预算时保留最新部分回答，淘汰最旧的历史（保留首条消息）（P2-26）', async () => {
  const history = [
    message('user', '第一条消息'),
    message('assistant', 'A'.repeat(30)),
    message('user', 'B'.repeat(30)),
  ]
  // 历史 + 问题 = 67 字，加 40 字部分回答会到 107，超过 100 的预算。
  const result = await withContinuationOutputs(port(['C'.repeat(40)]), history, 'run-1', message('user', '继续'), bounds(100))
  // 丢掉最新部分回答会让续写退回重新作答；只淘汰最旧的一条历史即可回到预算内。
  assert.deepEqual(result.history, [history[0], history[2], message('user', '继续'), message('assistant', 'C'.repeat(40))])
  assert.match(result.message, /断点处继续/)
})

test('管理端历史已满 12 条时仍保留续写：淘汰历史而不是部分回答', async () => {
  const history = Array.from({ length: 12 }, (_, index) => message(index % 2 ? 'assistant' : 'user', `m${index}`))
  const result = await withContinuationOutputs(
    port(['部分回答']), history, 'run-1', message('user', '原问题'), { maxMessages: 12, maxChars: 24_000, keepFirst: false },
  )
  assert.equal(result.history.length, 12)
  assert.deepEqual(result.history.slice(-2), [message('user', '原问题'), message('assistant', '部分回答')])
  assert.deepEqual(result.history[0], history[2])
  assert.match(result.message, /断点处继续/)
})

test('历史接近预算时最新部分回答只截取结尾，不整段丢弃', async () => {
  const history = [message('user', 'X'.repeat(60))]
  // 首条消息 60 + 问题 2 + 部分回答 50 = 112 > 60：首条消息在最后一步才淘汰，仍超限时截取部分回答的结尾。
  const result = await withContinuationOutputs(port(['Y'.repeat(30) + 'Z'.repeat(20)]), history, 'run-1', message('user', '继续'), bounds(60))
  assert.match(result.message, /断点处继续/)
  const last = result.history.at(-1)!
  assert.equal(last.role, 'assistant')
  assert.ok(last.content.endsWith('Z'.repeat(20)), '保留部分回答的结尾（断点）')
  assert.ok(result.history.reduce((total, entry) => total + entry.content.length, 0) <= 60)
})

test('预算足够时保留部分回答并返回续写指令', async () => {
  const history = [message('user', '第一条消息'), message('assistant', 'A'.repeat(10))]
  const result = await withContinuationOutputs(port(['C'.repeat(20)]), history, 'run-1', message('user', '继续'), bounds(100))
  assert.deepEqual(result.history, [...history, message('user', '继续'), message('assistant', 'C'.repeat(20))])
  assert.match(result.message, /断点处继续/)
})

test('历史与问题本身超限时才淘汰历史，且保留首条消息（EX-02）', async () => {
  const history = [
    message('user', '第一条消息'),
    message('assistant', 'A'.repeat(40)),
    message('user', 'B'.repeat(40)),
  ]
  const result = await withContinuationOutputs(port([]), history, 'run-1', message('user', '继续'), bounds(60))
  assert.deepEqual(result.history, [history[0], history[2]])
  assert.equal(result.message, '继续')
})

test('多个部分回答从最旧开始淘汰，保留较新的输出', async () => {
  const history = [message('user', '第一条消息'), message('assistant', 'A'.repeat(10))]
  // 历史 + 问题 = 17 字；两个 30 字输出共 60 → 77，超过 50。
  const result = await withContinuationOutputs(port(['C'.repeat(30), 'D'.repeat(30)]), history, 'run-1', message('user', '继续'), bounds(50))
  assert.deepEqual(result.history, [...history, message('user', '继续'), message('assistant', 'D'.repeat(30))])
  assert.match(result.message, /断点处继续/)
})

test('GC-S1 群组中断续写：问题与部分回答保留发言人与时间', async () => {
  const question = { role: 'user' as const, sender: '林岚', sent_at: '2026-12-26T06:05:00.000Z', content: '列出缺货原因' }
  const partial = { role: 'assistant' as const, sender: '采购助手', sent_at: '2026-12-26T06:06:00.000Z', content: '第一个原因是' }
  const result = await withContinuationOutputs({ getRunAssistantOutputs: async () => [partial] }, [], 'run-1', question, bounds(1000))
  assert.deepEqual(result.history, [question, partial])
  assert.match(result.message, /断点处继续/)
})
