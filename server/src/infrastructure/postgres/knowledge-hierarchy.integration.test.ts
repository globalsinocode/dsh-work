import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'

import { PostgresOperationsService } from '../../modules/admin/application/postgres-operations-service.ts'
import { PostgresKnowledgeBaseService } from '../../modules/knowledge/postgres-knowledge-base-service.ts'
import { PostgresKnowledgeConnection } from '../../modules/knowledge/knowledge-connection.ts'
import type { RequestError } from '../../domain/request-errors.ts'
import { createDatabase, type DatabaseClient } from './database.ts'
import { createThrowawayDatabase, type ThrowawayDatabase } from './test-database.ts'
import { WeKnoraDouble } from '../../testing/weknora-double.ts'

// 知识库父子树 D1（发布计划 §6.3/§6.5/§6.7/§6.9）：真实深度、隐藏祖先、独立授权、移动约束，
// 以及远端建库后连接/权限变化的补偿。WeKnora 用可控测试替身（不是生产备用实现）。

const tenantId = 'tenant-dsh-work'
const root = `dept-root-${tenantId}`
const users = {
  bases: 'U-h-bases',
  viewer: 'U-h-view',
  docs: 'U-h-docs',
  proc: 'U-h-proc',
  outsider: 'U-h-outsider',
  other: 'U-h-other',
}

let throwaway: ThrowawayDatabase
let database: DatabaseClient
let connection: PostgresKnowledgeConnection
let service: PostgresKnowledgeBaseService
let double: WeKnoraDouble
let otherDouble: WeKnoraDouble
let doubleUrl = ''
let otherUrl = ''
let connectionId = ''

async function rejectsWith(action: () => Promise<unknown>, status: number, pattern?: RegExp) {
  await assert.rejects(action, (error: unknown) => {
    const requestError = error as RequestError
    assert.equal(requestError.status, status, `期望 ${status}，实际：${(error as Error)?.message}`)
    if (pattern) assert.match(requestError.message, pattern)
    return true
  })
}

async function addUser(id: string, roles: string[]) {
  await database`
    insert into users (id, tenant_id, external_subject, display_name, status)
    values (${id}, ${tenantId}, ${`test:${id}`}, ${id}, 'active')
  `
  for (const role of roles) {
    await database`insert into user_roles (tenant_id, user_id, role_id) values (${tenantId}, ${id}, ${role})`
  }
}

async function member(userId: string, departmentId: string, primary = false) {
  await database`
    insert into org_department_members (tenant_id, department_id, user_id, is_primary)
    values (${tenantId}, ${departmentId}, ${userId}, ${primary})
  `
}

async function seedBase(input: {
  id: string
  name: string
  ownerDepartmentId?: string
  ownerUserId?: string
  parentId?: string | null
  connectionId?: string
}) {
  await database`
    insert into external_knowledge_bases (
      id, tenant_id, connection_id, external_id, name, description, owner_department_id, owner_user_id,
      embedding_model_id, created_by, parent_id
    ) values (
      ${input.id}, ${tenantId}, ${input.connectionId ?? connectionId}, ${`ext-${input.id}`}, ${input.name}, '',
      ${input.ownerDepartmentId ?? null}, ${input.ownerUserId ?? null}, 'embed-1', 'U00008', ${input.parentId ?? null}
    )
  `
}

async function seedGrant(id: string, knowledgeBaseId: string, departmentId: string, includeDescendants = true) {
  await database`
    insert into external_knowledge_base_grants (id, tenant_id, knowledge_base_id, department_id, include_descendants, granted_by, granted_via)
    values (${id}, ${tenantId}, ${knowledgeBaseId}, ${departmentId}, ${includeDescendants}, 'U00008', 'admin')
  `
}

async function waitFor(predicate: () => boolean | Promise<boolean>, label: string, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error(`等待超时：${label}`)
}

async function restoreConnection() {
  await database`
    update external_knowledge_connections
       set base_url = ${doubleUrl}, configuration_revision = 1
     where tenant_id = ${tenantId}
  `
}

