import { KnowledgeRetrievalResilience } from '../../modules/knowledge/knowledge-retrieval-resilience.ts'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, beforeEach, test } from 'node:test'

import { knowledgeFooterNotes } from '../../domain/citation-footer.ts'
import { PostgresAgentService } from '../../modules/agent/postgres-agent-service.ts'
import { PostgresOperationsService } from '../../modules/admin/application/postgres-operations-service.ts'
import { PostgresAuthorizationService } from '../../modules/authorization/postgres-authorization-service.ts'
import type { KnowledgeRetrievalObservation } from '../../modules/knowledge/knowledge-retrieval-observation.ts'
import { PostgresKnowledgeConnection } from '../../modules/knowledge/knowledge-connection.ts'
import { PostgresKnowledgeAdminService } from '../../modules/knowledge/postgres-knowledge-admin-service.ts'
import { PostgresWorkspaceKnowledgeService } from '../../modules/knowledge/postgres-workspace-knowledge-service.ts'
import { minimumRelevanceScore, WeKnoraKnowledgeProvider } from '../../modules/knowledge/weknora-knowledge-provider.ts'
import { ModelGovernanceService } from '../../modules/model/model-governance-service.ts'
import { PostgresModelGovernanceRepository } from '../../modules/model/postgres-model-governance-repository.ts'
import { groupKnowledgeQuery, knowledgeQuery } from '../../modules/run/orchestration/attempt-dispatcher.ts'
import { PostgresRunRepository } from '../../modules/run/postgres-run-repository.ts'
import { RunOrchestrationService } from '../../modules/run/run-orchestration-service.ts'
import type {
  AgentRuntimePort,
  RuntimeEvent,
  RuntimeEventListener,
  RuntimeExecutionHandle,
  RuntimeExecutionSnapshot,
  RuntimeManifest,
} from '../../modules/runtime/runtime-types.ts'
import { PostgresSkillService } from '../../modules/skill/postgres-skill-service.ts'
import { PostgresProjectService } from '../../modules/workbench/application/postgres-project-service.ts'
import { PostgresWorkspaceAgentMemberService } from '../../modules/workbench/application/postgres-workspace-agent-member-service.ts'
import { PostgresConversationRepository } from '../../modules/workbench/application/postgres-conversation-repository.ts'
import { WeKnoraDouble } from '../../testing/weknora-double.ts'
import type { DatabaseClient } from './database.ts'
import { createThrowawayDatabase, type ThrowawayDatabase } from './test-database.ts'
import { approveAgentCapabilities, revokeAgentCapability } from '../../testing/capability-fixture.ts'
import { grantRoleVisibility } from '../../testing/visibility-fixture.ts'

if (!process.env.DSH_WORK_TEST_DATABASE_URL) throw new Error('DSH_WORK_TEST_DATABASE_URL 未配置')

// 功能规则第 11 节 P1：一次性 PostgreSQL + 按 WeKnora v0.9.0 接口实现的测试 HTTP 服务。
const tenantId = 'tenant-dsh-work'
const ADMIN = 'U00008'
const EMPLOYEE = 'U00001'
const root = `dept-root-${tenantId}`

let database: DatabaseClient
let throwaway: ThrowawayDatabase
let agents: PostgresAgentService
let conversations: PostgresConversationRepository
let provider: WeKnoraKnowledgeProvider
let knowledgeAdmin: PostgresKnowledgeAdminService
let orchestration: RunOrchestrationService
let runtime: CapturingRuntime
let agentVersionId: string
let agentMembers: PostgresWorkspaceAgentMemberService
let workspaceKnowledge: PostgresWorkspaceKnowledgeService
const double = new WeKnoraDouble()
const observations = new Map<string, KnowledgeRetrievalObservation>()

before(async () => {
  throwaway = await createThrowawayDatabase({ namePrefix: 'dsh_work_weknora_knowledge_test', maxConnections: 4 })
  database = throwaway.client
  const baseUrl = await double.start()
  const operations = new PostgresOperationsService(database)
  agents = new PostgresAgentService(database, new PostgresSkillService(database, operations))
  conversations = new PostgresConversationRepository(database)
  const connection = new PostgresKnowledgeConnection(database, { bootstrap: { baseUrl, apiKey: double.apiKey, embeddingModelId: 'embed-1', timeoutMs: 500 } })
  await connection.ensureBootstrap()
  provider = new WeKnoraKnowledgeProvider(database, connection, operations, new PostgresRunRepository(database), {
    record: async observation => { observations.set(observation.attemptId, observation) },
  })
  knowledgeAdmin = new PostgresKnowledgeAdminService(database, operations, connection)
  workspaceKnowledge = new PostgresWorkspaceKnowledgeService(database, operations, connection)
  runtime = new CapturingRuntime()
  const authorization = new PostgresAuthorizationService(database)
  agentMembers = new PostgresWorkspaceAgentMemberService(database, authorization, agents)
  orchestration = new RunOrchestrationService(
    new PostgresRunRepository(database), conversations,
    new ModelGovernanceService(new PostgresModelGovernanceRepository(database)), runtime,
    undefined, operations, agents, provider, authorization,
    { agentMembers, projectTasks: new PostgresProjectService(database, agentMembers) },
  )
  agentVersionId = await publishedAgent(['role-employee'])

  // 部门树：根 → 供应链部 → 计划组；另有财务部。员工属于计划组。
  await database`
    insert into org_departments (id, tenant_id, parent_id, name, path) values
      ('dept-supply', ${tenantId}, ${root}, '供应链部', ${`/${root}/dept-supply/`}),
      ('dept-plan', ${tenantId}, 'dept-supply', '计划组', ${`/${root}/dept-supply/dept-plan/`}),
      ('dept-finance', ${tenantId}, ${root}, '财务部', ${`/${root}/dept-finance/`})
  `
  await database`
    insert into org_department_members (tenant_id, department_id, user_id, is_primary)
    values (${tenantId}, 'dept-plan', ${EMPLOYEE}, true)
  `
  await knowledgeBase('kb-supply', 'kb-ext-supply', '供应链制度库', 'dept-supply', true)
  await knowledgeBase('kb-supply-only', 'kb-ext-supply-only', '供应链部内部库', 'dept-supply', false)
  await knowledgeBase('kb-finance', 'kb-ext-finance', '财务制度库', 'dept-finance', true)
})

after(async () => {
  await orchestration.close()
  await double.stop()
  await throwaway.dispose()
})

beforeEach(() => {
  double.reset()
  double.documents = [
    { id: 'doc-safety', knowledgeBaseId: 'kb-ext-supply', title: '库存安全水位规范', fileName: '库存安全水位规范.pdf', updatedAt: '2026-08-01T09:30:00Z' },
    { id: 'doc-transfer', knowledgeBaseId: 'kb-ext-supply', title: '调拨操作规范', fileName: '调拨操作规范.docx', updatedAt: '2026-07-15T02:00:00Z' },
    { id: 'doc-finance', knowledgeBaseId: 'kb-ext-finance', title: '报销制度', fileName: '报销制度.pdf', updatedAt: '2026-06-01T00:00:00Z' },
  ]
  double.chunks = [
    { id: 'c1', knowledgeId: 'doc-safety', content: '可用库存低于安全库存时应进入预警。', score: 0.91 },
    { id: 'c2', knowledgeId: 'doc-safety', content: '安全库存按七天用量计算。', score: 0.85 },
    { id: 'c3', knowledgeId: 'doc-transfer', content: '跨仓调拨须提前一天申请。', score: 0.12 },
    { id: 'c4', knowledgeId: 'doc-finance', content: '差旅报销须在十个工作日内提交。', score: 0.95 },
  ]
})

async function knowledgeBase(id: string, externalId: string, name: string, department: string, includeDescendants: boolean) {
  await database`
    insert into external_knowledge_bases (id, tenant_id, connection_id, external_id, name, owner_department_id, embedding_model_id, created_by)
    values (${id}, ${tenantId}, ${provider.connectionId}, ${externalId}, ${name}, ${department}, 'embed-1', ${ADMIN})
  `
  await database`
    insert into external_knowledge_base_grants (id, tenant_id, knowledge_base_id, department_id, include_descendants, granted_by, granted_via)
    values (${`grant-${id}`}, ${tenantId}, ${id}, ${department}, ${includeDescendants}, ${ADMIN}, 'admin')
  `
}

async function publishedAgent(executionRoleIds: string[]) {
  const created = await agents.createAgent({
    id: `agent-knowledge-${randomUUID().slice(0, 8)}`,
    name: '制度问答', description: '依据企业知识库回答员工的制度问题。', owner: '平台治理', department: '平台治理',
    welcomeMessage: '', examplePrompts: ['安全库存怎么算？'], systemPrompt: '你是制度问答助手，只依据当前员工已授权的企业知识回答制度问题。',
    maxOutputBytes: 65536, maxToolCalls: 20, timeoutSeconds: 300, skills: [],
    changeSummary: '知识库测试', actor: ADMIN,
    executionRoleIds, executionDataScopes: ['workspace:authorized'],
  })
  await database`update agent_versions set status = 'published' where tenant_id = ${tenantId} and id = ${created.version.id}`
  await database`
    update agents set status = 'published', active_version_id = ${created.version.id}, draft_version_id = null
     where tenant_id = ${tenantId} and id = ${created.agent.id}
  `
  await grantRoleVisibility(database, 'agent', created.agent.id, ['role-employee'])
  // 能力授权（RO-S3）：Agent 须已批准“检索企业知识库”。创建人能检索时开启即批准；不传角色时撤销，模拟未批准。
  if (executionRoleIds.length) await approveAgentCapabilities(database, created.agent.id)
  else await database`delete from agent_capability_approvals where tenant_id = ${tenantId} and agent_id = ${created.agent.id}`
  return created.version.id
}

async function session(selected: string[], versionId = agentVersionId) {
  const created = await orchestration.createSession({ userId: EMPLOYEE, title: '制度问答', agentVersionId: versionId })
  for (const id of selected) {
    await database`
      insert into session_knowledge_bases (tenant_id, session_id, knowledge_base_id, added_by)
      values (${tenantId}, ${created.id}, ${id}, ${EMPLOYEE})
    `
  }
  return created.id
}

async function ask(sessionId: string, prompt: string) {
  const run = (await orchestration.startRun({ userId: EMPLOYEE, sessionId, prompt, idempotencyKey: randomUUID() }))!
  const task = await waitForTask(run.id)
  const [attempt] = await database<{ id: string; manifest: RuntimeManifest }[]>`
    select id, manifest from run_attempts where tenant_id = ${tenantId} and run_id = ${run.id}
  `
  return { runId: run.id, attemptId: attempt!.id, manifest: attempt!.manifest, task, answer: task.messages.at(-1)?.content ?? '' }
}

const searches = () => double.requests.filter(request => request.path === '/api/v1/knowledge-search')

