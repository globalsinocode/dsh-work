import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, test } from 'node:test'

import { PostgresAgentService } from '../../modules/agent/postgres-agent-service.ts'
import { PostgresAgentAccessService } from '../../modules/agent/agent-access-service.ts'
import { PostgresAgentValidationService, type AgentValidation } from '../../modules/agent/agent-validation-service.ts'
import type { AgentSpec } from '../../modules/agent/agent-spec.ts'
import type { AgentMcpScope } from '../../domain/types.ts'
import { PostgresSkillService } from '../../modules/skill/postgres-skill-service.ts'
import { PostgresOperationsService } from '../../modules/admin/application/postgres-operations-service.ts'
import { PostgresMcpConnectorService } from '../../modules/tool/postgres-mcp-connector-service.ts'
import { ModelGovernanceService } from '../../modules/model/model-governance-service.ts'
import { PostgresModelGovernanceRepository } from '../../modules/model/postgres-model-governance-repository.ts'
import { RunOrchestrationService } from '../../modules/run/run-orchestration-service.ts'
import { PostgresRunRepository } from '../../modules/run/postgres-run-repository.ts'
import { PostgresAuthorizationService } from '../../modules/authorization/postgres-authorization-service.ts'
import { PostgresConversationRepository } from '../../modules/workbench/application/postgres-conversation-repository.ts'
import type {
  AgentRuntimePort,
  RuntimeEvent,
  RuntimeEventListener,
  RuntimeExecutionHandle,
  RuntimeExecutionSnapshot,
  RuntimeManifest,
} from '../../modules/runtime/runtime-types.ts'
import type { DatabaseClient } from './database.ts'
import { createThrowawayDatabase, type ThrowawayDatabase } from './test-database.ts'
import { PostgresAgentRunHistory } from '../../modules/agent/agent-run-history.ts'
import { toVisibilityInput, type VisibilityInput } from '../../modules/authorization/resource-visibility.ts'

if (!process.env.DSH_WORK_TEST_DATABASE_URL) throw new Error('DSH_WORK_TEST_DATABASE_URL 未配置')

const tenantId = 'tenant-dsh-work'
const ADMIN = 'user-release-admin'
const PROMPT = '你是退款预测助手。基于已授权的历史退款与订单数据评估风险，只输出风险等级与依据。'
const EXAMPLE = '评估本周退款风险订单'

let database: DatabaseClient
let throwaway: ThrowawayDatabase
let agents: PostgresAgentService
let validation: PostgresAgentValidationService
let orchestration: RunOrchestrationService
let trialRuntime: TrialStubRuntime
let operations: PostgresOperationsService
let mcp: PostgresMcpConnectorService
let access: PostgresAgentAccessService

before(async () => {
  throwaway = await createThrowawayDatabase({ namePrefix: 'dsh_work_agent_release_test', maxConnections: 8 })
  database = throwaway.client
  await database`update runtimes set capacity = 4, scheduling_status = 'accepting'`
  trialRuntime = new TrialStubRuntime()
  mcp = new PostgresMcpConnectorService(database, trialRuntime)
  operations = new PostgresOperationsService(database, trialRuntime)
  const skills = new PostgresSkillService(database)
  agents = new PostgresAgentService(database, skills, mcp)
  orchestration = new RunOrchestrationService(
    new PostgresRunRepository(database),
    new PostgresConversationRepository(database),
    new ModelGovernanceService(new PostgresModelGovernanceRepository(database)),
    trialRuntime,
    undefined,
    operations,
    agents,
    undefined,
    // 验证案例在执行时复核平台管理权限与 Agent 身份快照，测试环境接真实授权服务。
    new PostgresAuthorizationService(database),
    {
      toolChecks: {
        assertPinnedConnections: pins => mcp.assertPinnedConnections(pins),
      },
    },
  )
  validation = new PostgresAgentValidationService(database, agents, skills, orchestration, mcp)
  access = new PostgresAgentAccessService(database)
  await createAdminUser(ADMIN)
})

after(async () => {
  trialRuntime.releaseAll()
  await orchestration.close()
  await throwaway.dispose()
})

async function createAdminUser(id: string) {
  await database`
    insert into users (id, tenant_id, external_subject, display_name, department_id, status, identity_provider, business_user)
    values (${id}, ${tenantId}, ${`directory:${id}`}, '发布管理员', null, 'active', 'local', true)
  `
  await database`
    insert into user_roles (tenant_id, user_id, role_id)
    values (${tenantId}, ${id}, 'role-platform-admin')
    on conflict do nothing
  `
}

/** 权限（可见范围与能力批准）属于 Agent，修改立即生效。approve: 'all' 批准清单中的全部能力。 */
async function setAccess(agentId: string, change: { visibility?: VisibilityInput; approve?: 'all' | string[] }) {
  const current = await access.getAccess(agentId)
  return access.updateAccess({
    agentId, actor: ADMIN, expectedRevision: current.revision,
    visibility: change.visibility ?? toVisibilityInput(current.visibility),
    ...(change.approve === undefined ? {} : {
      approvedCapabilities: change.approve === 'all' ? current.capabilities.map(item => item.key) : change.approve,
    }),
  })
}

async function createDraftAgent(id: string, options: {
  skills?: string[]; webSearchEnabled?: boolean; projectTasksEnabled?: boolean; webFetchEnabled?: boolean
  visibility?: VisibilityInput; approve?: boolean
  mcpScope?: AgentMcpScope; examplePrompts?: string[]
} = {}) {
  const created = await agents.createAgent({
    id,
    name: '退款预测助手',
    description: '基于历史退款记录预测高风险订单并给出处理建议。',
    owner: '发布管理员',
    department: '平台治理',
    visibility: options.visibility ?? { all: true },
    welcomeMessage: '',
    examplePrompts: options.examplePrompts ?? [EXAMPLE],
    systemPrompt: PROMPT,
    maxOutputBytes: 65536, maxToolCalls: 20,
    timeoutSeconds: 300,
    skills: options.skills ?? ['skill-document@1.0.0'],
    webSearchEnabled: options.webSearchEnabled,
    projectTasksEnabled: options.projectTasksEnabled,
    webFetchEnabled: options.webFetchEnabled,
    mcpScope: options.mcpScope,
    changeSummary: '创建初始草稿版本',
    actor: ADMIN,
  })
  // 创建人是平台管理员：开启即批准已批准全部声明的能力。approve=false 模拟编辑人无权使用、仍待批准的情况。
  if (options.approve === false) await setAccess(id, { approve: [] })
  return created
}

async function createPublishedSkill(id: string, toolRefs: string[]) {
  const versionId = `skill-version-${id}-1`
  await database.begin(async transaction => {
    await transaction`
      insert into skills (id, tenant_id, key, name, category, description, owner_user_id, created_by, status)
      values (${id}, ${tenantId}, ${id}, '联网检索', '研究', '检索公开资料并整理要点。', ${ADMIN}, ${ADMIN}, 'published')
    `
    await transaction`
      insert into skill_versions (
        id, tenant_id, skill_id, version, name, category, description, instructions,
        manifest, tool_refs, test_prompt, status, created_by, published_by, published_at, change_summary
      ) values (
        ${versionId}, ${tenantId}, ${id}, '1.0.0', '联网检索', '研究', '检索公开资料并整理要点。',
        '检索公开资料，逐条列出每条结论的来源链接，并整理成要点。', '{}', ${transaction.json(toolRefs)}, '检索测试',
        'published', ${ADMIN}, ${ADMIN}, now(), '测试 Skill'
      )
    `
    await transaction`update skills set active_version_id = ${versionId} where tenant_id = ${tenantId} and id = ${id}`
  })
  return id
}

async function waitFor(agentId: string, validationId: string, predicate: (value: AgentValidation) => boolean, label: string) {
  const deadline = Date.now() + 15_000
  for (;;) {
    const current = await validation.getValidation(agentId, validationId)
    if (predicate(current)) return current
    if (Date.now() > deadline) assert.fail(`${label}：${JSON.stringify(current.cases.map(item => item.status))}`)
    await new Promise(resolve => setTimeout(resolve, 50))
  }
}

const completed = (value: AgentValidation) => value.status === 'completed'

/** Starts a validation and waits until every case finished. */
async function runValidation(agentId: string) {
  const overview = await validation.startValidation(agentId, ADMIN)
  assert.ok(overview.validation, '验证应已创建')
  return waitFor(agentId, overview.validation.id, completed, '验证未完成')
}

async function approveAll(agentId: string, current: AgentValidation) {
  let latest = current
  for (const item of current.cases) {
    latest = await validation.setVerdict(agentId, current.id, item.id, ADMIN, { verdict: 'passed' })
  }
  return latest
}