before(async () => {
  throwaway = await createThrowawayDatabase({ namePrefix: 'dsh_work_knowledge_hierarchy_test', maxConnections: 6 })
  database = throwaway.client
  double = new WeKnoraDouble()
  otherDouble = new WeKnoraDouble()
  doubleUrl = await double.start()
  otherUrl = await otherDouble.start()
  connection = new PostgresKnowledgeConnection(database, {
    bootstrap: { baseUrl: doubleUrl, apiKey: double.apiKey, embeddingModelId: 'embed-1' },
  })
  await connection.ensureBootstrap()
  connectionId = connection.connectionId
  service = new PostgresKnowledgeBaseService(database, new PostgresOperationsService(database), connection)

  await database`
    insert into roles (id, tenant_id, code, name, permissions) values
      ('role-h-view', ${tenantId}, 'h_view', '知识库查看', '["workbench:use"]'),
      ('role-h-docs', ${tenantId}, 'h_docs', '知识库文档管理', '["workbench:use"]'),
      ('role-h-bases', ${tenantId}, 'h_bases', '知识库管理', '["workbench:use","admin:knowledge:write"]')
  `
  await addUser(users.bases, ['role-employee', 'role-h-bases'])
  await addUser(users.viewer, ['role-employee', 'role-h-view'])
  await addUser(users.docs, ['role-employee', 'role-h-docs'])
  await addUser(users.proc, ['role-employee', 'role-h-bases'])
  await addUser(users.outsider, ['role-employee', 'role-h-view'])
  await addUser(users.other, ['role-employee', 'role-h-bases'])
  // 根 → 供应链部 → 计划组；根 → 采购组；根 → 财务部。
  await database`
    insert into org_departments (id, tenant_id, parent_id, name, path) values
      ('dept-supply', ${tenantId}, ${root}, '供应链部', ${`/${root}/dept-supply/`}),
      ('dept-plan', ${tenantId}, 'dept-supply', '计划组', ${`/${root}/dept-supply/dept-plan/`}),
      ('dept-proc', ${tenantId}, ${root}, '采购组', ${`/${root}/dept-proc/`}),
      ('dept-finance', ${tenantId}, ${root}, '财务部', ${`/${root}/dept-finance/`})
  `
  for (const user of [users.bases, users.viewer, users.docs, users.other]) await member(user, 'dept-plan', true)
  await member(users.bases, 'dept-proc')
  await member(users.proc, 'dept-proc', true)
  await member(users.outsider, 'dept-finance', true)
})

after(async () => {
  await double?.stop()
  await otherDouble?.stop()
  await throwaway?.dispose()
})

test('D1 建根库/子库：子库继承父库部门、独立默认授权、真实深度与树形字段', async () => {
  const rootBase = await service.create(users.bases, { name: '计划组规程库', ownerDepartmentId: 'dept-plan' })
  assert.equal(rootBase.parentId, null)
  assert.equal(rootBase.parentName, null)
  assert.equal(rootBase.hasHiddenParent, false)
  assert.deepEqual(rootBase.ancestors, [])
  assert.equal(rootBase.depth, 0)
  assert.equal(rootBase.trueDepth, 0)
  assert.equal(rootBase.canCreateChild, true)
  assert.equal(rootBase.visibleChildCount, 0)

  const child = await service.create(users.bases, { name: '计划组排产子库', parentId: rootBase.id, ownerDepartmentId: 'dept-plan' })
  assert.equal(child.parentId, rootBase.id)
  assert.equal(child.parentName, '计划组规程库')
  assert.deepEqual(child.ancestors, [{ id: rootBase.id, name: '计划组规程库' }])
  assert.equal(child.depth, 1)
  assert.equal(child.trueDepth, 1)
  assert.equal(child.canCreateChild, true)
  assert.equal(child.scope, 'department')
  assert.equal(child.ownerDepartmentId, 'dept-plan')
  // 子库只生成自己的默认授权，不继承父库其他授权。
  assert.deepEqual(child.grants.map(grant => [grant.departmentName, grant.includeDescendants, grant.grantedVia]), [['计划组', true, 'employee']])

  // 不传归属部门也按父库继承。
  const inherited = await service.create(users.bases, { name: '计划组补货子库', parentId: rootBase.id })
  assert.equal(inherited.ownerDepartmentId, 'dept-plan')
  assert.equal(inherited.trueDepth, 1)

  // 跨部门子库拒绝。
  await rejectsWith(
    () => service.create(users.bases, { name: '跨部门子库', parentId: rootBase.id, ownerDepartmentId: 'dept-proc' }),
    422,
  )

  // 真实深度到 2（孙库）后不能再建子库。
  const grandchild = await service.create(users.bases, { name: '计划组排产孙库', parentId: child.id })
  assert.equal(grandchild.trueDepth, 2)
  assert.equal(grandchild.canCreateChild, false)
  await rejectsWith(
    () => service.create(users.bases, { name: '第 4 层子库', parentId: grandchild.id }),
    422,
    /子库最多 3 层/,
  )

  // 列表只展示根库；有可见父库的子库由详情“子库”接口读取。
  const listed = await service.list(users.viewer)
  assert.ok(listed.some(base => base.id === rootBase.id))
  assert.ok(!listed.some(base => base.id === child.id))
  const rootDetail = await service.get(users.viewer, rootBase.id)
  assert.equal(rootDetail.visibleChildCount, 2)
  const children = await service.listChildren(users.viewer, rootBase.id)
  assert.deepEqual(children.map(base => base.name).sort(), ['计划组补货子库', '计划组排产子库'].sort())

  // 权限失败：只有文档管理级别不能建库；有管理级别但父库不可见按 404。
  await rejectsWith(() => service.create(users.docs, { name: '文档管理员子库', parentId: rootBase.id }), 403)
  await rejectsWith(() => service.create(users.proc, { name: '不可见父库子库', parentId: rootBase.id }), 404)

  // 个人库父子关系：只有本人能创建，子库没有部门授权。
  const personalRoot = await service.create(users.bases, { name: '我的排产笔记' })
  assert.equal(personalRoot.scope, 'personal')
  const personalChild = await service.create(users.bases, { name: '我的排产子笔记', parentId: personalRoot.id })
  assert.equal(personalChild.scope, 'personal')
  assert.equal(personalChild.ownerUserId, users.bases)
  assert.equal(personalChild.ownerDepartmentId, null)
  assert.deepEqual(personalChild.grants, [])
  // 其他员工即使有知识库管理级别也看不到别人的个人库，因此不能建子库。
  await rejectsWith(() => service.create(users.other, { name: '越权个人子库', parentId: personalRoot.id }), 404)
})

