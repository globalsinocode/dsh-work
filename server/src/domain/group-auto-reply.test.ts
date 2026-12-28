import assert from 'node:assert/strict'
import test from 'node:test'

import { autoReplyRunPrompt, decideAutoReply, type AutoReplyInputs, type AutoReplyMaterial } from './group-auto-reply.ts'

const inputs: AutoReplyInputs = {
  sources: [
    { ref: 'K1', source: { kind: 'knowledge', knowledgeBaseId: 'kb-1', documentId: 'doc-1', title: '差旅制度', fileName: '差旅制度.pdf' } },
    { ref: 'K2', source: { kind: 'knowledge', knowledgeBaseId: 'kb-1', documentId: 'doc-1', title: '差旅制度', fileName: '差旅制度.pdf' } },
    { ref: 'B', source: { kind: 'brief' } },
  ],
  agents: [
    { ref: 'A1', agentId: 'agent-supply', name: '供应链分析助手', inGroup: true, canChatPrivately: false, named: false },
    { ref: 'A2', agentId: 'agent-hr', name: '人事助手', inGroup: false, canChatPrivately: true, named: false },
    { ref: 'A3', agentId: 'agent-hr-pro', name: '高级人事助手', inGroup: false, canChatPrivately: true, named: false },
  ],
  knowledgeSearched: true,
}
const question = '我去年 3 月入职\n还能休几天年假？'
const decide = (value: unknown, override: Partial<AutoReplyInputs> = {}) =>
  decideAutoReply(typeof value === 'string' ? value : JSON.stringify(value), { ...inputs, ...override }, question)

test('自动回复只认这次输入里的来源，同一文档只列一次', () => {
  assert.deepEqual(decide({ result: 'answer', text: '每晚上限 500 元【K1】。', sources: ['K1', 'K2', 'B'] }), {
    outcome: 'answer',
    text: '每晚上限 500 元。',
    sources: [{ kind: 'knowledge', knowledgeBaseId: 'kb-1', documentId: 'doc-1', title: '差旅制度', fileName: '差旅制度.pdf' }, { kind: 'brief' }],
  })
  const notFound = { outcome: 'unanswered', text: '知识库中没有查到这个问题。' }
  assert.deepEqual(decide({ result: 'answer', text: '每晚上限 500 元。', sources: ['K9'] }), notFound)
  assert.deepEqual(decide({ result: 'answer', text: '每晚上限 500 元。' }), notFound)
  assert.deepEqual(decide({ result: 'answer', text: ' ', sources: ['K1'] }), notFound)
})

test('正文只去掉这次输入里的材料编号，原文里的括号保留', () => {
  const answered = (text: string) => {
    const decision = decide({ result: 'answer', text, sources: ['K1'] })
    return decision?.outcome === 'answer' ? decision.text : null
  }
  assert.equal(answered('每晚上限 500 元【K1】，超出要审批（K1、K2），周五前交[B]。'), '每晚上限 500 元，超出要审批，周五前交。')
  const original = '请用标准纸张（A4）打印两份，交到 2 号楼（B）前台，型号写 [K9]。'
  assert.equal(answered(original), original)
})

test('回答写出材料里没有的群外同事名字时不发出', () => {
  const answered = (text: string, agents = inputs.agents) => decide({ result: 'answer', text, sources: ['K1'] }, { agents })?.outcome
  assert.equal(answered('每晚上限 500 元，也可以问人事助手。'), 'unanswered')
  assert.equal(answered('每晚上限 500 元，数据找供应链分析助手。'), 'answer', '群里的同事可以写')
  const named = inputs.agents.map(agent => ({ ...agent, named: agent.ref === 'A3' }))
  assert.equal(answered('每晚上限 500 元，超标找高级人事助手。', named), 'answer', '材料里写着的可以照写')
  assert.equal(answered('每晚上限 500 元，超标找人事助手。', named), 'unanswered')
})

test('没有可检索的知识库时不说“知识库中没有查到”', () => {
  assert.deepEqual(decide({ result: 'unanswered' }), { outcome: 'unanswered', text: '知识库中没有查到这个问题。' })
  assert.deepEqual(decide({ result: 'unanswered' }, { knowledgeSearched: false }), { outcome: 'unanswered', text: '这个问题我答不上。' })
})

test('解析不了或结果不认识时按失败处理，代码块与前后多写的话不影响', () => {
  assert.equal(decide(''), null)
  assert.equal(decide('我来看看'), null)
  assert.equal(decide('{"result":"answer","text":"半截'), null)
  assert.equal(decide('[1]'), null)
  assert.equal(decide({ result: 'reply', text: '好的' }), null)
  assert.deepEqual(decide('判断如下：\n```json\n{"result":"silent"}\n```\n'), { outcome: 'silent' })
})

test('推荐只认这次输入里的 AI 同事，缺完整问题时用原话', () => {
  assert.deepEqual(decide({
    result: 'recommend', text: '库存数据可以请供应链分析助手查。',
    agents: [{ id: 'A1' }, { id: 'A1', suggested_prompt: '重复的' }, { id: 'A7', suggested_prompt: '不存在的' }],
  }), {
    outcome: 'recommend', text: '库存数据可以请供应链分析助手查。',
    agents: [{ agentId: 'agent-supply', suggestedPrompt: question, privateOnly: false }],
  })
  assert.deepEqual(decide({ result: 'recommend', text: '问问它', agents: [{ id: 'A7' }] }), { outcome: 'unanswered', text: '这个问题我答不上。' })
})