test('知识库权限码已删除（迁移 0160），原有知识表已删除', async () => {
  const [role] = await database<{ permissions: string[] }[]>`select permissions from roles where tenant_id = ${tenantId} and id = 'role-employee'`
  assert.deepEqual(role?.permissions, ['workbench:use'])
  const [tables] = await database<{ count: number }[]>`
    select count(*)::int as count from information_schema.tables
     where table_name in ('knowledge_documents', 'knowledge_sources', 'knowledge_chunks', 'run_knowledge_sources')
  `
  assert.equal(tables?.count, 0)
})

test('会话没有添加知识库时不调用 WeKnora，Manifest 标为 not_selected（WK4、WK18）', async () => {
  const result = await ask(await session([]), '安全库存怎么算？')
  assert.equal(result.manifest.knowledge_status, 'not_selected')
  assert.deepEqual(result.manifest.knowledge_context, [])
  assert.equal(searches().length, 0)
  assert.doesNotMatch(result.answer, /本次检索到的资料|不可用|没有找到相关内容/)
})

test('只检索所选且可见的知识库，按部门授权与“包含下级”计算可见范围（5.3、5.7）', async () => {
  const sessionId = await session(['kb-supply', 'kb-supply-only', 'kb-finance'])
  const result = await ask(sessionId, '安全库存怎么算？')

  const [request] = searches()
  assert.deepEqual((request?.body as { knowledge_base_ids: string[] }).knowledge_base_ids, ['kb-ext-supply'])
  assert.equal(result.manifest.knowledge_status, 'ok')
  assert.deepEqual(result.manifest.knowledge_skipped_bases, ['供应链部内部库', '财务制度库'])
  // 低于最低相关度的分段不注入，每篇文档只留最相关的分段。
  assert.deepEqual(result.manifest.knowledge_context.map(document => document.documentId), ['weknora:doc-safety'])
  const [document] = result.manifest.knowledge_context
  assert.equal(document?.excerpt, '可用库存低于安全库存时应进入预警。')
  assert.equal(document?.version, '20260801.0930')
  assert.equal(document?.source, 'knowledge:供应链制度库')

  assert.match(result.answer, /本次检索到的资料\n- 【1】库存安全水位规范（更新于 2026-08-01）/)
  assert.match(result.answer, /知识库“财务制度库”你已无权查看，本次未使用/)
  assert.deepEqual(result.task.result.sources.map(source => ({
    title: source.title, knowledgeBaseName: source.knowledgeBaseName, fileName: source.fileName, updatedAt: source.updatedAt,
  })), [{ title: '库存安全水位规范', knowledgeBaseName: '供应链制度库', fileName: '库存安全水位规范.pdf', updatedAt: '2026-08-01' }])
})

test('先只用本次提问检索，没有结果时再带上同一会话的上一条提问（功能规则第 11 节）', async () => {
  // 替身中的分段只在查询词含“库存”时返回：追问本身查不到，带上一条提问才能命中。
  double.chunks = double.chunks.map(chunk => ({ ...chunk, matchQuery: '库存' }))
  const sessionId = await session(['kb-supply'])
  const first = await ask(sessionId, '库存相关的制度有哪些？')
  assert.deepEqual(searches().map(request => (request.body as { query: string }).query), ['库存相关的制度有哪些？'])
  assert.equal(first.manifest.knowledge_context.length, 1)

  const followUp = await ask(sessionId, '那第二条呢？')
  assert.deepEqual(searches().slice(1).map(request => (request.body as { query: string }).query),
    ['那第二条呢？', '库存相关的制度有哪些？\n那第二条呢？'])
  assert.equal(followUp.manifest.knowledge_status, 'ok')
  assert.deepEqual(followUp.manifest.knowledge_context.map(document => document.documentId), ['weknora:doc-safety'])

  // 换了话题且本次提问就有结果：只检索一次，不被上一条提问带偏。
  double.chunks = double.chunks.map(chunk => ({ ...chunk, matchQuery: undefined }))
  const before = searches().length
  await ask(sessionId, '安全库存按几天算？')
  assert.equal(searches().length - before, 1)
})

test('补充检索失败时保留第一次“没有找到”的结果，不算不可用（功能规则第 11 节）', async t => {
  // This case proves failure after retry, independently of random backoff near its 500ms test budget.
  t.mock.method(Math, 'random', () => 0)
  double.chunks = double.chunks.map(chunk => ({ ...chunk, matchQuery: '库存' }))
  const sessionId = await session(['kb-supply'])
  await ask(sessionId, '库存相关的制度有哪些？')
  double.failSearchNumbers = [double.searchCount + 2, double.searchCount + 3]
  const followUp = await ask(sessionId, '那第二条呢？')
  assert.equal(searches().length, 4)
  assert.equal(followUp.manifest.knowledge_status, 'ok')
  assert.deepEqual(followUp.manifest.knowledge_context, [])
  const observed = observations.get(followUp.attemptId)
  assert.equal(observed?.outcome, 'ok')
  assert.equal(observed?.reason, 'no_results')
  assert.equal(observed?.rawHits, 0)
  assert.deepEqual(observed?.searchedBaseIds, ['kb-supply'])
  assert.match(followUp.answer, /已查询所添加的知识库，没有找到相关内容/)
})

test('检索成功但没有相关内容时，回答末尾注明没有找到（功能规则第 11 节）', async () => {
  double.chunks = [{ id: 'weak', knowledgeId: 'doc-transfer', content: '跨仓调拨须提前一天申请。', score: 0.12 }]
  const result = await ask(await session(['kb-supply']), '年假有几天？')
  assert.equal(result.manifest.knowledge_status, 'ok')
  assert.deepEqual(result.manifest.knowledge_context, [])
  assert.match(result.answer, /已查询所添加的知识库，没有找到相关内容，本次回答未引用企业知识。/)
  assert.doesNotMatch(result.answer, /本次检索到的资料/)
})

test('记录检索响应中的重排序结果，供管理端健康状态显示（功能规则第 11 节）', async () => {
  double.rerankOutcome = 'model_unavailable'
  const result = await ask(await session(['kb-supply']), '安全库存？')
  assert.equal(result.manifest.knowledge_status, 'unavailable')
  assert.deepEqual(result.manifest.knowledge_context, [])
  assert.match(result.answer, /企业知识库暂不可用/)
  assert.equal(double.requests.filter(request => request.path.startsWith('/api/v1/knowledge/batch')).length, 0)
  const [connection] = await database<{ outcome: string | null; at: Date | null }[]>`
    select last_rerank_outcome as outcome, last_rerank_at as at from external_knowledge_connections where tenant_id = ${tenantId}
  `
  assert.equal(connection?.outcome, 'model_unavailable')
  assert.ok(connection?.at)
})

test('所选知识库全部不可见时跳过检索，状态为 skipped（5.7）', async () => {
  const result = await ask(await session(['kb-finance']), '报销期限？')
  assert.equal(result.manifest.knowledge_status, 'skipped')
  assert.equal(searches().length, 0)
  assert.match(result.answer, /财务制度库/)

  await database`update external_knowledge_bases set status = 'deleted' where tenant_id = ${tenantId} and id = 'kb-supply'`
  try {
    const deleted = await ask(await session(['kb-supply']), '安全库存？')
    assert.equal(deleted.manifest.knowledge_status, 'skipped')
    assert.equal(searches().length, 0)
  } finally {
    await database`update external_knowledge_bases set status = 'active' where tenant_id = ${tenantId} and id = 'kb-supply'`
  }
})

test('调岗后下一次执行的可见范围随之变化；没有部门时看不到任何知识库（5.5、WK7）', async () => {
  await database`update org_department_members set department_id = 'dept-finance' where tenant_id = ${tenantId} and user_id = ${EMPLOYEE}`
  try {
    const moved = await ask(await session(['kb-supply', 'kb-finance']), '报销期限？')
    assert.deepEqual((searches().at(-1)?.body as { knowledge_base_ids: string[] }).knowledge_base_ids, ['kb-ext-finance'])
    assert.deepEqual(moved.manifest.knowledge_skipped_bases, ['供应链制度库'])
    await database`delete from org_department_members where tenant_id = ${tenantId} and user_id = ${EMPLOYEE}`
    const none = await ask(await session(['kb-supply']), '安全库存？')
    assert.equal(none.manifest.knowledge_status, 'skipped')
  } finally {
    await database`
      insert into org_department_members (tenant_id, department_id, user_id, is_primary)
      values (${tenantId}, 'dept-plan', ${EMPLOYEE}, true)
      on conflict (tenant_id, department_id, user_id) do nothing
    `
    await database`delete from org_department_members where tenant_id = ${tenantId} and user_id = ${EMPLOYEE} and department_id <> 'dept-plan'`
  }
})

test('WeKnora 返回范围之外的分段时丢弃（4.4 第 4 步）', async () => {
  double.ignoreKnowledgeBaseScope = true
  const result = await ask(await session(['kb-supply']), '报销和库存？')
  assert.deepEqual(result.manifest.knowledge_context.map(document => document.documentId), ['weknora:doc-safety'])
})

test('超长分段按码点截断后不超过 4000 字（4.5）', async () => {
  double.chunks = [{ id: 'long', knowledgeId: 'doc-safety', content: `${'库'.repeat(3997)}😀😀`, score: 0.9 }]
  const result = await ask(await session(['kb-supply']), '库存？')
  const excerpt = result.manifest.knowledge_context[0]?.excerpt ?? ''
  assert.ok(excerpt.length <= 4000)
  // 第一个表情放得下，第二个会超出：整体截掉，不留下半个代理对。
  assert.equal(excerpt, `${'库'.repeat(3997)}😀…`)
})

test('最低相关度：恰好等于门槛的保留，低于门槛的丢弃（4.4 第 1 步）', async () => {
  double.documents.push(
    { id: 'doc-edge', knowledgeBaseId: 'kb-ext-supply', title: '门槛文档', fileName: 'edge.pdf', updatedAt: '2026-05-01T00:00:00Z' },
    { id: 'doc-below', knowledgeBaseId: 'kb-ext-supply', title: '低分文档', fileName: 'below.pdf', updatedAt: '2026-04-01T00:00:00Z' },
  )
  double.chunks = [
    { id: 'edge', knowledgeId: 'doc-edge', content: '门槛上的分段。', score: minimumRelevanceScore },
    { id: 'below', knowledgeId: 'doc-below', content: '门槛下的分段。', score: minimumRelevanceScore - 0.01 },
  ]
  const result = await ask(await session(['kb-supply']), '门槛？')
  assert.deepEqual(result.manifest.knowledge_context.map(document => document.documentId), ['weknora:doc-edge'])
})