test('D1 隐藏祖先：真实深度限制、canCreateChild 与展示字段不泄露上级名称', async () => {
  // R 可见顶级库 → H 隐藏中层库（无计划组授权）→ G 可见孙库（计划组授权）。
  await seedBase({ id: 'kb-h-r', name: '可见顶级库', ownerDepartmentId: 'dept-plan' })
  await seedGrant('grant-h-r', 'kb-h-r', 'dept-plan')
  await seedBase({ id: 'kb-h-h', name: '隐藏中层库', ownerDepartmentId: 'dept-finance', parentId: 'kb-h-r' })
  await seedBase({ id: 'kb-h-g', name: '隐藏上级的孙库', ownerDepartmentId: 'dept-plan', parentId: 'kb-h-h' })
  await seedGrant('grant-h-g', 'kb-h-g', 'dept-plan')

  const base = await service.get(users.viewer, 'kb-h-g')
  assert.equal(base.parentId, null, '隐藏父库不返回 ID')
  assert.equal(base.parentName, null, '隐藏父库不返回名称')
  assert.equal(base.hasHiddenParent, true)
  assert.equal(base.trueDepth, 2)
  assert.equal(base.depth, 1, '可见祖先只有顶级库')
  assert.deepEqual(base.ancestors, [{ id: 'kb-h-r', name: '可见顶级库' }])
  assert.equal(base.canCreateChild, false, 'canCreateChild 按真实深度计算')
  assert.ok(!JSON.stringify(base).includes('隐藏中层库'))

  // 列表把隐藏祖先下的子库作为顶层展示并标记；隐藏祖先本身不可见。
  const listed = await service.list(users.viewer)
  const topLevel = listed.find(item => item.id === 'kb-h-g')
  assert.ok(topLevel)
  assert.equal(topLevel.hasHiddenParent, true)
  assert.ok(!listed.some(item => item.id === 'kb-h-h'))
  assert.ok(listed.some(item => item.id === 'kb-h-r'), '可见顶级库本身正常展示')
  // 可见顶级库只显示可见直接子库数（隐藏中层库不计入）。
  assert.equal((await service.get(users.viewer, 'kb-h-r')).visibleChildCount, 0)

  // 隐藏祖先不可见：详情与子库接口都返回 404。
  await rejectsWith(() => service.get(users.viewer, 'kb-h-h'), 404)
  await rejectsWith(() => service.listChildren(users.viewer, 'kb-h-h'), 404)

  // 真实深度已到 2：即使当前用户能管理该库，也不能在第 4 层新建。
  await rejectsWith(
    () => service.create(users.bases, { name: '隐藏链第 4 层', parentId: 'kb-h-g' }),
    422,
    /子库最多 3 层/,
  )
})

