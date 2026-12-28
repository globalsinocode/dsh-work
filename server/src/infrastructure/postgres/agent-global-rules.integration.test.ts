import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, beforeEach, test } from 'node:test'

import { PostgresOperationsService } from '../../modules/admin/application/postgres-operations-service.ts'
import { PostgresAgentGlobalRulesService } from '../../modules/agent/postgres-agent-global-rules-service.ts'
import { PostgresAgentService } from '../../modules/agent/postgres-agent-service.ts'
import { inspectSavedText } from '../../modules/data-protection/data-protection-masking.ts'
import { PostgresDataProtectionStore } from '../../modules/data-protection/data-protection-service.ts'
import { ModelGovernanceService } from '../../modules/model/model-governance-service.ts'
import { PostgresModelGovernanceRepository } from '../../modules/model/postgres-model-governance-repository.ts'
import { PostgresRunRepository } from '../../modules/run/postgres-run-repository.ts'
import { RunOrchestrationService } from '../../modules/run/run-orchestration-service.ts'
import type { AgentRuntimePort, RuntimeManifest } from '../../modules/runtime/runtime-types.ts'
import { PostgresSkillService } from '../../modules/skill/postgres-skill-service.ts'
import { PostgresConversationRepository } from '../../modules/workbench/application/postgres-conversation-repository.ts'
import type { DatabaseClient } from './database.ts'
import { createThrowawayDatabase, type ThrowawayDatabase } from './test-database.ts'

/** 全局规则（docs/design/global-rules-plan.md）：保存、权限、上限与审计；经真实编排固定进各类执行的 Manifest。 */
const tenantId = 'tenant-dsh-work'
const agentVersionId = 'agent-version-dsh-work-assistant-1'
let throwaway: ThrowawayDatabase
let database: DatabaseClient
let rules: PostgresAgentGlobalRulesService
let orchestration: RunOrchestrationService
let runs: PostgresRunRepository
let admin: string

// Attempt 创建时持久化的 Manifest 即装配结果；Runtime 不需要真正执行。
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

before(async () => {
  throwaway = await createThrowawayDatabase({ namePrefix: 'dsh_work_global_rules', maxConnections: 6 })
  database = throwaway.client
  const store = new PostgresDataProtectionStore(database)
  rules = new PostgresAgentGlobalRulesService(database, async text => inspectSavedText(text, await store.loadPolicy(tenantId)))
  const operations = new PostgresOperationsService(database)
  runs = new PostgresRunRepository(database)
  orchestration = new RunOrchestrationService(
    runs, new PostgresConversationRepository(database),
    new ModelGovernanceService(new PostgresModelGovernanceRepository(database)), runtime,
    undefined, operations, new PostgresAgentService(database, new PostgresSkillService(database, operations)), undefined, undefined,
    { globalRules: rules },
  )
  admin = await adminWith('admin:*')
})

after(async () => {
  await orchestration?.close()
  await throwaway.dispose()
})

beforeEach(async () => { await database`delete from agent_global_rules` })

async function adminWith(permission: string) {
  const roleId = `role-rules-${randomUUID().slice(0, 8)}`
  const userId = `user-rules-${randomUUID().slice(0, 8)}`
  await database`insert into roles (id, tenant_id, code, name, permissions) values (${roleId}, ${tenantId}, ${roleId.replaceAll('-', '_')}, ${roleId}, ${database.json([permission])})`
  await database`
    insert into users (id, tenant_id, external_subject, display_name, status, identity_provider, business_user)
    values (${userId}, ${tenantId}, ${`directory:${userId}`}, '规则测试管理员', 'active', 'local', true)
  `
  await database`insert into user_roles (tenant_id, user_id, role_id) values (${tenantId}, ${userId}, ${roleId})`
  return userId
}

const create = async (content: string, name = '测试规则') => (await rules.create({ name, content }, admin, 'trace-create')).id

async function currentManifest(runId: string) {
  const [attempt] = await database<{ manifest: RuntimeManifest }[]>`
    select a.manifest from runs r join run_attempts a on a.tenant_id = r.tenant_id and a.id = r.current_attempt_id
     where r.tenant_id = ${tenantId} and r.id = ${runId}`
  assert.ok(attempt, '已创建 Attempt')
  return attempt.manifest
}

