import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, test } from 'node:test'

import { PostgresAgentService } from '../../modules/agent/postgres-agent-service.ts'
import { PostgresSkillService } from '../../modules/skill/postgres-skill-service.ts'
import { PostgresOperationsService } from '../../modules/admin/application/postgres-operations-service.ts'
import { RunOrchestrationService } from '../../modules/run/run-orchestration-service.ts'
import { PostgresRunRepository } from '../../modules/run/postgres-run-repository.ts'
import { ModelGovernanceService } from '../../modules/model/model-governance-service.ts'
import { PostgresModelGovernanceRepository } from '../../modules/model/postgres-model-governance-repository.ts'
import { PostgresConversationRepository } from '../../modules/workbench/application/postgres-conversation-repository.ts'
import { PostgresAuthorizationService } from '../../modules/authorization/postgres-authorization-service.ts'
import { assertCurrentExecutionAuthorization } from '../../modules/run/current-execution-authorization.ts'
import type { AgentRuntimePort, RuntimeManifest } from '../../modules/runtime/runtime-types.ts'
import type { DatabaseClient } from './database.ts'
import { createThrowawayDatabase, type ThrowawayDatabase } from './test-database.ts'
import { grantAllVisibility, grantRoleVisibility } from '../../testing/visibility-fixture.ts'
import { approveAgentCapabilities } from '../../testing/capability-fixture.ts'

if (!process.env.DSH_WORK_TEST_DATABASE_URL) throw new Error('DSH_WORK_TEST_DATABASE_URL 未配置')

const tenantId = 'tenant-dsh-work'
const ADMIN = 'U00008'
const EMPLOYEE = 'U00001'
const ROOT = `dept-root-${tenantId}`
const SALES = 'dept-skill-visibility-sales'
const SALES_EAST = 'dept-skill-visibility-sales-east'

let database: DatabaseClient
let throwaway: ThrowawayDatabase
let skills: PostgresSkillService
let agents: PostgresAgentService
let operations: PostgresOperationsService
let authorization: PostgresAuthorizationService

// Attempt 创建时持久化的 Manifest 即执行快照；Runtime 不需要真正执行。受理后调度器在后台复核并交给
// Runtime，测试等到 Runtime 收到该 Run 再继续，避免后台查询落在测试结束之后。
const executed = new Map<string, () => void>()
const executions = new Map<string, Promise<void>>()
function executedRun(runId: string) {
  if (!executions.has(runId)) executions.set(runId, new Promise(resolve => executed.set(runId, resolve)))
  return executions.get(runId)!
}
const runtime: AgentRuntimePort = {
  async execute(manifest) {
    void executedRun(manifest.run_id)
    executed.get(manifest.run_id)!()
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
  throwaway = await createThrowawayDatabase({ namePrefix: 'dsh_work_skill_visibility_test', maxConnections: 3 })
  database = throwaway.client
  operations = new PostgresOperationsService(database)
  skills = new PostgresSkillService(database, operations)
  agents = new PostgresAgentService(database, skills)
  authorization = new PostgresAuthorizationService(database)
  // 部门树：根 → 销售部 → 华东组。员工是否在华东组由 setSales 切换。
  await database`
    insert into org_departments (id, tenant_id, parent_id, name, path) values
      (${SALES}, ${tenantId}, ${ROOT}, '销售部', ${`/${ROOT}/${SALES}/`}),
      (${SALES_EAST}, ${tenantId}, ${SALES}, '华东组', ${`/${ROOT}/${SALES}/${SALES_EAST}/`})
  `
})

after(async () => {
  await throwaway.dispose()
})

function orchestration() {
  return new RunOrchestrationService(
    new PostgresRunRepository(database), new PostgresConversationRepository(database),
    new ModelGovernanceService(new PostgresModelGovernanceRepository(database)), runtime,
    undefined, operations, agents, undefined, authorization,
  )
}

async function setSales(granted: boolean) {
  if (granted) {
    await database`
      insert into org_department_members (tenant_id, department_id, user_id, is_primary)
      values (${tenantId}, ${SALES_EAST}, ${EMPLOYEE}, false)
      on conflict (tenant_id, department_id, user_id) do nothing`
  } else {
    await database`delete from org_department_members where tenant_id = ${tenantId} and user_id = ${EMPLOYEE} and department_id = ${SALES_EAST}`
  }
}