test('D1 子库按自己的授权可见：父库授权不下放', async () => {
  await seedBase({ id: 'kb-grant-parent', name: '共享父库', ownerDepartmentId: 'dept-plan' })
  await seedGrant('grant-parent-plan', 'kb-grant-parent', 'dept-plan')
  await seedGrant('grant-parent-proc', 'kb-grant-parent', 'dept-proc', false)
  await seedBase({ id: 'kb-grant-child', name: '独立授权子库', ownerDepartmentId: 'dept-plan', parentId: 'kb-grant-parent' })
  await seedGrant('grant-child-plan', 'kb-grant-child', 'dept-plan')

  // 采购组能看到父库，但看不到只授给计划组的子库。
  assert.ok((await service.list(users.proc)).some(base => base.id === 'kb-grant-parent'))
  assert.deepEqual(await service.listChildren(users.proc, 'kb-grant-parent'), [])
  await rejectsWith(() => service.get(users.proc, 'kb-grant-child'), 404)

  // 计划组成员看到子库，父库的可见子库数为 1。
  assert.deepEqual((await service.listChildren(users.viewer, 'kb-grant-parent')).map(base => base.id), ['kb-grant-child'])
  assert.equal((await service.get(users.viewer, 'kb-grant-parent')).visibleChildCount, 1)

  // 通过接口新建的子库同样只生成自己的默认授权，不复制父库对采购组的授权。
  const created = await service.create(users.bases, { name: '新建独立授权子库', parentId: 'kb-grant-parent' })
  assert.deepEqual(created.grants.map(grant => grant.departmentName), ['计划组'])
  await rejectsWith(() => service.get(users.proc, created.id), 404)
})

test('D1 父库必须 active 且可见：停用/不可见父库不能挂子库', async () => {
  const rootBase = await service.create(users.bases, { name: '停用父库', ownerDepartmentId: 'dept-plan' })
  await database`
    update external_knowledge_bases set status = 'unavailable'
     where tenant_id = ${tenantId} and id = ${rootBase.id}
  `
  await rejectsWith(() => service.create(users.bases, { name: '停用父库子库', parentId: rootBase.id }), 404)
  await rejectsWith(() => service.listChildren(users.viewer, rootBase.id), 404)
})

test('D1 移动：成功与审计、成环、跨 scope/owner、整棵子树深度、权限失败', async () => {
  const a = await service.create(users.bases, { name: '移动 A 根库', ownerDepartmentId: 'dept-plan' })
  const b = await service.create(users.bases, { name: '移动 B 子库', parentId: a.id })
  const c = await service.create(users.bases, { name: '移动 C 目标根库', ownerDepartmentId: 'dept-plan' })

  const moved = await service.move(users.bases, b.id, { parentId: c.id })
  assert.equal(moved.parentId, c.id)
  assert.equal(moved.parentName, '移动 C 目标根库')
  assert.equal(moved.trueDepth, 1)
  assert.equal(moved.depth, 1)
  const [moveAudit] = await database<{ action: string }[]>`
    select action from audit_events
     where tenant_id = ${tenantId} and action = 'knowledge.base.move' and object_id = ${b.id}
     order by occurred_at desc limit 1
  `
  assert.equal(moveAudit?.action, 'knowledge.base.move')

  // 不能移到自己或自己的后代下。
  await rejectsWith(() => service.move(users.bases, b.id, { parentId: b.id }), 409)
  const x = await service.create(users.bases, { name: '成环 X 根库', ownerDepartmentId: 'dept-plan' })
  const y = await service.create(users.bases, { name: '成环 Y 子库', parentId: x.id })
  await rejectsWith(() => service.move(users.bases, x.id, { parentId: y.id }), 409)

  // 跨 scope（个人库/部门库）与跨部门都拒绝。
  const personal = await service.create(users.bases, { name: '移动个人库' })
  await rejectsWith(() => service.move(users.bases, b.id, { parentId: personal.id }), 422)
  const procRoot = await service.create(users.bases, { name: '采购组目标库', ownerDepartmentId: 'dept-proc' })
  await rejectsWith(() => service.move(users.bases, c.id, { parentId: procRoot.id }), 422)

  // 移动后整棵子树最多 3 层：目标已在第 2 层、当前库还有 1 层子库时拒绝。
  const deepTargetRoot = await service.create(users.bases, { name: '深度目标根库', ownerDepartmentId: 'dept-plan' })
  const deepTarget = await service.create(users.bases, { name: '深度目标子库', parentId: deepTargetRoot.id })
  const deepRoot = await service.create(users.bases, { name: '深度来源根库', ownerDepartmentId: 'dept-plan' })
  await service.create(users.bases, { name: '深度来源子库', parentId: deepRoot.id })
  await rejectsWith(() => service.move(users.bases, deepRoot.id, { parentId: deepTarget.id }), 422, /3 层/)

  // 设为顶级库。
  const reparented = await service.move(users.bases, deepTarget.id, { parentId: null })
  assert.equal(reparented.parentId, null)
  assert.equal(reparented.trueDepth, 0)
  assert.equal((await service.get(users.bases, deepTargetRoot.id)).visibleChildCount, 0)

  // 本身就是顶级库、且子树已有 3 层时，设为顶级是合法操作（不因 +1 误判超过上限）。
  const topRoot = await service.create(users.bases, { name: '三级根库', ownerDepartmentId: 'dept-plan' })
  const topChild = await service.create(users.bases, { name: '三级子库', parentId: topRoot.id })
  await service.create(users.bases, { name: '三级孙库', parentId: topChild.id })
  const topLevel = await service.move(users.bases, topRoot.id, { parentId: null })
  assert.equal(topLevel.parentId, null)
  assert.equal(topLevel.trueDepth, 0)
  assert.equal(topLevel.canCreateChild, true)

  // 权限失败：文档级别 403；不可见目标 404。
  await rejectsWith(() => service.move(users.docs, b.id, { parentId: c.id }), 403)
  await rejectsWith(() => service.move(users.outsider, b.id, { parentId: c.id }), 404)
  await rejectsWith(() => service.move(users.bases, b.id, { parentId: 'kb-h-h' }), 404)
})

