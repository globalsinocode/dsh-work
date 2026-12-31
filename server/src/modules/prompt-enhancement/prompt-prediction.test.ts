import assert from 'node:assert/strict'
import test from 'node:test'
import { parsePredictions, predictionInput } from './prompt-prediction.ts'

test('预测上下文只取当前已发送的最近六条，保留首尾且不带入拦截和普通群消息', () => {
  const reply = { role: 'assistant', runId: 'r2', content: '开头' + '长'.repeat(2000) + '末尾结论' }
  const messages = [
    { role: 'user', runId: 'old', content: '过早的问题' },
    { role: 'user', runId: 'r1', content: '上轮问题' },
    { role: 'assistant', runId: 'r1', content: '上轮回复' },
    { role: 'user', runId: 'blocked', content: '被拦截', notSentToModel: true },
    { role: 'user', runId: null, content: '普通群发言' },
    { role: 'user', runId: 'r2', content: '本轮问题' },
    reply,
  ]
  const turns = JSON.parse(predictionInput(messages, 'r2')!)
  assert.deepEqual(turns.slice(0, 3).map((turn: { content: string }) => turn.content), ['上轮问题', '上轮回复', '本轮问题'])
  assert.equal(turns.length, 4)
  assert.match(turns.at(-1).content, /^开头.*末尾结论$/)
  assert.equal(turns.at(-1).content.length, 1200)
  assert.equal(predictionInput(messages, 'r1'), null)
  assert.equal(predictionInput(messages.slice(0, -1), 'r2'), null)
  assert.equal(predictionInput([{ ...reply, notSentToModel: true }], 'r2'), null)
})

test('只接受有限数量的单行模型候选，剔除提及、链接、重复项和非 JSON 输出', () => {
  const input = ['核对哪些批次？', '核对哪些批次？', '转给@同事', 'https://example.org', '换\n行', 123, '长'.repeat(81), '如何补货？']
  assert.deepEqual(parsePredictions(JSON.stringify(input)), ['核对哪些批次？', '如何补货？'])
  assert.deepEqual(parsePredictions('说明文字'), [])
  assert.deepEqual(parsePredictions('{"a":1}'), [])
  assert.deepEqual(parsePredictions('```json\n["A","B","C","D","E"]\n```'), ['A','B','C','D'])
})