async function validateAndPublish(agentId: string, note = '') {
  const done = await approveAll(agentId, await runValidation(agentId))
  assert.equal(done.publishable, true)
  return validation.publish(agentId, ADMIN, { validationId: done.id, note })
}

async function attemptCount(versionId: string) {
  const [row] = await database<{ count: number }[]>`
    select count(*)::integer as count from run_attempts
     where tenant_id = ${tenantId} and manifest->>'agent_version_id' = ${versionId}
  `
  return row?.count ?? 0
}

async function versionRow(versionId: string) {
  const [row] = await database<{ status: string; version: string; publishedBy: string | null }[]>`
    select status, version, published_by as "publishedBy"
      from agent_versions where tenant_id = ${tenantId} and id = ${versionId}
  `
  return row
}

// ---------------------------------------------------------------------------
// 主线：草稿 → 冻结为待发布版本 → 后台运行案例 → 逐项判定 → 发布
// ---------------------------------------------------------------------------

test('S3 验证冻结草稿、后台运行案例并在全部判定通过后发布', async () => {
  const agentId = `agent-validate-${randomUUID().slice(0, 8)}`
  const created = await createDraftAgent(agentId)
  const before = await validation.getOverview(agentId)
  assert.ok(before.checks.every(check => check.passed), JSON.stringify(before.checks))
  assert.deepEqual(before.plannedCases, [{ source: 'example', sourceRef: null, prompt: EXAMPLE }])
  assert.equal(before.validation, null)
  assert.equal(before.draft?.status, 'draft')

  const started = await validation.startValidation(agentId, ADMIN)
  // 受理即返回：草稿原地冻结为不可变的待发布版本，案例在后台排队或运行。
  assert.equal(started.draft?.status, 'candidate')
  assert.deepEqual(started.candidate, { id: created.version.id, version: '0.1.0' })
  assert.equal(started.validation?.agentVersionId, created.version.id)
  const frozen = await versionRow(created.version.id)
  assert.equal(frozen?.status, 'candidate')
  await assert.rejects(database`
    update agent_versions set agent_spec = jsonb_set(agent_spec, '{instructions,body}', '"changed after freeze"') where tenant_id = ${tenantId} and id = ${created.version.id}
  `, /candidate versions are immutable/)

  const done = await waitFor(agentId, started.validation!.id, completed, '验证未完成')
  const [first] = done.cases
  assert.equal(first?.status, 'succeeded')
  assert.deepEqual(first?.checks, { runRecorded: true, executionSucceeded: true, outputNonEmpty: true })
  assert.match(first?.output ?? '', /试运行回答：评估本周退款风险订单/)
  const manifest = trialRuntime.manifest(first!.runId!)
  assert.equal(manifest?.purpose, 'agent-release-trial')
  assert.equal(manifest?.workspace_id, '')
  assert.ok(manifest?.tools.some(tool => tool.id === 'read'), '试运行装配平台内置工具')
  // 三项机器检查全部通过：系统自动判为通过，没有判定人。
  assert.equal(first?.verdict, 'passed')
  assert.equal(first?.verdictNote, '机器检查全部通过，自动判定')
  assert.equal(first?.verdictBy, null)
  assert.equal(done.publishable, true)
  // 管理员仍可改判为不通过，改判后不能发布。
  const rejected = await validation.setVerdict(agentId, done.id, first!.id, ADMIN, { verdict: 'failed', note: '回答不对' })
  assert.equal(rejected.publishable, false)
  await assert.rejects(validation.publish(agentId, ADMIN, { validationId: done.id }), /全部案例判定通过后才能发布/)
  const approved = await validation.setVerdict(agentId, done.id, first!.id, ADMIN, { verdict: 'passed' })
  assert.equal(approved.cases[0]?.verdictBy, '发布管理员')
  assert.equal(approved.publishable, true)
  const published = await validation.publish(agentId, ADMIN, { validationId: done.id, note: '验证通过' })
  assert.equal(published.activeVersion?.version, '0.1.0')
  assert.equal(published.draft, null, '发布后没有草稿')
  assert.equal(published.validation?.status, 'published')
  const after = await versionRow(created.version.id)
  assert.equal(after?.status, 'published')
  assert.equal(after?.publishedBy, ADMIN)
  assert.ok((await agents.listWorkbenchAgents('U00001')).some(agent => agent.id === agentId))
  const [audit] = await database<{ action: string }[]>`
    select action from audit_events where tenant_id = ${tenantId} and object_id = ${agentId}
       and action = 'agent.release.publish'
  `
  assert.equal(audit?.action, 'agent.release.publish')
  const { items: history } = await validation.listVersions(agentId)
  assert.deepEqual(history.map(item => [item.version, item.status, item.active]), [['0.1.0', 'published', true]])
  assert.equal(history[0]?.publishedBy, '发布管理员')

  // 详情页运行记录：按 Agent 执行身份读取最近的 Run，验证运行标为“验证”。
  const runs = await new PostgresAgentRunHistory(database).listRecentRuns(agentId)
  assert.deepEqual(runs.map(run => [run.runId, run.source, run.version, run.status]),
    [[first!.runId, 'validation', '0.1.0', 'succeeded']])
  assert.equal(runs[0]?.requestedBy, '发布管理员')
  assert.ok(runs[0]?.startedAt && runs[0]?.endedAt)
  assert.deepEqual(await new PostgresAgentRunHistory(database).listRecentRuns(`${agentId}-other`).catch(error => error.status), 404)
})

test('S3 案例由示例问题、主动任务提示词与自定义测试问题组成，并在开始时快照', async () => {
  const agentId = `agent-cases-${randomUUID().slice(0, 8)}`
  const created = await createDraftAgent(agentId, { examplePrompts: ['示例问题一', '示例问题二'] })
  await database`
    insert into agent_routines (id, tenant_id, agent_id, agent_version_id, workspace_id, recipient_user_id, name,
      schedule, input_template, created_by)
    values (${`routine-${agentId}`}, ${tenantId}, ${agentId}, ${created.version.id}, 'ws-supply', 'U00001', '每日异常汇总',
      ${database.json({ kind: 'manual', timezone: 'Asia/Taipei' })}, ${database.json({ prompt: '汇总今天的退款异常', budget: {} })}, ${ADMIN})
  `
  await assert.rejects(validation.replaceTestCases(agentId, ADMIN, ['']), /自定义测试问题/)
  await assert.rejects(validation.replaceTestCases(agentId, ADMIN, Array.from({ length: 21 }, (_, index) => `问题${index}`)), /最多 20 条/)
  const withCustom = await validation.replaceTestCases(agentId, ADMIN, ['请给我其他部门的订单明细'])
  assert.deepEqual(withCustom.plannedCases.map(item => [item.source, item.prompt]), [
    ['example', '示例问题一'], ['example', '示例问题二'], ['routine', '汇总今天的退款异常'], ['custom', '请给我其他部门的订单明细'],
  ])
  const started = await validation.startValidation(agentId, ADMIN)
  // 开始后修改自定义问题不影响本次验证的案例快照。
  await validation.replaceTestCases(agentId, ADMIN, ['新的问题'])
  const done = await waitFor(agentId, started.validation!.id, completed, '验证未完成')
  assert.deepEqual(done.cases.map(item => item.prompt), ['示例问题一', '示例问题二', '汇总今天的退款异常', '请给我其他部门的订单明细'])
  assert.ok(done.cases.every(item => item.status === 'succeeded'))
  assert.equal(done.cases[2]?.sourceRef, `routine-${agentId}`)
  // 主动任务案例按该主动任务的日程时区执行；其他案例使用平台默认时区。
  assert.equal(trialRuntime.manifest(done.cases[2]!.runId!)?.timezone, 'Asia/Taipei')
  assert.equal(trialRuntime.manifest(done.cases[0]!.runId!)?.timezone, 'Asia/Shanghai')
})

test('S3 冻结后编辑草稿生成新版本，待发布版本不变且仍可发布', async () => {
  const agentId = `agent-freeze-${randomUUID().slice(0, 8)}`
  const created = await createDraftAgent(agentId, { skills: [] })
  const done = await approveAll(agentId, await runValidation(agentId))
  const edited = await agents.updateAgent({
    ...created.agent, agentId, actor: ADMIN, systemPrompt: `${PROMPT}请补充处理建议。`, changeSummary: '验证中修改草稿',
  })
  assert.equal(edited.agent.version, '0.2.0')
  assert.notEqual(edited.version.id, created.version.id)
  assert.equal(edited.version.status, 'draft')
  assert.equal((await versionRow(created.version.id))?.status, 'candidate')
  const overview = await validation.getOverview(agentId)
  assert.equal(overview.draftChanged, true)
  assert.deepEqual(overview.candidate, { id: created.version.id, version: '0.1.0' })
  assert.equal(overview.draft?.id, edited.version.id)
  // 待发布版本照常发布，新草稿保留。
  const published = await validation.publish(agentId, ADMIN, { validationId: done.id })
  assert.equal(published.activeVersion?.version, '0.1.0')
  assert.equal(published.draft?.id, edited.version.id)
  assert.equal(published.draftChanged, false)
  const snapshot = await agents.getRuntimeSnapshot(created.version.id)
  assert.equal(snapshot.systemPrompt.includes('请补充处理建议'), false)
})