test('D1 建库远端成功后连接换址：只用创建时原客户端补偿删除，不写入旧实例 active 库', async () => {
  const name = '补偿换址库'
  const beforeRequests = double.requests.length
  double.delayMs = 300
  try {
    const creation = service.create(users.bases, { name, ownerDepartmentId: 'dept-plan' })
    await waitFor(
      () => double.requests.slice(beforeRequests).some(request => request.method === 'POST' && request.path === '/api/v1/knowledge-bases'),
      '远端建库请求',
    )
    await database`
      update external_knowledge_connections
         set base_url = ${otherUrl}, configuration_revision = configuration_revision + 1
       where tenant_id = ${tenantId}
    `
    await rejectsWith(() => creation, 409)
  } finally {
    double.delayMs = 0
    await restoreConnection()
  }
  // 平台侧没有记录，远端新建库已用原客户端删除；新地址从未收到请求。
  assert.equal((await database`select id from external_knowledge_bases where tenant_id = ${tenantId} and name = ${name}`).length, 0)
  assert.ok(![...double.knowledgeBases.values()].some(body => body.name === name))
  assert.equal(otherDouble.requests.length, 0)
  const [compensated] = await database<{ action: string; result: string }[]>`
    select action, result from audit_events
     where tenant_id = ${tenantId} and action = 'knowledge.base.create.compensate'
     order by occurred_at desc limit 1
  `
  assert.equal(compensated?.action, 'knowledge.base.create.compensate')
  assert.equal(compensated?.result, 'success')
})

test('D1 建库补偿删除失败：登记受控孤库对账事实', async () => {
  const name = '补偿失败库'
  const beforeRequests = double.requests.length
  double.delayMs = 300
  double.failDeleteKnowledgeBaseWith = 503
  try {
    const creation = service.create(users.bases, { name, ownerDepartmentId: 'dept-plan' })
    await waitFor(
      () => double.requests.slice(beforeRequests).some(request => request.method === 'POST' && request.path === '/api/v1/knowledge-bases'),
      '远端建库请求',
    )
    await database`
      update external_knowledge_connections
         set base_url = ${otherUrl}, configuration_revision = configuration_revision + 1
       where tenant_id = ${tenantId}
    `
    await rejectsWith(() => creation, 409)
  } finally {
    double.delayMs = 0
    double.failDeleteKnowledgeBaseWith = null
    await restoreConnection()
  }
  assert.equal((await database`select id from external_knowledge_bases where tenant_id = ${tenantId} and name = ${name}`).length, 0)
  // 补偿删除失败：远端仍存在，必须留下可追踪的孤库对账事实。
  assert.ok([...double.knowledgeBases.values()].some(body => body.name === name))
  const [orphan] = await database<{ action: string; result: string; detail: string }[]>`
    select action, result, safe_context->>'detail' as detail from audit_events
     where tenant_id = ${tenantId} and action = 'knowledge.base.orphan'
     order by occurred_at desc limit 1
  `
  assert.equal(orphan?.action, 'knowledge.base.orphan')
  assert.equal(orphan?.result, 'failed')
  assert.match(orphan?.detail ?? '', /对账/)
})