test('单篇文档元数据缺失只丢弃该篇，由后面的候选补上（4.4）', async () => {
  double.documents.push(
    { id: 'doc-ghost', knowledgeBaseId: 'kb-ext-supply', title: '已删除的文档', fileName: 'ghost.pdf', updatedAt: '2026-08-01T00:00:00Z' },
    { id: 'doc-a', knowledgeBaseId: 'kb-ext-supply', title: '盘点规范', fileName: 'a.pdf', updatedAt: '2026-05-01T00:00:00Z' },
    { id: 'doc-b', knowledgeBaseId: 'kb-ext-supply', title: '收货规范', fileName: 'b.pdf', updatedAt: '2026-04-01T00:00:00Z' },
  )
  double.chunks.push(
    { id: 'g1', knowledgeId: 'doc-ghost', content: '这篇文档已被删除。', score: 0.99 },
    { id: 'a1', knowledgeId: 'doc-a', content: '每月盘点一次。', score: 0.7 },
    { id: 'b1', knowledgeId: 'doc-b', content: '收货当日入账。', score: 0.6 },
  )
  double.hiddenMetadataIds = ['doc-ghost']
  const result = await ask(await session(['kb-supply']), '仓库制度？')
  assert.equal(result.manifest.knowledge_status, 'ok')
  assert.deepEqual(result.manifest.knowledge_context.map(document => document.documentId),
    ['weknora:doc-safety', 'weknora:doc-a', 'weknora:doc-b'])
})

test('停用的连接在会话添加了知识库时按不可用提示（功能规则第 11 节）', async () => {
  const sessionId = await session(['kb-supply'])
  const [before] = await database<{ reason: string | null; at: Date | null }[]>`
    select last_failure_reason as reason, last_failure_at as at from external_knowledge_connections where tenant_id = ${tenantId}
  `
  await database`update external_knowledge_connections set status = 'disabled' where tenant_id = ${tenantId}`
  try {
    const disabled = await ask(sessionId, '安全库存？')
    assert.equal(disabled.manifest.knowledge_status, 'unavailable')
    assert.match(disabled.answer, /企业知识库暂不可用，本次回答未引用企业知识/)
    // 管理员主动停用不是 WeKnora 故障：不写失败审计（不计入健康状态的不可用次数），也不写连接的失败记录。
    const audits = await database`
      select 1 from audit_events
       where tenant_id = ${tenantId} and action = 'knowledge.retrieve.unavailable' and object_id = ${disabled.runId}
    `
    assert.equal(audits.length, 0)
    const [after] = await database<{ reason: string | null; at: Date | null }[]>`
      select last_failure_reason as reason, last_failure_at as at from external_knowledge_connections where tenant_id = ${tenantId}
    `
    assert.deepEqual(after, before)
    // 会话没有添加知识库时，停用的连接仍不进入 Manifest，也不提示添加。
    const plain = await ask(await session([]), '安全库存？')
    assert.equal(plain.manifest.knowledge_status, undefined)
  } finally {
    await database`update external_knowledge_connections set status = 'active' where tenant_id = ${tenantId}`
  }
  assert.equal(searches().length, 0)
  await assert.rejects(
    database`update external_knowledge_bases set name = '  ' where tenant_id = ${tenantId} and id = 'kb-supply'`,
    /check constraint/,
  )
})

test('WeKnora 不可用时执行继续，回答注明不可用并记录原因（WK2、第 7 节）', async () => {
  double.failWith = 503
  const result = await ask(await session(['kb-supply']), '安全库存？')
  assert.equal(result.manifest.knowledge_status, 'unavailable')
  assert.deepEqual(result.manifest.knowledge_context, [])
  assert.match(result.answer, /企业知识库暂不可用，本次回答未引用企业知识/)
  const [connection] = await database<{ reason: string | null }[]>`
    select last_failure_reason as reason from external_knowledge_connections where tenant_id = ${tenantId}
  `
  assert.equal(connection?.reason, 'server')
  const [audit] = await database<{ result: string }[]>`
    select result from audit_events
     where tenant_id = ${tenantId} and action = 'knowledge.retrieve.unavailable' and object_id = ${result.runId}
  `
  assert.equal(audit?.result, 'failed')

  double.failWith = null
  double.failBatchWith = 500
  const metadata = await ask(await session(['kb-supply']), '安全库存？')
  assert.equal(metadata.manifest.knowledge_status, 'unavailable')
})

test('R07 transient 503 retries once and commits one context and citation', async t => {
  t.mock.method(Math, 'random', () => 0)
  double.failSearchNumber = double.searchCount + 1
  const result = await ask(await session(['kb-supply']), '安全库存制度？')
  assert.equal(result.manifest.knowledge_status, 'ok')
  assert.equal(result.manifest.knowledge_context?.length, 1)
  assert.equal(searches().length, 2)
  const citations = await database`select external_document_id from run_knowledge_citations where tenant_id = ${tenantId} and attempt_id = ${result.attemptId}`
  assert.equal(citations.length, 1)
})

test('R07 persistent metadata outage opens the circuit despite successful searches and never injects partial context', async t => {
  t.mock.method(Math, 'random', () => 0)
  // Test-only connection revision isolates this fault sequence from preceding cases.
  await database`update external_knowledge_connections set configuration_revision = configuration_revision + 1, updated_at = now() where tenant_id = ${tenantId}`
  const sessionId = await session(['kb-supply'])
  double.failBatchWith = 503
  try {
    for (let i = 0; i < 3; i++) {
      const result = await ask(sessionId, '安全库存？')
      assert.equal(result.manifest.knowledge_status, 'unavailable')
      assert.deepEqual(result.manifest.knowledge_context, [])
    }
    const calls = double.requests.length
    const blocked = await ask(sessionId, '安全库存？')
    assert.equal(blocked.manifest.knowledge_status, 'unavailable')
    assert.equal(double.requests.length, calls)
    const health = (await knowledgeAdmin.overview()).health.resilience
    assert.equal(health?.state, 'open')
    assert.equal(health?.consecutiveFailures, 3)
    const citations = await database`select 1 from run_knowledge_citations c join runs r on r.tenant_id = c.tenant_id and r.id = c.run_id where r.session_id = ${sessionId}`
    assert.equal(citations.length, 0)
  } finally {
    double.failBatchWith = null
    await database`update external_knowledge_connections set configuration_revision = configuration_revision + 1, updated_at = now() where tenant_id = ${tenantId}`
  }
  assert.equal((await ask(sessionId, '安全库存？')).manifest.knowledge_context?.length, 1)
})

test('R07 manual new turn preserves outage answer and has exactly one context/citation after recovery', async () => {
  const sessionId = await session(['kb-supply'])
  double.failWith = 503
  const failed = await ask(sessionId, '安全库存？')
  assert.equal(failed.task.knowledgeUnavailable, true)
  assert.deepEqual(failed.manifest.knowledge_context, [])
  const oldAttempt = failed.attemptId
  double.failWith = null
  const recovered = await ask(sessionId, '请仅重新检索企业知识库并回答：安全库存？不要重复执行其他业务操作。')
  assert.notEqual(recovered.runId, failed.runId)
  assert.equal(recovered.task.knowledgeUnavailable, false)
  assert.equal(recovered.manifest.knowledge_context?.length, 1)
  const citations = await database`select attempt_id, external_document_id from run_knowledge_citations where tenant_id = ${tenantId} and attempt_id in (${oldAttempt}, ${recovered.attemptId})`
  assert.equal(citations.length, 1)
  assert.equal(citations[0]?.attempt_id, recovered.attemptId)
  const preserved = await conversations.getTask(failed.runId, EMPLOYEE)
  assert.ok(preserved?.messages.some(message => message.content.includes('企业知识库暂不可用')))
  await assert.rejects(orchestration.retry(failed.runId, EMPLOYEE), /只有失败或已取消/)
})

test('Agent 未批准“检索企业知识库”时不检索，会话添加了知识库时提示 AI 同事未开通（WK14，功能规则第 11 节）', async () => {
  const versionId = await publishedAgent([])
  const result = await ask(await session(['kb-supply'], versionId), '安全库存？')
  assert.equal(result.manifest.knowledge_status, 'skipped')
  assert.equal(result.manifest.knowledge_skipped_reason, 'agent_not_permitted')
  assert.equal(result.manifest.knowledge_skipped_bases, undefined)
  assert.match(result.answer, /当前 AI 同事未开通企业知识，本次未使用所添加的知识库。/)
  assert.doesNotMatch(result.answer, /你已无权查看/)
  const plain = await ask(await session([], versionId), '安全库存？')
  assert.equal(plain.manifest.knowledge_status, undefined)
  assert.equal(searches().length, 0)
})

test('原连接已更换的知识库在页脚单独提示，不说成无权查看（功能规则第 11 节，评审 #116）', async () => {
  const sessionId = await session(['kb-supply', 'kb-finance'])
  await database`update external_knowledge_bases set status = 'unavailable' where tenant_id = ${tenantId} and id = 'kb-supply'`
  try {
    const result = await ask(sessionId, '安全库存？')
    assert.equal(result.manifest.knowledge_status, 'skipped')
    assert.deepEqual(result.manifest.knowledge_moved_bases, ['供应链制度库'])
    assert.deepEqual(result.manifest.knowledge_skipped_bases, ['财务制度库'])
    assert.match(result.answer, /知识库“供应链制度库”的连接已更换，暂不可用，本次未使用/)
    assert.doesNotMatch(result.answer, /“供应链制度库”你已无权查看/)
  } finally {
    await database`update external_knowledge_bases set status = 'active' where tenant_id = ${tenantId} and id = 'kb-supply'`
  }
  assert.equal(searches().length, 0)
})

test('维护人总能检索自己维护的知识库，不需要部门授权（RO-S5b）', async () => {
  const sessionId = await session(['kb-finance'])
  await database`
    insert into external_knowledge_base_maintainers (tenant_id, knowledge_base_id, user_id) values (${tenantId}, 'kb-finance', ${EMPLOYEE})
  `
  try {
    const result = await ask(sessionId, '报销标准是什么？')
    assert.ok(!(result.manifest.knowledge_skipped_bases ?? []).includes('财务制度库'))
    assert.doesNotMatch(result.answer, /你已无权查看/)
    const request = searches().at(-1)
    assert.deepEqual((request?.body as { knowledge_base_ids: string[] }).knowledge_base_ids, ['kb-ext-finance'])
  } finally {
    await database`delete from external_knowledge_base_maintainers where tenant_id = ${tenantId} and knowledge_base_id = 'kb-finance'`
  }
})

// 功能规则第 11 节（KO9）：装配条件、实时复核、引用续编与审计。
const toolInput = (result: { runId: string; attemptId: string; manifest: RuntimeManifest }, query: string, callNumber = 1, knowledgeBaseNames?: string[]) => ({
  runId: result.runId, attemptId: result.attemptId, sessionId: result.manifest.session_id!, userId: EMPLOYEE,
  agentVersionId: result.manifest.agent_version_id!, traceId: `trace-${result.runId}`, query, callNumber,
  ...(knowledgeBaseNames ? { knowledgeBaseNames } : {}),
})
const toolError = (code: string) => (error: { code?: string }) => error.code === code

