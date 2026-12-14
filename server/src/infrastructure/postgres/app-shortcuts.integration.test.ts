import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import http, { createServer, type Server } from 'node:http'
import https from 'node:https'
import { after, before, test } from 'node:test'

import { Router } from '../../http/router.ts'
import { registerAppShortcutRoutes } from '../../http/workbench/app-shortcut-routes.ts'
import { PostgresOperationsService } from '../../modules/admin/application/postgres-operations-service.ts'
import { PostgresAgentService } from '../../modules/agent/postgres-agent-service.ts'
import { PostgresAuthorizationService } from '../../modules/authorization/postgres-authorization-service.ts'
import { ModelGovernanceService } from '../../modules/model/model-governance-service.ts'
import { PostgresModelGovernanceRepository } from '../../modules/model/postgres-model-governance-repository.ts'
import { PostgresRunRepository } from '../../modules/run/postgres-run-repository.ts'
import { RunOrchestrationService } from '../../modules/run/run-orchestration-service.ts'
import type { AgentRuntimePort, RuntimeManifest } from '../../modules/runtime/runtime-types.ts'
import { PostgresSkillService } from '../../modules/skill/postgres-skill-service.ts'
import { PostgresAppShortcutService } from '../../modules/workbench/application/postgres-app-shortcut-service.ts'
import { PostgresConversationRepository } from '../../modules/workbench/application/postgres-conversation-repository.ts'
import { PostgresWorkspaceAgentMemberService } from '../../modules/workbench/application/postgres-workspace-agent-member-service.ts'
import { grantRoleVisibility } from '../../testing/visibility-fixture.ts'
import type { DatabaseClient } from './database.ts'
import { createThrowawayDatabase, type ThrowawayDatabase } from './test-database.ts'

if (!process.env.DSH_WORK_TEST_DATABASE_URL) throw new Error('DSH_WORK_TEST_DATABASE_URL 未配置')

const tenantId = 'tenant-dsh-work'
const ADMIN = 'U00008'
const EMPLOYEE_A = 'U00001'
const EMPLOYEE_B = 'U_APP_B'

let database: DatabaseClient
let throwaway: ThrowawayDatabase
let operations: PostgresOperationsService
let agents: PostgresAgentService
let authorization: PostgresAuthorizationService
let shortcuts: PostgresAppShortcutService

const runtime: AgentRuntimePort = {
  async execute(manifest) {
    return { runId: manifest.run_id, attemptId: manifest.attempt_id, acceptedAt: new Date().toISOString(), done: new Promise(() => undefined) }
  },
  subscribe: () => () => undefined,
  async cancel() { return { accepted: false } },
  status: () => undefined,
  async health() {
    return { status: 'healthy', runtimeId: 'runtime-local-01', activeExecutions: 0, acceptingRuns: true, dshRepository: '/tmp', transport: 'acp-stdio', message: 'test' }
  },
  async close() {},
}

function orchestration() {
  return new RunOrchestrationService(
    new PostgresRunRepository(database),
    new PostgresConversationRepository(database),
    new ModelGovernanceService(new PostgresModelGovernanceRepository(database)),
    runtime,
    undefined,
    operations,
    agents,
    undefined,
    authorization,
    { agentMembers: new PostgresWorkspaceAgentMemberService(database, authorization, agents) },
  )
}

async function publishedAgent(id: string) {
  const created = await agents.createAgent({
    id,
    name: id === 'agent-app-developer' ? '应用开发专家' : '通用助手',
    description: '用于验证个人应用目录装配与运行。',
    owner: '平台治理',
    department: '平台治理',
    welcomeMessage: '你好',
    examplePrompts: ['帮我做一个报名表'],
    systemPrompt: '你是应用开发专家，只处理当前工作区中已授权的内容。',
    maxOutputBytes: 65536,
    maxToolCalls: 20,
    timeoutSeconds: 300,
    skills: [],
    changeSummary: '个人应用目录集成测试',
    actor: ADMIN,
    executionRoleIds: ['role-employee'],
    executionDataScopes: ['workspace:authorized'],
  })
  await database`update agent_versions set status = 'published' where tenant_id = ${tenantId} and id = ${created.version.id}`
  await database`
    update agents set status = 'published', active_version_id = ${created.version.id}, draft_version_id = null
     where tenant_id = ${tenantId} and id = ${created.agent.id}
  `
  await grantRoleVisibility(database, 'agent', created.agent.id, ['role-employee'])
  return created
}