async function insertPublishedSkill(name: string) {
  const skillId = `skill-vis-${randomUUID().slice(0, 8)}`
  const versionId = `${skillId}-1`
  await database.begin(async transaction => {
    await transaction`
      insert into skills (id, tenant_id, key, name, category, description, owner_user_id, created_by, status)
      values (${skillId}, ${tenantId}, ${skillId}, ${name}, '报告', '汇总销售日报。', ${ADMIN}, ${ADMIN}, 'published')
    `
    await transaction`
      insert into skill_versions (
        id, tenant_id, skill_id, version, name, category, description, instructions,
        manifest, tool_refs, test_prompt, status, created_by, published_by, published_at, change_summary
      ) values (
        ${versionId}, ${tenantId}, ${skillId}, '1.0.0', ${name}, '报告', '汇总销售日报。',
        '按区域汇总员工上传的一周销售日报，计算环比并写一段结论。', '{}',
        ${transaction.json(['read@1.0.0'])}, '汇总日报', 'published', ${ADMIN}, ${ADMIN}, now(), '测试 Skill'
      )
    `
    await transaction`update skills set active_version_id = ${versionId} where tenant_id = ${tenantId} and id = ${skillId}`
    await grantAllVisibility(transaction, 'skill', skillId)
  })
  return { skillId, versionId, reference: `${skillId}@1.0.0` }
}

async function publishedAgent(agentSkills: string[] = []) {
  const created = await agents.createAgent({
    id: `agent-vis-${randomUUID().slice(0, 8)}`,
    name: '周报助手', description: '整理员工提供的日报。', owner: '平台治理', department: '平台治理',
    welcomeMessage: '', examplePrompts: ['整理周报'], systemPrompt: '你是周报助手，只处理当前工作区中已经授权的资料。',
    maxOutputBytes: 65536, maxToolCalls: 20, timeoutSeconds: 300, skills: agentSkills,
    changeSummary: 'Skill 可见范围测试', actor: ADMIN,
    executionRoleIds: ['role-employee'], executionDataScopes: ['workspace:authorized'],
  })
  await database`update agent_versions set status = 'published' where tenant_id = ${tenantId} and id = ${created.version.id}`
  await database`
    update agents set status = 'published', active_version_id = ${created.version.id}, draft_version_id = null
     where tenant_id = ${tenantId} and id = ${created.agent.id}
  `
  await approveAgentCapabilities(database, created.agent.id)
  await grantRoleVisibility(database, 'agent', created.agent.id, ['role-employee'])
  return created.version.id
}

const toSales = { departments: [{ id: SALES, includeDescendants: true }] }
const restrict = (skillId: string, visibility: unknown) =>
  skills.setVisibility({ skillId, visibility, reason: '只给销售部使用', actor: ADMIN })
const visibleNames = async () => (await skills.listWorkbenchSkills(EMPLOYEE)).map(item => item.name)

test('可见范围只接受全体员工或现存的部门与人员，不能为空，并写审计（VIS-02）', async () => {
  const skill = await insertPublishedSkill('周报汇总-校验')
  assert.ok((await visibleNames()).includes('周报汇总-校验'))

  await assert.rejects(restrict(skill.skillId, { all: false }), /请选择全体员工/)
  await assert.rejects(restrict(skill.skillId, { departments: [{ id: 'dept-not-exists' }] }), /不存在或已删除的部门/)
  await assert.rejects(restrict(skill.skillId, { userIds: ['user-not-exists'] }), /不存在或已停用的人员/)
  await assert.rejects(skills.setVisibility({ skillId: skill.skillId, visibility: toSales, reason: ' ', actor: ADMIN }), /调整原因/)
  await assert.rejects(skills.setVisibility({ skillId: skill.skillId, visibility: toSales, reason: '原因', actor: EMPLOYEE }), /没有.*的修改权限/)

  const updated = await restrict(skill.skillId, { departments: [{ id: SALES }, { id: SALES }], userIds: [ADMIN] })
  assert.deepEqual(updated.visibility.departments.map(item => [item.name, item.includeDescendants]), [['销售部', true]])
  assert.deepEqual(updated.visibility.users.map(item => item.id), [ADMIN])
  const [audit] = await database<{ detail: string }[]>`
    select action from audit_events where tenant_id = ${tenantId} and object_id = ${skill.skillId} and action = 'skill.visibility.update'`
  assert.ok(audit, '写审计')
  assert.equal((await restrict(skill.skillId, { all: true })).visibility.all, true)
})