test('知识检索工具只在个人对话且执行前检索为 ok 时装配（KO9，KS2）', async () => {
  const ok = await ask(await session(['kb-supply']), '安全库存怎么算？')
  assert.ok(ok.manifest.tools.some(tool => tool.id === 'knowledge_search'))
  const notSelected = await ask(await session([]), '安全库存怎么算？')
  assert.ok(!notSelected.manifest.tools.some(tool => tool.id === 'knowledge_search'))
  const skipped = await ask(await session(['kb-finance']), '报销期限？')
  assert.equal(skipped.manifest.knowledge_status, 'skipped')
  assert.ok(!skipped.manifest.tools.some(tool => tool.id === 'knowledge_search'))
})

test('知识检索工具续编引用序号，同一分段沿用原序号，页脚列出全部资料（KO9，KS5）', async () => {
  const result = await ask(await session(['kb-supply']), '安全库存怎么算？')
  assert.deepEqual(result.manifest.knowledge_context.map(document => document.documentId), ['weknora:doc-safety'])
  double.documents.push({ id: 'doc-count', knowledgeBaseId: 'kb-ext-supply', title: '盘点规范', fileName: '盘点规范.pdf', updatedAt: '2026-05-01T00:00:00Z' })
  double.chunks.push({ id: 'c5', knowledgeId: 'doc-count', content: '每月最后一个工作日盘点。', score: 0.8 })
  const output = await provider.searchForTool(toolInput(result, '库存盘点与安全库存的规定'))
  assert.deepEqual(output.documents.map(document => [document.ordinal, document.title]), [[1, '库存安全水位规范'], [2, '盘点规范']])
  assert.equal(output.documents[1]?.updatedDate, '2026-05-01')
  assert.equal(output.remainingCalls, 5)
  const rows = await database<{ ordinal: number; source: string }[]>`
    select ordinal, source from run_knowledge_citations where tenant_id = ${tenantId} and attempt_id = ${result.attemptId} order by ordinal
  `
  assert.deepEqual(rows.map(row => [row.ordinal, row.source]), [[1, 'pre_retrieval'], [2, 'tool']])
  // 再查一次同样的内容：不新增引用行。
  await provider.searchForTool(toolInput(result, '库存盘点与安全库存的规定', 2))
  const [count] = await database<{ count: number }[]>`
    select count(*)::int as count from run_knowledge_citations where tenant_id = ${tenantId} and attempt_id = ${result.attemptId}
  `
  assert.equal(count?.count, 2)
  const footer = await provider.addCitationFooter(result.attemptId, '回答')
  assert.match(footer, /本次检索到的资料\n- 【1】库存安全水位规范（更新于 2026-08-01）\n- 【2】盘点规范（更新于 2026-05-01）/)
  // 审计只有长度与命中，不含检索词与摘录。
  const audits = await database<{ text: string; result: string }[]>`
    select safe_context::text as text, result from audit_events
     where tenant_id = ${tenantId} and action = 'knowledge.search.tool' and object_id = ${result.runId}
  `
  assert.equal(audits.length, 2)
  assert.ok(audits.every(audit => audit.result === 'success' && !audit.text.includes('库存盘点') && !audit.text.includes('每月最后')))
})

test('执行前检索没有结果、工具检索到时，页脚列出资料而不提示没有找到（KO9）', async () => {
  double.chunks = double.chunks.map(chunk => ({ ...chunk, matchQuery: '水位' }))
  const result = await ask(await session(['kb-supply']), '那个规定是什么？')
  assert.equal(result.manifest.knowledge_status, 'ok')
  assert.deepEqual(result.manifest.knowledge_context, [])
  assert.ok(result.manifest.tools.some(tool => tool.id === 'knowledge_search'))
  const output = await provider.searchForTool(toolInput(result, '库存安全水位规定'))
  assert.deepEqual(output.documents.map(document => document.ordinal), [1])
  const footer = await provider.addCitationFooter(result.attemptId, '回答')
  assert.match(footer, /【1】库存安全水位规范/)
  assert.doesNotMatch(footer, /没有找到相关内容/)
})

test('知识检索工具的次数上限、范围收窄与实时复核（KO9，KS3）', async () => {
  const result = await ask(await session(['kb-supply', 'kb-finance']), '安全库存怎么算？')
  await assert.rejects(provider.searchForTool(toolInput(result, '安全库存', 7)), toolError('TOOL_PRECONDITION_FAILED'))
  await assert.rejects(provider.searchForTool(toolInput(result, '安全库存', 1, ['不存在的库'])), toolError('TOOL_PRECONDITION_FAILED'))
  // 只能在所选范围内收窄：财务制度库所选但不可见，按名称收窄到它时范围为空。
  await assert.rejects(provider.searchForTool(toolInput(result, '报销', 1, ['财务制度库'])), toolError('TOOL_PRECONDITION_FAILED'))
  const narrowed = await provider.searchForTool(toolInput(result, '安全库存', 1, ['供应链制度库']))
  assert.deepEqual(narrowed.skippedBases, [])
  const all = await provider.searchForTool(toolInput(result, '安全库存', 2))
  assert.deepEqual(all.skippedBases, ['财务制度库'])
  assert.deepEqual((searches().at(-1)?.body as { knowledge_base_ids: string[] }).knowledge_base_ids, ['kb-ext-supply'])
  // 执行中途收回部门：下一次调用即不再检索。
  await database`delete from org_department_members where tenant_id = ${tenantId} and user_id = ${EMPLOYEE}`
  try {
    await assert.rejects(provider.searchForTool(toolInput(result, '安全库存', 3)), toolError('TOOL_PRECONDITION_FAILED'))
  } finally {
    await database`
      insert into org_department_members (tenant_id, department_id, user_id, is_primary)
      values (${tenantId}, 'dept-plan', ${EMPLOYEE}, true) on conflict (tenant_id, department_id, user_id) do nothing
    `
  }
})

test('知识检索工具调用时 WeKnora 不可用：工具报错、记连接失败，不计入健康状态的不可用次数（KO9，KS7）', async () => {
  const result = await ask(await session(['kb-supply']), '安全库存怎么算？')
  const before = (await knowledgeAdmin.overview()).health
  double.failWith = 503
  await assert.rejects(provider.searchForTool(toolInput(result, '安全库存')), toolError('TOOL_UNAVAILABLE'))
  double.failWith = null
  const after = (await knowledgeAdmin.overview()).health
  assert.equal(after.retrievals24h, before.retrievals24h)
  assert.equal(after.unavailable24h, before.unavailable24h)
  assert.ok((after.resilience?.requests ?? 0) > (before.resilience?.requests ?? 0))
  const [connection] = await database<{ reason: string | null }[]>`
    select last_failure_reason as reason from external_knowledge_connections where tenant_id = ${tenantId}
  `
  assert.equal(connection?.reason, 'server')
  const actions = await database<{ action: string; result: string }[]>`
    select action, result from audit_events where tenant_id = ${tenantId} and object_id = ${result.runId}
       and action in ('knowledge.search.tool', 'knowledge.retrieve.unavailable')
  `
  assert.deepEqual(actions.map(row => [row.action, row.result]), [['knowledge.search.tool', 'failed']])
})

test('同一文档的另一个分段续编序号，页脚合并为一行（评审 PR 118）', async () => {
  double.chunks = [
    { id: 'c1', knowledgeId: 'doc-safety', content: '可用库存低于安全库存时应进入预警。', score: 0.91, matchQuery: '预警' },
    { id: 'c2', knowledgeId: 'doc-safety', content: '安全库存按七天用量计算。', score: 0.85, matchQuery: '七天' },
  ]
  const result = await ask(await session(['kb-supply']), '低于多少要预警？')
  assert.equal(result.manifest.knowledge_context[0]?.excerpt, '可用库存低于安全库存时应进入预警。')
  const output = await provider.searchForTool(toolInput(result, '安全库存按七天还是几天计算'))
  assert.deepEqual(output.documents.map(document => document.ordinal), [2])
  const footer = await provider.addCitationFooter(result.attemptId, '回答')
  assert.match(footer, /本次检索到的资料\n- 【1】【2】库存安全水位规范（更新于 2026-08-01）$/)
})

test('知识检索工具：中途撤销 Agent 的知识库检索批准后拒绝；原连接已更换与无权查看分开返回（评审 PR 118）', async () => {
  const versionId = await publishedAgent(['role-employee'])
  const result = await ask(await session(['kb-supply', 'kb-finance', 'kb-supply-only'], versionId), '安全库存怎么算？')
  await database`update external_knowledge_bases set status = 'unavailable' where tenant_id = ${tenantId} and id = 'kb-supply-only'`
  try {
    const output = await provider.searchForTool({ ...toolInput(result, '安全库存'), agentVersionId: versionId })
    assert.deepEqual(output.skippedBases, ['财务制度库'])
    assert.deepEqual(output.movedBases, ['供应链部内部库'])
  } finally {
    await database`update external_knowledge_bases set status = 'active' where tenant_id = ${tenantId} and id = 'kb-supply-only'`
  }
  const [{ agentId }] = await database<{ agentId: string }[]>`select agent_id as "agentId" from agent_versions where tenant_id = ${tenantId} and id = ${versionId}`
  await revokeAgentCapability(database, agentId!, 'knowledge')
  await assert.rejects(provider.searchForTool({ ...toolInput(result, '安全库存'), agentVersionId: versionId }), toolError('TOOL_PRECONDITION_FAILED'))
})

test('知识检索工具被取消后不写入引用与审计（评审 PR 118）', async () => {
  const result = await ask(await session(['kb-supply']), '安全库存怎么算？')
  double.documents.push({ id: 'doc-count', knowledgeBaseId: 'kb-ext-supply', title: '盘点规范', fileName: '盘点规范.pdf', updatedAt: '2026-05-01T00:00:00Z' })
  double.chunks.push({ id: 'c5', knowledgeId: 'doc-count', content: '每月最后一个工作日盘点。', score: 0.8 })
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(provider.searchForTool({ ...toolInput(result, '盘点'), signal: controller.signal }))
  const [rows] = await database<{ count: number }[]>`
    select count(*)::int as count from run_knowledge_citations where tenant_id = ${tenantId} and attempt_id = ${result.attemptId} and source = 'tool'
  `
  assert.equal(rows?.count, 0)
})

// ---------------------------------------------------------------------------
// 群知识库（GC-S4，群聊协作方案 8.7）
// ---------------------------------------------------------------------------

