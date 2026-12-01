import assert from 'node:assert/strict'
import test from 'node:test'

import { MemoryKnowledgeBaseStore } from './memory-knowledge.ts'

test('P0 个人库：仅自己可见，不能授权，仍可管理文档', async () => {
  const store = new MemoryKnowledgeBaseStore()
  store.level = 'bases'

  const personal = await store.create('U00001', { name: '个人资料库' })
  assert.equal(personal.scope, 'personal')
  assert.equal(personal.ownerUserId, 'U00001')
  assert.equal(personal.ownerName, '林岚')
  assert.equal(personal.ownerDepartmentId, null)
  assert.deepEqual(personal.grants, [])
  assert.equal(personal.canManageBase, true)

  const listed = await store.list()
  assert.ok(listed.some(base => base.id === personal.id), '个人库出现在本人的列表')
  assert.equal((await store.get('U00001', personal.id)).name, '个人资料库')

  const document = await store.uploadDocument('U00001', personal.id, {
    fileName: '笔记.md',
    mimeType: 'text/markdown',
    read: async () => Buffer.from('# 笔记'),
  })
  assert.equal(document.fileName, '笔记.md')

  await assert.rejects(
    store.addGrant('U00001', personal.id, { departmentId: 'dept-plan' }),
    /个人库只能自己使用/,
  )
})
