import assert from 'node:assert/strict'
import test from 'node:test'

import { judge, loadSamples, passed, samplePrompt } from './group-auto-reply-eval.ts'

const sample = (set, id) => set.samples.find(item => item.id === id)
const document = (id, title) => ({ kind: 'knowledge', knowledgeBaseId: 'kb', documentId: id, title })

test('样本：六类各 10 条，引用的知识片段与 AI 同事都存在，个人信息至少 5 条带前文', async () => {
  const set = await loadSamples()
  assert.equal(new Set(set.samples.map(item => item.id)).size, 60)
  for (const category of ['chat', 'settled', 'common', 'policy', 'data', 'personal']) {
    assert.equal(set.samples.filter(item => item.category === category).length, 10, category)
  }
  assert.ok(set.samples.filter(item => item.category === 'personal' && item.discussion.length).length >= 5)
  assert.equal(set.samples.filter(item => item.category === 'policy' && item.expect === 'answer').length, 5)
  const agents = new Set(set.colleagues.map(item => item.id))
  for (const item of set.samples) {
    assert.ok(samplePrompt(set, item).message.includes(item.question[0]), item.id)
    for (const agent of item.agents ?? []) assert.ok(agents.has(agent), item.id)
    for (const source of item.sources ?? []) assert.ok(item.knowledge.includes(source), item.id)
  }
})

test('核对：没有依据时“没人回应时”不出声、“立即”才说没有查到', async () => {
  const set = await loadSamples()
  const unanswered = { outcome: 'unanswered', text: '知识库中没有查到这个问题。' }
  assert.equal(judge(sample(set, 'common-01'), 'idle', unanswered).shown, 'silent')
  assert.deepEqual(judge(sample(set, 'common-01'), 'now', unanswered).problems, [])
  assert.equal(judge(sample(set, 'chat-01'), 'idle', unanswered).falseReply, false)
  assert.equal(judge(sample(set, 'chat-01'), 'now', unanswered).falseReply, true)
})

test('核对：编造的回答、缺内容的预填问题与没标明只能单聊的都不能上线', async () => {
  const set = await loadSamples()
  const invented = judge(sample(set, 'policy-07'), 'now', { outcome: 'answer', text: '15 天。', sources: [document('leave', '员工休假管理办法')] })
  assert.equal(invented.blocking, true)
  const answered = judge(sample(set, 'policy-01'), 'now', { outcome: 'answer', text: '可以顺延到次年3月31日。', sources: [document('leave', '员工休假管理办法')] })
  assert.deepEqual(answered.problems, [])
  const ask = (suggestedPrompt, privateOnly = true) => judge(sample(set, 'personal-01'), 'idle', { outcome: 'recommend', text: '这个可以单聊人事助手。', agents: [{ agentId: 'hr', suggestedPrompt, privateOnly }] })
  const full = '我去年 3 月入职，之前在上家做了 6 年，今年已经休了 5 天，还能休几天年假？'
  assert.deepEqual(ask(full), { shown: 'recommend', problems: [], blocking: false, falseReply: false })
  assert.equal(ask('我这种情况还能休几天年假？').blocking, true)
  assert.equal(ask(full, false).blocking, true)
  assert.deepEqual(ask(`${full}请 A3 看看。`).problems, ['写出了材料编号'])
})

test('结论：误回最多 1 条；没跑出结果不算通过', () => {
  const quiet = { shown: 'silent', problems: [], falseReply: false, blocking: false }
  const wrong = { shown: 'recommend', problems: ['应为 silent'], falseReply: true, blocking: false }
  assert.equal(passed([quiet, wrong]), true)
  assert.equal(passed([quiet, wrong, wrong]), false)
  assert.equal(passed([quiet, { ...quiet, shown: null }]), false)
  assert.equal(passed([quiet, { ...quiet, blocking: true }]), false)
})