test('只能单聊的只推荐提问者能用的，否则写“答不上”', () => {
  assert.deepEqual(decide({
    result: 'recommend', text: '这涉及个人信息，请和人事助手单聊。',
    agents: [{ id: 'A2', suggested_prompt: '我去年 3 月入职，还能休几天年假？', private_only: true }],
  }), {
    outcome: 'recommend', text: '这涉及个人信息，请和人事助手单聊。',
    agents: [{ agentId: 'agent-hr', suggestedPrompt: '我去年 3 月入职，还能休几天年假？', privateOnly: true }],
  })
  assert.deepEqual(decide({ result: 'recommend', text: '请单聊', agents: [{ id: 'A1', suggested_prompt: '问题', private_only: true }] }),
    { outcome: 'unanswered', text: '这个问题我答不上。' })
})

test('群外同事只写出这次推荐的名字', () => {
  const recommended = (text: string, id = 'A2') => {
    const decision = decide({ result: 'recommend', text, agents: [{ id, suggested_prompt: '还能休几天年假？' }] })
    return decision?.outcome === 'recommend' ? decision.text : null
  }
  assert.equal(recommended('可以问人事助手。'), '可以问人事助手。')
  // 漏写名字，或提到了没有推荐的群外同事。
  assert.equal(recommended('可以问它。'), '这个问题可以交给人事助手。')
  assert.equal(recommended('可以问人事助手或高级人事助手。'), '这个问题可以交给人事助手。')
  // 说明理由时带上的依据与同事编号去掉。
  assert.equal(recommended('制度只写了标准【K1】，余额可以问人事助手（A2）。'), '制度只写了标准，余额可以问人事助手。')
  // 把同事写成材料编号；纸张大小这类不是所推荐同事编号的照常保留。
  assert.equal(recommended('让 A2 来看，人事助手负责这类问题。'), '这个问题可以交给人事助手。')
  assert.equal(recommended('人事助手可以核对 A4 表单。'), '人事助手可以核对 A4 表单。')
  // “人事助手”是所选名字的一部分，不算提到了另一位。
  assert.equal(recommended('可以问高级人事助手。', 'A3'), '可以问高级人事助手。')
})

test('材料带上编号、发言人与时间，讨论从最近的开始取', () => {
  const material: AutoReplyMaterial = {
    question: [{ role: 'user', sender: '赵越', sent_at: '2026-12-26T02:00:00.000000Z', content: '出差住宿标准是多少？' }],
    discussion: [
      { role: 'user', sender: '周宁', sent_at: '2026-12-26T01:00:00.000000Z', content: '最早的一条' },
      ...Array.from({ length: 30 }, (_, index) => ({ role: 'user' as const, sender: '周宁', content: `第 ${index + 1} 条` })),
    ],
    knowledge: [{ knowledgeBaseId: 'kb-1', knowledgeBaseName: '行政制度', documentId: 'doc-1', title: '差旅制度', fileName: '差旅制度.pdf', updatedAt: '2026-10-01T00:00:00.000Z', excerpt: '每晚上限 500 元' }],
    knowledgeSearched: true,
    brief: { content: '一期 12 月上线，找上线助手', dueDate: '2026-12-31' },
    colleagues: [
      { id: 'agent-supply', name: '供应链分析助手', description: '查库存', examplePrompts: ['A', 'B', 'C', 'D'], inGroup: true, canChatPrivately: false },
      { id: 'agent-it', name: '上线助手', description: '', examplePrompts: [], inGroup: false, canChatPrivately: true },
    ],
  }
  const prompt = autoReplyRunPrompt(material, 'Asia/Shanghai')
  const sent = JSON.parse(prompt.message)
  assert.deepEqual(sent.question, [{ sender: '赵越', sent_at: '2026-12-26 10:00', content: '出差住宿标准是多少？' }])
  assert.equal(sent.discussion.length, 30)
  assert.equal(sent.discussion[0].content, '第 1 条')
  assert.deepEqual(sent.knowledge, [{ id: 'K1', knowledge_base: '行政制度', title: '差旅制度', updated: '2026-10-01', content: '每晚上限 500 元' }])
  assert.deepEqual(sent.brief, { id: 'B', content: '一期 12 月上线，找上线助手', due_date: '2026-12-31' })
  assert.deepEqual(sent.colleagues[0].examples, ['A', 'B', 'C'])
  assert.deepEqual(prompt.inputs, {
    sources: [{ ref: 'K1', source: { kind: 'knowledge', knowledgeBaseId: 'kb-1', documentId: 'doc-1', title: '差旅制度', fileName: '差旅制度.pdf' } }, { ref: 'B', source: { kind: 'brief' } }],
    agents: [
      { ref: 'A1', agentId: 'agent-supply', name: '供应链分析助手', inGroup: true, canChatPrivately: false, named: false },
      { ref: 'A2', agentId: 'agent-it', name: '上线助手', inGroup: false, canChatPrivately: true, named: true },
    ],
    knowledgeSearched: true,
  })
  // 核对用的编号里不留正文。
  assert.doesNotMatch(JSON.stringify(prompt.inputs), /每晚上限|一期 12 月/)
})