test('只有平台管理员能修改，Agent 模块查看权限可以查看，其他管理员看不到', async () => {
  const id = await create('对外文字用公司全称。')
  const writer = await adminWith('admin:agent:write')
  const reader = await adminWith('admin:agent:read')
  const outsider = await adminWith('admin:ops:read')
  assert.deepEqual((await rules.list(reader)).map(rule => [rule.id, rule.enabled, rule.updatedByName]), [[id, true, '规则测试管理员']])
  await assert.rejects(rules.list(outsider), { status: 403 })
  assert.equal(await rules.canEdit(admin), true)
  assert.equal(await rules.canEdit(writer), false)
  await assert.rejects(rules.create({ name: '甲', content: '乙' }, writer, 't'), { status: 403 })
  await assert.rejects(rules.update(id, { enabled: false }, writer, 't'), { status: 403 })
  await assert.rejects(rules.reorder([id], writer, 't'), { status: 403 })
  await assert.rejects(rules.remove(id, writer, 't'), { status: 403 })
  assert.equal((await rules.list(admin)).length, 1)
})

test('每次修改写审计，只记名称、修订号与摘要，不记正文', async () => {
  const id = await create('第一版正文。', '对外称呼')
  const second = await create('另一条正文。')
  await rules.update(id, { enabled: false }, admin, 't')
  await rules.update(id, { enabled: true }, admin, 't')
  await rules.update(id, { content: '第二版正文。' }, admin, 't')
  await rules.reorder([second, id], admin, 't')
  assert.deepEqual((await rules.list(admin)).map(rule => rule.id), [second, id])
  await assert.rejects(rules.reorder([id], admin, 't'), { status: 409 })
  await rules.remove(id, admin, 't')
  await assert.rejects(rules.remove(id, admin, 't'), { status: 404 })
  const audits = await database<{ action: string; context: Record<string, unknown> }[]>`
    select action, safe_context as context from audit_events
     where tenant_id = ${tenantId} and object_type = 'agent_global_rule' and (object_id = ${id} or action = 'agent.global_rule.reorder') order by (safe_context->>'revision')::int`
  assert.deepEqual(audits.map(row => row.action.replace('agent.global_rule.', '')), ['create', 'disable', 'enable', 'update', 'reorder', 'delete'])
  assert.equal(audits[0]!.context['name'], '对外称呼')
  assert.doesNotMatch(JSON.stringify(audits), /正文/)
  const revisions = audits.map(row => Number(row.context['revision']))
  assert.deepEqual(revisions, [...new Set(revisions)], '每次修改修订号都递增')
})

test('含密钥的规则拒绝保存（名称与内容都查），个人信息与企业词表只提示', async () => {
  const secret = ['sk', randomUUID().replaceAll('-', '') + 'Ab9'].join('-')
  await assert.rejects(rules.create({ name: '接口', content: `调用时用 api_key=${secret}` }, admin, 't'), { status: 422, code: 'DATA_POLICY_BLOCKED' })
  await assert.rejects(rules.create({ name: secret.slice(0, 40), content: '正常内容' }, admin, 't'), { status: 422 })
  // 只有一类字符的取值，输入预检不拦、网关会遮盖，保存规则时同样拒绝。
  for (const content of ['登录密码是 20261228', 'password=letmeinplease']) {
    await assert.rejects(rules.create({ name: '口令', content }, admin, 't'), { status: 422 }, content)
  }
  // 谈到密码、密钥的规则照常保存。
  for (const content of ['不要在回答中给出密码、API Key 或 token。', '员工问密码怎么重置时，请他联系 IT 服务台。', '密码：一律不得写进文档。', '不得透露 password 与密钥。']) {
    assert.deepEqual((await rules.create({ name: '保密要求', content }, admin, 't')).warnings, [], content)
  }
  await database`delete from agent_global_rules`
  const id = await create('正常内容')
  await assert.rejects(rules.update(id, { content: `api_key=${secret}` }, admin, 't'), { status: 422 })
  assert.deepEqual((await rules.list(admin)).map(rule => rule.content), ['正常内容'])
  assert.deepEqual((await rules.create({ name: '联系人', content: '有问题打 13812345678 找负责人。' }, admin, 't')).warnings, ['personal'])
})

