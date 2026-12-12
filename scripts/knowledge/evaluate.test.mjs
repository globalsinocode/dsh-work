import assert from 'node:assert/strict'
import { test } from 'node:test'
import { evaluateKnowledge } from './evaluate.ts'
const cases = [
  { id: 'positive', query: 'private positive question', knowledgeBaseIds: ['kb'], expectedDocumentIds: ['doc'] },
  { id: 'negative', query: 'private negative question', knowledgeBaseIds: ['kb'], expectedDocumentIds: [] },
]
test('evaluation measures recall/negative injection without returning questions/excerpts; drops wrong-scope metadata', async () => {
  const client = {
    search: async ({ query, deadline }) => {
      assert.ok(deadline > Date.now())
      return { results: [{ id: 'chunk', knowledge_id: 'doc', knowledge_base_id: 'kb', content: 'private excerpt', score: query.includes('positive') ? 0.8 : 0.48 }], rerankOutcome: 'disabled' }
    },
    knowledgeBatch: async ids => ids.map(id => ({ id, knowledge_base_id: 'kb' })),
  }
  const result = await evaluateKnowledge(client, cases)
  assert.equal(result.recallAt3, 1)
  assert.equal(result.negativeInjectionRate, 0)
  assert.equal(result.zeroInjectionRate, 0.5)
  assert.equal(result.unavailableRate, 0)
  assert.ok(!JSON.stringify(result).includes('private'))
  const wrongScope = await evaluateKnowledge({ ...client, knowledgeBatch: async () => [{ id: 'doc', knowledge_base_id: 'other' }] }, cases)
  assert.equal(wrongScope.recallAt3, 0)
})
test('evaluation reports failures separately and validates labels before making requests', async () => {
  let calls = 0
  const client = { search: async () => { calls++; throw new Error('private error body') }, knowledgeBatch: async () => [] }
  await assert.rejects(evaluateKnowledge(client, [...cases, cases[0]]), /unique/)
  assert.equal(calls, 0)
  const result = await evaluateKnowledge(client, cases)
  assert.equal(result.unavailableRate, 1)
  assert.equal(result.zeroInjectionRate, null)
  assert.equal(result.recallAt3, null)
  assert.equal(result.negativeInjectionRate, null)
  assert.equal(result.endToEndRecallAt3, 0)
  assert.ok(!JSON.stringify(result).includes('private'))
})