test('Skill 广场与会话选择按员工当前部门与人员过滤；含下级的部门覆盖子部门（VIS-02）', async () => {
  const skill = await insertPublishedSkill('周报汇总-广场')
  await restrict(skill.skillId, toSales)
  await setSales(false)
  assert.equal((await visibleNames()).includes('周报汇总-广场'), false)
  await assert.rejects(skills.resolveWorkbenchSkillVersion(skill.skillId, EMPLOYEE), { code: 'permission_denied' })

  await setSales(true)
  try {
    assert.ok((await visibleNames()).includes('周报汇总-广场'))
    assert.equal((await skills.resolveWorkbenchSkillVersion(skill.skillId, EMPLOYEE)).reference, skill.reference)
    // 不含下级时，华东组的员工看不到。
    await restrict(skill.skillId, { departments: [{ id: SALES, includeDescendants: false }] })
    assert.equal((await visibleNames()).includes('周报汇总-广场'), false)
    // 直接选人立即生效。
    await restrict(skill.skillId, { userIds: [EMPLOYEE] })
    assert.ok((await visibleNames()).includes('周报汇总-广场'))
  } finally {
    await setSales(false)
  }
})

test('员工离开部门后，发送与执行前复核都拒绝所选 Skill；恢复全员后放行', async () => {
  const skill = await insertPublishedSkill('周报汇总-复核')
  const agentVersionId = await publishedAgent()
  await restrict(skill.skillId, toSales)
  await setSales(true)
  const service = orchestration()
  const session = await service.createSession({
    userId: EMPLOYEE, title: '可见范围复核', agentVersionId,
    selectedSkillVersionId: skill.versionId, selectedSkillReference: skill.reference,
  })
  const run = (await service.startRun({ userId: EMPLOYEE, sessionId: session.id, prompt: '汇总本周日报', idempotencyKey: randomUUID() }))!
  await executedRun(run.id)
  const [attempt] = await database<{ manifest: RuntimeManifest }[]>`
    select manifest from run_attempts where tenant_id = ${tenantId} and run_id = ${run.id}`
  assert.ok(attempt, '有权限时正常受理')
  assert.equal(await authorization.sessionSelectedSkillReference(session.id), skill.reference)
  await assertCurrentExecutionAuthorization(authorization, undefined, attempt.manifest)

  await setSales(false)
  await assert.rejects(
    service.startRun({ userId: EMPLOYEE, sessionId: session.id, prompt: '再汇总一次', idempotencyKey: randomUUID() }),
    { code: 'permission_denied' },
  )
  await assert.rejects(assertCurrentExecutionAuthorization(authorization, undefined, attempt.manifest), { code: 'permission_denied' })

  await restrict(skill.skillId, { all: true })
  await assertCurrentExecutionAuthorization(authorization, undefined, attempt.manifest)
})

test('Agent 固定引用的 Skill 不受可见范围限制', async () => {
  const skill = await insertPublishedSkill('周报汇总-固定')
  const agentVersionId = await publishedAgent([skill.reference])
  await restrict(skill.skillId, toSales)
  await setSales(false)
  const service = orchestration()
  const session = await service.createSession({ userId: EMPLOYEE, title: '固定引用', agentVersionId })
  const run = (await service.startRun({ userId: EMPLOYEE, sessionId: session.id, prompt: '汇总本周日报', idempotencyKey: randomUUID() }))!
  await executedRun(run.id)
  const [attempt] = await database<{ manifest: RuntimeManifest }[]>`
    select manifest from run_attempts where tenant_id = ${tenantId} and run_id = ${run.id}`
  assert.ok(attempt?.manifest.skills.some(item => item.id === skill.skillId), 'Manifest 装配了固定 Skill')
  assert.equal(await authorization.sessionSelectedSkillReference(session.id), null)
  await assertCurrentExecutionAuthorization(authorization, undefined, attempt!.manifest)
})