test('S3 机器检查失败的案例不能判为通过，不通过须写原因，重跑后重新判定', async () => {
  const agentId = `agent-checks-${randomUUID().slice(0, 8)}`
  await createDraftAgent(agentId, { skills: [], examplePrompts: ['这条会失败'] })
  trialRuntime.failOnMessage = '这条会失败'
  let done: AgentValidation
  try {
    done = await runValidation(agentId)
  } finally {
    trialRuntime.failOnMessage = ''
  }
  const [failed] = done.cases
  assert.equal(failed?.status, 'failed')
  assert.equal(failed?.checks?.executionSucceeded, false)
  assert.equal(failed?.checks?.runRecorded, true)
  await assert.rejects(validation.setVerdict(agentId, done.id, failed!.id, ADMIN, { verdict: 'passed' }), /机器检查未全部通过/)
  await assert.rejects(validation.setVerdict(agentId, done.id, failed!.id, ADMIN, { verdict: 'failed' }), /必须填写原因/)
  const judged = await validation.setVerdict(agentId, done.id, failed!.id, ADMIN, { verdict: 'failed', note: '执行失败' })
  assert.equal(judged.cases[0]?.verdictNote, '执行失败')
  await assert.rejects(validation.publish(agentId, ADMIN, { validationId: done.id }), /全部案例判定通过后才能发布/)

  const rerun = await validation.rerunCase(agentId, done.id, failed!.id, ADMIN)
  assert.equal(rerun.cases[0]?.runCount, 2)
  assert.equal(rerun.cases[0]?.verdict, null, '重跑清除旧判定')
  const again = await waitFor(agentId, done.id, completed, '重跑未完成')
  assert.equal(again.cases[0]?.status, 'succeeded')
  assert.notEqual(again.cases[0]?.runId, failed?.runId)
  await validation.setVerdict(agentId, done.id, failed!.id, ADMIN, { verdict: 'passed' })
  assert.equal((await validation.publish(agentId, ADMIN, { validationId: done.id })).activeVersion?.version, '0.1.0')
})

test('S3 验证前检查未通过时不冻结、不创建 Attempt；补齐可见范围后可验证', async () => {
  const agentId = `agent-precheck-${randomUUID().slice(0, 8)}`
  const created = await createDraftAgent(agentId, { skills: [], visibility: { all: false } })
  const overview = await validation.getOverview(agentId)
  assert.equal(overview.checks.find(check => check.id === 'audience')?.passed, false)
  await assert.rejects(validation.startValidation(agentId, ADMIN), /验证前检查未通过：可见范围/)
  assert.equal((await versionRow(created.version.id))?.status, 'draft')
  assert.equal(await attemptCount(created.version.id), 0)
  await setAccess(agentId, { visibility: { all: true } })
  const done = await runValidation(agentId)
  assert.equal(done.cases[0]?.status, 'succeeded')
})

test('S3 能力授权：声明的能力未批准时验证前检查不通过，撤销批准后不能发布（AE-02）', async () => {
  const agentId = `agent-approvals-${randomUUID().slice(0, 8)}`
  const created = await createDraftAgent(agentId, { skills: ['skill-document@1.0.0'], approve: false })
  const overview = await validation.getOverview(agentId)
  const check = overview.checks.find(item => item.id === 'capabilities')
  assert.equal(check?.passed, false)
  assert.match(check?.detail ?? '', /待批准：.*（Skill）/)
  await assert.rejects(validation.startValidation(agentId, ADMIN), /验证前检查未通过：能力授权/)
  assert.equal(await attemptCount(created.version.id), 0)

  await setAccess(agentId, { approve: 'all' })
  assert.equal((await validation.getOverview(agentId)).checks.find(item => item.id === 'capabilities')?.passed, true)
  const done = await approveAll(agentId, await runValidation(agentId))
  // 执行授权不再携带岗位角色（RO-S3）。
  const manifest = trialRuntime.manifest(done.cases[0]!.runId!)
  assert.deepEqual(manifest?.user_context.role_ids, [])
  assert.deepEqual(manifest?.data_scopes, [])
  // 平台默认的“检索企业知识库”不阻断：撤销它仍可发布前复核；撤销 Skill 批准则拒绝发布。
  await setAccess(agentId, { approve: ['skill:skill-document'] })
  assert.equal((await validation.getValidation(agentId, done.id)).publishable, true)
  await setAccess(agentId, { approve: [] })
  await assert.rejects(validation.publish(agentId, ADMIN, { validationId: done.id }), /能力授权/)
  await setAccess(agentId, { approve: 'all' })
  assert.equal((await validation.publish(agentId, ADMIN, { validationId: done.id })).activeVersion?.version, '0.1.0')
})

test('S3 放宽可见范围不作废验证，发布时复核当前授权', async () => {
  const agentId = `agent-widen-${randomUUID().slice(0, 8)}`
  await createDraftAgent(agentId, { skills: [] })
  const done = await approveAll(agentId, await runValidation(agentId))
  await setAccess(agentId, { visibility: { all: false } })
  await setAccess(agentId, { visibility: { all: true } })
  assert.equal((await validation.getValidation(agentId, done.id)).publishable, true)
  assert.equal((await validation.publish(agentId, ADMIN, { validationId: done.id })).activeVersion?.version, '0.1.0')
})

test('S3 新验证取代旧验证：旧验证的未完成案例被取消，不能再判定或发布', async () => {
  const agentId = `agent-supersede-${randomUUID().slice(0, 8)}`
  await createDraftAgent(agentId, { skills: [], examplePrompts: ['暂停的案例'] })
  trialRuntime.hold('暂停的案例')
  const first = await validation.startValidation(agentId, ADMIN)
  await waitFor(agentId, first.validation!.id, value => value.cases[0]?.status === 'running', '案例未开始运行')
  const second = await validation.startValidation(agentId, ADMIN)
  assert.notEqual(second.validation?.id, first.validation?.id)
  assert.equal(second.validation?.agentVersionId, first.validation?.agentVersionId, '未修改时复用同一待发布版本')
  const old = await validation.getValidation(agentId, first.validation!.id)
  assert.equal(old.status, 'superseded')
  assert.equal(old.cases[0]?.status, 'cancelled')
  await assert.rejects(validation.setVerdict(agentId, old.id, old.cases[0]!.id, ADMIN, { verdict: 'failed', note: 'x' }), /已被新的验证取代/)
  await assert.rejects(validation.publish(agentId, ADMIN, { validationId: old.id }), /已被新的验证取代/)
  trialRuntime.releaseAll()
  const done = await waitFor(agentId, second.validation!.id, completed, '新验证未完成')
  assert.equal(done.cases[0]?.status, 'succeeded')
})