/** 员工都在计划组（能看供应链制度库）的群；`outsider` 在财务部，不在群里。 */
async function group(label: string) {
  const colleague = `user-kb-${label}-${randomUUID().slice(0, 6)}`
  const outsider = `${colleague}-finance`
  await employee(colleague, 'dept-plan')
  await employee(outsider, 'dept-finance')
  const [agent] = await database<{ agentId: string }[]>`
    select agent_id as "agentId" from agent_versions where tenant_id = ${tenantId} and id = ${agentVersionId}`
  const id = await agentMembers.createTeamWorkspace({ name: label, description: '' }, [agent!.agentId], EMPLOYEE, [], [colleague])
  const [member] = await database<{ id: string; name: string }[]>`
    select wam.id, a.name from workspace_agent_members wam join agents a on a.tenant_id = wam.tenant_id and a.id = wam.agent_id
     where wam.tenant_id = ${tenantId} and wam.workspace_id = ${id} and wam.agent_id = ${agent!.agentId}`
  const discussion = (await orchestration.createSession({ userId: EMPLOYEE, title: '讨论', workspaceId: id })).id
  return { id, colleague, outsider, member: member!, discussion }
}

async function employee(id: string, department: string) {
  await database`
    insert into users (id, tenant_id, external_subject, display_name, status, identity_provider, business_user)
    values (${id}, ${tenantId}, ${`directory:${id}`}, ${id}, 'active', 'local', true)`
  await database`insert into org_department_members (tenant_id, department_id, user_id, is_primary) values (${tenantId}, ${department}, ${id}, true)`
}

async function join(workspaceId: string, userId: string) {
  await database`
    insert into workspace_members (tenant_id, workspace_id, user_id, member_role, added_by)
    values (${tenantId}, ${workspaceId}, ${userId}, 'member', ${EMPLOYEE})`
}

async function askInGroup(ws: Awaited<ReturnType<typeof group>>, question: string, userId = EMPLOYEE) {
  const run = (await orchestration.startRun({
    userId, sessionId: ws.discussion, prompt: `@${ws.member.name} ${question}`, idempotencyKey: randomUUID(), workspaceAgentMemberId: ws.member.id,
  }))!
  await waitForTask(run.id)
  const [attempt] = await database<{ id: string; manifest: RuntimeManifest }[]>`
    select id, manifest from run_attempts where tenant_id = ${tenantId} and run_id = ${run.id}`
  return { runId: run.id, attemptId: attempt!.id, manifest: attempt!.manifest }
}

const searchedBases = () => searches().map(request => (request.body as { knowledge_base_ids: string[] }).knowledge_base_ids)

test('群知识库：只能添加全体成员都能看的，看不到的按不存在处理（GC-S4，GC18）', async () => {
  const ws = await group('add')
  assert.deepEqual(await workspaceKnowledge.list(EMPLOYEE, ws.id), { items: [], hiddenCount: 0 })
  assert.deepEqual((await workspaceKnowledge.candidates(EMPLOYEE, ws.id)).map(base => [base.id, base.available]), [['kb-supply', true]])
  await assert.rejects(workspaceKnowledge.add(EMPLOYEE, ws.id, 'kb-finance'), /知识库不存在或你没有查看权限/)
  await assert.rejects(workspaceKnowledge.add(EMPLOYEE, ws.id, 'kb-none'), /知识库不存在或你没有查看权限/)

  await join(ws.id, ws.outsider)
  assert.deepEqual((await workspaceKnowledge.candidates(EMPLOYEE, ws.id)).map(base => [base.id, base.available]), [['kb-supply', false]])
  await assert.rejects(workspaceKnowledge.add(EMPLOYEE, ws.id, 'kb-supply'), /部分成员无权访问/)
  // 停用的员工仍在成员表里，不算。
  await database`update users set status = 'disabled' where tenant_id = ${tenantId} and id = ${ws.outsider}`
  const added = { items: [{ id: 'kb-supply', name: '供应链制度库', paused: false }], hiddenCount: 0 }
  assert.deepEqual(await workspaceKnowledge.add(ws.colleague, ws.id, 'kb-supply'), added)
  assert.deepEqual(await workspaceKnowledge.add(EMPLOYEE, ws.id, 'kb-supply'), added, '重复添加不变')
  assert.equal((await workspaceKnowledge.candidates(EMPLOYEE, ws.id)).length, 0)
})

test('群知识库最多 20 个，已删除的不列出也不占名额（GC-S4）', async () => {
  const ws = await group('cap')
  const ids = Array.from({ length: 21 }, (_, index) => `kb-${ws.id}-${index}`)
  const seed = async (id: string, status: string) => {
    await database`
      insert into external_knowledge_bases (id, tenant_id, connection_id, external_id, name, owner_department_id, embedding_model_id, created_by, status)
      values (${id}, ${tenantId}, ${provider.connectionId}, ${id}, ${id}, 'dept-finance', 'embed-1', ${ADMIN}, ${status})`
    await database`insert into workspace_knowledge_bases (tenant_id, workspace_id, knowledge_base_id, added_by) values (${tenantId}, ${ws.id}, ${id}, ${EMPLOYEE})`
  }
  try {
    for (const [index, id] of ids.slice(0, 20).entries()) await seed(id, index < 19 ? 'active' : 'deleted')
    const added = await workspaceKnowledge.add(EMPLOYEE, ws.id, 'kb-supply')
    assert.deepEqual([added.items.map(base => base.id), added.hiddenCount], [['kb-supply'], 19])
    await workspaceKnowledge.remove(EMPLOYEE, ws.id, 'kb-supply')
    await seed(ids[20]!, 'active')
    await assert.rejects(workspaceKnowledge.add(EMPLOYEE, ws.id, 'kb-supply'), /最多添加 20 个/)
  } finally {
    await database`delete from workspace_knowledge_bases where tenant_id = ${tenantId} and knowledge_base_id = any(${ids})`
    await database`delete from external_knowledge_bases where tenant_id = ${tenantId} and id = any(${ids})`
  }
})

test('群聊 @Agent 检索群里的知识库：检索词不带 @，不沿用别人的提问，不逐条提示没有找到（GC-S4）', async () => {
  const ws = await group('search')
  const before = await askInGroup(ws, '安全库存怎么算？')
  assert.equal(before.manifest.knowledge_status, undefined, '没有添加知识库时照常执行')
  await workspaceKnowledge.add(EMPLOYEE, ws.id, 'kb-supply')

  const found = await askInGroup(ws, '安全库存怎么算？')
  assert.equal(found.manifest.knowledge_status, 'ok')
  assert.deepEqual(found.manifest.knowledge_context.map(document => document.documentId), ['weknora:doc-safety'])
  assert.ok(found.manifest.tools.some(tool => tool.id === 'knowledge_search'))
  assert.equal((searches()[0]!.body as { query: string }).query, '安全库存怎么算？')
  assert.deepEqual(searchedBases(), [['kb-ext-supply']])
  double.reset()
  await askInGroup(ws, '@群助手 安全库存怎么算？')
  assert.equal((searches()[0]!.body as { query: string }).query, '安全库存怎么算？', '群里其他 Agent 的 @ 也去掉')

  double.reset()
  double.chunks = []
  const missed = await askInGroup(ws, '那调拨呢？', ws.colleague)
  assert.deepEqual(searches().map(request => (request.body as { query: string }).query), ['那调拨呢？'], '同事没有上一条提问，不拿别人的补充')
  // 去掉 @ 的 Agent（交出的问题 @ 的是群助手）；历史里的同一个问题不算上一条。
  const history = [{ role: 'user' as const, sender: '林岚', content: '@采购助手 调拨流程是什么？' }, { role: 'user' as const, sender: '林岚', content: '@群助手 那跨仓呢？' }]
  assert.equal(knowledgeQuery('@群助手 那跨仓呢？', history, { sender: '林岚', agentNames: ['采购助手', '群助手'] }), '调拨流程是什么？\n那跨仓呢？')
  // 上一条讨论消息含密钥时只用本次提问（检索不经过模型网关的遮盖）。
  const policy = { containsSecrets: async (text: string) => text.includes('调拨流程') }
  assert.equal(await groupKnowledgeQuery(policy, '@群助手 那跨仓呢？', history, { sender: '林岚', agentNames: ['采购助手', '群助手'] }), '那跨仓呢？')
  assert.equal(await groupKnowledgeQuery(undefined, '@群助手 那跨仓呢？', history, { sender: '林岚', agentNames: ['采购助手', '群助手'] }), '调拨流程是什么？\n那跨仓呢？')
  assert.equal(await provider.addCitationFooter(missed.attemptId, '回答'), '回答')
  const personal = await ask(await session(['kb-supply']), '那调拨呢？')
  assert.match(await provider.addCitationFooter(personal.attemptId, '回答'), /没有找到/)
})

test('成员看不到时暂停检索，恢复后自动恢复；看不到的人不知道名称，也不能移除（GC-S4）', async () => {
  const ws = await group('pause')
  await workspaceKnowledge.add(EMPLOYEE, ws.id, 'kb-supply')
  const running = await askInGroup(ws, '安全库存怎么算？')
  const tool = { ...toolInput(running, '安全库存'), workspaceId: ws.id }
  assert.equal((await provider.searchForTool(tool)).documents.length, 1)

  assert.deepEqual(await workspaceKnowledge.pausedByJoining(ws.id, [ws.outsider]), ['供应链制度库'])
  assert.deepEqual(await workspaceKnowledge.pausedByJoining(ws.id, [ws.colleague]), [])
  await join(ws.id, ws.outsider)
  assert.deepEqual(await workspaceKnowledge.pausedByJoining(ws.id, [ws.outsider]), [], '已经暂停的不再提示')
  assert.deepEqual(await workspaceKnowledge.list(EMPLOYEE, ws.id), { items: [{ id: 'kb-supply', name: '供应链制度库', paused: true }], hiddenCount: 0 })
  assert.deepEqual(await workspaceKnowledge.list(ws.outsider, ws.id), { items: [], hiddenCount: 1 })
  await assert.rejects(workspaceKnowledge.remove(ws.outsider, ws.id, 'kb-supply'), /知识库不存在或你没有查看权限/)

  double.reset()
  const paused = await askInGroup(ws, '安全库存怎么算？')
  assert.equal(paused.manifest.knowledge_status, 'skipped')
  assert.equal(paused.manifest.knowledge_group_paused, true)
  assert.equal(JSON.stringify(paused.manifest).includes('供应链制度库'), false)
  assert.equal(await provider.addCitationFooter(paused.attemptId, '回答'), '回答')
  await assert.rejects(provider.searchForTool(tool), (error: { code?: string; message?: string }) =>
    error.code === 'TOOL_PRECONDITION_FAILED' && !error.message!.includes('供应链制度库'))
  assert.deepEqual(searches(), [])

  // 部分暂停：能看的照常检索，另外说明有暂停的。
  await database`
    insert into resource_visibility_grants (id, tenant_id, resource_type, resource_id, subject_type, subject_id)
    values ('visibility-kb-supply-only', ${tenantId}, 'knowledge_base', 'kb-supply-only', 'all', null)`
  try {
    await workspaceKnowledge.add(ws.outsider, ws.id, 'kb-supply-only')
    assert.deepEqual(await workspaceKnowledge.list(ws.outsider, ws.id), {
      items: [{ id: 'kb-supply-only', name: '供应链部内部库', paused: false }], hiddenCount: 1,
    })
    const partial = await askInGroup(ws, '安全库存怎么算？')
    assert.deepEqual([partial.manifest.knowledge_status, partial.manifest.knowledge_group_paused], ['ok', true])
    assert.deepEqual(searchedBases()[0], ['kb-ext-supply-only'])
    // 移除自己看得到的，不影响看不到的那个。
    assert.deepEqual(await workspaceKnowledge.remove(ws.outsider, ws.id, 'kb-supply-only'), { items: [], hiddenCount: 1 })
  } finally {
    await database`delete from resource_visibility_grants where tenant_id = ${tenantId} and id = 'visibility-kb-supply-only'`
  }

  // 授权变化：财务部也能看了，自动恢复。
  await database`
    insert into external_knowledge_base_grants (id, tenant_id, knowledge_base_id, department_id, include_descendants, granted_by, granted_via)
    values ('grant-kb-supply-finance', ${tenantId}, 'kb-supply', 'dept-finance', true, ${ADMIN}, 'admin')`
  try {
    assert.deepEqual((await workspaceKnowledge.list(ws.outsider, ws.id)).items.map(base => base.paused), [false])
    const restored = await askInGroup(ws, '安全库存怎么算？')
    assert.deepEqual([restored.manifest.knowledge_status, restored.manifest.knowledge_group_paused], ['ok', undefined])
  } finally {
    await database`delete from external_knowledge_base_grants where tenant_id = ${tenantId} and id = 'grant-kb-supply-finance'`
  }
})

