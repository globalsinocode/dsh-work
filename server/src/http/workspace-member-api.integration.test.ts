import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { after, before, test } from 'node:test'

import type { RequestIdentity } from '../modules/identity/types.ts'
import { PostgresAuthorizationService } from '../modules/authorization/postgres-authorization-service.ts'
import type { DatabaseClient } from '../infrastructure/postgres/database.ts'
import { createThrowawayDatabase, type ThrowawayDatabase } from '../infrastructure/postgres/test-database.ts'
import { PostgresWorkspaceMemberService } from '../modules/workbench/application/postgres-workspace-member-service.ts'
import { Router } from './router.ts'
import { registerWorkspaceMemberRoutes } from './workbench/workspace-member-routes.ts'

const databaseUrl = process.env.DSH_WORK_TEST_DATABASE_URL
if (!databaseUrl) throw new Error('DSH_WORK_TEST_DATABASE_URL 未配置')

const tenantId = 'tenant-dsh-work'

let database: DatabaseClient
let throwaway: ThrowawayDatabase
let server: Server
let baseUrl = ''
let authorization: PostgresAuthorizationService
let members: PostgresWorkspaceMemberService

interface MemberRow {
  userId: string
  role: 'owner' | 'member'
}

interface RevocationEventRow {
  userId: string
  kind: string
  payload: Record<string, string>
  payloadHash: string
  status: string
}

before(async () => {
  // 一次性库：避免共享 dev 库的历史数据累积影响断言。
  throwaway = await createThrowawayDatabase({ namePrefix: 'dsh_work_member_api_test', maxConnections: 8 })
  database = throwaway.client

  authorization = new PostgresAuthorizationService(database)
  members = new PostgresWorkspaceMemberService(database, authorization)
  const router = new Router({ authenticateApi: testApiAuthenticator })
  registerWorkspaceMemberRoutes(router, members, authorization)
  server = createServer((request, response) => void router.handle(request, response))
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('测试 HTTP Server 没有获得端口')
  baseUrl = `http://127.0.0.1:${address.port}`
})

