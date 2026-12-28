import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, test } from 'node:test'

import { PostgresAgentService } from '../../modules/agent/postgres-agent-service.ts'
import { AgentUserQuestionService } from '../../modules/agent/agent-user-question-service.ts'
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
let questions: AgentUserQuestionService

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
  throwaway = await createThrowawayDatabase({ namePrefix: 'dsh_work_agent_user_question_test', maxConnections: 3 })
  database = throwaway.client
  operations = new PostgresOperationsService(database)
  agents = new PostgresAgentService(database, new PostgresSkillService(database, operations))
  conversations = new PostgresConversationRepository(database)
  questions = new AgentUserQuestionService(database)
  conversations.setUserQuestionReader(questions)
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

async function publishedAgent(name: string, askUser: boolean) {
  const created = await agents.createAgent({
    id: `agent-ask-${randomUUID().slice(0, 8)}`,
    name, description: `${name}：负责一类专门工作。`, owner: '平台治理', department: '平台治理',
    welcomeMessage: '', examplePrompts: [`请${name}处理一件事`], systemPrompt: `你是${name}，只处理与本职相关、当前员工已经授权的工作。`,
    maxOutputBytes: 65536, maxToolCalls: 20, timeoutSeconds: 300, skills: [],
    askUserEnabled: askUser,
    changeSummary: '提问测试', actor: ADMIN,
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
  const session = await service.createSession({ userId: EMPLOYEE, title: '提问测试', agentVersionId })
  const run = (await service.startRun({ userId: EMPLOYEE, sessionId: session.id, prompt, idempotencyKey: randomUUID() }))!
  const [attempt] = await database<{ manifest: RuntimeManifest }[]>`
    select manifest from run_attempts where tenant_id = ${tenantId} and run_id = ${run.id}`
  assert.ok(attempt, '已创建 Attempt')
  return { runId: run.id, manifest: attempt.manifest }
}

test('只有开启开关的 Agent 在个人对话中装配提问工具', async () => {
  const withSwitch = await publishedAgent('提问开启助手', true)
  const without = await publishedAgent('提问关闭助手', false)
  assert.ok((await runFor(withSwitch.versionId)).manifest.tools.some(tool => tool.id === 'ask_user'))
  assert.equal((await runFor(without.versionId)).manifest.tools.some(tool => tool.id === 'ask_user'), false)
})

test('提问登记后只给被提问的员工看；同一 Attempt 再次提问替换上一组，取消时不写入', async () => {
  const source = await publishedAgent('统计助手', true)
  const { runId, manifest } = await runFor(source.versionId)

  await assert.rejects(questions.ask(manifest, { questions: [] }), /1～3 个问题/)
  const cancelled = new AbortController()
  cancelled.abort()
  await assert.rejects(questions.ask(manifest, { questions: [{ id: 'a', question: '问题' }] }, cancelled.signal), /工具调用已取消/)
  assert.deepEqual(await questions.loadForRuns([runId], EMPLOYEE), [])

  await questions.ask(manifest, { questions: [{ id: 'first', question: '第一次的问题' }] })
  const result = await questions.ask(manifest, { questions: [
    { id: 'period', question: '要统计哪个时间范围？', options: [{ label: '本月（推荐）' }, { label: '本季度' }] },
  ] })
  assert.deepEqual(result.asked, ['period'])
  assert.match(result.note, /现在结束本轮/)

  const views = await questions.loadForRuns([runId], EMPLOYEE)
  assert.deepEqual(views.map(view => view.questions), [[
    { id: 'period', question: '要统计哪个时间范围？', options: [{ label: '本月（推荐）' }, { label: '本季度' }] },
  ]])
  assert.deepEqual(await questions.loadForRuns([runId], OTHER), [], '其他人看不到')

  const detail = await conversations.getTask(runId, EMPLOYEE)
  assert.equal(detail?.userQuestions?.length, 1)
  assert.equal(detail?.userQuestions?.[0]?.runId, runId)
})

test('提问工具拒绝非员工个人对话的运行', async () => {
  const source = await publishedAgent('用途检查助手', true)
  const { manifest } = await runFor(source.versionId)
  await assert.rejects(
    questions.ask({ ...manifest, purpose: 'automation' } as RuntimeManifest, { questions: [{ id: 'a', question: '问题' }] }),
    /只用于员工发起的对话/,
  )
})