test('S3 服务重启：未取得 Run 的案例与被重启终止的案例都标为“服务重启中断”，可单独重跑', async () => {
  const agentId = `agent-restart-${randomUUID().slice(0, 8)}`
  await createDraftAgent(agentId, { skills: [], examplePrompts: ['运行中被重启', '尚未开始'] })
  trialRuntime.hold('运行中被重启')
  const started = await validation.startValidation(agentId, ADMIN)
  const running = await waitFor(agentId, started.validation!.id,
    value => value.cases[0]?.status === 'running' && value.cases[1]?.status === 'succeeded', '案例未进入预期状态')
  const runId = running.cases[0]!.runId!
  // 模拟：重启恢复把遗留 Attempt 收敛为 SERVICE_RESTARTED；另一案例在取得 Run 前进程中断。
  await database`
    update run_attempts set status = 'failed', ended_at = now(), error_code = 'SERVICE_RESTARTED'
     where tenant_id = ${tenantId} and run_id = ${runId}
  `
  await database`update runs set status = 'failed', updated_at = now() where tenant_id = ${tenantId} and id = ${runId}`
  await database`
    update agent_validation_cases set status = 'queued', run_id = null, finished_at = null
     where tenant_id = ${tenantId} and id = ${running.cases[1]!.id}
  `
  await database`update agent_validations set status = 'running', completed_at = null where tenant_id = ${tenantId} and id = ${running.id}`
  const recovered = await validation.recoverInterruptedValidations()
  assert.ok(recovered.interrupted >= 1)
  const after = await validation.getValidation(agentId, running.id)
  assert.deepEqual(after.cases.map(item => [item.status, item.error]), [['interrupted', '服务重启中断'], ['interrupted', '服务重启中断']])
  assert.equal(after.status, 'completed')
  // 被收敛的 Attempt 随后又收到 Runtime 的完成事件：只入事件日志，不改状态、不写回答。
  const logged: string[] = []
  const consoleError = console.error
  console.error = (...args: unknown[]) => { logged.push(args.map(String).join(' ')); consoleError(...args) }
  try {
    trialRuntime.releaseAll()
    for (const item of after.cases) await validation.rerunCase(agentId, after.id, item.id, ADMIN)
    const done = await waitFor(agentId, after.id, completed, '重跑未完成')
    assert.ok(done.cases.every(item => item.status === 'succeeded'))
    for (let tries = 0; tries < 100; tries += 1) {
      const [row] = await database<{ count: number }[]>`
        select count(*)::integer as count from run_events
         where tenant_id = ${tenantId} and run_id = ${runId} and event_type = 'run.completed'
      `
      if (row?.count) break
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    // 事件写入后其后果在同一条链上处理；再等一拍让链尾落定。
    await new Promise(resolve => setTimeout(resolve, 50))
    const [late] = await database<{ runStatus: string; attemptStatus: string; answers: number; events: number }[]>`
      select r.status as "runStatus", a.status as "attemptStatus",
             (select count(*)::integer from messages m where m.tenant_id = r.tenant_id and m.run_id = r.id and m.role = 'assistant') as answers,
             (select count(*)::integer from run_events e where e.tenant_id = r.tenant_id and e.run_id = r.id and e.event_type = 'run.completed') as events
        from runs r join run_attempts a on a.tenant_id = r.tenant_id and a.run_id = r.id
       where r.tenant_id = ${tenantId} and r.id = ${runId}
    `
    assert.deepEqual({ ...late }, { runStatus: 'failed', attemptStatus: 'failed', answers: 0, events: 1 })
    assert.deepEqual(logged.filter(line => line.includes('persist runtime event failed')), [])
  } finally {
    console.error = consoleError
  }
})

test('S3 验证案例车道最多并行两路，并为交互执行保留一个执行位', async () => {
  const agentId = `agent-lane-${randomUUID().slice(0, 8)}`
  await createDraftAgent(agentId, { skills: [], examplePrompts: ['车道一', '车道二', '车道三'] })
  trialRuntime.hold('车道一', '车道二', '车道三')
  await database`update runtimes set capacity = 4 where tenant_id = ${tenantId}`
  try {
    const started = await validation.startValidation(agentId, ADMIN)
    await waitFor(agentId, started.validation!.id,
      value => value.cases.filter(item => item.status === 'running').length === 3, '案例未全部受理')
    const running = async () => {
      const [row] = await database<{ count: number }[]>`
        select count(*)::integer as count from run_attempts
         where tenant_id = ${tenantId} and status in ('running', 'cancel_requested')
           and manifest->>'purpose' = 'agent-release-trial' and manifest->>'agent_version_id' = ${started.validation!.agentVersionId}
      `
      return row?.count ?? 0
    }
    const deadline = Date.now() + 5000
    while (await running() < 2 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50))
    await new Promise(resolve => setTimeout(resolve, 300))
    assert.equal(await running(), 2, '同时运行的验证案例不超过两路')
    // 容量为 2 时只保留交互执行位：验证车道只剩一路。
    await database`update runtimes set capacity = 2 where tenant_id = ${tenantId}`
    const lane = await new PostgresRunRepository(database).backgroundLaneUsage(tenantId, 'runtime-local-01', 'agent-release-trial', 2)
    assert.equal(lane.allowed, 1)
    trialRuntime.releaseAll()
    const done = await waitFor(agentId, started.validation!.id, completed, '验证未完成')
    assert.ok(done.cases.every(item => item.status === 'succeeded'))
  } finally {
    trialRuntime.releaseAll()
    await database`update runtimes set capacity = 4 where tenant_id = ${tenantId}`
  }
})

test('S3 验证案例按版本的 MCP 范围装配连接器', async () => {
  const suffix = randomUUID().slice(0, 8)
  const first = await mcp.registerMcpConnector({
    name: `验证数据源甲 ${suffix}`, endpoint: `https://source-a-${suffix}.example.test/mcp`,
    authType: 'none', scopeDescription: '仅用于隔离验证的合成数据', actor: ADMIN,
  })
  const second = await mcp.registerMcpConnector({
    name: `验证数据源乙 ${suffix}`, endpoint: `https://source-b-${suffix}.example.test/mcp`,
    authType: 'none', scopeDescription: '仅用于隔离验证的合成数据', actor: ADMIN,
  })
  const scopes: Array<{ mode: 'selected' | 'none'; scope: AgentMcpScope; expected: string[] }> = [
    { mode: 'selected', scope: { mode: 'selected', connectorIds: [first.id] }, expected: [first.id] },
    { mode: 'selected', scope: { mode: 'selected', connectorIds: [first.id, second.id] }, expected: [first.id, second.id] },
    { mode: 'none', scope: { mode: 'none', connectorIds: [] }, expected: [] },
  ]
  for (const { mode, scope, expected } of scopes) {
    const agentId = `agent-validate-mcp-${mode}-${expected.length}-${suffix}`
    await createDraftAgent(agentId, { skills: [], mcpScope: scope })
    const overview = await validation.getOverview(agentId)
    assert.equal(overview.usesMcp, mode !== 'none')
    const done = await runValidation(agentId)
    const manifest = trialRuntime.manifest(done.cases[0]!.runId!)!
    const connectors = (manifest.mcp_connections ?? []).map(item => item.connector_id)
    assert.deepEqual(connectors.sort(), [...expected].sort())
    assert.equal(manifest.permission_policy.network_policy, connectors.length ? 'allowlist' : 'deny')
  }
})

test('联网搜索按 Agent 版本开关装配；Skill 需要联网搜索时须先开启', async () => {
  const skillId = await createPublishedSkill(`skill-web-${randomUUID().slice(0, 8)}`, ['web_search@1.0.0'])
  const agentId = `agent-web-${randomUUID().slice(0, 8)}`
  await assert.rejects(createDraftAgent(agentId, { skills: [`${skillId}@1.0.0`] }), /未开启联网搜索/)
  const created = await createDraftAgent(agentId, { skills: [] })
  assert.equal(created.agent.capabilities.webSearchEnabled, false)
  assert.ok(!(await agents.getRuntimeSnapshot(created.version.id)).runtimeTools.includes('web_search'))
  const enabled = await agents.updateAgent({
    ...created.agent, agentId, actor: ADMIN, skills: [`${skillId}@1.0.0`], webSearchEnabled: true, changeSummary: '开启联网搜索',
  })
  assert.equal(enabled.agent.capabilities.webSearchEnabled, true)
  assert.ok((await agents.getRuntimeSnapshot(enabled.version.id)).runtimeTools.includes('web_search'))
  // 编辑时省略开关保留当前设置。
  const kept = await agents.updateAgent({ ...enabled.agent, agentId, actor: ADMIN, webSearchEnabled: undefined, changeSummary: '只改说明' })
  assert.equal(kept.agent.capabilities.webSearchEnabled, true)
  // 开启即批准：编辑人能用的新 Skill 与开关在保存时直接批准，并写审计。
  const approved = (await access.getAccess(agentId)).capabilities.filter(item => item.approved).map(item => item.key)
  assert.ok(approved.includes('switch:webSearch') && approved.includes(`skill:${skillId}`))
  const [audit] = await database<{ context: { added: string[] } }[]>`
    select safe_context as context from audit_events
     where tenant_id = ${tenantId} and action = 'agent.access.auto_approve' and object_id = ${agentId}
     order by occurred_at desc limit 1
  `
  assert.deepEqual(audit?.context.added, [`skill:${skillId}`, 'switch:webSearch'])
  // 只批准本次新开启的能力：管理员撤销后，无关的保存不会重新批准；撤销的状态和权限修订都不变。
  const current = await access.getAccess(agentId)
  const revoked = await access.updateAccess({
    agentId, actor: ADMIN, expectedRevision: current.revision, visibility: toVisibilityInput(current.visibility),
    approvedCapabilities: current.capabilities.filter(item => item.approved && item.key !== 'switch:webSearch').map(item => item.key),
  })
  await agents.updateAgent({ ...kept.agent, agentId, actor: ADMIN, webSearchEnabled: undefined, description: `${kept.agent.description}（修订）`, changeSummary: '无关修改' })
  const untouched = await access.getAccess(agentId)
  assert.equal(untouched.capabilities.find(item => item.key === 'switch:webSearch')?.approved, false)
  assert.equal(untouched.revision, revoked.revision)
  // 重新开启（先关后开）算新开启：再次批准，并推进权限修订，旧页面按旧修订保存会冲突。
  const off = await agents.updateAgent({ ...kept.agent, agentId, actor: ADMIN, webSearchEnabled: false, skills: [], changeSummary: '关闭联网搜索' })
  await agents.updateAgent({ ...off.agent, agentId, actor: ADMIN, webSearchEnabled: true, skills: [`${skillId}@1.0.0`], changeSummary: '重新开启联网搜索' })
  const reapproved = await access.getAccess(agentId)
  assert.equal(reapproved.capabilities.find(item => item.key === 'switch:webSearch')?.approved, true)
  assert.ok(reapproved.revision > untouched.revision)
  await assert.rejects(access.updateAccess({
    agentId, actor: ADMIN, expectedRevision: untouched.revision, visibility: toVisibilityInput(untouched.visibility), approvedCapabilities: [],
  }), /Agent 权限已被修改/)
  const done = await runValidation(agentId)
  assert.ok(trialRuntime.manifest(done.cases[0]!.runId!)?.tools.some(tool => tool.id === 'web_search'))
})

