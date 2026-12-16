import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, test } from 'node:test'

import { PostgresAgentService } from '../../modules/agent/postgres-agent-service.ts'
import { AgentPlanService } from '../../modules/agent/agent-plan-service.ts'
import { PostgresSkillService } from '../../modules/skill/postgres-skill-service.ts'
import { PostgresOperationsService } from '../../modules/admin/application/postgres-operations-service.ts'
import { RunOrchestrationService } from '../../modules/run/run-orchestration-service.ts'
import { PostgresRunRepository } from '../../modules/run/postgres-run-repository.ts'
import { ModelGovernanceService } from '../../modules/model/model-governance-service.ts'
import { PostgresModelGovernanceRepository } from '../../modules/model/postgres-model-governance-repository.ts'
import { PostgresConversationRepository } from '../../modules/workbench/application/postgres-conversation-repository.ts'
import type { AgentRuntimePort, RuntimeManifest } from '../../modules/runtime/runtime-types.ts'
import type { DatabaseClient } from './database.ts'
import { createThrowawayDatabase, type ThrowawayDatabase } from './test-database.ts'
import { grantRoleVisibility } from '../../testing/visibility-fixture.ts'

if (!process.env.DSH_WORK_TEST_DATABASE_URL) throw new Error('DSH_WORK_TEST_DATABASE_URL 未配置')

const tenantId = 'tenant-dsh-work'
const ADMIN = 'U00008'
const EMPLOYEE = 'U00001'
const OTHER = 'U00002'

let database: DatabaseClient
let throwaway: ThrowawayDatabase
let agents: PostgresAgentService
let operations: PostgresOperationsService
let conversations: PostgresConversationRepository
let plans: AgentPlanService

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
  throwaway = await createThrowawayDatabase({ namePrefix: 'dsh_work_agent_plan_test', maxConnections: 3 })
  database = throwaway.client
  operations = new PostgresOperationsService(database)
  agents = new PostgresAgentService(database, new PostgresSkillService(database, operations))
  conversations = new PostgresConversationRepository(database)
  plans = new AgentPlanService(database)
  conversations.setPlanReader(plans)
})

after(async () => {
  await throwaway.dispose()
})

function orchestration() {
  return new RunOrchestrationService(
    new PostgresRunRepository(database), conversations,
    new ModelGovernanceService(new PostgresModelGovernanceRepository(database)), runtime,
    undefined, operations, agents, undefined, undefined,
  )
}

async function publishedAgent(name: string, planning: boolean) {
  const created = await agents.createAgent({
    id: `agent-plan-${randomUUID().slice(0, 8)}`,
    name, description: `${name}：负责一类专门工作。`, owner: '平台治理', department: '平台治理',
    welcomeMessage: '', examplePrompts: [`请${name}处理一件事`], systemPrompt: `你是${name}，只处理与本职相关、当前员工已经授权的工作。`,
    maxOutputBytes: 65536, maxToolCalls: 20, timeoutSeconds: 300, skills: [],
    planningEnabled: planning,
    changeSummary: '计划测试', actor: ADMIN,
    executionRoleIds: ['role-employee'], executionDataScopes: ['workspace:authorized'],
  })
  await database`update agent_versions set status = 'published' where tenant_id = ${tenantId} and id = ${created.version.id}`
  await database`
    update agents set status = 'published', active_version_id = ${created.version.id}, draft_version_id = null
     where tenant_id = ${tenantId} and id = ${created.agent.id}
  `
  await grantRoleVisibility(database, 'agent', created.agent.id, ['role-employee'])
  return { agentId: created.agent.id, versionId: created.version.id }
}

async function runFor(agentVersionId: string, prompt = '帮我统计销售额') {
  const service = orchestration()
  const session = await service.createSession({ userId: EMPLOYEE, title: '计划测试', agentVersionId })
  const run = (await service.startRun({ userId: EMPLOYEE, sessionId: session.id, prompt, idempotencyKey: randomUUID() }))!
  const [attempt] = await database<{ manifest: RuntimeManifest }[]>`
    select manifest from run_attempts where tenant_id = ${tenantId} and run_id = ${run.id}`
  assert.ok(attempt, '已创建 Attempt')
  return { runId: run.id, manifest: attempt.manifest }
}

const plan = { summary: '汇总本月销售数据并生成报表。', steps: [{ title: '读取销售明细' }, { title: '生成汇总表', detail: '按区域和产品' }] }

test('只有开启开关的 Agent 在个人对话中装配计划工具', async () => {
  const withSwitch = await publishedAgent('计划开启助手', true)
  const without = await publishedAgent('计划关闭助手', false)
  assert.ok((await runFor(withSwitch.versionId)).manifest.tools.some(tool => tool.id === 'propose_plan'))
  assert.equal((await runFor(without.versionId)).manifest.tools.some(tool => tool.id === 'propose_plan'), false)
})

test('计划登记后只给发起员工看；同一 Attempt 再次提出替换上一份，取消时不写入', async () => {
  const source = await publishedAgent('报表助手', true)
  const { runId, manifest } = await runFor(source.versionId)

  await assert.rejects(plans.propose(manifest, { summary: '概述', steps: [{ title: '只有一步' }] }), /2～10 步/)
  const cancelled = new AbortController()
  cancelled.abort()
  await assert.rejects(plans.propose(manifest, plan, cancelled.signal), /工具调用已取消/)
  assert.deepEqual(await plans.loadForRuns([runId], EMPLOYEE), [])

  await plans.propose(manifest, { summary: '第一版计划', steps: [{ title: '一' }, { title: '二' }] })
  const result = await plans.propose(manifest, plan)
  assert.equal(result.steps, 2)
  assert.match(result.note, /现在结束本轮/)

  const views = await plans.loadForRuns([runId], EMPLOYEE)
  assert.deepEqual(views.map(view => [view.summary, view.steps]), [[plan.summary, plan.steps]])
  assert.deepEqual(await plans.loadForRuns([runId], OTHER), [], '其他人看不到')

  const detail = await conversations.getTask(runId, EMPLOYEE)
  assert.equal(detail?.plans?.length, 1)
  assert.equal(detail?.plans?.[0]?.runId, runId)
})

test('计划工具拒绝非员工个人对话的运行', async () => {
  const source = await publishedAgent('用途检查助手', true)
  const { manifest } = await runFor(source.versionId)
  await assert.rejects(plans.propose({ ...manifest, purpose: 'automation' } as RuntimeManifest, plan), /只用于员工个人对话/)
})