test('群里执行详情的知识摘录只给现在能看那个知识库的人（GC-S4）', async () => {
  const ws = await group('evidence')
  await workspaceKnowledge.add(EMPLOYEE, ws.id, 'kb-supply')
  const result = await askInGroup(ws, '安全库存怎么算？')
  await join(ws.id, ws.outsider)
  assert.deepEqual((await conversations.getTask(result.runId, ws.colleague))!.result!.sources.map(source => source.title), ['库存安全水位规范'])
  const task = await conversations.getTask(result.runId, ws.outsider)
  assert.ok(task, '新成员照常能看执行详情')
  assert.deepEqual(task.result!.sources, [])
  // 个人对话是本人的执行，失去权限后仍能看当时的依据。
  const personal = await ask(await session(['kb-supply']), '安全库存怎么算？')
  assert.equal(personal.task.result!.sources.length, 1)
})

async function attemptsOf(runId: string) {
  return database<{ id: string; manifest: RuntimeManifest }[]>`
    select id, manifest from run_attempts where tenant_id = ${tenantId} and run_id = ${runId}
  `
}

async function runStatus(runId: string) {
  const [row] = await database<{ status: string }[]>`select status from runs where tenant_id = ${tenantId} and id = ${runId}`
  return row?.status
}

test('发消息先受理、再检索知识：检索期间 Run 还没有 Attempt，检索结果仍进入 Manifest 与引用（审核报告 2.4.4）', async () => {
  double.delayMs = 200
  const sessionId = await session(['kb-supply'])
  const idempotencyKey = randomUUID()
  const run = (await orchestration.startRun({ userId: EMPLOYEE, sessionId, prompt: '安全库存怎么算？', idempotencyKey }))!
  assert.equal(run.status, 'queued')
  assert.equal(run.currentAttemptId, null)
  assert.equal((await attemptsOf(run.id)).length, 0)
  // 原请求还在后台检索时重放同一请求：返回同一个 Run，不再派发第二次。
  const replay = (await orchestration.startRun({ userId: EMPLOYEE, sessionId, prompt: '安全库存怎么算？', idempotencyKey }))!
  assert.equal(replay.id, run.id)
  assert.equal('justAccepted' in replay, false)
  // 刚受理的 Run 详情不查结果证据表，形状与有证据时一致。
  const accepted = await conversations.getTask(run.id, EMPLOYEE, { justAccepted: true })
  assert.equal(accepted?.status, 'queued')
  assert.deepEqual(accepted?.steps.map(step => step.id), [`${run.id}-queued`])

  const task = await waitForTask(run.id)
  const attempts = await attemptsOf(run.id)
  assert.equal(attempts.length, 1)
  assert.equal(searches().length, 1)
  assert.equal(attempts[0]!.manifest.knowledge_status, 'ok')
  assert.deepEqual(attempts[0]!.manifest.knowledge_context.map(document => document.documentId), ['weknora:doc-safety'])
  assert.ok(attempts[0]!.manifest.tools.some(tool => tool.id === 'knowledge_search'))
  assert.deepEqual(task.result.sources.map(source => source.title), ['库存安全水位规范'])
})

test('后台检索期间员工停止执行：Run 保持已取消，不再创建 Attempt（审核报告 2.4.4）', async () => {
  double.delayMs = 200
  const sessionId = await session(['kb-supply'])
  const run = (await orchestration.startRun({ userId: EMPLOYEE, sessionId, prompt: '安全库存怎么算？', idempotencyKey: randomUUID() }))!
  const cancelled = await orchestration.cancel(run.id, EMPLOYEE)
  assert.equal(cancelled?.status, 'cancelled')
  await orchestration.settleBackgroundDispatches()
  assert.equal(await runStatus(run.id), 'cancelled')
  assert.equal((await attemptsOf(run.id)).length, 0)
})

test('后台准备执行失败时 Run 收敛为失败并记审计（审核报告 2.4.4）', async () => {
  double.delayMs = 200
  const sessionId = await session(['kb-supply'])
  const run = (await orchestration.startRun({ userId: EMPLOYEE, sessionId, prompt: '安全库存怎么算？', idempotencyKey: randomUUID() }))!
  // 检索期间会话被归档：创建 Attempt 时被拒绝。
  await database`update sessions set status = 'archived' where tenant_id = ${tenantId} and id = ${sessionId}`
  await orchestration.settleBackgroundDispatches()
  assert.equal(await runStatus(run.id), 'failed')
  assert.equal((await attemptsOf(run.id)).length, 0)
  const [audit] = await database<{ result: string }[]>`
    select result from audit_events where tenant_id = ${tenantId} and action = 'run.dispatch.failed' and object_id = ${run.id}
  `
  assert.equal(audit?.result, 'failed')
})

test('服务重启时停在“无 Attempt 的 queued”的会话 Run 收敛为失败，后台派发不会再把它拉起（审核报告 2.4.4）', async () => {
  double.delayMs = 200
  const sessionId = await session(['kb-supply'])
  const run = (await orchestration.startRun({ userId: EMPLOYEE, sessionId, prompt: '安全库存怎么算？', idempotencyKey: randomUUID() }))!
  const recovery = await new PostgresRunRepository(database).recoverAfterRestart(tenantId, 'runtime-local-01')
  assert.ok(recovery.undispatched?.includes(run.id))
  await orchestration.settleBackgroundDispatches()
  assert.equal(await runStatus(run.id), 'failed')
  assert.equal((await attemptsOf(run.id)).length, 0)
})

test('连续检索成功一分钟内只写一次连接的最近成功时间；失败后的第一次成功立即写入（审核报告 2.4.4）', async () => {
  const lastSuccess = async () => {
    const [row] = await database<{ at: Date | null }[]>`
      select last_success_at as at from external_knowledge_connections where tenant_id = ${tenantId}
    `
    return row?.at?.getTime() ?? null
  }
  const sessionId = await session(['kb-supply'])
  await ask(sessionId, '安全库存怎么算？')
  const first = await lastSuccess()
  assert.ok(first)
  await ask(sessionId, '安全库存按几天算？')
  assert.equal(await lastSuccess(), first)

  double.failWith = 503
  await ask(sessionId, '安全库存预警怎么处理？')
  double.failWith = null
  await new Promise(resolve => setTimeout(resolve, 5))
  await ask(sessionId, '安全库存怎么算？')
  assert.ok((await lastSuccess())! > first!)
})

// D2（计划 6.4）：会话选择展开、稳定 20 截断、工具范围与检索返回后的复核边界。
async function expandedKnowledgeBase(
  id: string,
  externalId: string,
  name: string,
  parentId: string | null,
  department: string,
  createdAt: string,
) {
  await database`
    insert into external_knowledge_bases (
      id, tenant_id, connection_id, external_id, name, owner_department_id, parent_id, embedding_model_id, created_by, created_at
    ) values (
      ${id}, ${tenantId}, ${provider.connectionId}, ${externalId}, ${name}, ${department}, ${parentId}, 'embed-1', ${ADMIN}, ${createdAt}
    )
  `
  await database`
    insert into external_knowledge_base_grants (
      id, tenant_id, knowledge_base_id, department_id, include_descendants, granted_by, granted_via
    ) values (${`grant-${id}`}, ${tenantId}, ${id}, ${department}, true, ${ADMIN}, 'admin')
  `
}

function fakeWeKnoraConnection(client: unknown) {
  const guard = new KnowledgeRetrievalResilience()
  Object.assign(client as object, { withRetrieval: guard.round.bind(guard) })
  return {
    connectionId: provider.connectionId,
    client: async () => client,
  } as unknown as PostgresKnowledgeConnection
}

const d2Chunk = (knowledgeId: string, knowledgeBaseId: string, title: string, content: string, score: number) => ({
  id: `chunk-${knowledgeId}`, content, knowledge_id: knowledgeId, knowledge_base_id: knowledgeBaseId,
  knowledge_title: title, knowledge_filename: `${title}.pdf`, score,
})

test('D2 执行前检索：父库展开当前可见子库，稳定顺序截断到 20 并标记 truncated（6.4）', async () => {
  await expandedKnowledgeBase('kb-d2-root', 'kb-ext-d2-root', 'D2 制度总库', null, 'dept-supply', '2026-03-01T00:00:00Z')
  for (let index = 0; index < 22; index += 1) {
    const suffix = String(index).padStart(2, '0')
    await expandedKnowledgeBase(
      `kb-d2-child-${suffix}`, `kb-ext-d2-child-${suffix}`, `D2 子库${suffix}`, 'kb-d2-root', 'dept-supply',
      new Date(Date.UTC(2026, 2, 1, 0, 0, index + 1)).toISOString(),
    )
  }
  // 隐藏子库（授给员工不属于的部门）不展开。
  await expandedKnowledgeBase('kb-d2-hidden', 'kb-ext-d2-hidden', 'D2 隐藏子库', 'kb-d2-root', 'dept-finance', '2026-03-01T00:01:00Z')

  const resolution = await provider.resolveContext({
    sessionId: await session(['kb-d2-root']), userId: EMPLOYEE, agentVersionId, query: 'D2 制度',
  })
  assert.equal(resolution.status, 'ok')
  assert.equal(resolution.truncated, true, '展开后可见库总数超过 20 时标记截断')
  assert.deepEqual(resolution.skippedBases, [])
  const ids = (searches().at(-1)?.body as { knowledge_base_ids: string[] }).knowledge_base_ids
  assert.equal(ids.length, 20, '实际检索范围严格限制在 20 个')
  assert.deepEqual(ids[0], 'kb-ext-d2-root', '父库自身也参与检索且排在最前')
  assert.deepEqual(ids.slice(1, 3), ['kb-ext-d2-child-00', 'kb-ext-d2-child-01'], '同层按 created_at 稳定排序')
  assert.ok(ids.includes('kb-ext-d2-child-18'))
  assert.ok(!ids.includes('kb-ext-d2-child-19'), '超过 20 个的后代不进入本次检索')
  assert.ok(!ids.includes('kb-ext-d2-hidden'), '不可见子库不展开')
})