after(async () => {
  if (server?.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  await throwaway.dispose()
})

// ---------------------------------------------------------------------------
// 成员候选人查询
// ---------------------------------------------------------------------------

test('负责人可以分页搜索业务员工目录候选人，仅返回最小字段并排除已有成员', async () => {
  const workspaceId = 'ws-1a-candidates'
  const ownerId = 'user-1a-cand-owner'
  const joinedId = 'user-1a-cand-joined'
  await createDirectoryUser(ownerId, '甄负责人', { department: '总经办' })
  await createDirectoryUser(joinedId, '艾已加入', { department: '供应链中心' })
  await createTeamWorkspace(workspaceId, [
    { userId: ownerId, role: 'owner' },
    { userId: joinedId, role: 'member' },
  ])
  const directory = [
    { id: 'user-1a-cand-a', name: '候选员工1' },
    { id: 'user-1a-cand-b', name: '候选员工2' },
    { id: 'user-1a-cand-c', name: '候选员工3' },
    { id: 'user-1a-cand-d', name: '候选员工4' },
    { id: 'user-1a-cand-e', name: '候选员工5' },
  ]
  for (const item of directory) await createDirectoryUser(item.id, item.name, { department: '数字化中心' })

  const first = await api('GET', `/api/workbench/v1/workspaces/${workspaceId}/member-candidates?limit=2`, { as: ownerId })
  assert.equal(first.status, 200)
  const firstPage = first.body.data as { items: Array<Record<string, unknown>>; nextCursor: string | null }
  assert.equal(firstPage.items.length, 2)
  assert.deepEqual(firstPage.items.map(item => item.id), [directory[0]?.id, directory[1]?.id])
  assert.ok(firstPage.nextCursor)
  for (const item of firstPage.items) {
    assert.deepEqual(Object.keys(item).sort(), ['department', 'displayName', 'id'].sort())
  }

  const second = await api('GET', `/api/workbench/v1/workspaces/${workspaceId}/member-candidates?limit=2&cursor=${encodeURIComponent(firstPage.nextCursor ?? '')}`, { as: ownerId })
  assert.equal(second.status, 200)
  const secondPage = second.body.data as { items: Array<Record<string, unknown>>; nextCursor: string | null }
  assert.deepEqual(secondPage.items.map(item => item.id), [directory[2]?.id, directory[3]?.id])
  assert.ok(secondPage.nextCursor)

  const third = await api('GET', `/api/workbench/v1/workspaces/${workspaceId}/member-candidates?limit=2&cursor=${encodeURIComponent(secondPage.nextCursor ?? '')}`, { as: ownerId })
  assert.equal(third.status, 200)
  const thirdPage = third.body.data as { items: Array<Record<string, unknown>>; nextCursor: string | null }
  assert.deepEqual(thirdPage.items.map(item => item.id), [directory[4]?.id])
  assert.equal(thirdPage.nextCursor, null)

  // 分页结果按 display_name 稳定排序，且不包含空间已有成员与不合目录条件的用户。
  const all = await api('GET', `/api/workbench/v1/workspaces/${workspaceId}/member-candidates?limit=100`, { as: ownerId })
  const allPage = all.body.data as { items: Array<Record<string, unknown>> }
  const ids = allPage.items.map(item => item.id)
  assert.deepEqual(ids, [directory[0]?.id, directory[1]?.id, directory[2]?.id, directory[3]?.id, directory[4]?.id])
  assert.ok(!ids.includes(joinedId))
  assert.ok(!ids.includes(ownerId))
})

test('候选人搜索支持按姓名过滤，离职/停用/非业务/无应用访问账户不可选', async () => {
  const workspaceId = 'ws-1a-cand-filter'
  const ownerId = 'user-1a-cand-filter-owner'
  await createDirectoryUser(ownerId, '候选人过滤负责人')
  await createTeamWorkspace(workspaceId, [{ userId: ownerId, role: 'owner' }])
  await createDirectoryUser('user-1a-filter-match-a', '员工张伟A')
  await createDirectoryUser('user-1a-filter-match-b', '员工张伟B')
  await createDirectoryUser('user-1a-filter-other', '员工李娜')
  await createDirectoryUser('user-1a-filter-disabled', '员工停用张伟', { status: 'disabled' })
  await createDirectoryUser('user-1a-filter-nonbusiness', '员工平台张伟', { business: false })
  await createDirectoryUser('user-1a-filter-no-access', '员工无权张伟', { grantWorkbench: false })
  await createDirectoryUser('user-1a-filter-local', '员工本地张伟')

  const search = await api('GET', `/api/workbench/v1/workspaces/${workspaceId}/member-candidates?query=${encodeURIComponent('张伟')}`, { as: ownerId })
  assert.equal(search.status, 200)
  const ids = (search.body.data as { items: Array<{ id: string }> }).items.map(item => item.id)
  assert.deepEqual(ids, ['user-1a-filter-match-a', 'user-1a-filter-match-b', 'user-1a-filter-local'])
  assert.ok(!ids.includes('user-1a-filter-disabled'))
  assert.ok(!ids.includes('user-1a-filter-nonbusiness'))
  assert.ok(!ids.includes('user-1a-filter-no-access'))
  assert.ok(!ids.includes('user-1a-filter-other'))
})

test('候选人搜索对全体成员开放，非成员被拒绝（设计方案 14.6）', async () => {
  const workspaceId = 'ws-1a-cand-roles'
  const ownerId = 'user-1a-cand-roles-owner'
  const memberId = 'user-1a-cand-roles-member'
  const outsiderId = 'user-1a-cand-roles-outsider'
  await createDirectoryUser(ownerId, '候选人角色创建人')
  await createDirectoryUser(memberId, '候选人角色成员')
  await createDirectoryUser(outsiderId, '候选人角色外部人')
  await createTeamWorkspace(workspaceId, [
    { userId: ownerId, role: 'owner' },
    { userId: memberId, role: 'member' },
  ])

  const asMember = await api('GET', `/api/workbench/v1/workspaces/${workspaceId}/member-candidates`, { as: memberId })
  assert.equal(asMember.status, 200)

  const asOutsider = await api('GET', `/api/workbench/v1/workspaces/${workspaceId}/member-candidates`, { as: outsiderId })
  assert.equal(asOutsider.status, 403)
})

test('候选人搜索拒绝无效分页游标与越界 limit', async () => {
  const workspaceId = 'ws-1a-cand-params'
  const ownerId = 'user-1a-cand-params-owner'
  await createDirectoryUser(ownerId, '候选人参数负责人')
  await createTeamWorkspace(workspaceId, [{ userId: ownerId, role: 'owner' }])

  const badCursor = await api('GET', `/api/workbench/v1/workspaces/${workspaceId}/member-candidates?cursor=${encodeURIComponent('不是游标')}`, { as: ownerId })
  assert.equal(badCursor.status, 422)
  assert.match(errorMessage(badCursor), /游标无效/)

  const badLimit = await api('GET', `/api/workbench/v1/workspaces/${workspaceId}/member-candidates?limit=0`, { as: ownerId })
  assert.equal(badLimit.status, 422)
  assert.match(errorMessage(badLimit), /limit/)
})

// ---------------------------------------------------------------------------
// 添加成员
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 成员名册读取
// ---------------------------------------------------------------------------

test('任何成员可读取员工名册并拿到自己的空间身份，非成员被拒绝', async () => {
  const workspaceId = 'ws-1a-roster'
  const ownerId = 'user-1a-roster-owner'
  const memberId = 'user-1a-roster-member'
  const outsiderId = 'user-1a-roster-outsider'
  await createDirectoryUser(ownerId, '名册创建人')
  await createDirectoryUser(memberId, '名册成员')
  await createDirectoryUser(outsiderId, '名册外部人')
  await createTeamWorkspace(workspaceId, [
    { userId: ownerId, role: 'owner' },
    { userId: memberId, role: 'member' },
  ])

  // 每个成员看到同一份名册，但 currentUserRole 是自己的空间身份。
  const asOwner = await api('GET', `/api/workbench/v1/workspaces/${workspaceId}/members`, { as: ownerId })
  assert.equal(asOwner.status, 200)
  const directory = asOwner.body.data as { items: Array<{ userId: string; role: string }>; currentUserRole: string }
  assert.equal(directory.currentUserRole, 'owner')
  assert.deepEqual(directory.items.map(item => item.userId), [ownerId, memberId], '创建人在前')

  const asMember = await api('GET', `/api/workbench/v1/workspaces/${workspaceId}/members`, { as: memberId })
  assert.equal((asMember.body.data as { currentUserRole: string }).currentUserRole, 'member')

  const outsider = await api('GET', `/api/workbench/v1/workspaces/${workspaceId}/members`, { as: outsiderId })
  assert.equal(outsider.status, 403, '非成员不得读取名册')
})

test('员工名册按候选同一口径返回部门，缺省为「未分配部门」（5-T2）', async () => {
  const workspaceId = 'ws-1a-roster-dept'
  const ownerId = 'user-1a-roster-dept-owner'
  const memberId = 'user-1a-roster-dept-member'
  const noDeptId = 'user-1a-roster-dept-none'
  const candidateId = 'user-1a-roster-dept-candidate'
  await createDirectoryUser(ownerId, '部门名册负责人', { department: '供应链中心' })
  await createDirectoryUser(memberId, '部门名册成员', { department: '计划部' })
  await createDirectoryUser(noDeptId, '部门名册无部门', { department: null })
  await createDirectoryUser(candidateId, '部门名册候选无部门', { department: null })
  await createTeamWorkspace(workspaceId, [
    { userId: ownerId, role: 'owner' },
    { userId: memberId, role: 'member' },
    { userId: noDeptId, role: 'member' },
  ])

  const result = await api('GET', `/api/workbench/v1/workspaces/${workspaceId}/members`, { as: ownerId })
  assert.equal(result.status, 200)
  const items = (result.body.data as { items: Array<Record<string, unknown>> }).items
  assert.deepEqual(items.map(item => item.userId), [ownerId, memberId, noDeptId])
  assert.equal(items[0]?.department, '供应链中心', '名册部门与 users.department_id 一致')
  assert.equal(items[1]?.department, '计划部')
  assert.equal(items[2]?.department, '未分配部门', '缺省部门与候选名册同一口径')
  assert.deepEqual(
    Object.keys(items[0] ?? {}).sort(),
    ['department', 'displayName', 'joinedAt', 'role', 'userId'].sort(),
  )

  // 候选名册同一用户的部门口径必须一致。
  const candidates = await api('GET', `/api/workbench/v1/workspaces/${workspaceId}/member-candidates?limit=100`, { as: ownerId })
  assert.equal(candidates.status, 200)
  const candidate = (candidates.body.data as { items: Array<{ id: string; department: string }> }).items
    .find(item => item.id === candidateId)
  assert.equal(candidate?.department, '未分配部门')
})

test('成员名册对个人工作空间被拒绝', async () => {
  const personalId = 'ws-personal-user-1a-roster-personal'
  await createDirectoryUser('user-1a-roster-personal', '名册个人空间用户')
  const result = await api('GET', `/api/workbench/v1/workspaces/${personalId}/members`, { as: 'user-1a-roster-personal' })
  assert.equal(result.status, 422)
  assert.match(errorMessage(result), /仅支持团队工作空间/)
})

test('负责人添加成员成功后写入成员关系、提升团队授权修订号', async () => {
  const workspaceId = 'ws-1a-add'
  const ownerId = 'user-1a-add-owner'
  const targetId = 'user-1a-add-target'
  await createDirectoryUser(ownerId, '添加成员负责人')
  await createDirectoryUser(targetId, '添加目标甲', { department: '供应链中心' })
  await createTeamWorkspace(workspaceId, [{ userId: ownerId, role: 'owner' }])

  const result = await api('POST', `/api/workbench/v1/workspaces/${workspaceId}/members`, {
    as: ownerId,
    body: { userId: targetId, role: 'member' },
  })
  assert.equal(result.status, 201)
  assert.deepEqual(result.body.data, {
    userId: targetId,
    displayName: '添加目标甲',
    role: 'member',
    joinedAt: (result.body.data as { joinedAt: string }).joinedAt,
  })
  assert.deepEqual(await memberRoles(workspaceId), [
    { userId: ownerId, role: 'owner' },
    { userId: targetId, role: 'member' },
  ])
  assert.equal(await revision(workspaceId), 1)
})

test('重复添加同一成员保持幂等，不重复写入也不提升修订号', async () => {
  const workspaceId = 'ws-1a-add-idempotent'
  const ownerId = 'user-1a-add-idem-owner'
  const targetId = 'user-1a-add-idem-target'
  await createDirectoryUser(ownerId, '幂等添加负责人')
  await createDirectoryUser(targetId, '幂等添加目标')
  await createTeamWorkspace(workspaceId, [{ userId: ownerId, role: 'owner' }])

  const first = await api('POST', `/api/workbench/v1/workspaces/${workspaceId}/members`, {
    as: ownerId,
    body: { userId: targetId, role: 'member' },
  })
  assert.equal(first.status, 201)
  assert.equal(await revision(workspaceId), 1)

  const replay = await api('POST', `/api/workbench/v1/workspaces/${workspaceId}/members`, {
    as: ownerId,
    body: { userId: targetId, role: 'member' },
  })
  assert.equal(replay.status, 200)
  assert.equal((replay.body.data as { role: string }).role, 'member')
  assert.deepEqual(await memberRoles(workspaceId), [
    { userId: ownerId, role: 'owner' },
    { userId: targetId, role: 'member' },
  ])
  assert.equal(await revision(workspaceId), 1)
})

test('停用、非业务员工、无应用访问资格与未知员工均不能添加；独立账号员工可以添加', async () => {
  const workspaceId = 'ws-1a-add-invalid'
  const ownerId = 'user-1a-add-inv-owner'
  await createDirectoryUser(ownerId, '无效目标负责人')
  await createTeamWorkspace(workspaceId, [{ userId: ownerId, role: 'owner' }])
  await createDirectoryUser('user-1a-add-inv-disabled', '停用员工', { status: 'disabled' })
  await createDirectoryUser('user-1a-add-inv-nonbusiness', '平台员工', { business: false })
  await createDirectoryUser('user-1a-add-inv-noaccess', '无权员工', { grantWorkbench: false })
  await createDirectoryUser('user-1a-add-inv-local', '本地员工')

  const disabled = await api('POST', `/api/workbench/v1/workspaces/${workspaceId}/members`, {
    as: ownerId,
    body: { userId: 'user-1a-add-inv-disabled', role: 'member' },
  })
  assert.equal(disabled.status, 409)
  assert.match(errorMessage(disabled), /已停用/)

  const nonBusiness = await api('POST', `/api/workbench/v1/workspaces/${workspaceId}/members`, {
    as: ownerId,
    body: { userId: 'user-1a-add-inv-nonbusiness', role: 'member' },
  })
  assert.equal(nonBusiness.status, 409)
  assert.match(errorMessage(nonBusiness), /业务员工目录/)

  const noAccess = await api('POST', `/api/workbench/v1/workspaces/${workspaceId}/members`, {
    as: ownerId,
    body: { userId: 'user-1a-add-inv-noaccess', role: 'member' },
  })
  assert.equal(noAccess.status, 409)
  assert.match(errorMessage(noAccess), /工作台使用权限/)

  const local = await api('POST', `/api/workbench/v1/workspaces/${workspaceId}/members`, {
    as: ownerId,
    body: { userId: 'user-1a-add-inv-local', role: 'member' },
  })
  assert.equal(local.status, 201, JSON.stringify(local.body))

  const missing = await api('POST', `/api/workbench/v1/workspaces/${workspaceId}/members`, {
    as: ownerId,
    body: { userId: 'user-1a-add-inv-missing', role: 'member' },
  })
  assert.equal(missing.status, 404)
  assert.match(errorMessage(missing), /目标员工不存在/)
})

test('添加成员只能是成员身份：省略身份可以，其他身份（含创建人、协管人、只读成员）被拒绝', async () => {
  const workspaceId = 'ws-1a-add-roles'
  const ownerId = 'user-1a-add-roles-owner'
  const targetId = 'user-1a-add-roles-target'
  await createDirectoryUser(ownerId, '角色范围创建人')
  await createDirectoryUser(targetId, '角色范围目标')
  await createTeamWorkspace(workspaceId, [{ userId: ownerId, role: 'owner' }])

  for (const role of ['boss', 'owner', 'admin', 'viewer']) {
    const result = await api('POST', `/api/workbench/v1/workspaces/${workspaceId}/members`, {
      as: ownerId,
      body: { userId: targetId, role },
    })
    assert.equal(result.status, 422, role)
    assert.match(errorMessage(result), /无效的空间身份/)
  }

  const omitted = await api('POST', `/api/workbench/v1/workspaces/${workspaceId}/members`, {
    as: ownerId,
    body: { userId: targetId },
  })
  assert.equal(omitted.status, 201)
  assert.equal((omitted.body.data as { role: string }).role, 'member')
})

test('成员可以添加成员，非成员不能（设计方案 14.6）', async () => {
  const workspaceId = 'ws-1a-add-denied'
  const ownerId = 'user-1a-add-denied-owner'
  const memberId = 'user-1a-add-denied-member'
  const outsiderId = 'user-1a-add-denied-outsider'
  const targetId = 'user-1a-add-denied-target'
  await createDirectoryUser(ownerId, '添加成员创建人')
  await createDirectoryUser(memberId, '添加成员成员')
  await createDirectoryUser(outsiderId, '添加成员外部人')
  await createDirectoryUser(targetId, '添加成员目标')
  await createTeamWorkspace(workspaceId, [
    { userId: ownerId, role: 'owner' },
    { userId: memberId, role: 'member' },
  ])

  const asOutsider = await api('POST', `/api/workbench/v1/workspaces/${workspaceId}/members`, {
    as: outsiderId,
    body: { userId: targetId, role: 'member' },
  })
  assert.equal(asOutsider.status, 403)

  const asMember = await api('POST', `/api/workbench/v1/workspaces/${workspaceId}/members`, {
    as: memberId,
    body: { userId: targetId, role: 'member' },
  })
  assert.equal(asMember.status, 201)
})

// ---------------------------------------------------------------------------
// 移除成员
// ---------------------------------------------------------------------------

test('负责人移除成员后写入 member_removed 事件并提升修订号，贡献记录不受影响', async () => {
  const workspaceId = 'ws-1a-remove'
  const ownerId = 'user-1a-remove-owner'
  const targetId = 'user-1a-remove-target'
  await createDirectoryUser(ownerId, '移除成员负责人')
  await createDirectoryUser(targetId, '移除成员目标')
  await createTeamWorkspace(workspaceId, [
    { userId: ownerId, role: 'owner' },
    { userId: targetId, role: 'member' },
  ])

  const result = await api('DELETE', `/api/workbench/v1/workspaces/${workspaceId}/members/${targetId}`, { as: ownerId })
  assert.equal(result.status, 200)
  assert.deepEqual(result.body.data, { userId: targetId, removed: true })
  assert.deepEqual(await memberRoles(workspaceId), [{ userId: ownerId, role: 'owner' }])
  assert.equal(await revision(workspaceId), 1)

  const events = await revocationEvents(workspaceId)
  assert.equal(events.length, 1)
  const [event] = events
  assert.equal(event?.userId, targetId)
  assert.equal(event?.kind, 'member_removed')
  assert.equal(event?.status, 'pending')
  assert.deepEqual(event?.payload, { by: ownerId })
})

test('成员可以移除其他成员，不能移除创建人（设计方案 14.6）', async () => {
  const workspaceId = 'ws-1a-remove-admin'
  const ownerId = 'user-1a-rem-adm-owner'
  const actorId = 'user-1a-rem-adm-actor'
  const memberId = 'user-1a-rem-adm-member'
  await createDirectoryUser(ownerId, '成员移除创建人')
  await createDirectoryUser(actorId, '成员移除操作人')
  await createDirectoryUser(memberId, '成员移除目标')
  await createTeamWorkspace(workspaceId, [
    { userId: ownerId, role: 'owner' },
    { userId: actorId, role: 'member' },
    { userId: memberId, role: 'member' },
  ])

  const removeMember = await api('DELETE', `/api/workbench/v1/workspaces/${workspaceId}/members/${memberId}`, { as: actorId })
  assert.equal(removeMember.status, 200)

  const removeOwner = await api('DELETE', `/api/workbench/v1/workspaces/${workspaceId}/members/${ownerId}`, { as: actorId })
  assert.equal(removeOwner.status, 409)
  assert.match(errorMessage(removeOwner), /创建人不能直接移除/)
})

test('负责人不能直接移除自己，必须先转交', async () => {
  const workspaceId = 'ws-1a-remove-owner'
  const ownerId = 'user-1a-rem-own-owner'
  await createDirectoryUser(ownerId, '自移除负责人')
  await createTeamWorkspace(workspaceId, [{ userId: ownerId, role: 'owner' }])

  const result = await api('DELETE', `/api/workbench/v1/workspaces/${workspaceId}/members/${ownerId}`, { as: ownerId })
  assert.equal(result.status, 409)
  assert.match(errorMessage(result), /创建人不能直接移除，请先转交创建人/)
  assert.deepEqual(await memberRoles(workspaceId), [{ userId: ownerId, role: 'owner' }])
})

test('移除非成员目标返回明确错误', async () => {
  const workspaceId = 'ws-1a-remove-missing'
  const ownerId = 'user-1a-rem-mis-owner'
  const outsiderId = 'user-1a-rem-mis-outsider'
  await createDirectoryUser(ownerId, '移除非成员负责人')
  await createDirectoryUser(outsiderId, '移除非成员目标')
  await createTeamWorkspace(workspaceId, [{ userId: ownerId, role: 'owner' }])

  const result = await api('DELETE', `/api/workbench/v1/workspaces/${workspaceId}/members/${outsiderId}`, { as: ownerId })
  assert.equal(result.status, 404)
  assert.match(errorMessage(result), /目标成员不存在于该空间/)
})

// ---------------------------------------------------------------------------
// 主动退出
// ---------------------------------------------------------------------------

test('成员可以主动退出，写入 member_exit 事件并提升修订号', async () => {
  const workspaceId = 'ws-1a-exit'
  const ownerId = 'user-1a-exit-owner'
  const memberId = 'user-1a-exit-member'
  const adminId = 'user-1a-exit-admin'
  await createDirectoryUser(ownerId, '退出空间负责人')
  await createDirectoryUser(memberId, '退出空间成员')
  await createDirectoryUser(adminId, '退出空间管理员')
  await createTeamWorkspace(workspaceId, [
    { userId: ownerId, role: 'owner' },
    { userId: memberId, role: 'member' },
    { userId: adminId, role: 'member' },
  ])

  const exitMember = await api('POST', `/api/workbench/v1/workspaces/${workspaceId}/exit`, { as: memberId })
  assert.equal(exitMember.status, 200)
  assert.deepEqual(exitMember.body.data, { workspaceId, exited: true })
  assert.equal(await revision(workspaceId), 1)

  const exitAdmin = await api('POST', `/api/workbench/v1/workspaces/${workspaceId}/exit`, { as: adminId })
  assert.equal(exitAdmin.status, 200)
  assert.equal(await revision(workspaceId), 2)

  assert.deepEqual(await memberRoles(workspaceId), [{ userId: ownerId, role: 'owner' }])
  const events = await revocationEvents(workspaceId)
  assert.equal(events.length, 2)
  assert.deepEqual(events.find(event => event.kind === 'member_exit' && event.userId === memberId)?.payload, { by: memberId })
  assert.deepEqual(events.find(event => event.kind === 'member_exit' && event.userId === adminId)?.payload, { by: adminId })
})

test('负责人必须先转交才能退出空间', async () => {
  const workspaceId = 'ws-1a-exit-owner'
  const ownerId = 'user-1a-exit-own-owner'
  await createDirectoryUser(ownerId, '自退出负责人')
  await createTeamWorkspace(workspaceId, [{ userId: ownerId, role: 'owner' }])

  const result = await api('POST', `/api/workbench/v1/workspaces/${workspaceId}/exit`, { as: ownerId })
  assert.equal(result.status, 409)
  assert.match(errorMessage(result), /创建人不能直接退出空间，请先转交创建人/)
  assert.deepEqual(await memberRoles(workspaceId), [{ userId: ownerId, role: 'owner' }])
})

// ---------------------------------------------------------------------------
// 负责人转交
// ---------------------------------------------------------------------------

test('负责人转交成功后新旧负责人角色互换，写入两个 role_changed 事件并提升修订号', async () => {
  const workspaceId = 'ws-1a-transfer'
  const ownerId = 'user-1a-transfer-owner'
  const memberId = 'user-1a-transfer-member'
  await createDirectoryUser(ownerId, '转交原负责人')
  await createDirectoryUser(memberId, '转交新负责人')
  await createTeamWorkspace(workspaceId, [
    { userId: ownerId, role: 'owner' },
    { userId: memberId, role: 'member' },
  ])

  const result = await api('POST', `/api/workbench/v1/workspaces/${workspaceId}/owner-transfer`, {
    as: ownerId,
    body: { toUserId: memberId },
  })
  assert.equal(result.status, 200)
  assert.deepEqual(result.body.data, { workspaceId, previousOwnerId: ownerId, newOwnerId: memberId })
  assert.deepEqual(await memberRoles(workspaceId), [
    { userId: ownerId, role: 'member' },
    { userId: memberId, role: 'owner' },
  ])
  assert.equal(await revision(workspaceId), 1)

  const events = await revocationEvents(workspaceId)
  assert.equal(events.length, 2)
  const ownerEvent = events.find(event => event.userId === ownerId)
  assert.equal(ownerEvent?.kind, 'role_changed')
  assert.equal(ownerEvent?.status, 'pending')
  assert.deepEqual(ownerEvent?.payload, { from: 'owner', to: 'member', by: ownerId })
  const targetEvent = events.find(event => event.userId === memberId)
  assert.equal(targetEvent?.kind, 'role_changed')
  assert.equal(targetEvent?.status, 'pending')
  assert.deepEqual(targetEvent?.payload, { from: 'member', to: 'owner', by: ownerId })
})

test('转交目标必须是现有成员，且不能是当前负责人', async () => {
  const workspaceId = 'ws-1a-transfer-invalid'
  const ownerId = 'user-1a-transfer-inv-owner'
  const outsiderId = 'user-1a-transfer-inv-outsider'
  await createDirectoryUser(ownerId, '转交校验负责人')
  await createDirectoryUser(outsiderId, '转交校验非成员')
  await createTeamWorkspace(workspaceId, [{ userId: ownerId, role: 'owner' }])

  const toOutsider = await api('POST', `/api/workbench/v1/workspaces/${workspaceId}/owner-transfer`, {
    as: ownerId,
    body: { toUserId: outsiderId },
  })
  assert.equal(toOutsider.status, 422)
  assert.match(errorMessage(toOutsider), /转交目标必须是该空间的现有成员/)

  const toSelf = await api('POST', `/api/workbench/v1/workspaces/${workspaceId}/owner-transfer`, {
    as: ownerId,
    body: { toUserId: ownerId },
  })
  assert.equal(toSelf.status, 409)
  assert.match(errorMessage(toSelf), /转交目标不能是当前创建人/)
})

test('只有创建人可以发起转交', async () => {
  const workspaceId = 'ws-1a-transfer-denied'
  const ownerId = 'user-1a-transfer-den-owner'
  const adminId = 'user-1a-transfer-den-admin'
  const memberId = 'user-1a-transfer-den-member'
  await createDirectoryUser(ownerId, '转交权限负责人')
  await createDirectoryUser(adminId, '转交权限管理员')
  await createDirectoryUser(memberId, '转交权限成员')
  await createTeamWorkspace(workspaceId, [
    { userId: ownerId, role: 'owner' },
    { userId: adminId, role: 'member' },
    { userId: memberId, role: 'member' },
  ])

  const asAdmin = await api('POST', `/api/workbench/v1/workspaces/${workspaceId}/owner-transfer`, {
    as: adminId,
    body: { toUserId: memberId },
  })
  assert.equal(asAdmin.status, 403)
  assert.match(errorMessage(asAdmin), /无权执行/)

  const asMember = await api('POST', `/api/workbench/v1/workspaces/${workspaceId}/owner-transfer`, {
    as: memberId,
    body: { toUserId: adminId },
  })
  assert.equal(asMember.status, 403)
})

test('并发转交只有一次成功，最终恰好保留一名负责人（AC-02）', async () => {
  const workspaceId = 'ws-1a-transfer-concurrent'
  const ownerId = 'user-1a-transfer-conc-owner'
  const firstTargetId = 'user-1a-transfer-conc-a'
  const secondTargetId = 'user-1a-transfer-conc-b'
  await createDirectoryUser(ownerId, '并发转交负责人')
  await createDirectoryUser(firstTargetId, '并发转交目标甲')
  await createDirectoryUser(secondTargetId, '并发转交目标乙')
  await createTeamWorkspace(workspaceId, [
    { userId: ownerId, role: 'owner' },
    { userId: firstTargetId, role: 'member' },
    { userId: secondTargetId, role: 'member' },
  ])

  const [toFirst, toSecond] = await Promise.all([
    api('POST', `/api/workbench/v1/workspaces/${workspaceId}/owner-transfer`, {
      as: ownerId,
      body: { toUserId: firstTargetId },
    }),
    api('POST', `/api/workbench/v1/workspaces/${workspaceId}/owner-transfer`, {
      as: ownerId,
      body: { toUserId: secondTargetId },
    }),
  ])

  const successes = [toFirst, toSecond].filter(result => result.status === 200)
  assert.equal(successes.length, 1, `期望恰好一次成功，实际状态：${toFirst.status}/${toSecond.status}`)
  const [success] = successes
  assert.ok(success)
  for (const failed of [toFirst, toSecond].filter(result => result.status !== 200)) {
    assert.ok([403, 409].includes(failed.status), `失败转交状态异常：${failed.status}`)
    assert.match(errorMessage(failed), /无权执行|转交|负责人/)
  }

  const newOwnerId = (success.body.data as { newOwnerId: string }).newOwnerId
  const roles = await memberRoles(workspaceId)
  assert.deepEqual(roles, [
    { userId: ownerId, role: 'member' },
    ...(newOwnerId === firstTargetId
      ? [{ userId: firstTargetId, role: 'owner' as const }, { userId: secondTargetId, role: 'member' as const }]
      : [{ userId: firstTargetId, role: 'member' as const }, { userId: secondTargetId, role: 'owner' as const }]),
  ])
})

// ---------------------------------------------------------------------------
// 并发竞争与操作人降级回归
// ---------------------------------------------------------------------------

test('退出与并发负责人转交竞争：失败方得到友好 409，而不是 500 或原始触发器错误', async () => {
  const workspaceId = 'ws-1a-race-exit'
  const ownerId = 'user-1a-race-exit-owner'
  const targetId = 'user-1a-race-exit-target'
  await createDirectoryUser(ownerId, '竞争退出负责人')
  await createDirectoryUser(targetId, '竞争退出成员')
  await createTeamWorkspace(workspaceId, [
    { userId: ownerId, role: 'owner' },
    { userId: targetId, role: 'member' },
  ])

  // 确定性模拟竞争：退出预检读到旧角色后，代理立刻通过真实连接提交一次
  // 负责人转交，随后退出事务的删除就会命中新负责人，延迟单负责人触发器
  // 在提交时中止事务（真实并发下无法保证时序，且存在死锁窗口）。
  const racyDatabase = commitTransferAfterRoleRead(database, {
    workspaceId,
    actorUserId: targetId,
    previousOwnerId: ownerId,
    newOwnerId: targetId,
  })
  const racyMembers = new PostgresWorkspaceMemberService(racyDatabase, authorization)
  const racyRouter = new Router({ authenticateApi: testApiAuthenticator })
  registerWorkspaceMemberRoutes(racyRouter, racyMembers, authorization)
  const racyServer = createServer((request, response) => void racyRouter.handle(request, response))
  await new Promise<void>((resolve, reject) => {
    racyServer.once('error', reject)
    racyServer.listen(0, '127.0.0.1', () => resolve())
  })
  const address = racyServer.address()
  assert.ok(address && typeof address !== 'string')
  const racyBaseUrl = `http://127.0.0.1:${address.port}`
  try {
    const result = await request(racyBaseUrl, 'POST', `/api/workbench/v1/workspaces/${workspaceId}/exit`, {
      as: targetId,
    })
    assert.equal(result.status, 409)
    assert.match(errorMessage(result), /创建人/)
    assert.match(errorMessage(result), /刷新后重试/)
    assert.doesNotMatch(errorMessage(result), /exactly one owner/)

    // 竞争转交保留了下来，最终恰好一名负责人。
    assert.deepEqual(await memberRoles(workspaceId), [
      { userId: ownerId, role: 'member' },
      { userId: targetId, role: 'owner' },
    ])
  } finally {
    await new Promise<void>((resolve, reject) => racyServer.close(error => error ? reject(error) : resolve()))
  }
})

test('操作人在请求处理中被移出后，服务层重新校验并拒绝成员增删（TOCTOU）', async () => {
  const workspaceId = 'ws-1a-toctou'
  const ownerId = 'user-1a-toctou-owner'
  const removedActorId = 'user-1a-toctou-admin'
  const memberId = 'user-1a-toctou-member'
  const candidateId = 'user-1a-toctou-candidate'
  await createDirectoryUser(ownerId, 'TOCTOU 创建人')
  await createDirectoryUser(removedActorId, 'TOCTOU 被移出成员')
  await createDirectoryUser(memberId, 'TOCTOU 成员')
  await createDirectoryUser(candidateId, 'TOCTOU 候选员工')
  await createTeamWorkspace(workspaceId, [
    { userId: ownerId, role: 'owner' },
    { userId: removedActorId, role: 'member' },
    { userId: memberId, role: 'member' },
  ])

  // 模拟路由守卫通过后被移出：守卫读到的还是成员，服务层读到时已不在空间。
  await database`
    delete from workspace_members
     where tenant_id = ${tenantId} and workspace_id = ${workspaceId} and user_id = ${removedActorId}
  `

  await assert.rejects(
    () => members.addMember(workspaceId, candidateId, removedActorId),
    /当前用户不是该空间的成员/,
  )
  await assert.rejects(
    () => members.removeMember(workspaceId, memberId, removedActorId),
    /当前用户不是该空间的成员/,
  )

  // 两次拒绝都没有留下任何变更：候选人未加入，原有成员不变。
  assert.deepEqual(await memberRoles(workspaceId), [
    { userId: ownerId, role: 'owner' },
    { userId: memberId, role: 'member' },
  ])
})

// ---------------------------------------------------------------------------
// 个人工作空间拒绝
// ---------------------------------------------------------------------------

test('所有成员管理端点都拒绝个人工作空间', async () => {
  const personalWorkspaceId = 'ws-personal-U00001'
  const requests = [
    () => api('GET', `/api/workbench/v1/workspaces/${personalWorkspaceId}/member-candidates`, { as: 'U00001' }),
    () => api('POST', `/api/workbench/v1/workspaces/${personalWorkspaceId}/members`, { as: 'U00001', body: { userId: 'U00008', role: 'member' } }),
    () => api('DELETE', `/api/workbench/v1/workspaces/${personalWorkspaceId}/members/U00008`, { as: 'U00001' }),
    () => api('POST', `/api/workbench/v1/workspaces/${personalWorkspaceId}/exit`, { as: 'U00001' }),
    () => api('POST', `/api/workbench/v1/workspaces/${personalWorkspaceId}/owner-transfer`, { as: 'U00001', body: { toUserId: 'U00008' } }),
  ]
  for (const run of requests) {
    const result = await run()
    assert.equal(result.status, 422)
    assert.equal(result.body.error?.code, 'invalid_request')
    assert.match(errorMessage(result), /仅支持团队工作空间/)
  }
})

test('归档空间：访问撤销与创建人转交仍可执行，成员新增/退出仍拒绝（3-T1 治理例外）', async () => {
  const workspaceId = 'ws-3t1-governance'
  const ownerId = 'user-3t1-gov-owner'
  const adminId = 'user-3t1-gov-admin'
  const memberId = 'user-3t1-gov-member'
  const successorId = 'user-3t1-gov-successor'
  const removedId = 'user-3t1-gov-removed'
  await createDirectoryUser(ownerId, '归档治理负责人')
  await createDirectoryUser(adminId, '归档治理管理员')
  await createDirectoryUser(memberId, '归档治理成员')
  await createDirectoryUser(successorId, '归档治理继任者')
  await createDirectoryUser(removedId, '归档治理被移除者')
  await createTeamWorkspace(workspaceId, [
    { userId: ownerId, role: 'owner' },
    { userId: adminId, role: 'member' },
    { userId: memberId, role: 'member' },
    { userId: removedId, role: 'member' },
    { userId: successorId, role: 'member' },
  ])
  await archive(workspaceId)

  const beforeRevocationRevision = await revision(workspaceId)

  // 治理例外：负责人/管理员仍可撤销访问（移出成员），并写入收权事件。
  const removal = await api('DELETE', `/api/workbench/v1/workspaces/${workspaceId}/members/${removedId}`, { as: ownerId })
  assert.equal(removal.status, 200, '归档空间必须仍能撤销成员访问')
  assert.equal((await memberRoles(workspaceId)).some(member => member.userId === removedId), false)
  assert.deepEqual(
    (await revocationEvents(workspaceId)).map(event => [event.userId, event.kind]),
    [[removedId, 'member_removed']],
  )
  assert.equal(await revision(workspaceId), beforeRevocationRevision + 1, '收权必须提升团队授权修订号')

  // 执行轨仍拒绝：新增成员、角色调整、主动退出在归档空间一律拒绝。
  // 归档态由 authorizeWorkbench 的成员/状态门禁先行拒绝（403），
  // 不进入服务层的「仅支持团队空间」校验（422）。
  const addAttempt = await api('POST', `/api/workbench/v1/workspaces/${workspaceId}/members`, {
    as: ownerId,
    body: { userId: memberId, role: 'member' },
  })
  assert.equal(addAttempt.status, 403, '归档空间不得新增成员')

  const exitAttempt = await api('POST', `/api/workbench/v1/workspaces/${workspaceId}/exit`, { as: memberId })
  assert.equal(exitAttempt.status, 403, '归档空间不得主动退出')

  const candidateAttempt = await api('GET', `/api/workbench/v1/workspaces/${workspaceId}/member-candidates`, { as: ownerId })
  assert.equal(candidateAttempt.status, 403, '归档空间不得查询成员候选人')

  // 治理例外：负责人转交仍可执行，且恰好保留一名负责人。
  const transfer = await api('POST', `/api/workbench/v1/workspaces/${workspaceId}/owner-transfer`, {
    as: ownerId,
    body: { toUserId: successorId },
  })
  assert.equal(transfer.status, 200, '归档空间必须仍能转交负责人')
  const rolesAfterTransfer = await memberRoles(workspaceId)
  assert.deepEqual(
    rolesAfterTransfer.filter(member => member.role === 'owner').map(member => member.userId),
    [successorId],
  )
  assert.equal(rolesAfterTransfer.find(member => member.userId === ownerId)?.role, 'member')

  // 个人空间行为完全不变（AC-23）。
  const personal = await api('DELETE', '/api/workbench/v1/workspaces/ws-personal-U00001/members/U00008', { as: 'U00001' })
  assert.equal(personal.status, 422)
  assert.match(errorMessage(personal), /仅支持团队工作空间/)
})

test('归档空间的成员与 Agent 名册属读取轨，候选与写操作仍拒绝', async () => {
  const workspaceId = 'ws-archived-roster'
  const ownerId = `${workspaceId}-owner`
  const memberId = `${workspaceId}-member`
  await createDirectoryUser(ownerId, '归档名册负责人')
  await createDirectoryUser(memberId, '归档名册成员')
  await createTeamWorkspace(workspaceId, [{ userId: ownerId, role: 'owner' }, { userId: memberId, role: 'member' }])
  await database`
    update workspaces set status = 'archived' where tenant_id = ${tenantId} and id = ${workspaceId}
  `

  // 读取轨：归档后现任成员仍可读名册（详情页右栏依赖）。
  for (const userId of [ownerId, memberId]) {
    const members = await fetch(`${baseUrl}/api/workbench/v1/workspaces/${workspaceId}/members`, {
      headers: { 'x-test-user-id': userId },
    })
    assert.equal(members.status, 200, `${userId} 应可读取归档空间成员名册`)
  }

  // 执行轨：候选人列表与写操作在归档空间仍拒绝。
  const candidates = await fetch(`${baseUrl}/api/workbench/v1/workspaces/${workspaceId}/member-candidates`, {
    headers: { 'x-test-user-id': ownerId },
  })
  assert.equal(candidates.status, 403, '归档空间不应暴露成员候选')

  // 包装器 `requireTeamActor` 的默认必须是执行轨（质量评审指出该默认此前只有代码阅读、
  // 没有判别性测试）：候选人接口不传 allowArchived，归档空间必须被拒（此套件只注册成员路由，
  // Agent 候选端点由 workspace-agent-member-api 套件覆盖）。
  const candidateDenied = await fetch(`${baseUrl}/api/workbench/v1/workspaces/${workspaceId}/member-candidates`, {
    headers: { 'x-test-user-id': ownerId },
  })
  assert.equal(candidateDenied.status, 403, 'requireTeamActor 默认（执行轨）必须拒绝归档空间的候选人接口')

  const addMember = await fetch(`${baseUrl}/api/workbench/v1/workspaces/${workspaceId}/members`, {
    method: 'POST',
    headers: { 'x-test-user-id': ownerId, 'Content-Type': 'application/json' },
    body: JSON.stringify({ userId: `${workspaceId}-new`, role: 'member' }),
  })
  assert.equal(addMember.status, 403, '归档空间不允许新增成员')

  // 非成员在归档空间同样不得读名册（不可枚举）；且状态码必须与活跃空间一致，
  // 否则可以用状态码区分「已归档」与「不存在/无权」。
  const outsiderId = `${workspaceId}-outsider`
  await createDirectoryUser(outsiderId, '归档名册外部人')
  const outsider = await fetch(`${baseUrl}/api/workbench/v1/workspaces/${workspaceId}/members`, {
    headers: { 'x-test-user-id': outsiderId },
  })
  assert.equal(outsider.status, 403, '非成员不得读取归档空间名册')

  const activeWorkspaceId = `${workspaceId}-active`
  await createTeamWorkspace(activeWorkspaceId, [{ userId: ownerId, role: 'owner' }])
  const outsiderOnActive = await fetch(`${baseUrl}/api/workbench/v1/workspaces/${activeWorkspaceId}/members`, {
    headers: { 'x-test-user-id': outsiderId },
  })
  const outsiderOnMissing = await fetch(`${baseUrl}/api/workbench/v1/workspaces/${workspaceId}-missing/members`, {
    headers: { 'x-test-user-id': outsiderId },
  })
  assert.equal(outsiderOnActive.status, outsider.status, '归档与活跃空间对非成员必须同状态码，不得泄露存在性')
  assert.equal(outsiderOnMissing.status, outsider.status, '不存在空间与归档空间对非成员必须同状态码')
})

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function testApiAuthenticator(request: import('node:http').IncomingMessage): Promise<RequestIdentity> {
  const header = request.headers['x-test-user-id']
  const userId = Array.isArray(header) ? header[0] : header
  if (!userId) {
    const error = new Error('请先登录') as Error & { status: number; code: string }
    error.status = 401
    error.code = 'authentication_required'
    throw error
  }
  return Promise.resolve({
    audience: 'workbench',
    applicationId: 'test-workbench',
    sessionHash: `test-session-${userId}`,
    userId,
    subject: `directory:${userId}`,
    profile: {
      id: userId,
      name: userId,
      title: '员工',
      department: '测试部门',
      avatarText: '测',
      role: 'employee',
      dataScopes: ['enterprise:authorized'],
    },
    roleIds: ['role-employee'],
    permissions: ['workbench:use'],
    dataScopes: ['enterprise:authorized'],
    authorizationVersion: 1,
    identityProvider: 'local-password',
  })
}

async function createDirectoryUser(
  id: string,
  displayName: string,
  options: {
    status?: 'active' | 'disabled'
    business?: boolean
    department?: string | null
    grantWorkbench?: boolean
  } = {},
) {
  await database`
    insert into users (
      id, tenant_id, external_subject, display_name, department_id, status,
      identity_provider, business_user
    ) values (
      ${id}, ${tenantId}, ${`directory:${id}`}, ${displayName},
      ${options.department ?? null}, ${options.status ?? 'active'},
      'local', ${options.business ?? true}
    )
  `
  if (options.grantWorkbench ?? true) {
    await database`
      insert into user_roles (tenant_id, user_id, role_id)
      values (${tenantId}, ${id}, 'role-employee')
      on conflict do nothing
    `
  } else {
    // 业务员工由触发器自动持有“员工”；删掉它模拟没有工作台使用权限的存量账号。
    await database`delete from user_roles where tenant_id = ${tenantId} and user_id = ${id} and role_id = 'role-employee'`
  }
}

/** 3-T2 的归档 API 尚未实现；测试按既有约定直接用 SQL 落归档态。 */
async function archive(workspaceId: string) {
  await database`
    update workspaces set status = 'archived', archived_at = now()
     where tenant_id = ${tenantId} and id = ${workspaceId}
  `
}

async function createTeamWorkspace(workspaceId: string, members: MemberRow[]) {
  await database`
    insert into workspaces (id, tenant_id, name, description, workspace_type, created_by, status)
    values (${workspaceId}, ${tenantId}, '1A 成员管理测试团队空间', '', 'team', 'U00001', 'active')
  `
  for (const member of members) {
    await database`
      insert into workspace_members (tenant_id, workspace_id, user_id, member_role, added_by)
      values (${tenantId}, ${workspaceId}, ${member.userId}, ${member.role}, ${members[0]?.userId ?? 'U00001'})
    `
  }
}

async function api(method: string, path: string, options: { as?: string; body?: unknown } = {}) {
  return request(baseUrl, method, path, options)
}

async function request(base: string, method: string, path: string, options: { as?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = { Accept: 'application/json' }
  if (options.as) headers['x-test-user-id'] = options.as
  const init: RequestInit = { method, headers }
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json'
    init.body = JSON.stringify(options.body)
  }
  const response = await fetch(`${base}${path}`, init)
  const body = await response.json().catch(() => null) as {
    data?: unknown
    error?: { code: string; message: string }
  }
  return { status: response.status, body }
}

/**
 * 确定性模拟“预检读到旧角色”的竞争：包装数据库客户端，在成员角色读取
 * （memberRoleOf 的查询）完成后立刻通过真实客户端提交一次负责人转交，
 * 再返回读到的旧角色。随后服务端的删除/降级就会命中新负责人，由延迟
 * 单负责人触发器在提交时中止事务。
 */
function commitTransferAfterRoleRead(
  real: DatabaseClient,
  options: {
    workspaceId: string
    actorUserId: string
    previousOwnerId: string
    newOwnerId: string
  },
): DatabaseClient {
  let injected = false
  return new Proxy(real, {
    get(target, property) {
      const value = Reflect.get(target, property, target)
      if (typeof value !== 'function') return value
      return (...args: unknown[]) => Reflect.apply(value, target, args)
    },
    async apply(target, _thisArg, args) {
      const [first] = args as [unknown, ...unknown[]]
      const sqlText = Array.isArray(first) && Array.isArray((first as { raw?: unknown }).raw)
        ? (first as string[]).join('?')
        : ''
      const isActorRoleRead = sqlText.includes('select member_role as role from workspace_members')
        && args.includes(options.actorUserId)
      const result = await Reflect.apply(target, target, args)
      if (!injected && isActorRoleRead) {
        injected = true
        await real`
          update workspace_members
             set member_role = case
               when user_id = ${options.previousOwnerId} then 'member'
               when user_id = ${options.newOwnerId} then 'owner'
             end
           where tenant_id = ${tenantId}
             and workspace_id = ${options.workspaceId}
             and user_id in (${options.previousOwnerId}, ${options.newOwnerId})
        `
      }
      return result
    },
  })
}

function errorMessage(result: { body: { error?: { message: string } } }): string {
  return result.body.error?.message ?? ''
}

async function memberRoles(workspaceId: string): Promise<MemberRow[]> {
  const rows = await database<{ userId: string; role: MemberRow['role'] }[]>`
    select user_id as "userId", member_role as role
      from workspace_members
     where tenant_id = ${tenantId} and workspace_id = ${workspaceId}
     order by joined_at asc, user_id asc
  `
  return rows.map(row => ({ userId: row.userId, role: row.role }))
}

async function revision(workspaceId: string): Promise<number> {
  const [row] = await database<{ revision: number }[]>`
    select team_auth_revision as revision from workspaces
     where tenant_id = ${tenantId} and id = ${workspaceId}
  `
  return row?.revision ?? 0
}

async function revocationEvents(workspaceId: string): Promise<RevocationEventRow[]> {
  const rows = await database<{
    userId: string
    kind: string
    payload: Record<string, string>
    payloadHash: string
    status: string
  }[]>`
    select user_id as "userId", kind, payload,
           payload_hash as "payloadHash", status
      from workspace_revocation_events
     where tenant_id = ${tenantId} and workspace_id = ${workspaceId}
     order by created_at asc, id asc
  `
  return rows
}