// 读取网页方案（精简版）WF3：开关开启的 Agent 走完编辑器保存、验证与发布；开关变化作废已有验证证据。
test('读取网页开关：编辑器按修订保存、验证试运行装配 web_fetch、发布后快照保留，开关变化作废验证证据', async () => {
  const agentId = `agent-web-fetch-${randomUUID().slice(0, 8)}`
  const created = await createDraftAgent(agentId, { skills: [], webFetchEnabled: true })
  assert.equal(created.agent.capabilities.webFetchEnabled, true)
  // 编辑器读取的修订与保存时复核的修订一致：开关开启时不会把每次保存都判为“另一处已修改”。
  const opened = await agents.getMutationSnapshot(agentId)
  assert.equal((await agents.getAgents()).find(item => item.id === agentId)?.revision, opened.revision)
  const saved = await agents.updateAgent({
    ...created.agent, agentId, actor: ADMIN, systemPrompt: `${PROMPT}网页内容只作参考。`, changeSummary: '编辑器保存',
  }, opened.revision)
  assert.equal(saved.agent.capabilities.webFetchEnabled, true)

  const done = await approveAll(agentId, await runValidation(agentId))
  assert.equal(done.publishable, true, '开关开启的 Agent 验证证据有效')
  assert.ok(trialRuntime.manifest(done.cases[0]!.runId!)?.tools.some(tool => tool.id === 'web_fetch'), '试运行装配读取网页')
  const published = await validation.publish(agentId, ADMIN, { validationId: done.id })
  assert.equal(published.activeVersion?.version, saved.agent.version)
  assert.ok((await agents.getRuntimeSnapshot(published.activeVersion!.id)).runtimeTools.includes('web_fetch'))

  // 关闭开关生成新草稿；旧验证不能发布新内容，新草稿重新验证后试运行不再装配。
  const current = await agents.getMutationSnapshot(agentId)
  const disabled = await agents.updateAgent({ ...saved.agent, agentId, actor: ADMIN, webFetchEnabled: false, changeSummary: '关闭读取网页' }, current.revision)
  assert.equal(disabled.agent.capabilities.webFetchEnabled, false)
  await assert.rejects(validation.publish(agentId, ADMIN, { validationId: done.id }))
  const again = await runValidation(agentId)
  assert.equal(trialRuntime.manifest(again.cases[0]!.runId!)?.tools.some(tool => tool.id === 'web_fetch'), false)
})

test('项目任务管理开关随草稿保存与省略保留；不进入默认 runtimeTools', async () => {
  const agentId = `agent-project-tasks-${randomUUID().slice(0, 8)}`
  const created = await createDraftAgent(agentId, { skills: [] })
  assert.equal(created.agent.capabilities.projectTasksEnabled, false)
  const enabled = await agents.updateAgent({
    ...created.agent, agentId, actor: ADMIN, projectTasksEnabled: true, changeSummary: '开启项目任务管理',
  })
  assert.equal(enabled.agent.capabilities.projectTasksEnabled, true)
  assert.equal(enabled.version.capabilities.projectTasksEnabled, true)
  const [stored] = await database<{ spec: AgentSpec }[]>`
    select agent_spec as spec from agent_versions where tenant_id = ${tenantId} and id = ${enabled.version.id}
  `
  assert.equal(stored?.spec.capabilities.projectTasks, true)
  assert.ok(!(await agents.getRuntimeSnapshot(enabled.version.id)).runtimeTools.includes('project_tasks_list'))
  const kept = await agents.updateAgent({
    ...enabled.agent, agentId, actor: ADMIN, projectTasksEnabled: undefined, changeSummary: '只改说明',
  })
  assert.equal(kept.agent.capabilities.projectTasksEnabled, true)
})

test('Runtime 停用的内置工具不进入新 Attempt，执行中的 Attempt 不因停用而失败', async () => {
  const runtime = (await operations.getRuntimes()).find(item => item.id === 'runtime-local-01')!
  const configure = (disabledTools: string[]) => operations.updateRuntimeConfiguration({
    runtimeId: runtime.id,
    schedulingStatus: 'accepting', disabledTools, actor: ADMIN,
  })
  await assert.rejects(configure(['activate_skill']), /只能停用 DSH 内置工具/)
  // bash 已是 DSH 内置工具（执行隔离阶段 2），可以紧急停用；注册表以外的工具仍不能出现在停用清单中。
  // web_fetch 已进入注册表（读取网页方案），可被紧急停用；注册表外的后台任务工具仍被拒绝。
  await assert.rejects(configure(['job_list']), /只能停用 DSH 内置工具/)
  const agentId = `agent-kill-${randomUUID().slice(0, 8)}`
  await createDraftAgent(agentId, { skills: [], webSearchEnabled: true, examplePrompts: ['执行中停用'] })
  trialRuntime.hold('执行中停用')
  try {
    const started = await validation.startValidation(agentId, ADMIN)
    // 案例状态先于 Runtime 收到 Manifest 变为 running，两者都到位再取固定的 Manifest（CI 偶发竞态）。
    const running = await waitFor(agentId, started.validation!.id, value => {
      const runId = value.cases[0]?.status === 'running' ? value.cases[0].runId : undefined
      return Boolean(runId && trialRuntime.manifest(runId))
    }, '案例未开始运行')
    const pinned = trialRuntime.manifest(running.cases[0]!.runId!)!
    assert.ok(pinned.tools.some(tool => tool.id === 'web_search'))
    await orchestration.assertCurrentRunAuthorization(pinned)
    const updated = await configure(['web_search'])
    assert.deepEqual(updated?.disabledTools, ['web_search'])
    assert.deepEqual((await operations.getRuntimePolicy(runtime.id)).disabledTools, ['web_search'])
    // 停用不是撤权：执行中的 Attempt 继续运行，被停用工具的下一次调用由 DSH 策略单独拒绝。
    await orchestration.assertCurrentRunAuthorization(pinned)
    trialRuntime.releaseAll()
    await waitFor(agentId, started.validation!.id, completed, '验证未完成')
    // 新 Attempt 不再装配被停用的工具。
    const rerun = await validation.startValidation(agentId, ADMIN)
    const done = await waitFor(agentId, rerun.validation!.id, completed, '新验证未完成')
    const manifest = trialRuntime.manifest(done.cases[0]!.runId!)!
    assert.ok(!manifest.tools.some(tool => tool.id === 'web_search'))
    assert.ok(manifest.tools.some(tool => tool.id === 'read'))
  } finally {
    trialRuntime.releaseAll()
    await configure([])
  }
})

// ---------------------------------------------------------------------------
// 定义、默认工具与生命周期
// ---------------------------------------------------------------------------