test('D2 知识检索工具：同一展开与 20 上限；父库名含可见子树，越界名称拒绝（6.4）', async () => {
  double.documents.push(
    { id: 'doc-d2-tool', knowledgeBaseId: 'kb-ext-d2-child-00', title: 'D2 工具命中', fileName: 'D2 工具命中.pdf', updatedAt: '2026-04-01T00:00:00Z' },
  )
  double.chunks.push({ id: 'c-d2-tool', knowledgeId: 'doc-d2-tool', content: 'D2 制度工具检索命中内容。', score: 0.9 })
  const result = await ask(await session(['kb-d2-root']), 'D2 制度怎么执行？')
  const output = await provider.searchForTool(toolInput(result, 'D2 制度'))
  assert.equal(output.truncated, true, '工具路径与执行前检索按同一实时上限截断')
  assert.equal((searches().at(-1)?.body as { knowledge_base_ids: string[] }).knowledge_base_ids.length, 20)
  assert.deepEqual(output.documents.map(document => document.title), ['D2 工具命中'])

  // 按子库名收窄：只检索该子库及其可见后代。
  await provider.searchForTool(toolInput(result, 'D2 制度', 2, ['D2 子库00']))
  assert.deepEqual(
    (searches().at(-1)?.body as { knowledge_base_ids: string[] }).knowledge_base_ids,
    ['kb-ext-d2-child-00'],
  )
  // 隐藏子库（不在当前可见展开范围）与不存在的名称仍被拒绝，不能用名称扩大或泄露范围。
  await assert.rejects(provider.searchForTool(toolInput(result, 'D2 制度', 3, ['D2 隐藏子库'])), toolError('TOOL_PRECONDITION_FAILED'))
  await assert.rejects(provider.searchForTool(toolInput(result, 'D2 制度', 3, ['不存在的库'])), toolError('TOOL_PRECONDITION_FAILED'))
})

test('D2 执行前检索返回后复核：撤权命中不交付；全部失权按 skipped 收敛（复核边界）', async () => {
  await expandedKnowledgeBase('kb-d2-r2', 'kb-ext-d2-r2', 'D2 复核父库', null, 'dept-supply', '2026-04-01T00:00:00Z')
  await expandedKnowledgeBase('kb-d2-r2-a', 'kb-ext-d2-r2-a', 'D2 复核子库A', 'kb-d2-r2', 'dept-supply', '2026-04-01T00:00:01Z')
  await expandedKnowledgeBase('kb-d2-r2-b', 'kb-ext-d2-r2-b', 'D2 复核子库B', 'kb-d2-r2', 'dept-supply', '2026-04-01T00:00:02Z')
  const sessionId = await session(['kb-d2-r2'])
  const fakeHits = () => ({
    results: [
      d2Chunk('doc-d2-a', 'kb-ext-d2-r2-a', 'D2 A 文档', '子库A的制度内容。', 0.9),
      d2Chunk('doc-d2-b', 'kb-ext-d2-r2-b', 'D2 B 文档', '子库B的制度内容。', 0.92),
    ],
    rerankOutcome: 'disabled',
  })
  const metadata = (ids: string[]) => [
    { id: 'doc-d2-a', knowledge_base_id: 'kb-ext-d2-r2-a', title: 'D2 A 文档', file_name: 'D2 A 文档.pdf', updated_at: '2026-04-01T00:00:00Z' },
    { id: 'doc-d2-b', knowledge_base_id: 'kb-ext-d2-r2-b', title: 'D2 B 文档', file_name: 'D2 B 文档.pdf', updated_at: '2026-04-01T00:00:00Z' },
  ].filter(document => ids.includes(document.id))

  // 搜索返回前撤掉子库 B 的授权：复核只保留仍可见的 A 命中。
  const revokeB = fakeWeKnoraConnection({
    searchTimeoutMs: 1000,
    async search() {
      await database`
        update external_knowledge_base_grants set status = 'invalid'
         where tenant_id = ${tenantId} and knowledge_base_id = 'kb-d2-r2-b'
      `
      return fakeHits()
    },
    async knowledgeBatch(ids: string[]) { return metadata(ids) },
  })
  try {
    const resolution = await new WeKnoraKnowledgeProvider(database, revokeB).resolveContext({
      sessionId, userId: EMPLOYEE, agentVersionId, query: 'D2 复核',
    })
    assert.equal(resolution.status, 'ok')
    assert.deepEqual(resolution.citations.map(citation => citation.knowledgeBaseId), ['kb-d2-r2-a'])
    assert.deepEqual(resolution.documents.map(document => document.documentId), ['weknora:doc-d2-a'])
    assert.ok(resolution.skippedBases.includes('D2 复核子库B'), '失权命中按跳过提示')
  } finally {
    await database`
      update external_knowledge_base_grants set status = 'active'
       where tenant_id = ${tenantId} and knowledge_base_id = 'kb-d2-r2-b'
    `
  }

  // 搜索返回前撤掉父库授权：整棵范围失权，不交付任何旧片段。
  const revokeAll = fakeWeKnoraConnection({
    searchTimeoutMs: 1000,
    async search() {
      await database`
        update external_knowledge_base_grants set status = 'invalid'
         where tenant_id = ${tenantId} and knowledge_base_id = 'kb-d2-r2'
      `
      return fakeHits()
    },
    async knowledgeBatch(ids: string[]) { return metadata(ids) },
  })
  try {
    const resolution = await new WeKnoraKnowledgeProvider(database, revokeAll).resolveContext({
      sessionId, userId: EMPLOYEE, agentVersionId, query: 'D2 复核',
    })
    assert.equal(resolution.status, 'skipped')
    assert.deepEqual(resolution.documents, [])
    assert.deepEqual(resolution.citations, [])
  } finally {
    await database`
      update external_knowledge_base_grants set status = 'active'
       where tenant_id = ${tenantId} and knowledge_base_id = 'kb-d2-r2'
    `
  }
})

test('D2 工具检索返回后复核：撤权命中不写引用也不返回（复核边界）', async () => {
  const result = await ask(await session(['kb-d2-r2']), 'D2 制度怎么执行？')
  const fakeHits = () => ({
    results: [
      d2Chunk('doc-d2-a', 'kb-ext-d2-r2-a', 'D2 A 文档', '子库A的制度内容。', 0.9),
      d2Chunk('doc-d2-b', 'kb-ext-d2-r2-b', 'D2 B 文档', '子库B的制度内容。', 0.92),
    ],
    rerankOutcome: 'disabled',
  })
  const metadata = (ids: string[]) => [
    { id: 'doc-d2-a', knowledge_base_id: 'kb-ext-d2-r2-a', title: 'D2 A 文档', file_name: 'D2 A 文档.pdf', updated_at: '2026-04-01T00:00:00Z' },
    { id: 'doc-d2-b', knowledge_base_id: 'kb-ext-d2-r2-b', title: 'D2 B 文档', file_name: 'D2 B 文档.pdf', updated_at: '2026-04-01T00:00:00Z' },
  ].filter(document => ids.includes(document.id))
  const connection = fakeWeKnoraConnection({
    searchTimeoutMs: 1000,
    async search() {
      await database`
        update external_knowledge_base_grants set status = 'invalid'
         where tenant_id = ${tenantId} and knowledge_base_id = 'kb-d2-r2-b'
      `
      return fakeHits()
    },
    async knowledgeBatch(ids: string[]) { return metadata(ids) },
  })
  try {
    const recheckProvider = new WeKnoraKnowledgeProvider(database, connection)
    const output = await recheckProvider.searchForTool(toolInput(result, 'D2 制度'))
    assert.deepEqual(output.documents.map(document => document.title), ['D2 A 文档'])
    const rows = await database<{ baseId: string }[]>`
      select knowledge_base_id as "baseId" from run_knowledge_citations
       where tenant_id = ${tenantId} and attempt_id = ${result.attemptId} and source = 'tool'
    `
    assert.deepEqual(rows.map(row => row.baseId), ['kb-d2-r2-a'], '失权命中不写引用')
  } finally {
    await database`
      update external_knowledge_base_grants set status = 'active'
       where tenant_id = ${tenantId} and knowledge_base_id = 'kb-d2-r2-b'
    `
  }
})

async function waitForTask(runId: string) {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    const task = await conversations.getTask(runId, EMPLOYEE)
    if (task?.status === 'succeeded') return task
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error('等待知识查询 Run 完成超时')
}

interface Execution {
  manifest: RuntimeManifest
  events: RuntimeEvent[]
  listeners: Set<RuntimeEventListener>
  snapshot: RuntimeExecutionSnapshot
}

/** 立即完成的 Runtime 替身：回答经 RunEventRecorder 追加引用页脚后写入会话。 */
class CapturingRuntime implements AgentRuntimePort {
  private readonly executions = new Map<string, Execution>()