test('并发启用不会突破合计字数上限', async () => {
  const ids = []
  for (let index = 0; index < 4; index++) {
    const id = await create('字'.repeat(1500))
    await rules.update(id, { enabled: false }, admin, 't')
    ids.push(id)
  }
  const results = await Promise.allSettled(ids.map(id => rules.update(id, { enabled: true }, admin, 't')))
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 2)
  for (const result of results) if (result.status === 'rejected') assert.match(String(result.reason), /不能超过 4000 字/)
  assert.equal((await rules.snapshot())?.items.length, 2)
})

test('员工对话、定时任务、主动任务与发布试运行都固定已启用的规则；没有启用的规则时不带', async () => {
  const session = await orchestration.createSession({ userId: 'U00001', title: '全局规则', agentVersionId })
  const [{ workspaceId }] = await database<[{ workspaceId: string }]>`select workspace_id as "workspaceId" from sessions where id = ${session.id}`
  const employee = async () => (await orchestration.startRun({ userId: 'U00001', sessionId: (await orchestration.createSession({ userId: 'U00001', title: '全局规则', agentVersionId })).id, prompt: '你好', idempotencyKey: randomUUID() }))!.id
  assert.equal((await currentManifest(await employee())).platform_rules, undefined)

  const first = await create('第一条')
  const disabled = await create('停用的')
  await rules.update(disabled, { enabled: false }, admin, 't')
  const last = await create('第三条\n还有一行')
  const expected = await rules.snapshot()
  assert.deepEqual(expected?.items, [{ id: first, content: '第一条' }, { id: last, content: '第三条\n还有一行' }])

  const [{ principalId }] = await database<[{ principalId: string }]>`
    select p.id as "principalId" from execution_principals p join agent_versions v on v.tenant_id = p.tenant_id and v.agent_id = p.agent_id where v.id = ${agentVersionId}`
  const authorization = {
    userId: 'U00001', workspaceId, executorPrincipalId: principalId, executorAuthorizationVersion: 1,
    roleIds: [], permissions: [], dataScopes: [], agentVersionId,
  }
  const background = async (purpose: 'automation' | 'agent-routine') => {
    const run = await runs.createRun({ tenantId, sessionId: session.id, requestedBy: 'U00001', idempotencyKey: randomUUID() })
    const common = { prompt: '生成日报', workspaceId, agentVersionId, attemptId: `attempt-${randomUUID()}`, authorization }
    if (purpose === 'automation') await orchestration.dispatchAutomation(run, { ...common, userId: 'U00001', fileIds: [] })
    else await orchestration.dispatchAgentRoutine(run, { ...common, recipientUserId: 'U00001' })
    return run.id
  }
  const trial = await orchestration.startReleaseTrialCase({ userId: 'U00001', sessionId: session.id, agentVersionId, message: '试运行', idempotencyKey: randomUUID() })
  for (const [purpose, runId] of [
    [undefined, await employee()], ['automation', await background('automation')], ['agent-routine', await background('agent-routine')], ['agent-release-trial', trial.runId],
  ] as const) {
    const manifest = await currentManifest(runId)
    assert.equal(manifest.purpose, purpose)
    assert.deepEqual(manifest.platform_rules, expected, String(purpose))
  }
})

test('修改后从下一次执行生效：已创建的 Attempt 不变，重试取最新的规则', async () => {
  const id = await create('旧规则')
  const session = await orchestration.createSession({ userId: 'U00001', title: '重试', agentVersionId })
  const run = (await orchestration.startRun({ userId: 'U00001', sessionId: session.id, prompt: '你好', idempotencyKey: randomUUID() }))!
  const before = await currentManifest(run.id)
  await rules.update(id, { content: '新规则' }, admin, 't')
  assert.deepEqual((await currentManifest(run.id)).platform_rules, before.platform_rules)
  await database`update run_attempts set status = 'failed' where run_id = ${run.id}`
  await database`update runs set status = 'failed' where id = ${run.id}`
  await orchestration.retry(run.id, 'U00001')
  const after = await currentManifest(run.id)
  assert.notEqual(after.attempt_id, before.attempt_id)
  assert.deepEqual(after.platform_rules?.items, [{ id, content: '新规则' }])
})