async function createSessionAndRun(userId: string, agentVersionId: string): Promise<{ sessionId: string; runId: string; manifest: RuntimeManifest }> {
  const service = orchestration()
  const session = await service.createSession({ userId, title: '应用开发对话', agentVersionId })
  const run = (await service.startRun({ userId, sessionId: session.id, prompt: '帮我发布一个报名表', idempotencyKey: randomUUID() }))!
  const [attempt] = await database<{ manifest: RuntimeManifest }[]>`
    select manifest from run_attempts where tenant_id = ${tenantId} and run_id = ${run.id}
  `
  assert.ok(attempt, 'Attempt 已创建')
  return { sessionId: session.id, runId: run.id, manifest: attempt.manifest }
}

async function withHttpServer<T>(run: (baseUrl: string) => Promise<T>): Promise<T> {
  const router = new Router({
    authenticateApi: async (request, audience) => {
      const userId = String(request.headers['x-test-user-id'] ?? EMPLOYEE_A)
      return {
        audience,
        applicationId: 'test-workbench',
        sessionHash: `session-${userId}`,
        userId,
        subject: `test:${userId}`,
        profile: {
          id: userId, name: userId, title: '员工', department: '研发', avatarText: '员',
          role: 'employee', dataScopes: ['enterprise:authorized'],
        },
        roleIds: ['role-employee'],
        permissions: ['workbench:use'],
        dataScopes: ['enterprise:authorized'],
        authorizationVersion: 1,
        identityProvider: 'prototype-sso',
      }
    },
  })
  registerAppShortcutRoutes(router, shortcuts, authorization, 'postgres')
  const server: Server = createServer((req, res) => { void router.handle(req, res) })
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve) })
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  try {
    return await run(`http://127.0.0.1:${port}`)
  } finally {
    await new Promise<void>(resolve => { server.close(() => resolve()) })
  }
}

let appDevVersionId: string
let otherAgentVersionId: string

before(async () => {
  throwaway = await createThrowawayDatabase({ namePrefix: 'dsh_work_app_shortcuts_test', maxConnections: 4 })
  database = throwaway.client
  operations = new PostgresOperationsService(database)
  const skills = new PostgresSkillService(database, operations)
  agents = new PostgresAgentService(database, skills)
  authorization = new PostgresAuthorizationService(database)
  shortcuts = new PostgresAppShortcutService(database)

  await database`
    insert into users (id, tenant_id, external_subject, display_name, status, identity_provider, business_user)
    values (${EMPLOYEE_B}, ${tenantId}, ${`directory:app-shortcuts-${EMPLOYEE_B}`}, '测试同事乙', 'active', 'local', true)
  `
  await database`
    insert into user_roles (tenant_id, user_id, role_id)
    values (${tenantId}, ${EMPLOYEE_B}, 'role-employee')
    on conflict do nothing
  `
  await database`update runtimes set capacity = 32 where tenant_id = ${tenantId}`

  appDevVersionId = (await publishedAgent('agent-app-developer')).version.id
  otherAgentVersionId = (await publishedAgent(`agent-general-${randomUUID().slice(0, 8)}`)).version.id
})

after(async () => {
  await throwaway?.dispose()
})