  async execute(manifest: RuntimeManifest): Promise<RuntimeExecutionHandle> {
    let resolveDone: (snapshot: RuntimeExecutionSnapshot) => void = () => undefined
    const done = new Promise<RuntimeExecutionSnapshot>(resolve => { resolveDone = resolve })
    const now = new Date().toISOString()
    const snapshot: RuntimeExecutionSnapshot = {
      runId: manifest.run_id, attemptId: manifest.attempt_id, status: 'queued', acceptedAt: now,
      startedAt: null, endedAt: null, manifestSha256: 'knowledge-test', attemptDirectory: '/tmp/knowledge-test',
      errorCode: null, errorMessage: null,
    }
    const execution: Execution = { manifest, events: [], listeners: new Set(), snapshot }
    this.executions.set(manifest.run_id, execution)
    setTimeout(() => {
      snapshot.status = 'running'
      snapshot.startedAt = new Date().toISOString()
      this.emit(execution, 'run.started', '开始执行')
      this.emit(execution, 'assistant.completed', '根据制度，可用库存低于安全库存时应进入预警。')
      snapshot.status = 'completed'
      snapshot.endedAt = new Date().toISOString()
      this.emit(execution, 'run.completed', '完成')
      resolveDone(structuredClone(snapshot))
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

  async cancel() { return { accepted: false } }
  status(runId: string) { return this.executions.get(runId)?.snapshot }
  async health() {
    return { status: 'healthy' as const, runtimeId: 'runtime-local-01', activeExecutions: 0, acceptingRuns: true, dshRepository: '/tmp', transport: 'acp-stdio' as const, message: 'test' }
  }
  async close() {}

  private emit(execution: Execution, eventType: RuntimeEvent['event_type'], displayMessage: string) {
    const event: RuntimeEvent = {
      event_id: randomUUID(),
      run_id: execution.manifest.run_id,
      attempt_id: execution.manifest.attempt_id,
      sequence: execution.events.length + 1,
      event_type: eventType,
      occurred_at: new Date().toISOString(),
      display_message: displayMessage,
      safe_metadata: {},
      trace_id: `trace-${execution.manifest.run_id}`,
      parent_event_id: execution.events.at(-1)?.event_id ?? null,
    }
    execution.events.push(event)
    execution.listeners.forEach(listener => listener(event))
  }
}

test('D2 截断方案 A：页脚提示截断且只出现一次，并与资料/跳过提示共存；SSE 事件投影显示可读标题', async () => {
  const result = await ask(await session(['kb-supply', 'kb-finance']), '安全库存怎么算？')
  const note = knowledgeFooterNotes.scopeTruncated
  const baseline = await provider.addCitationFooter(result.attemptId, '回答')
  assert.match(baseline, /本次检索到的资料/)
  assert.equal(baseline.split(note).length - 1, 0, '未截断时不显示截断提示')

  // 页脚判据之一：Manifest 顶层 knowledge_truncated（执行前检索已截断）。
  await database`
    update run_attempts set manifest = jsonb_set(manifest, '{knowledge_truncated}', 'true'::jsonb)
     where tenant_id = ${tenantId} and id = ${result.attemptId}
  `
  const fromManifest = await provider.addCitationFooter(result.attemptId, '回答')
  assert.equal(fromManifest.split(note).length - 1, 1, '截断提示只出现一次')
  assert.match(fromManifest, /知识库“财务制度库”你已无权查看/, '跳过提示仍保留')
  assert.match(fromManifest, /本次检索到的资料/, '资料页脚仍保留')

  // 页脚判据之二：本 Run 已确认落库的 knowledge.scope.truncated 事件；与 Manifest 标记同时成立时仍只提示一次。
  await database`
    insert into run_events (
      id, tenant_id, run_id, attempt_id, sequence, event_type, display_message, safe_metadata, trace_id, occurred_at
    ) values (
      ${`event-${randomUUID()}`}, ${tenantId}, ${result.runId}, ${result.attemptId}, 50,
      'knowledge.scope.truncated', '知识库检索范围超过单次对话上限，本次仅检索前 20 个可见知识库',
      '{"limit":20}'::jsonb, ${`trace-${result.runId}`}, now()
    )
  `
  const both = await provider.addCitationFooter(result.attemptId, '回答')
  assert.equal(both.split(note).length - 1, 1, '事件与 Manifest 同时成立不重复提示')
  await database`
    update run_attempts set manifest = manifest - 'knowledge_truncated'
     where tenant_id = ${tenantId} and id = ${result.attemptId}
  `
  const fromEvent = await provider.addCitationFooter(result.attemptId, '回答')
  assert.equal(fromEvent.split(note).length - 1, 1, '事件确认落库即可触发页脚')

  // 投影：执行步骤不抛错、不被丢弃，并显示可读标题。
  const task = await conversations.getTask(result.runId, EMPLOYEE)
  const step = task?.steps.find(item => item.event === 'knowledge.scope.truncated')
  assert.ok(step, '新事件应出现在执行步骤中')
  assert.equal(step.title, '知识库检索范围已截断')
  assert.equal(step.status, 'succeeded')
  assert.match(step.detail ?? '', /知识库检索范围超过单次对话上限/)
})

test('检索诊断固定候选数/最高分/零结果原因，低分仍不注入', async () => {
  double.chunks = [{ id: 'low', knowledgeId: 'doc-safety', content: '真实但低于门槛的知识正文。', score: 0.48 }]
  const low = await ask(await session(['kb-supply']), '低分问题')
  assert.equal(low.manifest.knowledge_hits, 1)
  assert.equal(low.manifest.knowledge_top_score, 0.48)
  assert.equal(low.manifest.knowledge_degraded_reason, 'below_threshold')
  assert.equal(low.manifest.knowledge_context.length, 0)
  assert.deepEqual(observations.get(low.attemptId)?.matchedBaseIds, ['kb-supply'])
  assert.deepEqual(observations.get(low.attemptId)?.injectedBaseIds, [])
  double.chunks = []
  const empty = await ask(await session(['kb-supply']), '无结果问题')
  assert.equal(empty.manifest.knowledge_hits, 0)
  assert.equal(empty.manifest.knowledge_top_score, null)
  assert.equal(empty.manifest.knowledge_degraded_reason, 'no_results')
})


test('检索与元数据共享一轮预算，不能叠加为两次完整超时（R07）', async () => {
  double.delayMs = 300 // 每个请求小于 500 ms，但检索和元数据之和超过该轮预算。
  const result = await ask(await session(['kb-supply']), '安全库存？')
  assert.equal(result.manifest.knowledge_status, 'unavailable')
  assert.deepEqual(result.manifest.knowledge_context, [])
  const [connection] = await database<{ reason: string }[]>`
    select last_failure_reason as reason from external_knowledge_connections where tenant_id=${tenantId}
  `
  assert.equal(connection?.reason, 'timeout')
})

test('工具遇到 HTTP 200 的 model_error 不注入、不写引用，恢复后自动可用（R07）', async () => {
  const result = await ask(await session(['kb-supply']), '安全库存？')
  double.rerankOutcome = 'model_error'
  await assert.rejects(provider.searchForTool(toolInput(result, '盘点')), toolError('TOOL_UNAVAILABLE'))
  const [citations] = await database<{ count: number }[]>`
    select count(*)::int as count from run_knowledge_citations where tenant_id=${tenantId} and attempt_id=${result.attemptId} and source='tool'
  `
  assert.equal(citations?.count, 0)
  const [failed] = await database<{ outcome: string }[]>`
    select last_rerank_outcome as outcome from external_knowledge_connections where tenant_id=${tenantId}
  `
  assert.equal(failed?.outcome, 'model_error')
  double.rerankOutcome = 'ok'
  const recovered = await provider.searchForTool(toolInput(result, '安全库存'))
  assert.ok(recovered.documents.length)
})

test('工具未显式给 deadline 时仍将检索和元数据限制在一轮预算（R07）', async () => {
  const result = await ask(await session(['kb-supply']), '安全库存？')
  double.delayMs = 300
  await assert.rejects(provider.searchForTool(toolInput(result, '安全库存')), toolError('TOOL_UNAVAILABLE'))
})

test('群里添加父库：展开的子库也须全体成员都能看；检索途中失权只标记暂停，不带名称（GC-S4 与 D2）', async () => {
  const ws = await group('tree')
  await expandedKnowledgeBase('kb-gt-root', 'kb-ext-gt-root', '群父库', null, 'dept-supply', '2026-05-01T00:00:00Z')
  await expandedKnowledgeBase('kb-gt-a', 'kb-ext-gt-a', '群子库A', 'kb-gt-root', 'dept-supply', '2026-05-01T00:00:01Z')
  // 只有发起人看得到：个人对话展开它，群里不展开。
  await expandedKnowledgeBase('kb-gt-b', 'kb-ext-gt-b', '群子库B', 'kb-gt-root', 'dept-finance', '2026-05-01T00:00:02Z')
  await database`
    insert into resource_visibility_grants (id, tenant_id, resource_type, resource_id, subject_type, subject_id)
    values ('visibility-kb-gt-b', ${tenantId}, 'knowledge_base', 'kb-gt-b', 'user', ${EMPLOYEE})`
  await workspaceKnowledge.add(EMPLOYEE, ws.id, 'kb-gt-root')

  double.reset()
  await ask(await session(['kb-gt-root']), '群父库制度')
  assert.deepEqual(searchedBases()[0], ['kb-ext-gt-root', 'kb-ext-gt-a', 'kb-ext-gt-b'])
  double.reset()
  const asked = await askInGroup(ws, '群父库制度')
  assert.deepEqual(searchedBases()[0], ['kb-ext-gt-root', 'kb-ext-gt-a'])
  const tool = { ...toolInput(asked, '群父库制度'), workspaceId: ws.id }
  double.reset()
  await provider.searchForTool({ ...tool, knowledgeBaseNames: ['群子库A'] })
  assert.deepEqual(searchedBases(), [['kb-ext-gt-a']])
  await assert.rejects(provider.searchForTool({ ...tool, knowledgeBaseNames: ['群子库B'] }), toolError('TOOL_PRECONDITION_FAILED'))

  // 又单独添加了子库：同一个库只检索一次，按名称检索不会当成同名库。
  await workspaceKnowledge.add(EMPLOYEE, ws.id, 'kb-gt-a')
  double.reset()
  await askInGroup(ws, '群父库制度')
  assert.deepEqual(searchedBases()[0], ['kb-ext-gt-root', 'kb-ext-gt-a'])
  double.reset()
  await provider.searchForTool({ ...tool, knowledgeBaseNames: ['群子库A'] })
  assert.deepEqual(searchedBases(), [['kb-ext-gt-a']])

  const revoking = fakeWeKnoraConnection({
    searchTimeoutMs: 1000,
    async search() {
      await join(ws.id, ws.outsider)
      return { results: [d2Chunk('doc-gt-a', 'kb-ext-gt-a', '群 A 文档', '子库A的制度内容。', 0.9)], rerankOutcome: 'disabled' }
    },
    async knowledgeBatch() {
      return [{ id: 'doc-gt-a', knowledge_base_id: 'kb-ext-gt-a', title: '群 A 文档', file_name: '群 A 文档.pdf', updated_at: '2026-05-01T00:00:00Z' }]
    },
  })
  const resolution = await new WeKnoraKnowledgeProvider(database, revoking).resolveContext({
    sessionId: ws.discussion, workspaceId: ws.id, userId: EMPLOYEE, agentVersionId, query: '群父库制度',
  })
  assert.deepEqual(resolution, { status: 'skipped', documents: [], citations: [], skippedBases: [], groupPaused: true })
})

// 会关闭共用的编排服务，必须放在最后。
test('停机不等后台检索结束就关闭 Runtime；检索完成后任务留在队列，下次启动接着执行', async t => {
  double.delayMs = 300
  const sessionId = await session(['kb-supply'])
  const run = (await orchestration.startRun({ userId: EMPLOYEE, sessionId, prompt: '安全库存怎么算？', idempotencyKey: randomUUID() }))!
  let attemptsAtRuntimeClose: number | undefined
  t.mock.method(runtime, 'close', async () => { attemptsAtRuntimeClose ??= (await attemptsOf(run.id)).length })
  await orchestration.close()
  assert.equal(attemptsAtRuntimeClose, 0, 'Runtime 应当在检索期间就关闭')
  assert.equal((await attemptsOf(run.id)).length, 1, 'close() 仍要等后台派发写完')
  assert.equal(await runStatus(run.id), 'queued')
})