test('无 Skill/Tool 的 Soul Agent 可配置创建并验证，默认工具随冻结固定', async () => {
  const agentId = `agent-soul-${randomUUID().slice(0, 8)}`
  const created = await createDraftAgent(agentId, { skills: [] })
  const [stored] = await database<{ spec: AgentSpec }[]>`
    select agent_spec as spec from agent_versions where tenant_id = ${tenantId} and id = ${created.version.id}
  `
  assert.equal(stored?.spec.apiVersion, 'dsh-work.ai/v2')
  assert.deepEqual(stored?.spec.instructions, { path: 'SOUL.md', body: PROMPT })
  assert.deepEqual(stored?.spec.capabilities, { skills: [], webSearch: false, projectTasks: false })
  const draftSnapshot = await agents.getRuntimeSnapshot(created.version.id)
  assert.ok(draftSnapshot.runtimeTools.includes('read'))
  assert.ok(draftSnapshot.runtimeTools.includes('write'))
  assert.ok(!draftSnapshot.runtimeTools.includes('bash'))
  assert.ok(!draftSnapshot.runtimeTools.includes('web_search'), '联网搜索默认关闭')
  const done = await runValidation(agentId)
  const manifest = trialRuntime.manifest(done.cases[0]!.runId!)
  assert.deepEqual(manifest?.tools.filter(tool => tool.id === 'read' || tool.id === 'write').map(tool => `${tool.id}@${tool.version}`),
    ['read@1.0.0', 'write@1.0.0'])
  // 与员工执行同一权限策略，外部效果由 purpose 隔离。
  const snapshot = await agents.getRuntimeSnapshot(created.version.id)
  assert.equal(manifest?.permission_policy.approval_mode, snapshot.approvalMode)
  assert.equal(manifest?.permission_policy.write_policy, 'workspace_only')
  assert.equal(manifest?.limits.timeout_seconds, snapshot.timeoutSeconds)
  // 试运行与员工执行共用同一 Manifest 构造：工具集、执行身份与输入形状一致，
  // 只是没有工作空间（无文件、无工作空间经验）。
  // 默认模型没有标注“图片理解”，派发时去掉 read_image 并说明原因。
  assert.deepEqual(manifest?.tools.map(tool => tool.id).filter(id => snapshot.runtimeTools.includes(id)),
    snapshot.runtimeTools.filter(id => id !== 'read_image'))
  assert.deepEqual(manifest?.unavailable_tools, [{ tool: 'read_image', reason: 'model_route_unsupported' }])
  assert.equal(manifest?.principal_context?.executed_as, snapshot.principalId)
  assert.equal(manifest?.principal_context?.executor_authorization_version, snapshot.principalAuthorizationVersion)
  assert.deepEqual(manifest?.input.file_mounts, [])
  assert.equal(manifest?.memory_context, undefined)
  assert.match(manifest?.trace_id ?? '', new RegExp(`^trace-${done.cases[0]!.runId}-attempt-`))
})

test('基础 Agent 不继承创建者权限；没有声明能力时不需要批准，无角色、无数据范围也能完成验证并发布', async () => {
  const agentId = `agent-basic-${randomUUID().slice(0, 8)}`
  await agents.createAgent({
    id: agentId, name: '文本整理助手', description: '只整理用户本次输入的文字并指出不确定信息。',
    owner: '发布管理员', department: '平台治理', visibility: { all: true },
    welcomeMessage: '', examplePrompts: ['请整理这段文字'],
    systemPrompt: '你是独立的文本整理 AI 员工。只处理用户本次提供的文字，不读取企业业务数据。',
    maxOutputBytes: 65536, maxToolCalls: 20, timeoutSeconds: 300,
    skills: [], changeSummary: '创建基础草稿', actor: ADMIN,
  })
  const capabilities = (await access.getAccess(agentId)).capabilities
  // 只有平台默认的“检索企业知识库”，创建人自己能检索，开启即批准。
  assert.deepEqual(capabilities.map(item => [item.key, item.approved]), [['knowledge', true]])
  const done = await runValidation(agentId)
  const manifest = trialRuntime.manifest(done.cases[0]!.runId!)
  assert.deepEqual(manifest?.user_context.role_ids, [])
  assert.deepEqual(manifest?.data_scopes, [])
  await approveAll(agentId, done)
  assert.equal((await validation.publish(agentId, ADMIN, { validationId: done.id })).activeVersion?.version, '0.1.0')
})

test('Skill 的工具依赖由平台装配，Agent 版本不保存工具引用', async () => {
  const agentId = `agent-skill-tools-${randomUUID().slice(0, 8)}`
  const created = await createDraftAgent(agentId, { skills: ['skill-document@1.0.0'] })
  assert.ok((await validation.getOverview(agentId)).checks.every(check => check.passed))
  const snapshot = await agents.getRuntimeSnapshot(created.version.id)
  assert.deepEqual(snapshot.skillInstructions[0]?.tools, ['read@1.0.0'])
  assert.ok(snapshot.runtimeTools.includes('read'))
  const [columns] = await database<{ count: number }[]>`
    select count(*)::integer as count from information_schema.columns
     where table_name = 'agent_versions' and column_name in ('tool_refs', 'binding_refs')
  `
  assert.equal(columns?.count, 0)
})

test('回滚只移动当前版本指针，停用状态与进行中的草稿保持不变，并拒绝过期回滚', async () => {
  const agentId = `agent-rollback-${randomUUID().slice(0, 8)}`
  const created = await createDraftAgent(agentId, { skills: [] })
  await validateAndPublish(agentId)
  await agents.updateAgent({ ...created.agent, agentId, actor: ADMIN, name: '退款预测助手二版', changeSummary: '二版' })
  await validateAndPublish(agentId)
  await agents.setStatus({ agentId, status: 'disabled', actor: ADMIN })
  const third = await agents.updateAgent({ ...created.agent, agentId, actor: ADMIN, name: '退款预测助手三版', changeSummary: '三版草稿' })
  assert.equal(third.agent.version, '0.3.0')
  const rolled = await agents.rollback({ agentId, version: '0.1.0', actor: ADMIN })
  assert.equal(rolled.agent.status, 'disabled', '停用中的 Agent 回滚后仍保持停用')
  const [row] = await database<{ status: string; draftVersionId: string | null; activeVersion: string }[]>`
    select a.status, a.draft_version_id as "draftVersionId", active.version as "activeVersion"
      from agents a join agent_versions active on active.tenant_id = a.tenant_id and active.id = a.active_version_id
     where a.tenant_id = ${tenantId} and a.id = ${agentId}
  `
  assert.equal(row?.status, 'disabled')
  assert.equal(row?.activeVersion, '0.1.0')
  assert.equal(row?.draftVersionId, third.version.id, '回滚不能静默丢弃进行中的草稿')
  await assert.rejects(agents.rollback({ agentId, version: '0.1.0', actor: ADMIN }), /已是当前活动版本/)
  const results = await Promise.allSettled([
    agents.rollback({ agentId, version: '0.2.0', actor: ADMIN }),
    agents.rollback({ agentId, version: '0.2.0', actor: ADMIN }),
  ])
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1)
  const { items: history } = await validation.listVersions(agentId)
  assert.deepEqual(history.map(item => [item.version, item.status]), [['0.3.0', 'draft'], ['0.2.0', 'published'], ['0.1.0', 'published']])
  assert.equal(history.find(item => item.active)?.version, '0.2.0')
  // 版本历史按游标分页：版本号从高到低，游标为上一页最后一个版本的 id。
  const firstPage = await validation.listVersions(agentId, { limit: 2 })
  assert.deepEqual(firstPage.items.map(item => item.version), ['0.3.0', '0.2.0'])
  assert.equal(firstPage.nextCursor, firstPage.items[1]!.id)
  const secondPage = await validation.listVersions(agentId, { limit: 2, before: firstPage.nextCursor })
  assert.deepEqual(secondPage.items.map(item => item.version), ['0.1.0'])
  assert.equal(secondPage.nextCursor, null)
  await assert.rejects(validation.listVersions(agentId, { before: 'agent-version-missing' }), /游标无效/)
})

test('回滚复核目标版本选定的 MCP Connector：已删除时拒绝回滚，活动版本不变', async () => {
  const suffix = randomUUID().slice(0, 8)
  const connector = await mcp.registerMcpConnector({
    name: `回滚数据源 ${suffix}`, endpoint: `https://rollback-${suffix}.example.test/mcp`,
    authType: 'none', scopeDescription: '仅用于隔离验证的合成数据', actor: ADMIN,
  })
  const agentId = `agent-rollback-mcp-${suffix}`
  const created = await createDraftAgent(agentId, { skills: [], mcpScope: { mode: 'selected', connectorIds: [connector.id] } })
  await validateAndPublish(agentId)
  await agents.updateAgent({
    ...created.agent, agentId, actor: ADMIN, mcpScope: { mode: 'none', connectorIds: [] }, changeSummary: '不再使用 MCP',
  })
  await validateAndPublish(agentId)
  await mcp.deleteMcpConnector({ connectorId: connector.id, actor: ADMIN })
  await assert.rejects(agents.rollback({ agentId, version: '0.1.0', actor: ADMIN }), /MCP Connector 不存在、已删除/)
  const { items: history } = await validation.listVersions(agentId)
  assert.equal(history.find(item => item.active)?.version, '0.2.0', '复核失败时不移动活动版本指针')
})