test('迁移 0181 建表及 CHECK 长度约束生效', async () => {
  const [table] = await database<{ name: string }[]>`
    select table_name as name from information_schema.tables
     where table_schema = current_schema() and table_name = 'user_app_shortcuts'
  `
  assert.equal(table?.name, 'user_app_shortcuts')

  // 超长 app_key / name / description / url 在数据库层被 CHECK 约束拒绝
  await assert.rejects(database`
    insert into user_app_shortcuts (id, tenant_id, owner_user_id, app_key, name, url, description)
    values ('chk-1', ${tenantId}, ${EMPLOYEE_A}, '', '名称', 'https://example.com/', '')
  `, /check constraint|violates/)
  await assert.rejects(database`
    insert into user_app_shortcuts (id, tenant_id, owner_user_id, app_key, name, url, description)
    values ('chk-2', ${tenantId}, ${EMPLOYEE_A}, ${'a'.repeat(129)}, '名称', 'https://example.com/', '')
  `, /check constraint|violates/)
  await assert.rejects(database`
    insert into user_app_shortcuts (id, tenant_id, owner_user_id, app_key, name, url, description)
    values ('chk-3', ${tenantId}, ${EMPLOYEE_A}, 'ok-key', ${'名'.repeat(121)}, 'https://example.com/', '')
  `, /check constraint|violates/)
  await assert.rejects(database`
    insert into user_app_shortcuts (id, tenant_id, owner_user_id, app_key, name, url, description)
    values ('chk-4', ${tenantId}, ${EMPLOYEE_A}, 'ok-key', '名称', 'https://example.com/', ${'说'.repeat(501)})
  `, /check constraint|violates/)
  await assert.rejects(database`
    insert into user_app_shortcuts (id, tenant_id, owner_user_id, app_key, name, url, description)
    values ('chk-5', ${tenantId}, ${EMPLOYEE_A}, 'ok-key', '名称', ${`https://example.com/${'a'.repeat(2040)}`}, '')
  `, /check constraint|violates/)
})

test('仅预置应用开发专家在个人对话装配个人应用目录工具；其他 Agent、团队空间、发布试运行均不装配', async () => {
  const personalAppDev = await createSessionAndRun(EMPLOYEE_A, appDevVersionId)
  const personalAppDevTools = personalAppDev.manifest.tools.map(tool => tool.id)
  assert.ok(personalAppDevTools.includes('app_shortcut_save'))
  assert.ok(personalAppDevTools.includes('app_shortcut_remove'))

  const personalOther = await createSessionAndRun(EMPLOYEE_A, otherAgentVersionId)
  const personalOtherTools = personalOther.manifest.tools.map(tool => tool.id)
  assert.equal(personalOtherTools.includes('app_shortcut_save'), false)
  assert.equal(personalOtherTools.includes('app_shortcut_remove'), false)

  // 团队空间即使使用 agent-app-developer 也不装配
  const teamWorkspaceId = `ws-app-team-${randomUUID().slice(0, 8)}`
  await database`
    insert into workspaces (id, tenant_id, name, description, workspace_type, created_by, status)
    values (${teamWorkspaceId}, ${tenantId}, '研发团队空间', '', 'team', ${EMPLOYEE_A}, 'active')
  `
  await database`
    insert into workspace_members (tenant_id, workspace_id, user_id, member_role, added_by)
    values (${tenantId}, ${teamWorkspaceId}, ${EMPLOYEE_A}, 'owner', ${EMPLOYEE_A})
  `
  const agentMembers = new PostgresWorkspaceAgentMemberService(database, authorization, agents)
  const member = await agentMembers.addAgentMember(teamWorkspaceId, 'agent-app-developer', EMPLOYEE_A)
  const service = orchestration()
  const teamSession = await service.createSession({
    userId: EMPLOYEE_A,
    workspaceId: teamWorkspaceId,
    title: '团队讨论',
    agentVersionId: appDevVersionId,
  })
  const teamRun = (await service.startRun({
    userId: EMPLOYEE_A,
    sessionId: teamSession.id,
    workspaceAgentMemberId: member.id,
    prompt: '做一个团队表单',
    idempotencyKey: randomUUID(),
  }))!
  const [teamAttempt] = await database<{ manifest: RuntimeManifest }[]>`
    select manifest from run_attempts where tenant_id = ${tenantId} and run_id = ${teamRun.id}
  `
  const teamTools = teamAttempt!.manifest.tools.map(tool => tool.id)
  assert.equal(teamTools.includes('app_shortcut_save'), false)
  assert.equal(teamTools.includes('app_shortcut_remove'), false)

  // 服务层纵深防线：即使绕过装配阶段直接以团队空间会话或不存在会话调用工具，也必须被拒绝
  await assert.rejects(
    () => shortcuts.saveFromTool(teamAttempt!.manifest, {
      appKey: 'team-forbidden',
      name: '团队空间禁止写入',
      url: 'https://team-forbidden.ferry.example.com/',
    }),
    /员工个人对话/,
  )
  await assert.rejects(
    () => shortcuts.removeFromTool(teamAttempt!.manifest, { appKey: 'team-forbidden' }),
    /员工个人对话/,
  )
  await assert.rejects(
    () => shortcuts.saveFromTool({ ...personalAppDev.manifest, session_id: 'session-does-not-exist' }, {
      appKey: 'missing-session',
      name: '无效会话',
      url: 'https://missing-session.ferry.example.com/',
    }),
    /员工个人对话/,
  )
  await assert.rejects(
    () => shortcuts.removeFromTool({ ...personalAppDev.manifest, session_id: 'session-does-not-exist' }, { appKey: 'missing-session' }),
    /员工个人对话/,
  )

  // 发布试运行不装配
  const trialSessionId = `admin-session-${randomUUID()}`
  await database`
    insert into sessions (id, tenant_id, created_by, title, status, audience, workspace_id, agent_version_id)
    values (${trialSessionId}, ${tenantId}, ${ADMIN}, '试运行', 'active', 'admin', null, null)
  `
  const { runId: trialRunId } = await service.startReleaseTrialCase({
    userId: ADMIN,
    sessionId: trialSessionId,
    agentVersionId: appDevVersionId,
    message: '做一个报名表',
    idempotencyKey: randomUUID(),
  })
  const [trialAttempt] = await database<{ manifest: RuntimeManifest }[]>`
    select manifest from run_attempts where tenant_id = ${tenantId} and run_id = ${trialRunId}
  `
  const trialTools = trialAttempt!.manifest.tools.map(tool => tool.id)
  assert.equal(trialTools.includes('app_shortcut_save'), false)
  assert.equal(trialTools.includes('app_shortcut_remove'), false)
})

test('saveFromTool 去重更新、安全校验、跨用户 404 隔离、removeFromTool 与审计写入', async () => {
  const firstRun = await createSessionAndRun(EMPLOYEE_A, appDevVersionId)
  const secondRun = await createSessionAndRun(EMPLOYEE_A, appDevVersionId)
  const userBRun = await createSessionAndRun(EMPLOYEE_B, appDevVersionId)

  // 拒绝危险协议 / userinfo / 空白与控制字符 / 超长地址与片段 / 非个人运行 / 非人类发起主体
  await assert.rejects(
    () => shortcuts.saveFromTool(firstRun.manifest, { appKey: 'bad-js', name: '非法协议', url: 'javascript:alert(1)' }),
    /HTTP 或 HTTPS/,
  )
  await assert.rejects(
    () => shortcuts.saveFromTool(firstRun.manifest, { appKey: 'bad-data', name: '非法数据协议', url: 'data:text/html,hi' }),
    /HTTP 或 HTTPS/,
  )
  await assert.rejects(
    () => shortcuts.saveFromTool(firstRun.manifest, { appKey: 'bad-userinfo', name: '带账号', url: 'http://user:pass@192.168.31.46:18081/app' }),
    /用户名或密码/,
  )
  await assert.rejects(
    () => shortcuts.saveFromTool(firstRun.manifest, { appKey: 'bad-empty-at', name: '空账号', url: 'http://@time-show.apps.localhost/' }),
    /用户名或密码/,
  )
  await assert.rejects(
    () => shortcuts.saveFromTool(firstRun.manifest, { appKey: 'bad-ctrl', name: '控制字符', url: 'http://time-show.apps.localhost/\n' }),
    /空白或控制字符/,
  )
  await assert.rejects(
    () => shortcuts.saveFromTool(firstRun.manifest, { appKey: 'bad-long', name: '超长地址', url: `https://example.com/${'a'.repeat(2050)}` }),
    /超过 2048/,
  )
  await assert.rejects(
    () => shortcuts.saveFromTool(firstRun.manifest, { appKey: 'bad-hash', name: '超长片段', url: `https://example.com/#${'x'.repeat(256)}` }),
    /片段/,
  )
  await assert.rejects(
    () => shortcuts.saveFromTool({ ...firstRun.manifest, purpose: 'automation' }, { appKey: 'a', name: 'a', url: 'https://a.example.com/' }),
    /员工个人对话/,
  )
  await assert.rejects(
    () => shortcuts.saveFromTool({
      ...firstRun.manifest,
      principal_context: {
        initiated_by: 'principal-agent-agent-app-developer',
        executed_as: 'principal-agent-agent-app-developer',
        disclosure_user_id: EMPLOYEE_A,
        executor_authorization_version: 1,
      },
    }, { appKey: 'a', name: 'a', url: 'https://a.example.com/' }),
    /员工本人发起的个人对话/,
  )

  // 首次收录
  const saved1 = await shortcuts.saveFromTool(firstRun.manifest, {
    appKey: 'team-signup',
    name: '团建报名表',
    url: 'HTTPS://Team-Signup.Ferry.Example.COM:443/v1',
    description: '初版报名表',
  })
  assert.equal(saved1.created, true)
  assert.equal(saved1.shortcut.url, 'https://team-signup.ferry.example.com/v1')
  assert.equal(saved1.shortcut.sourceSessionId, firstRun.sessionId)
  assert.equal(saved1.shortcut.sourceRunId, firstRun.runId)

  // 同一员工同 appKey 再次收录：upsert 更新而非重复插入
  const saved1Updated = await shortcuts.saveFromTool(secondRun.manifest, {
    appKey: 'team-signup',
    name: '部门团建报名表 v2',
    url: 'https://team-signup.ferry.example.com/v2',
    description: '新增忌口与是否开车选项',
  })
  assert.equal(saved1Updated.created, false)
  assert.equal(saved1Updated.shortcut.id, saved1.shortcut.id)
  assert.equal(saved1Updated.shortcut.name, '部门团建报名表 v2')
  assert.equal(saved1Updated.shortcut.url, 'https://team-signup.ferry.example.com/v2')
  assert.equal(saved1Updated.shortcut.sourceSessionId, secondRun.sessionId)
  assert.equal(saved1Updated.shortcut.sourceRunId, secondRun.runId)

  // 第二条应用入口（updated_at 更新，排在列表最前）
  const saved2 = await shortcuts.saveFromTool(secondRun.manifest, {
    appKey: 'device-ledger',
    name: '测试机借还台账',
    url: 'https://device-ledger.ferry.example.com/',
  })
  assert.equal(saved2.shortcut.description, '')

  // 同事乙也可以用相同 appKey 收录自己的入口，互不干扰
  const savedB = await shortcuts.saveFromTool(userBRun.manifest, {
    appKey: 'team-signup',
    name: '乙的报名表',
    url: 'https://b-signup.ferry.example.com/',
  })
  assert.notEqual(savedB.shortcut.id, saved1.shortcut.id)

  // HTTP API 验证：按 updated_at DESC 排序，跨用户删返 404（非 403）
  await withHttpServer(async baseUrl => {
    const resA = await fetch(`${baseUrl}/api/workbench/v1/app-shortcuts`, { headers: { 'x-test-user-id': EMPLOYEE_A } })
    assert.equal(resA.status, 200)
    const bodyA = await resA.json() as { data: { items: Array<{ id: string; appKey: string }> } }
    assert.deepEqual(bodyA.data.items.map(item => item.appKey), ['device-ledger', 'team-signup'])

    // 同事乙删除同事甲的入口一律返回 404
    const crossDelete = await fetch(`${baseUrl}/api/workbench/v1/app-shortcuts/${saved1.shortcut.id}`, {
      method: 'DELETE',
      headers: { 'x-test-user-id': EMPLOYEE_B },
    })
    assert.equal(crossDelete.status, 404)

    // 同事甲删除自己的 device-ledger
    const ownDelete = await fetch(`${baseUrl}/api/workbench/v1/app-shortcuts/${saved2.shortcut.id}`, {
      method: 'DELETE',
      headers: { 'x-test-user-id': EMPLOYEE_A },
    })
    assert.equal(ownDelete.status, 200)
    assert.deepEqual((await ownDelete.json() as { data: unknown }).data, { removed: true, id: saved2.shortcut.id })
  })

  // 跨用户同 appKey 移除隔离：甲乙均持有 team-signup 时，乙调用 removeFromTool 只删乙自己（再删返 false），甲的记录完好无损
  const removedB = await shortcuts.removeFromTool(userBRun.manifest, { appKey: 'team-signup' })
  assert.deepEqual(removedB, { removed: true, appKey: 'team-signup', id: savedB.shortcut.id })
  assert.equal((await shortcuts.listByOwner(EMPLOYEE_B)).items.length, 0)
  const removedBAgain = await shortcuts.removeFromTool(userBRun.manifest, { appKey: 'team-signup' })
  assert.deepEqual(removedBAgain, { removed: false, appKey: 'team-signup', id: null })
  const remainingA = (await shortcuts.listByOwner(EMPLOYEE_A)).items
  assert.equal(remainingA.length, 1)
  assert.equal(remainingA[0]?.id, saved1.shortcut.id)
  assert.equal(remainingA[0]?.name, '部门团建报名表 v2')

  // 工具 removeFromTool 再删甲本人的记录
  const removedA = await shortcuts.removeFromTool(secondRun.manifest, { appKey: 'team-signup' })
  assert.equal(removedA.removed, true)
  assert.equal(removedA.id, saved1.shortcut.id)
  assert.equal((await shortcuts.listByOwner(EMPLOYEE_A)).items.length, 0)

  // 验证默认放行合法 HTTP 本地/内网地址（含 .apps.localhost、内网 IP 与 localhost），且全程零 SSRF 网络请求
  const httpSamples = [
    { appKey: 'time-show', name: '时钟展示', url: 'http://time-show.apps.localhost', expected: 'http://time-show.apps.localhost/' },
    { appKey: 'lan-app', name: '内网工单', url: 'http://192.168.31.46:18081/app', expected: 'http://192.168.31.46:18081/app' },
    { appKey: 'local-app', name: '本地调试', url: 'http://localhost:3000', expected: 'http://localhost:3000/' },
  ] as const
  const originalFetch = globalThis.fetch
  const originalHttpRequest = http.request
  const originalHttpsRequest = https.request
  let networkCalls = 0
  globalThis.fetch = (async () => {
    networkCalls += 1
    throw new Error('fetch must never be called during app shortcut save')
  }) as typeof fetch
  http.request = (() => {
    networkCalls += 1
    throw new Error('http.request must never be called during app shortcut save')
  }) as typeof http.request
  https.request = (() => {
    networkCalls += 1
    throw new Error('https.request must never be called during app shortcut save')
  }) as typeof https.request
  try {
    for (const sample of httpSamples) {
      const saved = await shortcuts.saveFromTool(firstRun.manifest, {
        appKey: sample.appKey,
        name: sample.name,
        url: sample.url,
      })
      assert.equal(saved.created, true)
      assert.equal(saved.shortcut.url, sample.expected)
      const removed = await shortcuts.removeFromTool(firstRun.manifest, { appKey: sample.appKey })
      assert.equal(removed.removed, true)
    }
    assert.equal(networkCalls, 0, '零 SSRF：saveFromTool 绝不向应用地址发起网络请求')
  } finally {
    globalThis.fetch = originalFetch
    http.request = originalHttpRequest
    https.request = originalHttpsRequest
  }

  // 验证审计日志写入（save / delete / remove）：全仓统一 actor_type = 'user' + 发起员工 actor_id，
  // 工具写入同时通过 executor_principal_id 记录执行 Agent 主体，员工直接 HTTP 删除无 executor_principal_id
  const audits = await database<{ action: string; actorType: string; actorId: string; objectType: string; executorPrincipalId: string | null }[]>`
    select action, actor_type as "actorType", actor_id as "actorId",
           object_type as "objectType", executor_principal_id as "executorPrincipalId"
      from audit_events
     where tenant_id = ${tenantId} and object_type = 'app_shortcut'
     order by occurred_at asc
  `
  const actions = audits.map(row => row.action)
  assert.ok(actions.includes('app_shortcut.save'))
  assert.ok(actions.includes('app_shortcut.delete'))
  assert.ok(actions.includes('app_shortcut.remove'))
  for (const row of audits) {
    assert.equal(row.actorType, 'user')
  }
  const saveAudit = audits.find(row => row.action === 'app_shortcut.save')
  const removeAudit = audits.find(row => row.action === 'app_shortcut.remove')
  const deleteAudit = audits.find(row => row.action === 'app_shortcut.delete')
  assert.equal(saveAudit?.executorPrincipalId, 'principal-agent-agent-app-developer')
  assert.equal(removeAudit?.executorPrincipalId, 'principal-agent-agent-app-developer')
  assert.equal(deleteAudit?.executorPrincipalId, null)
})

