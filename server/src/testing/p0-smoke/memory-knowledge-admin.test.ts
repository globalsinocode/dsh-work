import assert from 'node:assert/strict'
import test from 'node:test'

import { MemoryKnowledgeAdminStore } from './memory-knowledge-admin.ts'

test('P0 管理端个人库：列表标记、禁止授权与显式转换', async () => {
  const store = new MemoryKnowledgeAdminStore()
  const before = await store.listBases('U00008', { scope: 'personal' })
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

test('P0 管理端树 fixture：默认列表排除个人库与删除占位，返回树字段', async () => {
  const store = new MemoryKnowledgeAdminStore()
  const normal = await store.listBases('U00008')
  const ids = normal.items.map(base => base.id)
  assert.ok(!ids.includes('kb-personal'), '个人库不进入普通列表')
  assert.ok(!ids.includes('kb-deleting'), 'deleting 删除占位不进入普通列表')
  assert.deepEqual(ids.sort(), ['kb-all', 'kb-plan', 'kb-plan-shift', 'kb-quality', 'kb-sales', 'kb-supply'])

  const parent = normal.items.find(base => base.id === 'kb-plan')
  assert.ok(parent)
  assert.equal(parent.parentId, null)
  assert.equal(parent.parentName, null)
  assert.equal(parent.depth, 0)
  assert.equal(parent.trueDepth, 0)
  assert.equal(parent.childCount, 1)
  assert.equal(parent.canCreateChild, true)

  const child = normal.items.find(base => base.id === 'kb-plan-shift')
  assert.ok(child)
  assert.equal(child.parentId, 'kb-plan')
  assert.equal(child.parentName, '计划组工作手册')
  assert.equal(child.depth, 1)
  assert.equal(child.trueDepth, 1)
  assert.equal(child.childCount, 0)
  assert.equal(child.canCreateChild, true)
  assert.equal(child.ownerDepartmentName, '计划组')

  // 删除占位只在对账视图可见，且不可再建子库。
  const deleting = await store.listBases('U00008', { status: 'deleting' })
  assert.deepEqual(deleting.items.map(base => base.id), ['kb-deleting'])
  assert.equal(deleting.items[0].status, 'deleting')
  assert.equal(deleting.items[0].canCreateChild, false)
  // 个人库治理视图只返回个人库。
  assert.deepEqual((await store.listBases('U00008', { scope: 'personal' })).items.map(base => base.id), ['kb-personal'])
})

test('P0 管理端新建子库、删除与对账限制', async () => {
  const store = new MemoryKnowledgeAdminStore()

  const created = await store.createBase('U00008', { name: '排产细则', parentId: 'kb-plan' })
  const child = created.items.find(base => base.name === '排产细则')
  assert.ok(child)
  assert.equal(child.parentId, 'kb-plan')
  assert.equal(child.parentName, '计划组工作手册')
  assert.equal(child.depth, 1)
  assert.equal(child.ownerDepartmentId, 'dept-plan', '子库继承父库归属')
  assert.equal(child.canCreateChild, true)

  // 第 3 层子库：真实深度 2，不能继续建子库。
  const grandchildList = await store.createBase('U00008', { name: '排产附件', parentId: child.id })
  const grandchild = grandchildList.items.find(base => base.name === '排产附件')
  assert.ok(grandchild)
  assert.equal(grandchild.trueDepth, 2)
  assert.equal(grandchild.canCreateChild, false)
  await assert.rejects(store.createBase('U00008', { name: '第四层', parentId: grandchild.id }), /子库最多 3 层/)

  // 有子库时不能删除或改归属。
  await assert.rejects(store.deleteBase('U00008', 'kb-plan'), /有子库的知识库不能删除/)
  await assert.rejects(store.updateOwner('U00008', 'kb-plan', 'dept-finance'), /有子库的知识库不能修改归属/)

  // 删除占位不能重复删除/恢复，对账 retry 保持占位，提供证据并确认后才收敛为已删除。
  await assert.rejects(store.deleteBase('U00008', 'kb-deleting'), /不能重复删除/)
  await assert.rejects(store.restoreBase('U00008', 'kb-deleting'), /不能恢复/)
  const retry = await store.reconcileBase('U00008', 'kb-deleting', { outcome: 'retry' })
  assert.deepEqual([retry.status, retry.changed], ['deleting', false])
  assert.deepEqual((await store.listBases('U00008', { status: 'deleting' })).items.map(base => base.id), ['kb-deleting'])
  await assert.rejects(store.reconcileBase('U00008', 'kb-deleting', { outcome: 'verified_deleted', confirmed: false }), /外部实例证据/)
  const resolved = await store.reconcileBase('U00008', 'kb-deleting', { outcome: 'verified_deleted', confirmed: true, evidence: '旧实例已确认库不存在' })
  assert.deepEqual([resolved.status, resolved.changed], ['deleted', true])
  assert.deepEqual((await store.listBases('U00008', { status: 'deleting' })).items, [])
})