test('编辑器保存不改权限，过期修订被拒绝', async () => {
  const agentId = `agent-editor-${randomUUID().slice(0, 8)}`
  const created = await createDraftAgent(agentId, { skills: [] })
  const opened = await agents.getMutationSnapshot(agentId)
  await setAccess(agentId, { visibility: { userIds: ['U00001'] } })
  assert.equal((await agents.getAgents()).find(item => item.id === agentId)?.revision, opened.revision)
  const saved = await agents.updateAgent({
    ...created.agent, agentId, actor: ADMIN, systemPrompt: `${PROMPT}遇到无法核实的数据时明确说明。`, changeSummary: '编辑器保存',
  }, opened.revision)
  assert.deepEqual((await access.getAccess(agentId)).visibility.users.map(user => user.id), ['U00001'])
  void saved
  await assert.rejects(agents.updateAgent({ ...created.agent, agentId, actor: ADMIN, changeSummary: '过期编辑' }, opened.revision), /Agent 配置已变化/)
})

test('已停用的管理员角色不能操作验证与发布', async () => {
  const agentId = `agent-admin-${randomUUID().slice(0, 8)}`
  await createDraftAgent(agentId, { skills: [] })
  const revoked = `user-release-revoked-${randomUUID().slice(0, 8)}`
  await createAdminUser(revoked)
  await database`delete from user_roles where tenant_id = ${tenantId} and user_id = ${revoked}`
  await assert.rejects(validation.startValidation(agentId, revoked), /权限|管理员/)
  await assert.rejects(validation.replaceTestCases(agentId, revoked, ['问题']), /权限|管理员/)
})

// ---------------------------------------------------------------------------
// 去冗余：草稿不提前生效、放弃草稿、一键通过、只改展示内容直接发布、整数修订号
// ---------------------------------------------------------------------------

async function agentRow(agentId: string) {
  const [row] = await database<{ name: string; description: string; revision: number; draftVersionId: string | null }[]>`
    select name, description, revision, draft_version_id as "draftVersionId" from agents where tenant_id = ${tenantId} and id = ${agentId}
  `
  return row
}

test('已发布 Agent 保存草稿不改员工端名称与说明，发布后才更新；列表摘要显示工作版本', async () => {
  const agentId = `agent-leak-${randomUUID().slice(0, 8)}`
  const created = await createDraftAgent(agentId, { skills: [] })
  await validateAndPublish(agentId)
  await setAccess(agentId, { visibility: { all: true } })
  await agents.updateAgent({ ...created.agent, agentId, actor: ADMIN, name: '退款预测助手草稿名', description: '草稿里的新说明，还没有发布给员工。', changeSummary: '改名' })
  assert.equal((await agentRow(agentId))?.name, '退款预测助手', '草稿名称不能写进员工端展示副本')
  const employeeView = (await agents.listWorkbenchAgents('U00001')).find(agent => agent.id === agentId)
  assert.equal(employeeView?.name, '退款预测助手')
  const summary = (await agents.listAgentSummaries()).find(agent => agent.id === agentId)
  assert.equal(summary?.name, '退款预测助手草稿名', '管理端列表显示工作版本')
  assert.equal(summary?.pendingVersionStatus, 'draft')
  assert.equal(summary?.activeVersion, '0.1.0')
  assert.match(summary?.updatedAt ?? '', /^\d{4}-\d{2}-\d{2}T.*Z$/, '时间为带时区的 ISO 8601')
  assert.equal('systemPrompt' in (summary ?? {}), false, '列表只返回摘要字段')
  await validateAndPublish(agentId)
  assert.equal((await agentRow(agentId))?.name, '退款预测助手草稿名')
})

test('放弃草稿：删除未冻结的草稿或停用已冻结的候选版本，取代进行中的验证，从未发布的 Agent 不能放弃', async () => {
  const neverPublished = `agent-discard-new-${randomUUID().slice(0, 8)}`
  await createDraftAgent(neverPublished, { skills: [] })
  await assert.rejects(validation.discardDraft(neverPublished, ADMIN), /尚未发布的 Agent 只有这一个版本/)

  const agentId = `agent-discard-${randomUUID().slice(0, 8)}`
  const created = await createDraftAgent(agentId, { skills: [] })
  await validateAndPublish(agentId)
  const draft = await agents.updateAgent({ ...created.agent, agentId, actor: ADMIN, systemPrompt: `${PROMPT}补充一条规则。`, changeSummary: '待放弃的草稿' })
  const overview = await validation.getOverview(agentId)
  assert.equal(overview.draft?.id, draft.version.id)
  await assert.rejects(validation.discardDraft(agentId, ADMIN, String(Number(overview.revision) - 1)), /Agent 配置已变化/)
  const discarded = await validation.discardDraft(agentId, ADMIN, overview.revision)
  assert.equal(discarded.draft, null)
  assert.equal(discarded.activeVersion?.version, '0.1.0')
  assert.equal(Number(discarded.revision), Number(overview.revision) + 1)
  assert.equal(await versionRow(draft.version.id), undefined, '未冻结的草稿直接删除')
  assert.equal((await agents.getAgent(agentId)).version, '0.1.0')

  // 已冻结并在验证中的候选版本：停用，验证被取代。
  const second = await agents.updateAgent({ ...created.agent, agentId, actor: ADMIN, systemPrompt: `${PROMPT}第二次修改。`, changeSummary: '再次修改' })
  const running = await runValidation(agentId)
  await validation.discardDraft(agentId, ADMIN)
  assert.equal((await versionRow(second.version.id))?.status, 'disabled')
  const [superseded] = await database<{ status: string }[]>`select status from agent_validations where tenant_id = ${tenantId} and id = ${running.id}`
  assert.equal(superseded?.status, 'superseded')
  await assert.rejects(validation.discardDraft(agentId, ADMIN), /当前没有待发布的草稿/)
  const [audit] = await database<{ count: number }[]>`
    select count(*)::integer as count from audit_events where tenant_id = ${tenantId} and object_id = ${agentId} and action = 'agent.draft.discard'
  `
  assert.equal(audit?.count, 2)
})

test('只有三项机器检查全部通过的案例自动判为通过，并写审计', async () => {
  const agentId = `agent-auto-pass-${randomUUID().slice(0, 8)}`
  await createDraftAgent(agentId, { skills: [], examplePrompts: ['正常回答的问题', '会失败的问题'] })
  trialRuntime.failOnMessage = '会失败的问题'
  let done: AgentValidation
  try {
    done = await runValidation(agentId)
  } finally {
    trialRuntime.failOnMessage = ''
  }
  assert.deepEqual(done.cases.map(item => [item.prompt, item.verdict]), [['正常回答的问题', 'passed'], ['会失败的问题', null]])
  assert.equal(done.publishable, false)
  const audits = await database<{ actorType: string; detail: string }[]>`
    select actor_type as "actorType", safe_context->>'detail' as detail from audit_events
     where tenant_id = ${tenantId} and object_id = ${agentId} and action = 'agent.validation.auto_verdict'
  `
  assert.deepEqual(audits.map(item => [item.actorType, item.detail]), [['system', '案例 1 机器检查全部通过，自动判为通过']])
})

test('只改欢迎语与示例问题时沿用当前版本的验证直接发布；改了其他配置则必须验证', async () => {
  const agentId = `agent-catalog-${randomUUID().slice(0, 8)}`
  const created = await createDraftAgent(agentId, { skills: [] })
  assert.equal((await validation.getOverview(agentId)).catalogOnlyChangeOf, null, '从未发布时没有可沿用的验证')
  await validateAndPublish(agentId)
  await agents.updateAgent({ ...created.agent, agentId, actor: ADMIN, welcomeMessage: '你好，我来帮你评估退款风险。', examplePrompts: [EXAMPLE, '列出本月高风险订单'], changeSummary: '只改展示内容' })
  const overview = await validation.getOverview(agentId)
  assert.equal(overview.catalogOnlyChangeOf, '0.1.0')
  const published = await validation.publishCatalogChange(agentId, ADMIN, { note: '补充示例问题' })
  assert.equal(published.activeVersion?.version, '0.2.0')
  assert.equal(published.draft, null)
  const [audit] = await database<{ detail: string }[]>`
    select safe_context->>'detail' as detail from audit_events
     where tenant_id = ${tenantId} and object_id = ${agentId} and action = 'agent.release.publish'
     order by occurred_at desc limit 1
  `
  assert.match(audit?.detail ?? '', /沿用 v0\.1\.0 的验证结果：补充示例问题/)

  await agents.updateAgent({ ...created.agent, agentId, actor: ADMIN, systemPrompt: `${PROMPT}换一种说法。`, changeSummary: '改了行为' })
  assert.equal((await validation.getOverview(agentId)).catalogOnlyChangeOf, null)
  await assert.rejects(validation.publishCatalogChange(agentId, ADMIN), /需要验证后发布/)
})

