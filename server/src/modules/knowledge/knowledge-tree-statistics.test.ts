import assert from 'node:assert/strict'
import { test } from 'node:test'
import { summarizeKnowledgeTree } from './knowledge-tree-statistics.ts'

const rows = [
  { id: 'root', externalId: 'root', parentId: null },
  { id: 'a', externalId: 'a', parentId: 'root' },
  { id: 'grand', externalId: 'grand', parentId: 'a' },
  { id: 'b', externalId: 'b', parentId: 'root' },
  { id: 'orphan', externalId: 'orphan', parentId: 'hidden' },
]
const stats = new Map([['root', 2], ['a', 3], ['grand', 5], ['b', 7], ['orphan', 100]].map(([id, n]) => [String(id), { knowledgeCount: Number(n), processingCount: id === 'grand' ? 1 : 0 }]))

test('all visible levels aggregate without crossing missing/hidden ancestors', () => {
  const result = summarizeKnowledgeTree(rows, stats)
  assert.deepEqual(result.get('root'), { subtreeDocumentCount: 17, subtreeProcessingCount: 1 })
  assert.equal(result.get('a')?.subtreeDocumentCount, 8)
  assert.equal(result.get('orphan')?.subtreeDocumentCount, 100)
  assert.equal(summarizeKnowledgeTree(rows.filter(row => row.id !== 'a'), stats).get('root')?.subtreeDocumentCount, 9)
})
test('no stats and partially missing upstream stats never masquerade as zero', () => {
  assert.equal(summarizeKnowledgeTree(rows).get('root')?.subtreeDocumentCount, null)
  const partial = new Map(stats); partial.delete('grand')
  const result = summarizeKnowledgeTree(rows, partial)
  assert.equal(result.get('root')?.subtreeDocumentCount, null)
  assert.equal(result.get('b')?.subtreeDocumentCount, 7)
})
test('tree cycles fail closed and more than twenty children are all counted', () => {
  const cycle = summarizeKnowledgeTree([{ ...rows[0]!, parentId: 'a' }, rows[1]!], stats)
  assert.equal(cycle.get('root')?.subtreeDocumentCount, null)
  const many = Array.from({ length: 25 }, (_, i) => ({ id: `child-${i}`, externalId: 'b', parentId: 'root' }))
  assert.equal(summarizeKnowledgeTree([rows[0]!, ...many], stats).get('root')?.subtreeDocumentCount, 177)
})