test('D1 建库远端成功后部门成员被撤销：拒绝提交并只用原客户端补偿', async () => {
  const name = '补偿撤权库'
  const beforeRequests = double.requests.length
  double.delayMs = 300
  try {
    const creation = service.create(users.bases, { name, ownerDepartmentId: 'dept-plan' })
    await waitFor(
      () => double.requests.slice(beforeRequests).some(request => request.method === 'POST' && request.path === '/api/v1/knowledge-bases'),
      '远端建库请求',
    )
    await database`
      delete from org_department_members
       where tenant_id = ${tenantId} and user_id = ${users.bases} and department_id = 'dept-plan'
    `
    await rejectsWith(() => creation, 403)
  } finally {
    double.delayMs = 0
    await database`
      delete from org_department_members
       where tenant_id = ${tenantId} and user_id = ${users.bases} and department_id = 'dept-plan'
    `
    await member(users.bases, 'dept-plan', true)
  }
  assert.equal((await database`select id from external_knowledge_bases where tenant_id = ${tenantId} and name = ${name}`).length, 0)
  assert.ok(![...double.knowledgeBases.values()].some(body => body.name === name))
  const [compensated] = await database<{ action: string }[]>`
    select action from audit_events
     where tenant_id = ${tenantId} and action like 'knowledge.base.create.compensate'
     order by occurred_at desc limit 1
  `
  assert.equal(compensated?.action, 'knowledge.base.create.compensate')
})

test('D1 移动等待树锁后重新验证权限：撤权先提交时拒绝移动', async () => {
  const current = await service.create(users.bases, { name: '锁等待当前库', ownerDepartmentId: 'dept-plan' })
  const target = await service.create(users.bases, { name: '锁等待目标库', ownerDepartmentId: 'dept-plan' })
  const lockClient = createDatabase({ url: throwaway.url, maxConnections: 1 })
  let releaseLock: () => void = () => undefined
  const held = new Promise<void>(resolve => { releaseLock = resolve })
  const locking = lockClient.begin(async transaction => {
    await transaction`select pg_advisory_xact_lock(hashtextextended(${`knowledge-tree:${tenantId}`}, 0::bigint))`
    await held
  })
  try {
    // 确认树锁已由测试连接持有，再发起移动，避免竞态。
    await waitFor(async () => {
      const [row] = await database<{ held: number }[]>`
        select count(*)::int as held from pg_locks
         where locktype = 'advisory' and granted
           and database = (select oid from pg_database where datname = current_database())
      `
      return (row?.held ?? 0) > 0
    }, '测试连接持有树锁')
    const moving = service.move(users.bases, current.id, { parentId: target.id })
    // 等到移动事务进入树锁等待（等待 advisory 锁的后端）。
    await waitFor(async () => {
      const [row] = await database<{ waiting: number }[]>`
        select count(*)::int as waiting from pg_stat_activity
         where datname = current_database() and wait_event_type = 'Lock' and wait_event = 'advisory'
      `
      return (row?.waiting ?? 0) > 0
    }, '移动等待树锁')
    // 等待锁期间撤权并提交，然后放行树锁。
    await database`
      delete from org_department_members
       where tenant_id = ${tenantId} and user_id = ${users.bases} and department_id = 'dept-plan'
    `
    releaseLock()
    await locking
    await rejectsWith(() => moving, 403)
  } finally {
    releaseLock()
    await locking.catch(() => undefined)
    await lockClient.end().catch(() => undefined)
    await database`
      delete from org_department_members
       where tenant_id = ${tenantId} and user_id = ${users.bases} and department_id = 'dept-plan'
    `
    await member(users.bases, 'dept-plan', true)
  }
  // 移动没有提交。
  assert.equal((await service.get(users.viewer, current.id)).parentId, null)
})