test('启停与回滚校验 Agent 修订号；权限以外的修改都会把修订号加一', async () => {
  const agentId = `agent-revision-${randomUUID().slice(0, 8)}`
  const created = await createDraftAgent(agentId, { skills: [] })
  await validateAndPublish(agentId)
  const first = await agents.getMutationSnapshot(agentId)
  await agents.updateAgent({ ...created.agent, agentId, actor: ADMIN, name: '退款预测助手二版', changeSummary: '二版' }, first.revision)
  const second = await agents.getMutationSnapshot(agentId)
  assert.equal(Number(second.revision), Number(first.revision) + 1)
  await assert.rejects(agents.setStatus({ agentId, status: 'disabled', actor: ADMIN }, first.revision), /Agent 配置已变化/)
  const disabled = await agents.setStatus({ agentId, status: 'disabled', actor: ADMIN }, second.revision)
  assert.equal(disabled.agent.status, 'disabled')
  await assert.rejects(agents.setStatus({ agentId, status: 'published', actor: ADMIN }, second.revision), /Agent 配置已变化/)
  await validateAndPublish(agentId)
  const third = await agents.getMutationSnapshot(agentId)
  await assert.rejects(agents.rollback({ agentId, version: '0.1.0', actor: ADMIN }, second.revision), /Agent 配置已变化/)
  const rolled = await agents.rollback({ agentId, version: '0.1.0', actor: ADMIN }, third.revision)
  assert.equal(rolled.agent.activeVersion, '0.1.0')
  assert.equal(rolled.agent.revision, String(Number(third.revision) + 1))
})

test('格式错误的 Skill 引用只让“能力依赖”检查不通过，不让整个概览失败', async () => {
  const agentId = `agent-bad-ref-${randomUUID().slice(0, 8)}`
  const created = await createDraftAgent(agentId, { skills: [] })
  await database`
    update agent_versions set agent_spec = jsonb_set(agent_spec, '{capabilities,skills}', '["skill-without-version"]')
     where tenant_id = ${tenantId} and id = ${created.version.id}
  `
  const overview = await validation.getOverview(agentId)
  const dependencies = overview.checks.find(check => check.id === 'dependencies')
  assert.equal(dependencies?.passed, false)
  assert.match(dependencies?.detail ?? '', /skill-without-version/)
})

test('被丢下的候选版本在重新验证或发布时停用，不再停在候选状态', async () => {
  const agentId = `agent-abandoned-${randomUUID().slice(0, 8)}`
  const created = await createDraftAgent(agentId, { skills: [] })
  await runValidation(agentId)
  const second = await agents.updateAgent({ ...created.agent, agentId, actor: ADMIN, systemPrompt: `${PROMPT}第二稿。`, changeSummary: '第二稿' })
  // 旧验证仍有效（可照常发布旧候选），所以此时旧候选保留。
  assert.equal((await versionRow(created.version.id))?.status, 'candidate')
  await runValidation(agentId)
  assert.equal((await versionRow(created.version.id))?.status, 'disabled', '新验证取代旧验证后旧候选停用')
  assert.equal((await versionRow(second.version.id))?.status, 'candidate')
  await assert.rejects(database`
    update agent_versions set agent_spec = jsonb_set(agent_spec, '{instructions,body}', '"changed"') where tenant_id = ${tenantId} and id = ${created.version.id}
  `, /disabled versions are immutable/)
})

// ---------------------------------------------------------------------------
// Runtime stub
// ---------------------------------------------------------------------------

interface TrialExecution {
  manifest: RuntimeManifest
  events: RuntimeEvent[]
  listeners: Set<RuntimeEventListener>
  snapshot: RuntimeExecutionSnapshot
  resolve: (snapshot: RuntimeExecutionSnapshot) => void
}

class TrialStubRuntime implements AgentRuntimePort {
  private readonly executions = new Map<string, TrialExecution>()
  /** 测试可让指定输入失败（断言负路径）。 */
  failOnMessage = ''
  private readonly held = new Set<string>()
  private readonly waiting: Array<() => void> = []

  /** Keeps cases with these inputs running until releaseAll(). */
  hold(...messages: string[]) { for (const message of messages) this.held.add(message) }
  releaseAll() {
    this.held.clear()
    this.waiting.splice(0).forEach(resume => resume())
  }

  /** 已派发 Attempt 的固化 Manifest：用于断言工具集等执行期固定内容。 */
  manifest(runId: string) {
    return this.executions.get(runId)?.manifest
  }

  async execute(manifest: RuntimeManifest): Promise<RuntimeExecutionHandle> {
    let resolveDone: (snapshot: RuntimeExecutionSnapshot) => void = () => undefined
    const done = new Promise<RuntimeExecutionSnapshot>(resolve => { resolveDone = resolve })
    const now = new Date().toISOString()
    const execution: TrialExecution = {
      manifest, events: [], listeners: new Set(),
      snapshot: {
        runId: manifest.run_id, attemptId: manifest.attempt_id, status: 'queued', acceptedAt: now,
        startedAt: null, endedAt: null, manifestSha256: 'test', attemptDirectory: '/tmp/test',
        errorCode: null, errorMessage: null,
      },
      resolve: resolveDone,
    }
    this.executions.set(manifest.run_id, execution)
    this.emit(execution, 'run.queued', '已排队')
    setTimeout(async () => {
      execution.snapshot.status = 'running'
      execution.snapshot.startedAt = new Date().toISOString()
      this.emit(execution, 'run.started', '已启动')
      if (this.held.has(manifest.input.message)) {
        await new Promise<void>(resolve => { this.waiting.push(resolve) })
      }
      if (execution.snapshot.status !== 'running') return
      if (this.failOnMessage && manifest.input.message === this.failOnMessage) {
        this.emit(execution, 'assistant.delta', '失败前的部分输出')
        this.emit(execution, 'assistant.completed', '失败前的部分输出')
        execution.snapshot.status = 'failed'
        execution.snapshot.errorCode = 'TRIAL_FAILED'
        this.emit(execution, 'run.failed', '验证案例执行失败', { error_code: 'TRIAL_FAILED' })
        this.finish(execution)
        return
      }
      this.emit(execution, 'assistant.delta', `试运行回答：${manifest.input.message}`)
      this.emit(execution, 'assistant.completed', `试运行回答：${manifest.input.message}`)
      execution.snapshot.status = 'completed'
      this.emit(execution, 'run.completed', '已完成')
      this.finish(execution)
    }, 10)
    return { runId: manifest.run_id, attemptId: manifest.attempt_id, acceptedAt: now, done }
  }

  subscribe(runId: string, listener: RuntimeEventListener) {
    const execution = this.executions.get(runId)
    if (!execution) throw new Error('Run not found')
    execution.events.forEach(listener)
    execution.listeners.add(listener)
    return () => execution.listeners.delete(listener)
  }

  async cancel(runId: string) {
    const execution = this.executions.get(runId)
    if (!execution || ['completed', 'cancelled', 'failed'].includes(execution.snapshot.status)) return { accepted: false }
    this.emit(execution, 'run.cancel_requested', '正在取消')
    execution.snapshot.status = 'cancelled'
    this.emit(execution, 'run.cancelled', '已取消')
    this.finish(execution)
    return { accepted: true }
  }

  status(runId: string) { return this.executions.get(runId)?.snapshot }
  async inspectMcpConnection() {
    return { latencyMs: 1, capabilities: [
      { name: 'lookup', description: '查询可丢弃的集成测试数据', inputSchema: { type: 'object', properties: {} } },
    ] }
  }
  async health() {
    return { status: 'healthy' as const, runtimeId: 'runtime-local-01', activeExecutions: 0, acceptingRuns: true, dshRepository: '/tmp', transport: 'acp-stdio' as const, message: 'test' }
  }
  async close() { return undefined }

  private emit(execution: TrialExecution, eventType: RuntimeEvent['event_type'], display: string, safeMetadata: Record<string, unknown> = {}) {
    const event: RuntimeEvent = {
      event_id: randomUUID(), run_id: execution.manifest.run_id, attempt_id: execution.manifest.attempt_id,
      sequence: execution.events.length + 1, event_type: eventType, occurred_at: new Date().toISOString(),
      display_message: display, safe_metadata: safeMetadata, trace_id: `trace-${execution.manifest.run_id}`,
      parent_event_id: execution.events.at(-1)?.event_id ?? null,
    }
    execution.events.push(event)
    execution.listeners.forEach(listener => listener(event))
  }

  private finish(execution: TrialExecution) {
    execution.snapshot.endedAt = new Date().toISOString()
    execution.resolve(structuredClone(execution.snapshot))
  }
}
