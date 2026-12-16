import assert from 'node:assert/strict'
import { test } from 'node:test'
import { normalizeQuestions } from './agent-user-question-service.ts'

test('normalizeQuestions trims text, drops empty optional fields and keeps multiSelect only with options', () => {
  assert.deepEqual(normalizeQuestions([
    { id: ' period ', question: ' 要统计哪个时间范围？ ', header: ' 时间 ', options: [{ label: '本月', description: ' ' }, { label: '本季度', description: '按自然季度' }] },
    { id: 'note', question: '还有其他要求吗？', multiSelect: true },
  ]), [
    { id: 'period', question: '要统计哪个时间范围？', header: '时间', options: [{ label: '本月' }, { label: '本季度', description: '按自然季度' }] },
    { id: 'note', question: '还有其他要求吗？' },
  ])
})

test('normalizeQuestions rejects the whole call when any question is invalid', () => {
  assert.throws(() => normalizeQuestions([]), /1～3 个问题/)
  assert.throws(() => normalizeQuestions([1, 2, 3, 4].map(n => ({ id: `q${n}`, question: '问题' }))), /1～3 个问题/)
  assert.throws(() => normalizeQuestions([{ id: 'a', question: '问题' }, { id: 'a', question: '问题' }]), /id 重复/)
  assert.throws(() => normalizeQuestions([{ id: 'a', question: ' ' }]), /内容须为/)
  assert.throws(() => normalizeQuestions([{ id: 'a', question: '问题', options: [{ label: '只有一个' }] }]), /选项须为 2～6 个/)
  assert.throws(() => normalizeQuestions([{ id: 'a', question: '问题', options: [{ label: '甲' }, { label: '甲' }] }]), /选项重复/)
  assert.throws(() => normalizeQuestions([{ id: 'a', question: '问题', options: 'x' }]), /选项须为/)
})
