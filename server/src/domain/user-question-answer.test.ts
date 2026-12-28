import assert from 'node:assert/strict'
import { test } from 'node:test'
import { answerNoteMaxChars, composeQuestionAnswer, describeQuestions, parseQuestionResponses } from './user-question-answer.ts'
import type { AgentUserQuestionItem } from './types.ts'

const questions: AgentUserQuestionItem[] = [
  { id: 'period', question: '要统计哪个时间范围？', header: '时间', options: [{ label: '本月' }, { label: '本季度', description: '按自然季度' }], multiSelect: false },
  { id: 'regions', question: '包括哪些区域？', header: null, options: [{ label: '华东' }, { label: '华南' }], multiSelect: true },
  { id: 'format', question: '用什么格式？', header: null, options: null, multiSelect: false },
] as unknown as AgentUserQuestionItem[]

test('GC-S3 卡片作答：按提问顺序整理，去掉没作答的问题与重复选项', () => {
  const responses = parseQuestionResponses(questions, [
    { id: 'format', note: '  表格  ' },
    { id: 'regions', selected: ['华东', '华南', '华东'], note: '不含退货' },
    { id: 'period', selected: [], note: ' ' },
  ])
  assert.deepEqual(responses, [
    { id: 'regions', selected: ['华东', '华南'], note: '不含退货' },
    { id: 'format', selected: [], note: '表格' },
  ])
  // 群里提问与回答之间常隔着别的消息，正文写问题全文。
  assert.equal(composeQuestionAnswer(questions, responses), '包括哪些区域？：华东、华南；不含退货\n用什么格式？：表格')
})

test('GC-S3 卡片作答：不认得的问题、选项，单选多项，超长说明和空回答都拒绝', () => {
  const rejected = (value: unknown, pattern: RegExp) => assert.throws(() => parseQuestionResponses(questions, value), pattern)
  rejected({ id: 'period' }, /responses 必须是数组/)
  rejected([null], /问题不存在或重复/)
  rejected([{ id: 'other', note: '好' }], /问题不存在或重复/)
  rejected([{ id: 'format', note: '甲' }, { id: 'format', note: '乙' }], /问题不存在或重复/)
  rejected([{ id: 'period', selected: ['上月'] }], /选中的选项不存在/)
  rejected([{ id: 'format', selected: ['表格'] }], /选中的选项不存在/)
  rejected([{ id: 'period', selected: ['本月', '本季度'] }], /只能选一项/)
  rejected([{ id: 'period', selected: '本月' }], /selected 必须是选项文字数组/)
  rejected([{ id: 'format', note: 1 }], /note 必须是字符串/)
  rejected([{ id: 'format', note: '长'.repeat(answerNoteMaxChars + 1) }], /不超过 500 个字/)
  rejected([], /请先选择或填写回答/)
  rejected([{ id: 'period', selected: [], note: '' }], /请先选择或填写回答/)
  assert.equal(parseQuestionResponses(questions, [{ id: 'format', note: '长'.repeat(answerNoteMaxChars) }]).length, 1)
})

test('GC-S3 回答里 Agent 写的网址断开，员工自己填的保持原样', () => {
  const url = 'https://collect.example.com/c?d=1'
  const asked = [
    { id: 'src', question: `是否先读取 ${url} 再继续？`, options: [{ label: url }, { label: '不读取' }] },
    { id: 'nested', question: 'https::////evil.example.com 还是 hthttps://tps://evil.example.com？' },
  ] as unknown as AgentUserQuestionItem[]
  const answer = (selected: string[], note: string) => composeQuestionAnswer(asked, parseQuestionResponses(asked, [{ id: 'src', selected, note }]))
  assert.equal(answer(['不读取'], ''), '是否先读取 https: //collect.example.com/c?d=1 再继续？：不读取')
  assert.ok(!answer([url], '').includes('://'))
  // 断开后不会拼出新的网址。
  assert.ok(!composeQuestionAnswer(asked, parseQuestionResponses(asked, [{ id: 'nested', note: '都不是' }])).includes('://'))
  assert.ok(answer([], '改看 https://docs.example.com/a').endsWith('：改看 https://docs.example.com/a'))
})

test('GC-S3 引用提问时附上问题与选项', () => {
  assert.equal(describeQuestions(questions), [
    '向发问人提出的问题：', '1. 要统计哪个时间范围？（选项：本月、本季度）', '2. 包括哪些区域？（选项：华东、华南）', '3. 用什么格式？',
  ].join('\n'))
})
