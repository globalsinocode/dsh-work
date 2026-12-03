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

test('P0 树 fixture：列表只返回根库与“上级库不可见”子库，父库带可见子库数', async () => {
  const store = new MemoryKnowledgeBaseStore()
  store.level = 'bases'

  const roots = await store.list()
  assert.deepEqual(
    roots.map(base => base.id).sort(),
    ['kb-all', 'kb-hidden-leaf', 'kb-personal', 'kb-plan', 'kb-supply'],
    '可见父库的子库不进入顶层列表，隐藏祖先的子库作为顶层展示',
  )

  const parent = roots.find(base => base.id === 'kb-plan')
  assert.ok(parent)
  assert.equal(parent.visibleChildCount, 1)
  assert.equal(parent.parentId, null)
  assert.equal(parent.canCreateChild, true)
  assert.equal(parent.trueDepth, 0)

  // 隐藏祖先的子库：不泄露上级名称，展示用 depth 与真实 trueDepth 分离，且入口按 canCreateChild 关闭。
  const orphan = roots.find(base => base.id === 'kb-hidden-leaf')
  assert.ok(orphan)
  assert.equal(orphan.hasHiddenParent, true)
  assert.equal(orphan.parentId, null)
  assert.equal(orphan.parentName, null)
  assert.deepEqual(orphan.ancestors, [])
  assert.equal(orphan.depth, 0)
  assert.equal(orphan.trueDepth, 2)
  assert.equal(orphan.canCreateChild, false)
  assert.equal(orphan.visibleChildCount, 0)

  const serialized = JSON.stringify(roots)
  assert.ok(!serialized.includes('销售部内部政策库'), '列表不泄露隐藏祖先名称')
  assert.ok(!serialized.includes('销售合同评审办法'), '列表不泄露隐藏中间祖先名称')
})

test('P0 listChildren：返回可见直接子库并携带父子字段，隐藏祖先/孙库不可读取', async () => {
  const store = new MemoryKnowledgeBaseStore()
  store.level = 'bases'

  const children = await store.listChildren('U00001', 'kb-plan')
  assert.deepEqual(children.map(child => child.id), ['kb-plan-shift'])
  const child = children[0]
  assert.equal(child.parentId, 'kb-plan')
  assert.equal(child.parentName, '计划组工作手册')
  assert.equal(child.depth, 1)
  assert.equal(child.trueDepth, 1)
  assert.equal(child.canCreateChild, true)
  assert.equal(child.visibleChildCount, 0)

  // 隐藏祖先不在可见树里：既不能读详情，也不能读其子库。
  await assert.rejects(store.get('U00001', 'kb-hidden-mid'), /知识库不存在或你没有查看权限/)
  await assert.rejects(store.listChildren('U00001', 'kb-hidden-root'), /知识库不存在或你没有查看权限/)
  // 可见子库的详情可读，但没有自己的子库。
  assert.deepEqual(await store.listChildren('U00001', 'kb-plan-shift'), [])
})

test('P0 新建子库：行为与树字段一致，超过 3 层被拒绝', async () => {
  const store = new MemoryKnowledgeBaseStore()
  store.level = 'bases'

  const created = await store.create('U00001', { name: '班组排产细则', parentId: 'kb-plan' })
  assert.equal(created.parentId, 'kb-plan')
  assert.equal(created.parentName, '计划组工作手册')
  assert.equal(created.depth, 1)
  assert.equal(created.trueDepth, 1)
  assert.equal(created.canCreateChild, true)
  assert.equal(created.scope, 'department')
  assert.deepEqual((await store.listChildren('U00001', 'kb-plan')).map(child => child.id).sort(), [created.id, 'kb-plan-shift'].sort())

  // 第 2 层可见，但不能再建第 3 层子库（真实深度 2）。
  const grandchild = await store.create('U00001', { name: '排产细则附件', parentId: 'kb-plan-shift' })
  assert.equal(grandchild.trueDepth, 2)
  assert.equal(grandchild.canCreateChild, false)
  await assert.rejects(store.create('U00001', { name: '第四层', parentId: grandchild.id }), /子库最多 3 层/)

  // 隐藏祖先下的可见子库真实深度已是 2，即使可管理也不能再建子库。
  const leaf = await store.get('U00001', 'kb-hidden-leaf')
  assert.equal(leaf.canManageBase, true)
  await assert.rejects(store.create('U00001', { name: '超出层级', parentId: 'kb-hidden-leaf' }), /子库最多 3 层/)
})