test('复合外键列级置空：删除来源 Run 与 Session 仅置空对应列，保留目录记录与 tenant_id；删除用户级联清理', async () => {
  const tempUserId = `U_APP_TEMP_${randomUUID().slice(0, 6)}`
  await database`
    insert into users (id, tenant_id, external_subject, display_name, status, identity_provider, business_user)
    values (${tempUserId}, ${tenantId}, ${`directory:${tempUserId}`}, '临时员工', 'active', 'local', true)
  `
  await database`
    insert into user_roles (tenant_id, user_id, role_id)
    values (${tenantId}, ${tempUserId}, 'role-employee')
    on conflict do nothing
  `
  const session = await orchestration().createSession({
    userId: tempUserId,
    title: '外键测试会话',
    agentVersionId: appDevVersionId,
  })
  const sessionId = session.id
  const runId = `run-fk-${randomUUID()}`
  await database`
    insert into runs (id, tenant_id, session_id, requested_by, idempotency_key, status)
    values (${runId}, ${tenantId}, ${sessionId}, ${tempUserId}, ${randomUUID()}, 'succeeded')
  `
  const shortcutId = `app-shortcut-fk-${randomUUID()}`
  await database`
    insert into user_app_shortcuts (
      id, tenant_id, owner_user_id, app_key, name, url, description, source_session_id, source_run_id
    ) values (
      ${shortcutId}, ${tenantId}, ${tempUserId}, 'fk-app', '外键测试应用', 'https://fk-app.ferry.example.com/', '说明', ${sessionId}, ${runId}
    )
  `

  // 删除 Run：只置空 source_run_id，记录与 tenant_id、source_session_id 均保留
  await database`delete from runs where tenant_id = ${tenantId} and id = ${runId}`
  let [row] = await database<{ tenantId: string; sourceSessionId: string | null; sourceRunId: string | null }[]>`
    select tenant_id as "tenantId", source_session_id as "sourceSessionId", source_run_id as "sourceRunId"
      from user_app_shortcuts where id = ${shortcutId}
  `
  assert.deepEqual(row, { tenantId, sourceSessionId: sessionId, sourceRunId: null })

  // 删除 Session：只置空 source_session_id，记录与 tenant_id 均保留
  await database`
    delete from task_budget_accounts
     where tenant_id = ${tenantId}
       and budget_scope_task_id in (select id from tasks where tenant_id = ${tenantId} and session_id = ${sessionId})
  `
  await database`delete from tasks where tenant_id = ${tenantId} and session_id = ${sessionId}`
  await database`delete from sessions where tenant_id = ${tenantId} and id = ${sessionId}`
  ;[row] = await database<{ tenantId: string; sourceSessionId: string | null; sourceRunId: string | null }[]>`
    select tenant_id as "tenantId", source_session_id as "sourceSessionId", source_run_id as "sourceRunId"
      from user_app_shortcuts where id = ${shortcutId}
  `
  assert.deepEqual(row, { tenantId, sourceSessionId: null, sourceRunId: null })

  // 删除用户：使用未建个人空间的临时用户验证 owner_user_id 的 ON DELETE CASCADE
  const cascadeUserId = `U_APP_CASCADE_${randomUUID().slice(0, 6)}`
  await database`
    insert into users (id, tenant_id, external_subject, display_name, status, identity_provider, business_user)
    values (${cascadeUserId}, ${tenantId}, ${`directory:${cascadeUserId}`}, '级联删除测试员工', 'disabled', 'local', false)
  `
  const cascadeShortcutId = `app-shortcut-cascade-${randomUUID()}`
  await database`
    insert into user_app_shortcuts (id, tenant_id, owner_user_id, app_key, name, url, description)
    values (${cascadeShortcutId}, ${tenantId}, ${cascadeUserId}, 'cascade-app', '级联应用', 'https://cascade.ferry.example.com/', '')
  `
  await database`delete from user_roles where tenant_id = ${tenantId} and user_id = ${cascadeUserId}`
  await database`delete from execution_principals where tenant_id = ${tenantId} and human_user_id = ${cascadeUserId}`
  await database`delete from users where tenant_id = ${tenantId} and id = ${cascadeUserId}`
  const remaining = await database<{ id: string }[]>`select id from user_app_shortcuts where id = ${cascadeShortcutId}`
  assert.equal(remaining.length, 0)
})
