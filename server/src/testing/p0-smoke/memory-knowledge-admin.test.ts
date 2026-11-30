import assert from 'node:assert/strict'
import test from 'node:test'

import { MemoryKnowledgeAdminStore } from './memory-knowledge-admin.ts'

test('P0 管理端个人库：列表标记、禁止授权与显式转换', async () => {
  const store = new MemoryKnowledgeAdminStore()
  const before = await store.listBases('U00008')
  const personal = before.items.find(base => base.id === 'kb-personal')
  assert.ok(personal)
  assert.equal(personal.scope, 'personal')
  assert.equal(personal.ownerUserId, 'U00001')
  assert.equal(personal.ownerDepartmentId, null)
  assert.equal(personal.ownerDepartmentActive, null)
  assert.deepEqual(personal.grants, [])

  await assert.rejects(
    store.addGrant('U00008', 'kb-personal', { departmentId: 'dept-finance' }),
    /个人库只能自己使用/,
  )
  await assert.rejects(
    store.updateOwner('U00008', 'kb-personal', 'dept-finance'),
    /需要先确认/,
  )

  const converted = await store.updateOwner('U00008', 'kb-personal', 'dept-finance', true)
  const after = converted.items.find(base => base.id === 'kb-personal')
  assert.equal(after?.scope, 'department')
  assert.equal(after?.ownerUserId, null)
  assert.equal(after?.ownerDepartmentName, '财务部')
  assert.deepEqual(after?.grants.map(grant => [grant.departmentName, grant.grantedVia]), [['财务部', 'admin']])
})
