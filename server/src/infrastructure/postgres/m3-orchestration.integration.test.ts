import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'

import { DataProtectionInputPreflight } from '../../modules/data-protection/data-protection-input-preflight.ts'
import { PostgresDataProtectionStore } from '../../modules/data-protection/data-protection-service.ts'
import { join } from 'node:path'
import { after, before, test } from 'node:test'

import { registerTaskExecutionRoutes, registerTaskOperationAdminRoutes } from '../../http/workbench/task-execution-routes.ts'
import { Router } from '../../http/router.ts'
import type { PostgresAgentService, RuntimeAgentSnapshot } from '../../modules/agent/postgres-agent-service.ts'
import { PostgresModelUsageService } from '../../modules/admin/application/postgres-model-usage-service.ts'
import { PostgresOperationsService } from '../../modules/admin/application/postgres-operations-service.ts'
import { PostgresAuthorizationService } from '../../modules/authorization/postgres-authorization-service.ts'
import { testApiAuthenticator } from '../../testing/test-identity.ts'
import { ModelGovernanceService } from '../../modules/model/model-governance-service.ts'
import { compileRuntimeManifest } from '../../modules/runtime/manifest-compiler.ts'
import { PostgresModelGovernanceRepository } from '../../modules/model/postgres-model-governance-repository.ts'
import { RunOrchestrationService } from '../../modules/run/run-orchestration-service.ts'
import type { AttemptModelUsageLine } from '../../modules/run/model-usage-meter-port.ts'
import { PostgresRunRepository } from '../../modules/run/postgres-run-repository.ts'
import type {
  AgentRuntimePort,
  RuntimeEvent,
  RuntimeEventListener,
  RuntimeExecutionHandle,
  RuntimeExecutionSnapshot,
  RuntimeManifest,
} from '../../modules/runtime/runtime-types.ts'
import { PostgresContentService } from '../../modules/workbench/application/postgres-content-service.ts'
import { PostgresConversationRepository } from '../../modules/workbench/application/postgres-conversation-repository.ts'
import { PostgresTaskRepository, TaskContractConflictError, taskOperationParameterDigest } from '../../modules/task/postgres-task-repository.ts'
import { PostgresTaskQueryService } from '../../modules/run/postgres-task-query-service.ts'
import type { DatabaseClient } from './database.ts'
import { createThrowawayDatabase, type ThrowawayDatabase } from './test-database.ts'
import { LocalObjectStorage } from '../storage/local-object-storage.ts'
import { minimalDocx, minimalPptx, minimalXlsx } from '../../testing/office-fixtures.ts'
import type { ArtifactTextExtraction, ArtifactTextExtractorPort } from '../../modules/workbench/application/container-artifact-text-extractor.ts'

const databaseUrl = process.env.DSH_WORK_TEST_DATABASE_URL
if (!databaseUrl) throw new Error('DSH_WORK_TEST_DATABASE_URL 未配置')

let database: DatabaseClient
let throwaway: ThrowawayDatabase
let runtime: DeterministicRuntime
let runs: PostgresRunRepository
let conversations: PostgresConversationRepository
let content: PostgresContentService
let orchestration: RunOrchestrationService
let operations: PostgresOperationsService
let tasks: PostgresTaskRepository
let taskQueries: PostgresTaskQueryService
let apiServer: Server
let apiBaseUrl = ''
/** 模型网关计量替身：测试按需设置下一次运行结束时返回的用量行。 */
let meteredLines: AttemptModelUsageLine[] = []

before(async () => {
  // 一次性库：避免共享 dev 库的历史数据累积影响断言。
  throwaway = await createThrowawayDatabase({ namePrefix: 'dsh_work_m3_orchestration_test', maxConnections: 6 })
  database = throwaway.client
  runtime = new DeterministicRuntime()
  runs = new PostgresRunRepository(database)
  conversations = new PostgresConversationRepository(database)
  content = new PostgresContentService(database, new LocalObjectStorage(`/tmp/dsh-work-m3-test-${randomUUID()}`), new PostgresAuthorizationService(database))
  operations = new PostgresOperationsService(database)
  tasks = new PostgresTaskRepository(database)
  taskQueries = new PostgresTaskQueryService(database, tasks, runs)
  const authorization = new PostgresAuthorizationService(database)
  orchestration = new RunOrchestrationService(
    runs,
    conversations,
    new ModelGovernanceService(new PostgresModelGovernanceRepository(database)),
    runtime,
    content,
    operations,
    undefined,
    undefined,
    authorization,
    {
      tasks,
      modelUsage: { summarizeAttempt: async () => meteredLines },
      inputPolicy: new DataProtectionInputPreflight({ store: new PostgresDataProtectionStore(database), tenantId: 'tenant-dsh-work', routeTrustLevel: async () => routeTrustLevel }),
    },
  )
  const router = new Router({ authenticateApi: async (request, audience) => {
    const identity = await testApiAuthenticator(request, audience)
    const header = request.headers['x-test-user-id']
    const userId = Array.isArray(header) ? header[0] : header
    return audience === 'workbench' && userId
      ? { ...identity, userId, subject: `test:${userId}`, profile: { ...identity.profile, id: userId, name: userId } }
      : identity
  } })
  registerTaskExecutionRoutes(router, taskQueries, orchestration, authorization)
  registerTaskOperationAdminRoutes(router, tasks, authorization)
  apiServer = createServer((request, response) => void router.handle(request, response))
  await new Promise<void>((resolve, reject) => {
    apiServer.once('error', reject)
    apiServer.listen(0, '127.0.0.1', resolve)
  })
  const address = apiServer.address()
  if (!address || typeof address === 'string') throw new Error('PF-01 测试 HTTP Server 未获得端口')
  apiBaseUrl = `http://127.0.0.1:${address.port}`
})

let routeTrustLevel: 'internal' | 'external' = 'external'

after(async () => {
  if (apiServer?.listening) await new Promise<void>((resolve, reject) => apiServer.close(error => error ? reject(error) : resolve()))
  await orchestration.close()
  await throwaway.dispose()
})

test('real PostgreSQL orchestration persists the assistant result without publishing an Artifact', async () => {
  const session = await orchestration.createSession({ userId: 'U00001', title: 'M3 自动化闭环' })
  const created = await orchestration.startRun({
    userId: 'U00001', sessionId: session.id, prompt: '生成 M3 自动化回答', idempotencyKey: randomUUID(),
  })
  assert.ok(created)
  const task = await waitForTask(created.id, 'succeeded')
  assert.match(task.messages.at(-1)?.content ?? '', /真实回答/)
  assert.equal(task.result.artifacts.length, 0)

  // I-06：版本化结果投影——执行终态与业务核验状态独立。回答登记只证明
  // 内容落库：没有已登记成果等可核验交付物时保持 unverified（评审修复）。
  assert.equal(task.result.version, 'task-result/v1')
  assert.equal(task.result.execution, 'succeeded')
  assert.equal(task.result.outcome, 'unverified')
  assert.equal(
    task.result.pendingItems.some(item => item.kind === 'no_verified_deliverable'),
    true,
  )
  assert.equal(task.result.primaryOutput?.messageId, task.messages.at(-1)?.id)
  assert.equal(
    task.result.receipts.some(receipt => receipt.kind === 'answer' && receipt.status === 'completed'),
    true,
  )

  // 读时投影幂等：重复读取得到同一结果，不重复登记。
  const reread = await conversations.getTaskResult(created.id, 'U00001')
  assert.deepEqual(reread?.result, task.result)
  // 未授权用户看不到正文/成果：行定位即拒绝（无权限成员读轨）。
  assert.equal(await conversations.getTaskResult(created.id, 'U99999'), null)

  const events = await runs.readEventsAfterEvent('tenant-dsh-work', created.id)
  assert.deepEqual(events.map((event) => event.eventType), [
    'run.queued', 'run.started', 'assistant.delta', 'assistant.completed', 'run.completed',
  ])
  const resumed = await runs.readEventsAfterEvent('tenant-dsh-work', created.id, events.at(-2)?.id)
  assert.deepEqual(resumed.map((event) => event.eventType), ['run.completed'])

  const usage = await new PostgresModelUsageService(database, 'Asia/Shanghai').getExecutions({ range: 'today' }, 1, 100)
  const usageRecord = usage.items.find((record) => record.runId === created.id)
  assert.ok(usageRecord && usageRecord.totalTokens > 0)
  assert.equal(usageRecord.employeeId, 'U00001')
  assert.equal(usageRecord.employeeName, '林岚')
  assert.equal(usageRecord.source, 'conversation')
  // 组织架构 ORG-S1 迁移清空了种子员工的历史部门文本，未分配部门时显示“未归属部门”。
  assert.equal(usageRecord.department, '未归属部门')
})

test('MR-S3：有网关计量时按对话、联网搜索各写一行，记录实际模型、请求次数与缓存，预算用同一组数字', async () => {
  meteredLines = [
    { endpoint: 'chat', providerKey: 'bailian', modelKey: 'qwen3.8-flash', requests: 3, failedRequests: 1, succeededRequests: 2, usageReported: true,
      inputTokens: 12000, outputTokens: 900, cacheReadTokens: 4000, cacheWriteTokens: null },
    { endpoint: 'search', providerKey: 'deepseek-official', modelKey: 'deepseek-v4-flash', requests: 1, failedRequests: 0, succeededRequests: 1, usageReported: true,
      inputTokens: 1200, outputTokens: 300, cacheReadTokens: null, cacheWriteTokens: null },
  ]
  try {
    const session = await orchestration.createSession({ userId: 'U00001', title: 'MR-S3 网关计量' })
    const created = await orchestration.startRun({
      userId: 'U00001', sessionId: session.id, prompt: '生成 MR-S3 回答', idempotencyKey: randomUUID(),
    })
    assert.ok(created)
    await waitForTask(created.id, 'succeeded')
    // 用量在状态转为 succeeded 之后才写入（run-event-recorder），先等两行落库再断言（CI 偶发竞态）。
    const deadline = Date.now() + 5000
    while (Date.now() < deadline) {
      const [written] = await database<{ count: number }[]>`select count(*)::integer as count from model_usage_events where run_id = ${created.id}`
      if (written && written.count >= 2) break
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    const rows = await database<{
      id: string; endpoint: string; measurement: string; estimated: boolean; provider: string; model: string
      inputTokens: number; outputTokens: number; cacheReadTokens: number | null; cacheWriteTokens: number | null
      requestCount: number; failedRequestCount: number; status: string
    }[]>`
      select id, endpoint, measurement, estimated, provider, model, input_tokens::integer as "inputTokens",
             output_tokens::integer as "outputTokens", cache_read_tokens::integer as "cacheReadTokens",
             cache_write_tokens::integer as "cacheWriteTokens", request_count as "requestCount",
             failed_request_count as "failedRequestCount", status
        from model_usage_events where run_id = ${created.id} order by endpoint
    `
    assert.deepEqual(rows.map(({ id, ...rest }) => ({ suffix: id.endsWith('-search') ? 'search' : 'chat', ...rest })), [
      { suffix: 'chat', endpoint: 'chat', measurement: 'gateway', estimated: false, provider: 'bailian', model: 'qwen3.8-flash',
        inputTokens: 12000, outputTokens: 900, cacheReadTokens: 4000, cacheWriteTokens: null, requestCount: 3, failedRequestCount: 1, status: 'success' },
      { suffix: 'search', endpoint: 'search', measurement: 'gateway', estimated: false, provider: 'deepseek-official', model: 'deepseek-v4-flash',
        inputTokens: 1200, outputTokens: 300, cacheReadTokens: null, cacheWriteTokens: null, requestCount: 1, failedRequestCount: 0, status: 'success' },
    ])
    const [budget] = await database<{ inputTokens: number | null; outputTokens: number | null; tokenMeasurement: string }[]>`
      select input_tokens::integer as "inputTokens", output_tokens::integer as "outputTokens", token_measurement as "tokenMeasurement"
        from attempt_budget_usage where run_id = ${created.id}
    `
    assert.deepEqual(budget, { inputTokens: 13200, outputTokens: 1200, tokenMeasurement: 'reported' }, '预算与用量按同一组网关数字结算')

    // 运营事件视图每次执行只出现一条模型调用；会话 Token 合计包含联网搜索行
    const [events] = await database<{ count: number }[]>`
      select count(*)::integer as count from operational_events where run_id = ${created.id} and action = 'model.invoke'
    `
    assert.equal(events?.count, 1)
    const sessions = await operations.getSessions({ query: session.id })
    assert.equal(sessions.items.find(item => item.id === session.id)?.tokenUsage, 14400)
  } finally {
    meteredLines = []
  }
})

test('PF-01 API Task executes through the governed Runtime without creating a Session', async () => {
  const correlationKey = `api-task-${randomUUID()}`
  const created = await orchestration.startTaskExecution({
    userId: 'U00001',
    workspaceId: 'ws-personal-U00001',
    agentVersionId: 'agent-version-dsh-work-assistant-1',
    prompt: '执行无会话 API Task',
    correlationKey,
    sourceType: 'api',
  })
  assert.ok(created)
  assert.equal(created.sessionId, null)
  const repeated = await orchestration.startTaskExecution({
    userId: 'U00001',
    workspaceId: 'ws-personal-U00001',
    agentVersionId: 'agent-version-dsh-work-assistant-1',
    prompt: '执行无会话 API Task',
    correlationKey,
    sourceType: 'api',
  })
  assert.equal(repeated?.id, created.id)
  await assert.rejects(orchestration.startTaskExecution({
    userId: 'U00001',
    workspaceId: 'ws-personal-U00001',
    agentVersionId: 'agent-version-dsh-work-assistant-1',
    prompt: '相同关联键不能换请求内容',
    correlationKey,
    sourceType: 'api',
  }), TaskContractConflictError)
  await waitForRun(created.id, 'succeeded')
  const execution = await taskQueries.get(created.taskId)
  assert.equal(execution?.task.sessionId, null)
  assert.equal(execution?.run?.status, 'succeeded')
  assert.equal(execution?.result.answer, 'M3 真实回答')
})

test('PF-02 keeps the PF-01 request digest for budgetless API idempotency replays', async () => {
  const correlationKey = `api-legacy-digest-${randomUUID()}`
  const prompt = '重放升级前已经受理的 API Task'
  const agentVersionId = 'agent-version-dsh-work-assistant-1'
  const historical = await tasks.createTask({
    tenantId: 'tenant-dsh-work',
    requestedBy: 'U00001',
    sourceType: 'api',
    correlationKey,
    workspaceId: 'ws-personal-U00001',
    requestDigest: createHash('sha256').update(`${agentVersionId}\0${prompt}`).digest('hex'),
  })
  const replayed = await orchestration.startTaskExecution({
    userId: 'U00001',
    workspaceId: 'ws-personal-U00001',
    agentVersionId,
    prompt,
    correlationKey,
    sourceType: 'api',
  })
  assert.ok(replayed)
  assert.equal(replayed.taskId, historical.id)
  await waitForRun(replayed.id, 'succeeded')
})

test('PF-02 HTTP contract clamps the Attempt, exposes cumulative usage, and rejects unsupported hard budgets', async () => {
  const correlationKey = `api-budget-${randomUUID()}`
  const budget = { maxDurationMs: 60_000, maxToolCalls: 5, maxOutputBytes: 4096 }
  const createdResponse = await fetch(`${apiBaseUrl}/api/workbench/v1/task-executions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': correlationKey },
    body: JSON.stringify({
      workspaceId: 'ws-personal-U00001',
      agentVersionId: 'agent-version-dsh-work-assistant-1',
      prompt: '按累计预算执行 API Task',
      sourceType: 'api',
      cumulativeBudget: budget,
    }),
  })
  assert.equal(createdResponse.status, 202)
  const createdEnvelope = await createdResponse.json() as { data: { task: { id: string }; run: { id: string } } }
  await waitForRun(createdEnvelope.data.run.id, 'succeeded')

  const [attempt] = await database<{ manifest: RuntimeManifest }[]>`
    select manifest from run_attempts
     where tenant_id = 'tenant-dsh-work' and run_id = ${createdEnvelope.data.run.id}
  `
  assert.deepEqual(attempt?.manifest.limits, {
    timeout_seconds: 60,
    max_tool_calls: 5,
    max_output_bytes: 4096,
  })
  assert.deepEqual(attempt?.manifest.budget.reservation, {
    duration_ms: 60_000,
    tool_calls: 5,
    output_bytes: 4096,
  })
  // 模型路由方案 4.2：Dispatcher 把启用的默认路由写成不含密钥的快照，随 Manifest 固定。
  const route = attempt?.manifest.model_route
  assert.ok(route, 'new Attempts must carry model_route')
  assert.equal(attempt?.manifest.model_route_id, route.route_id)
  assert.equal(route.provider_type, 'openai-completions')
  assert.deepEqual(Object.keys(route).sort(), [
    'base_url', 'credential_ref_id', 'model_key', 'provider_key', 'provider_type', 'route_id', 'route_key', 'trust_level',
  ])

  const readResponse = await fetch(`${apiBaseUrl}/api/workbench/v1/task-executions/${createdEnvelope.data.task.id}`)
  assert.equal(readResponse.status, 200)
  const readEnvelope = await readResponse.json() as {
    data: {
      budget: {
        limits: { maxDurationMs: number; maxToolCalls: number; maxOutputBytes: number }
        capabilities: { tokens: { enforcement: string }; cost: { enforcement: string } }
        usage: { toolCalls: number; outputBytes: number; inputTokens: number | null; outputTokens: number | null; tokenMeasurement: string }
        reserved: { durationMs: number; toolCalls: number; outputBytes: number }
        attempts: Array<{ status: string; measurement: { tokens: string; cost: string } }>
      }
    }
  }
  assert.deepEqual(readEnvelope.data.budget.limits, budget)
  assert.deepEqual(readEnvelope.data.budget.reserved, { durationMs: 0, toolCalls: 0, outputBytes: 0 })
  assert.equal(readEnvelope.data.budget.usage.toolCalls, budget.maxToolCalls)
  assert.equal(readEnvelope.data.budget.usage.outputBytes, Buffer.byteLength('M3 真实回答'))
  assert.equal(readEnvelope.data.budget.usage.inputTokens, null)
  assert.equal(readEnvelope.data.budget.usage.outputTokens, null)
  assert.equal(readEnvelope.data.budget.usage.tokenMeasurement, 'unavailable')
  assert.equal(readEnvelope.data.budget.capabilities.tokens.enforcement, 'unsupported')
  assert.equal(readEnvelope.data.budget.capabilities.cost.enforcement, 'unsupported')
  assert.equal(readEnvelope.data.budget.attempts[0]?.status, 'settled')
  assert.deepEqual(readEnvelope.data.budget.attempts[0]?.measurement, {
    tokens: 'unavailable',
    cost: 'unavailable',
    duration: 'timestamps',
    toolCalls: 'reserved',
    outputBytes: 'platform',
  })

  const changedReplay = await fetch(`${apiBaseUrl}/api/workbench/v1/task-executions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': correlationKey },
    body: JSON.stringify({
      workspaceId: 'ws-personal-U00001', agentVersionId: 'agent-version-dsh-work-assistant-1',
      prompt: '按累计预算执行 API Task', sourceType: 'api',
      cumulativeBudget: { ...budget, maxToolCalls: 6 },
    }),
  })
  assert.equal(changedReplay.status, 409)
  assert.equal(((await changedReplay.json()) as { error: { code: string } }).error.code, 'TASK_CONTRACT_CONFLICT')

  const unsupported = await fetch(`${apiBaseUrl}/api/workbench/v1/task-executions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': `api-budget-token-${randomUUID()}` },
    body: JSON.stringify({
      workspaceId: 'ws-personal-U00001', agentVersionId: 'agent-version-dsh-work-assistant-1',
      prompt: '要求不受支持的 Token 硬预算', sourceType: 'api',
      cumulativeBudget: { maxTokens: 1000 },
    }),
  })
  assert.equal(unsupported.status, 422)
  assert.equal(((await unsupported.json()) as { error: { code: string } }).error.code, 'TASK_BUDGET_UNSUPPORTED')
})

test('PF-01 HTTP contract creates and queries a Task and lets an administrator reconcile an Operation', async () => {
  const correlationKey = `api-route-${randomUUID()}`
  const createdResponse = await fetch(`${apiBaseUrl}/api/workbench/v1/task-executions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': correlationKey },
    body: JSON.stringify({
      workspaceId: 'ws-personal-U00001',
      agentVersionId: 'agent-version-dsh-work-assistant-1',
      prompt: '通过公开 API 执行 Task',
      sourceType: 'api',
    }),
  })
  assert.equal(createdResponse.status, 202)
  const createdEnvelope = await createdResponse.json() as { data: { task: { id: string }; run: { id: string } } }
  await waitForRun(createdEnvelope.data.run.id, 'succeeded')

  const readResponse = await fetch(`${apiBaseUrl}/api/workbench/v1/task-executions/${createdEnvelope.data.task.id}`)
  assert.equal(readResponse.status, 200)
  const readEnvelope = await readResponse.json() as { data: { task: { correlationKey: string }; result: { answer: string } } }
  assert.equal(readEnvelope.data.task.correlationKey, correlationKey)
  assert.equal(readEnvelope.data.result.answer, 'M3 真实回答')
  const deniedResponse = await fetch(`${apiBaseUrl}/api/workbench/v1/task-executions/${createdEnvelope.data.task.id}`, {
    headers: { 'x-test-user-id': 'U99999' },
  })
  assert.equal(deniedResponse.status, 403)

  const operation = await tasks.registerOperation({
    tenantId: 'tenant-dsh-work',
    taskId: createdEnvelope.data.task.id,
    runId: createdEnvelope.data.run.id,
    operationKey: `api-route-operation-${randomUUID()}`,
    actionType: 'external-write',
    actionRef: 'test.external-write@1.0.0',
    parameterDigest: taskOperationParameterDigest({ value: 'once' }),
  })
  await tasks.resolveOperation({
    tenantId: 'tenant-dsh-work', operationId: operation.id, status: 'unknown', receipt: { reason: 'timeout_after_send' },
  })
  const resolveResponse = await fetch(
    `${apiBaseUrl}/api/admin/v1/task-executions/${createdEnvelope.data.task.id}/operations/${operation.id}/resolve`,
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'completed', receipt: { externalStatus: 'completed' } }) },
  )
  assert.equal(resolveResponse.status, 200)
  assert.equal((await tasks.getOperation('tenant-dsh-work', operation.id))?.status, 'completed')
})

test('PF-01 session-neutral Artifact is owned by Task and readable from the Task result', async () => {
  const workspaceDirectory = await mkdtemp(join(tmpdir(), 'dsh-work-task-artifact-'))
  await mkdir(join(workspaceDirectory, 'output'))
  await writeFile(join(workspaceDirectory, 'output', 'API任务结果.md'), '# API Task result\n')
  let release: () => void = () => undefined
  runtime.completionGate = new Promise<void>(resolve => { release = resolve })
  try {
    const created = await orchestration.startTaskExecution({
      userId: 'U00001',
      workspaceId: 'ws-personal-U00001',
      agentVersionId: 'agent-version-dsh-work-assistant-1',
      prompt: '生成无会话成果',
      correlationKey: `api-artifact-${randomUUID()}`,
      sourceType: 'api',
    })
    assert.ok(created)
    await waitForRun(created.id, 'running')
    const attempt = await runs.getAttempt('tenant-dsh-work', created.currentAttemptId!)
    const manifest = attempt!.manifest as unknown as RuntimeManifest
    assert.equal(manifest.session_id, null)
    await content.publishRuntimeArtifacts({ manifest, workspaceDirectory })
    release()
    await waitForRun(created.id, 'succeeded')
    const execution = await taskQueries.get(created.taskId)
    assert.equal(execution?.result.artifacts.length, 1)
    assert.equal(execution?.result.artifacts[0]?.name, 'API任务结果.md')
    const artifact = execution!.result.artifacts[0]!
    const fileId = await content.artifactFileId(artifact.id, artifact.version, 'U00001')
    const downloaded = await content.readFile(fileId, 'U00001')
    assert.equal(downloaded.bytes.toString('utf8'), '# API Task result\n')
    await assert.rejects(content.artifactFileId(artifact.id, artifact.version, 'U99999'), /不存在或不可访问/)
    const [owner] = await database<{ taskId: string; sessionId: string | null }[]>`
      select task_id as "taskId", session_id as "sessionId" from artifacts
       where tenant_id = 'tenant-dsh-work' and task_id = ${created.taskId}
    `
    assert.deepEqual(owner, { taskId: created.taskId, sessionId: null })
  } finally {
    release()
  }
})

test('validated Runtime output is published once as a downloadable Artifact', async () => {
  const session = await orchestration.createSession({ userId: 'U00001', title: '生成 Markdown 成果' })
  const workspaceDirectory = await mkdtemp(join(tmpdir(), 'dsh-work-artifact-publish-'))
  await mkdir(join(workspaceDirectory, 'output'))
  await writeFile(join(workspaceDirectory, 'output', '生产欠料管理PRD.md'), '# 生产欠料管理 PRD\n')

  // 成果发布属于「成功执行」的一部分：只能在 Run 仍 running 时追加——即 Adapter
  // 在执行期调用 collectArtifacts 所处的状态窗口；succeeded 后只允许核对既有版本。
  let releaseCompletion: () => void = () => undefined
  runtime.completionGate = new Promise<void>((resolve) => { releaseCompletion = resolve })
  try {
    const created = await orchestration.startRun({
      userId: 'U00001', sessionId: session.id, prompt: '生成生产欠料管理 PRD', idempotencyKey: randomUUID(),
    })
    assert.ok(created)
    await waitForTask(created.id, 'running')
    const attempt = await runs.getAttempt('tenant-dsh-work', created.currentAttemptId!)
    const manifest = attempt!.manifest as unknown as RuntimeManifest

    const first = await content.publishRuntimeArtifacts({ manifest, workspaceDirectory })
    const repeated = await content.publishRuntimeArtifacts({ manifest, workspaceDirectory })
    assert.deepEqual(first.published, [{ name: '生产欠料管理PRD.md', size: Buffer.byteLength('# 生产欠料管理 PRD\n') }])
    assert.deepEqual(first.skipped, [])
    assert.deepEqual(repeated, first)
    releaseCompletion()
    await waitForTask(created.id, 'succeeded')

    // succeeded 后同一成果集只能幂等核对；新增文件不得追加进既有成果集。
    const verified = await content.publishRuntimeArtifacts({ manifest, workspaceDirectory })
    assert.deepEqual(verified, first)
    await writeFile(join(workspaceDirectory, 'output', '补充说明.md'), '# 补充\n')
    await assert.rejects(
      content.publishRuntimeArtifacts({ manifest, workspaceDirectory }),
      /不能追加新成果/,
    )

    const task = await conversations.getTask(created.id, 'U00001')
    assert.equal(task?.result.artifacts.length, 1)
    assert.equal(task?.result.artifacts[0]?.name, '生产欠料管理PRD.md')
    assert.equal(task?.result.artifacts[0]?.type, 'markdown')
    // I-06：当前 Attempt 已登记成果构成可核验业务交付物 → achieved。
    assert.equal(task?.result.outcome, 'achieved')
    const artifactReceipt = task?.result.receipts.find(receipt => receipt.kind === 'artifact')
    const [storedVersion] = await database<{ id: string }[]>`
      select id from artifact_versions
       where tenant_id = 'tenant-dsh-work' and source_run_id = ${created.id}
    `
    // 回执固定到不可变 artifact_version，而不是会随版本推进的逻辑 artifact。
    assert.equal(artifactReceipt?.ref, storedVersion?.id)
    const fileId = await content.artifactFileId(task!.result.artifacts[0]!.id, 1, 'U00001')
    const downloaded = await content.readFile(fileId, 'U00001')
    assert.equal(downloaded.name, '生产欠料管理PRD.md')
    assert.equal(downloaded.bytes.toString('utf8'), '# 生产欠料管理 PRD\n')
    assert.equal((await readFile(join(workspaceDirectory, 'output', '生产欠料管理PRD.md'), 'utf8')), '# 生产欠料管理 PRD\n')
  } finally {
    releaseCompletion()
  }
})

test('EX-02 a referenced artifact is mounted next turn and a same-named output becomes its next version', async () => {
  const session = await orchestration.createSession({ userId: 'U00001', title: '周报两轮修改' })
  const turn = async (prompt: string, outputs: Record<string, string>, fileIds: string[] = []) => {
    const workspaceDirectory = await mkdtemp(join(tmpdir(), 'dsh-work-artifact-continuation-'))
    await mkdir(join(workspaceDirectory, 'output'))
    for (const [name, body] of Object.entries(outputs)) await writeFile(join(workspaceDirectory, 'output', name), body)
    let release: () => void = () => undefined
    runtime.completionGate = new Promise<void>((resolve) => { release = resolve })
    try {
      const created = await orchestration.startRun({ userId: 'U00001', sessionId: session.id, prompt, idempotencyKey: randomUUID(), fileIds })
      assert.ok(created)
      await waitForTask(created.id, 'running')
      const attempt = await runs.getAttempt('tenant-dsh-work', created.currentAttemptId!)
      const manifest = attempt!.manifest as unknown as RuntimeManifest
      await content.publishRuntimeArtifacts({ manifest, workspaceDirectory })
      release()
      return { task: await waitForTask(created.id, 'succeeded'), manifest }
    } finally {
      release()
    }
  }

  const first = await turn('写一份周报', { '周报.md': '# 周报\r\n第一版\r\n' })
  const v1 = first.task.result.artifacts.find(artifact => artifact.name === '周报.md')!
  assert.equal(v1.version, 1)
  assert.equal(v1.canReference, true)
  assert.ok(v1.fileId)

  const second = await turn('把第二行改成第二版，另附一份附录', { '周报.md': '# 周报\n第二版\n', '附录.md': '# 附录\n' }, [v1.fileId!])
  // 挂载的是成果原文（只统一换行），并标出它是哪一个成果的第几版。
  const [mount] = second.manifest.input.file_mounts
  assert.equal(mount?.content, '# 周报\n第一版\n')
  assert.deepEqual(mount?.artifact_revision, { artifact_id: v1.id, version: 1 })
  const v2 = second.task.result.artifacts.find(artifact => artifact.name === '周报.md')!
  const appendix = second.task.result.artifacts.find(artifact => artifact.name === '附录.md')!
  assert.equal(v2.id, v1.id)
  assert.equal(v2.version, 2)
  assert.notEqual(appendix.id, v1.id)
  assert.equal(appendix.version, 1)
  // 两个版本各自可下载，旧版本不被覆盖。
  assert.equal((await content.readFile(await content.artifactFileId(v1.id, 1, 'U00001'), 'U00001')).bytes.toString('utf8'), '# 周报\r\n第一版\r\n')
  assert.equal((await content.readFile(await content.artifactFileId(v1.id, 2, 'U00001'), 'U00001')).bytes.toString('utf8'), '# 周报\n第二版\n')

  // 未引用旧成果时，同名输出是新成果，不会被串成版本。
  const third = await turn('重新写一份周报', { '周报.md': '# 周报\n全新\n' })
  const unrelated = third.task.result.artifacts.find(artifact => artifact.name === '周报.md')!
  assert.notEqual(unrelated.id, v1.id)
  assert.equal(unrelated.version, 1)

  // 另一位员工不能把别人的成果挂进自己的会话。
  const foreign = await orchestration.createSession({ userId: 'U00008', title: '尝试引用他人成果' })
  await assert.rejects(
    orchestration.startRun({ userId: 'U00008', sessionId: foreign.id, prompt: '改一下', idempotencyKey: randomUUID(), fileIds: [v2.fileId!] }),
    /文件不存在、不可访问或解析未成功/,
  )
})

test('EX-01 tool call outcomes are kept as run steps and counted in the task result', async () => {
  const session = await orchestration.createSession({ userId: 'U00001', title: '工具调用可见' })
  const created = await orchestration.startRun({ userId: 'U00001', sessionId: session.id, prompt: '工具调用有一次失败', idempotencyKey: randomUUID() })
  assert.ok(created)
  const task = await waitForTask(created.id, 'succeeded')
  const toolSteps = task.steps.filter(step => step.tool)
  assert.deepEqual(toolSteps.map(step => [step.title, step.status, step.tool, step.detail]), [
    ['调用工具', 'succeeded', 'read', 'read：调用成功'],
    // 已有结果的“正在调用”被结果替代；本轮结束仍无结果的显示为未收到结果。
    ['工具结果未返回', 'pending', 'web_fetch', 'web_fetch：未收到调用结果'],
    ['工具调用失败', 'failed', 'demo_tool', 'demo_tool：调用失败，调用参数不符合工具要求'],
  ])
  assert.equal(task.result.evidence.toolCalls, 2)
  assert.equal(task.result.evidence.toolFailures, 1)

  // EX-PROGRESS-01：步骤带来源事件与服务端时间；调用结果步骤带同一调用的开始时间，员工端据此算耗时。
  const iso = (value: string | undefined) => typeof value === 'string' && !Number.isNaN(Date.parse(value))
  const [read, fetch, demo] = toolSteps
  assert.equal(read?.event, 'tool.completed')
  assert.ok(iso(read?.startedAt) && iso(read?.at) && Date.parse(read!.startedAt!) <= Date.parse(read!.at!))
  assert.equal(fetch?.event, 'tool.started')
  assert.equal(fetch?.startedAt, fetch?.at)
  assert.ok(iso(demo?.startedAt) && Date.parse(demo!.startedAt!) <= Date.parse(demo!.at!))
  assert.ok(iso(task.steps.find(step => step.event === 'run.started')?.at))
  assert.ok(iso(task.steps.find(step => step.event === 'run.completed')?.at))
})

test('EX-02 long conversations keep the first message, fall back to trimming and then use a background summary', async () => {
  const session = await orchestration.createSession({ userId: 'U00001', title: '长对话摘要' })
  // 40 条较早的消息，合计 80000 字符，超过 64000 字符的历史预算。
  const base = Date.now() - 3_600_000
  for (let index = 0; index < 40; index += 1) {
    const role = index % 2 === 0 ? 'user' : 'assistant'
    const content = index === 0 ? `目标：按华东区口径汇总，不要修改原始数据。${'甲'.repeat(1_980)}` : `第${index}条${'乙'.repeat(1_995)}`
    await database`
      insert into messages (id, tenant_id, session_id, role, content, created_at)
      values (${`message-long-${index}`}, 'tenant-dsh-work', ${session.id}, ${role}, ${content}, ${new Date(base + index * 1000)})
    `
  }
  const manifestOf = async (runId: string) => {
    const run = await runs.getRun('tenant-dsh-work', runId)
    const attempt = await runs.getAttempt('tenant-dsh-work', run!.currentAttemptId!)
    return attempt!.manifest as unknown as RuntimeManifest
  }

  const first = await orchestration.startRun({ userId: 'U00001', sessionId: session.id, prompt: '第一轮', idempotencyKey: randomUUID() })
  assert.ok(first)
  await waitForTask(first.id, 'succeeded')
  const trimmed = await manifestOf(first.id)
  const trimmedHistory = trimmed.input.conversation_history ?? []
  assert.ok(trimmedHistory[0]?.content.startsWith('目标：按华东区口径汇总'), '兜底裁剪保留首条消息')
  assert.ok(trimmedHistory.reduce((total, message) => total + message.content.length, 0) <= 64_000)
  assert.ok(trimmedHistory.length < 41, '较早的中间消息被裁掉')
  assert.equal(trimmed.input.conversation_summary, undefined)

  // 该轮结束后在后台生成摘要：一次 session-summary 运行，没有 Session，不产生聊天消息。
  const deadline = Date.now() + 5_000
  let stored: { status: string; content: string | null; sourceRunId: string; count: number } | undefined
  while (Date.now() < deadline) {
    [stored] = await database<Array<{ status: string; content: string | null; sourceRunId: string; count: number }>>`
      select status, content, source_run_id as "sourceRunId", covered_message_count as count
        from session_summaries where session_id = ${session.id} order by created_at desc limit 1
    `
    if (stored?.status === 'succeeded') break
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.equal(stored?.status, 'succeeded')
  assert.equal(stored?.content, 'M3 真实回答')
  const summaryManifest = await manifestOf(stored!.sourceRunId)
  assert.equal(summaryManifest.purpose, 'session-summary')
  assert.equal(summaryManifest.session_id, null)
  assert.deepEqual(summaryManifest.tools, [])
  assert.equal(summaryManifest.summary_target?.session_id, session.id)
  assert.match(summaryManifest.input.message, /第1条/)
  assert.doesNotMatch(summaryManifest.input.message, /目标：按华东区口径/, '首条消息不进入摘要')
  const [messageCount] = await database<{ count: number }[]>`
    select count(*)::integer as count from messages where session_id = ${session.id}
  `
  assert.equal(messageCount?.count, 42, '摘要运行的回答不写入会话消息')

  const second = await orchestration.startRun({ userId: 'U00001', sessionId: session.id, prompt: '第二轮', idempotencyKey: randomUUID() })
  assert.ok(second)
  await waitForTask(second.id, 'succeeded')
  const summarized = await manifestOf(second.id)
  assert.equal(summarized.input.conversation_summary?.content, 'M3 真实回答')
  assert.equal(summarized.input.conversation_summary?.covered_message_count, stored!.count)
  const history = summarized.input.conversation_history ?? []
  assert.ok(history[0]?.content.startsWith('目标：按华东区口径汇总'))
  assert.ok(history.every(message => !message.content.startsWith('第1条')), '已被摘要覆盖的消息不再以原文带入')
  assert.ok(history.reduce((total, message) => total + message.content.length, 0) + 'M3 真实回答'.length <= 64_000)
})

test('EX-02 backfill makes artifacts published without an extraction referenceable', async () => {
  const session = await orchestration.createSession({ userId: 'U00001', title: '旧成果回填' })
  const workspaceDirectory = await mkdtemp(join(tmpdir(), 'dsh-work-artifact-backfill-'))
  await mkdir(join(workspaceDirectory, 'output'))
  await writeFile(join(workspaceDirectory, 'output', '旧报表.csv'), '物料,库存\nA-01,120\n')
  let release: () => void = () => undefined
  runtime.completionGate = new Promise<void>((resolve) => { release = resolve })
  try {
    const created = await orchestration.startRun({ userId: 'U00001', sessionId: session.id, prompt: '生成报表', idempotencyKey: randomUUID() })
    assert.ok(created)
    await waitForTask(created.id, 'running')
    const attempt = await runs.getAttempt('tenant-dsh-work', created.currentAttemptId!)
    await content.publishRuntimeArtifacts({ manifest: attempt!.manifest as unknown as RuntimeManifest, workspaceDirectory })
    release()
    const published = await waitForTask(created.id, 'succeeded')
    const artifact = published.result.artifacts[0]!
    // 模拟此功能上线前发布的成果：没有解析记录，不能引用。
    await database`delete from file_extractions where tenant_id = 'tenant-dsh-work' and file_id = ${artifact.fileId!}`
    assert.equal((await conversations.getTask(created.id, 'U00001'))?.result.artifacts[0]?.canReference, false)

    const first = await content.backfillArtifactExtractions()
    assert.ok(first.extracted >= 1)
    assert.equal((await conversations.getTask(created.id, 'U00001'))?.result.artifacts[0]?.canReference, true)
    const again = await content.backfillArtifactExtractions()
    assert.equal(again.extracted, 0)
  } finally {
    release()
  }
})

test('HTML Runtime output is published as a previewable html Artifact', async () => {
  const session = await orchestration.createSession({ userId: 'U00001', title: '生成 HTML 成果' })
  const workspaceDirectory = await mkdtemp(join(tmpdir(), 'dsh-work-artifact-html-'))
  await mkdir(join(workspaceDirectory, 'output'))
  const markup = '<!DOCTYPE html><html><body><h1>风险看板</h1></body></html>'
  await writeFile(join(workspaceDirectory, 'output', '华东区风险看板.html'), markup)

  let releaseCompletion: () => void = () => undefined
  runtime.completionGate = new Promise<void>((resolve) => { releaseCompletion = resolve })
  try {
    const created = await orchestration.startRun({
      userId: 'U00001', sessionId: session.id, prompt: '生成交互式风险看板', idempotencyKey: randomUUID(),
    })
    assert.ok(created)
    await waitForTask(created.id, 'running')
    const attempt = await runs.getAttempt('tenant-dsh-work', created.currentAttemptId!)
    const manifest = attempt!.manifest as unknown as RuntimeManifest

    const published = await content.publishRuntimeArtifacts({ manifest, workspaceDirectory })
    assert.deepEqual(published.published, [{ name: '华东区风险看板.html', size: Buffer.byteLength(markup) }])
    releaseCompletion()
    await waitForTask(created.id, 'succeeded')

    const task = await conversations.getTask(created.id, 'U00001')
    assert.equal(task?.result.artifacts.length, 1)
    assert.equal(task?.result.artifacts[0]?.type, 'html')
    const fileId = await content.artifactFileId(task!.result.artifacts[0]!.id, 1, 'U00001')
    const downloaded = await content.readFile(fileId, 'U00001')
    assert.equal(downloaded.mimeType, 'text/html; charset=utf-8')
    assert.equal(downloaded.bytes.toString('utf8'), markup)
  } finally {
    releaseCompletion()
  }
})

test('a succeeded Run claiming unregistered artifacts projects unverified, not achieved (I-06)', async () => {
  const session = await orchestration.createSession({ userId: 'U00001', title: '成果登记缺口' })
  const created = await orchestration.startRun({
    userId: 'U00001', sessionId: session.id, prompt: '声明成果但未登记', idempotencyKey: randomUUID(),
  })
  assert.ok(created)
  const task = await waitForTask(created.id, 'succeeded')

  // 执行终态仍是 succeeded；业务核验状态独立为 unverified。
  assert.equal(task.status, 'succeeded')
  assert.equal(task.result.execution, 'succeeded')
  assert.equal(task.result.outcome, 'unverified')
  assert.equal(task.result.evidence.artifactsClaimed, 2)
  assert.equal(task.result.evidence.artifactsRegistered, 0)
  assert.equal(
    task.result.pendingItems.some(item => item.kind === 'artifact_registration_gap'),
    true,
  )
  assert.equal(
    task.result.receipts.some(receipt => receipt.kind === 'artifact' && receipt.status === 'missing'),
    true,
  )
  assert.match(task.result.summary, /未验证/)

  const projected = await conversations.getTaskResult(created.id, 'U00001')
  assert.equal(projected?.result.outcome, 'unverified')
  assert.equal(projected?.workspaceId, task.workspaceId)
})

test('artifacts registered by a failed Attempt do not leak into the retried Attempt result (I-06)', async () => {
  const session = await orchestration.createSession({ userId: 'U00001', title: '历史 Attempt 成果隔离' })
  const workspaceDirectory = await mkdtemp(join(tmpdir(), 'dsh-work-artifact-attempt-'))
  await mkdir(join(workspaceDirectory, 'output'))
  await writeFile(join(workspaceDirectory, 'output', '旧Attempt成果.md'), '# 旧 Attempt 成果\n')

  // 第一次 Attempt 在 running 窗口登记成果后失败；重试的当前 Attempt 没有
  // 任何交付物，历史 Attempt 登记的成果不得计入本次交付核验。
  let failAttempt: () => void = () => undefined
  runtime.completionGate = new Promise<void>((resolve) => { failAttempt = resolve })
  try {
    const created = await orchestration.startRun({
      userId: 'U00001', sessionId: session.id, prompt: '登记成果后失败', idempotencyKey: randomUUID(),
    })
    assert.ok(created)
    await waitForTask(created.id, 'running')
    const firstAttemptId = created.currentAttemptId!
    const attempt = await runs.getAttempt('tenant-dsh-work', firstAttemptId)
    const manifest = attempt!.manifest as unknown as RuntimeManifest
    await content.publishRuntimeArtifacts({ manifest, workspaceDirectory })

    failAttempt()
    await waitForTask(created.id, 'failed')

    // 失败 Attempt 的成果版本仍在库（同一 source_run_id），归属 Attempt 1。
    const versions = await database<{ sourceAttemptId: string | null }[]>`
      select source_attempt_id as "sourceAttemptId" from artifact_versions
       where tenant_id = 'tenant-dsh-work' and source_run_id = ${created.id}
    `
    assert.deepEqual(versions.map(row => row.sourceAttemptId), [firstAttemptId])

    await orchestration.retry(created.id, 'U00001')
    const retried = await waitForTask(created.id, 'succeeded')

    assert.notEqual(retried.result.attemptId, firstAttemptId)
    assert.equal(retried.result.execution, 'succeeded')
    assert.equal(retried.result.outcome, 'unverified')
    assert.equal(retried.result.artifacts.length, 0)
    assert.equal(retried.result.evidence.artifactsRegistered, 0)
    assert.equal(
      retried.result.pendingItems.some(item => item.kind === 'no_verified_deliverable'),
      true,
    )

    const projected = await conversations.getTaskResult(created.id, 'U00001')
    assert.equal(projected?.result.outcome, 'unverified')
    assert.equal(projected?.result.artifacts.length, 0)
  } finally {
    failAttempt()
  }
})

test('a follow-up Run snapshots only the preceding messages from its product Session', async () => {
  const session = await orchestration.createSession({ userId: 'U00001', title: 'M3 连续对话上下文' })
  const first = await orchestration.startRun({
    userId: 'U00001', sessionId: session.id, prompt: '先提出需要确认的问题', idempotencyKey: randomUUID(),
  })
  assert.ok(first)
  await waitForTask(first.id, 'succeeded')

  const followUp = await orchestration.startRun({
    userId: 'U00001', sessionId: session.id, prompt: '按序号列出刚才的问题', idempotencyKey: randomUUID(),
  })
  assert.ok(followUp)
  await waitForTask(followUp.id, 'succeeded')
  const attempt = await runs.getAttempt('tenant-dsh-work', followUp.currentAttemptId!)
  const manifest = attempt!.manifest as unknown as RuntimeManifest

  assert.deepEqual(manifest.input.conversation_history, [
    { role: 'user', content: '先提出需要确认的问题' },
    { role: 'assistant', content: 'M3 真实回答' },
  ])
  assert.equal(manifest.input.message, '按序号列出刚才的问题')

  const isolatedSession = await orchestration.createSession({ userId: 'U00001', title: 'M3 上下文隔离' })
  const isolated = await orchestration.startRun({
    userId: 'U00001', sessionId: isolatedSession.id, prompt: '新会话第一条消息', idempotencyKey: randomUUID(),
  })
  assert.ok(isolated)
  await waitForTask(isolated.id, 'succeeded')
  const isolatedAttempt = await runs.getAttempt('tenant-dsh-work', isolated.currentAttemptId!)
  assert.equal((isolatedAttempt!.manifest as unknown as RuntimeManifest).input.conversation_history, undefined)
})

test('conversation history keeps the newest messages within the Manifest limits', async () => {
  const session = await orchestration.createSession({ userId: 'U00001', title: 'M3 历史容量限制' })
  const previous = await runs.createRun({
    tenantId: 'tenant-dsh-work', sessionId: session.id, requestedBy: 'U00001', idempotencyKey: randomUUID(),
  })
  for (let index = 0; index < 13; index++) {
    await conversations.appendMessage({
      sessionId: session.id,
      runId: previous.id,
      role: index % 2 === 0 ? 'user' : 'assistant',
      content: `消息-${index}`,
    })
  }
  const target = await runs.createRun({
    tenantId: 'tenant-dsh-work', sessionId: session.id, requestedBy: 'U00001', idempotencyKey: randomUUID(),
  })
  const messageBounded = await conversations.getConversationHistory(session.id, target.id)
  assert.equal(messageBounded.length, 12)
  assert.equal(messageBounded[0]?.content, '消息-1')
  assert.equal(messageBounded.at(-1)?.content, '消息-12')

  await database`delete from messages where tenant_id = 'tenant-dsh-work' and session_id = ${session.id}`
  for (let index = 0; index < 6; index++) {
    await conversations.appendMessage({
      sessionId: session.id,
      runId: previous.id,
      role: index % 2 === 0 ? 'user' : 'assistant',
      content: `${'x'.repeat(4_990)}消息-${index}`,
    })
  }
  const characterTarget = await runs.createRun({
    tenantId: 'tenant-dsh-work', sessionId: session.id, requestedBy: 'U00001', idempotencyKey: randomUUID(),
  })
  const characterBounded = await conversations.getConversationHistory(session.id, characterTarget.id)
  assert.equal(characterBounded.reduce((total, message) => total + message.content.length, 0), 24_000)
  assert.equal(characterBounded.at(-1)?.content.endsWith('消息-5'), true)
})

test('compilation failure converges the Run instead of leaving it queued without an Attempt', async () => {
  const session = await orchestration.createSession({ userId: 'U00001', title: '启动失败收敛' })
  assert.ok(session.agentVersionId)
  const models = new ModelGovernanceService(new PostgresModelGovernanceRepository(database))
  const resource = (content: string) => ({ path: 'reference.txt', content, size: content.length, sha256: createHash('sha256').update(content).digest('hex') })
  const snapshot: RuntimeAgentSnapshot = {
    modelRequirements: [],
    versionId: session.agentVersionId, systemPrompt: 'Read the selected Skill resources and answer the employee faithfully.',
    skills: ['first@1.0.0', 'second@1.0.0'],
    skillInstructions: ['first', 'second'].map(id => ({ id, version: '1.0.0', instructions: 'Read the packaged resources and summarize their contents.', tools: [], files: [resource('x'.repeat(600 * 1024))] })),
    coveringSkills: [], agentRecommendationEnabled: false, skillCreationEnabled: false, askUserEnabled: false, planningEnabled: false,
    runtimeTools: [], projectTasksEnabled: false, mcpConnections: [], approvalMode: 'risk_based', maxOutputBytes: 65536, maxToolCalls: 20, timeoutSeconds: 300,
  }
  snapshot.skillInstructions[0]!.files = [resource('x'.repeat(1024 * 1024 + 1))]
  const failing = new RunOrchestrationService(runs, conversations, models, runtime, undefined, undefined, {
    getRuntimeSnapshot: async () => snapshot,
  } as unknown as PostgresAgentService)
  const request = { userId: 'U00001', sessionId: session.id, prompt: '编译前置策略无效', idempotencyKey: randomUUID() }
  await assert.rejects(failing.startRun(request), /单个 Skill 资源合计超过 1 MB/)
  const [run] = await database<{ id: string; status: string; attempt: string | null }[]>`
    select id, status, current_attempt_id as attempt from runs where session_id = ${session.id}
  `
  assert.equal(run?.status, 'failed')
  assert.equal(run?.attempt, null)
  assert.equal((await failing.startRun(request))?.id, run?.id)
  assert.equal((await failing.startRun(request))?.status, 'failed')
  snapshot.skillInstructions[0]!.files = [resource('x'.repeat(600 * 1024))]
  const combined = await failing.startRun({ ...request, idempotencyKey: randomUUID() })
  assert.ok(combined)
  await waitForTask(combined.id, 'succeeded')
  const attempt = await runs.getAttempt('tenant-dsh-work', combined.currentAttemptId!)
  const manifest = attempt!.manifest as unknown as RuntimeManifest
  assert.equal(manifest.agent_configuration.skill_instructions.length, 2)
  assert.equal(manifest.agent_configuration.skill_instructions.reduce((total, skill) => total + skill.files![0]!.content!.length, 0), 1200 * 1024)
})

test('an Agent-bound model is pinned into the Attempt; when unavailable the run is refused, not moved to the default', async () => {
  const session = await orchestration.createSession({ userId: 'U00001', title: 'Agent 指定模型' })
  assert.ok(session.agentVersionId)
  const models = new ModelGovernanceService(new PostgresModelGovernanceRepository(database))
  const fallback = await models.resolveDefaultRoute()
  const [agent] = await database<{ id: string }[]>`select agent_id as id from agent_versions where id = ${session.agentVersionId}`
  await database`
    insert into credential_refs (id, tenant_id, backend, external_ref, status) values ('credential-bound', 'tenant-dsh-work', 'dsh-managed', 'BOUND_KEY', 'configured')
  `
  await database`
    insert into model_providers (id, tenant_id, key, name, provider_type, trust_level, base_url, status, credential_ref_id)
    values ('provider-bound', 'tenant-dsh-work', 'bound-vendor', '指定厂商', 'openai-completions', 'external', 'https://bound.example.com/v1', 'active', 'credential-bound')
  `
  await database`
    insert into provider_models (id, tenant_id, provider_id, model_key, display_name, capabilities, status)
    values ('model-bound', 'tenant-dsh-work', 'provider-bound', 'qwen-bound', '指定模型', '["text"]'::jsonb, 'active')
  `
  await database`update agents set provider_model_id = 'model-bound' where id = ${agent!.id}`
  const service = new RunOrchestrationService(runs, conversations, models, runtime, undefined, undefined, {
    getRuntimeSnapshot: async (): Promise<RuntimeAgentSnapshot> => ({
      agentId: agent!.id, versionId: session.agentVersionId!, modelRequirements: [],
      systemPrompt: '请根据当前授权范围内的信息回答用户问题，并标注结论依据。',
      skills: [], skillInstructions: [], coveringSkills: [], runtimeTools: ['web_search'], projectTasksEnabled: false, agentRecommendationEnabled: false, skillCreationEnabled: false, askUserEnabled: false, planningEnabled: false, mcpConnections: [],
      approvalMode: 'risk_based', maxOutputBytes: 65536, maxToolCalls: 20, timeoutSeconds: 300,
    }),
  } as unknown as PostgresAgentService)
  const submit = () => service.startRun({ userId: 'U00001', sessionId: session.id, prompt: '使用指定模型回答', idempotencyKey: randomUUID() })
  try {
    const run = await submit()
    assert.ok(run)
    await waitForTask(run.id, 'succeeded')
    const attempt = await runs.getAttempt('tenant-dsh-work', run.currentAttemptId!)
    const manifest = attempt!.manifest as unknown as RuntimeManifest
    assert.equal(manifest.model_route?.model_key, 'qwen-bound')
    assert.equal(manifest.model_route?.base_url, 'https://bound.example.com/v1')
    assert.equal(manifest.model_route_id, `agent-model:${agent!.id}`)
    assert.equal(manifest.tools.some(tool => tool.id === 'web_search'), false, '联网搜索按指定的模型判断')
    assert.equal(manifest.unavailable_tools?.some(item => item.tool === 'web_search'), true)

    await database`update provider_models set status = 'disabled' where id = 'model-bound'`
    await assert.rejects(submit(), { code: 'MODEL_ROUTE_NOT_READY' })

    await database`update agents set provider_model_id = null where id = ${agent!.id}`
    const followed = await submit()
    assert.ok(followed)
    await waitForTask(followed.id, 'succeeded')
    const next = await runs.getAttempt('tenant-dsh-work', followed.currentAttemptId!)
    assert.equal((next!.manifest as unknown as RuntimeManifest).model_route?.model_key, fallback.modelKey)
  } finally {
    await database`update agents set provider_model_id = null where id = ${agent!.id}`
  }
})

test('model admission rejects employee, automation and release trial preparation without ghost Attempts', async t => {
  const models = new ModelGovernanceService(new PostgresModelGovernanceRepository(database))
  const route = await models.resolveDefaultRoute()
  try {
    for (const stage of ['model', 'runtime'] as const) {
      await database`update provider_models set capabilities = ${database.json(stage === 'model' ? [] : ['structured-output'])}
        where tenant_id = 'tenant-dsh-work' and id = ${route.modelId}`
      for (const purpose of ['employee', 'automation', 'trial'] as const) {
        await t.test(`${purpose}: ${stage} mismatch`, async () => {
          const session = await orchestration.createSession({ userId: 'U00001', title: `模型准入 ${purpose} ${stage}` })
          assert.ok(session.agentVersionId)
          const snapshot: RuntimeAgentSnapshot = {
            versionId: session.agentVersionId, modelRequirements: ['structured-output'],
            systemPrompt: '请根据当前授权范围内的信息回答用户问题，并标注结论依据。',
            skills: [], skillInstructions: [], coveringSkills: [], runtimeTools: [], projectTasksEnabled: false, agentRecommendationEnabled: false, skillCreationEnabled: false, askUserEnabled: false, planningEnabled: false, mcpConnections: [],
            approvalMode: 'risk_based',
            maxOutputBytes: 65536, maxToolCalls: 20, timeoutSeconds: 300,
          }
          const service = new RunOrchestrationService(runs, conversations, models, runtime, undefined, undefined, {
            getRuntimeSnapshot: async () => snapshot,
          } as unknown as PostgresAgentService)
          const submit = async () => {
            if (purpose === 'trial') return service.startReleaseTrialCase({ userId: 'U00001', sessionId: session.id, agentVersionId: session.agentVersionId!, message: '测试能力准入', idempotencyKey: randomUUID() })
            if (purpose === 'employee') return service.startRun({ userId: 'U00001', sessionId: session.id, prompt: '测试能力准入', idempotencyKey: randomUUID() })
            const run = await runs.createRun({ tenantId: 'tenant-dsh-work', sessionId: session.id, requestedBy: 'U00001', idempotencyKey: randomUUID() })
            return service.dispatchAutomation(run, { userId: 'U00001', workspaceId: session.workspaceId, agentVersionId: session.agentVersionId!, prompt: '测试能力准入', fileIds: [], attemptId: `attempt-${randomUUID()}` })
          }
          await assert.rejects(submit(), { code: stage === 'model' ? 'MODEL_CAPABILITY_MISMATCH' : 'MODEL_CAPABILITY_UNAVAILABLE' })
          const [run] = await database<{ status: string; attempt: string | null; count: number }[]>`
            select r.status, r.current_attempt_id as attempt, (select count(*)::integer from run_attempts a where a.run_id = r.id) as count
              from runs r where r.session_id = ${session.id}
          `
          assert.equal(run?.status, 'failed')
          assert.equal(run?.attempt, null)
          assert.equal(run?.count, 0)
        })
      }
    }
  } finally {
    await database`update provider_models set capabilities = ${database.json(route.modelCapabilities)} where tenant_id = 'tenant-dsh-work' and id = ${route.modelId}`
  }
})

test('restart recovery rejects pinned model requirements when the current Runtime cannot verify them', async () => {
  const session = await orchestration.createSession({ userId: 'U00001', title: '恢复模型能力校验' })
  const [source] = await database<{ manifest: RuntimeManifest }[]>`
    select manifest from run_attempts where tenant_id = 'tenant-dsh-work' and status = 'succeeded' order by created_at limit 1
  `
  assert.ok(source)
  const run = await runs.createRun({ tenantId: 'tenant-dsh-work', sessionId: session.id, requestedBy: 'U00001', idempotencyKey: randomUUID() })
  const attemptId = `attempt-${randomUUID()}`
  const budget = await tasks.getBudgetSnapshot('tenant-dsh-work', run.taskId)
  assert.ok(budget)
  const manifest = {
    ...source.manifest,
    run_id: run.id,
    attempt_id: attemptId,
    task_id: run.taskId,
    session_id: session.id,
    model_requirements: ['long-context'],
    budget: {
      ...source.manifest.budget,
      scope_task_id: budget.budgetScopeTaskId,
      cumulative_limits: {
        max_duration_ms: budget.limits.maxDurationMs,
        max_tool_calls: budget.limits.maxToolCalls,
        max_output_bytes: budget.limits.maxOutputBytes,
      },
    },
  } as RuntimeManifest
  const compiled = compileRuntimeManifest(manifest)
  const route = await new ModelGovernanceService(new PostgresModelGovernanceRepository(database)).resolveDefaultRoute()
  await runs.createAttempt({ tenantId: 'tenant-dsh-work', runId: run.id, attemptId, runtimeId: 'runtime-local-01',
    manifest: JSON.parse(compiled.canonicalJson), manifestSha256: compiled.sha256,
    modelRouteSnapshot: JSON.parse(JSON.stringify({ ...route, modelCapabilities: ['long-context'] })),
  })
  await orchestration.recoverAfterServiceRestart()
  await waitForTask(run.id, 'failed')
  const attempt = await runs.getAttempt('tenant-dsh-work', attemptId)
  assert.equal(attempt?.status, 'failed')
  assert.equal(attempt?.errorCode, 'MODEL_CAPABILITY_UNAVAILABLE')
  assert.equal(runtime.status(run.id), undefined, '不可恢复的能力不得启动 Worker')
})

test('PF-02 restart recovery upgrades a queued pre-budget Manifest before Runtime execution', async () => {
  const session = await orchestration.createSession({ userId: 'U00001', title: '恢复旧版预算清单' })
  const [source] = await database<{ manifest: RuntimeManifest }[]>`
    select manifest from run_attempts where tenant_id = 'tenant-dsh-work' and status = 'succeeded' order by created_at limit 1
  `
  assert.ok(source)
  const run = await runs.createRun({
    tenantId: 'tenant-dsh-work', sessionId: session.id, requestedBy: 'U00001', idempotencyKey: randomUUID(),
  })
  await conversations.appendMessage({
    sessionId: session.id, runId: run.id, role: 'user', content: '恢复升级前排队任务',
  })
  const attemptId = `attempt-${randomUUID()}`
  const manifest = structuredClone(source.manifest)
  manifest.run_id = run.id
  manifest.attempt_id = attemptId
  manifest.task_id = run.taskId
  manifest.session_id = session.id
  manifest.workspace_id = 'ws-personal-U00001'
  manifest.user_context.user_id = 'U00001'
  manifest.budget = {
    ...manifest.budget,
    scope_task_id: run.taskId,
    cumulative_limits: { max_duration_ms: null, max_tool_calls: null, max_output_bytes: null },
  }
  const compiled = compileRuntimeManifest(manifest)
  await runs.createAttempt({
    tenantId: run.tenantId, runId: run.id, attemptId, runtimeId: 'runtime-local-01',
    manifest: JSON.parse(compiled.canonicalJson), manifestSha256: compiled.sha256,
    modelRouteSnapshot: {},
  })
  await database`update run_attempts set manifest = manifest - 'budget' where tenant_id = 'tenant-dsh-work' and id = ${attemptId}`

  await orchestration.recoverAfterServiceRestart()
  await waitForTask(run.id, 'succeeded')
  const usage = await tasks.getBudgetView('tenant-dsh-work', run.taskId)
  assert.equal(usage?.attempts.find(item => item.attemptId === attemptId)?.status, 'settled')
  const upgraded = await runs.getAttempt('tenant-dsh-work', attemptId)
  assert.ok((upgraded?.manifest as RuntimeManifest | undefined)?.budget)
  assert.equal(upgraded?.manifestSha256, compileRuntimeManifest(upgraded!.manifest as unknown as RuntimeManifest).sha256)
})

test('cancel and retry keep one Run and create a new immutable Attempt', async () => {
  const session = await orchestration.createSession({ userId: 'U00001', title: 'M3 取消重试' })
  const contextRun = await orchestration.startRun({
    userId: 'U00001', sessionId: session.id, prompt: '重试前的上下文', idempotencyKey: randomUUID(),
  })
  assert.ok(contextRun)
  await waitForTask(contextRun.id, 'succeeded')
  const created = await orchestration.startRun({
    userId: 'U00001', sessionId: session.id, prompt: '等待取消', idempotencyKey: randomUUID(), clientTerminal: 'dingtalk-mobile',
  })
  assert.ok(created)
  await waitForTask(created.id, 'running')
  await orchestration.cancel(created.id, 'U00001')
  await waitForTask(created.id, 'cancelled')
  // 本人重新运行在原 Run 上增加 Attempt，终端沿用发起时的终端（UO-S1）。
  await orchestration.retry(created.id, 'U00001', undefined, 'desktop-browser')
  await waitForTask(created.id, 'succeeded')
  const [terminals] = await database<{ created: string | null; context: string | null }[]>`
    select (select client_terminal from runs where id = ${created.id}) as created,
           (select client_terminal from runs where id = ${contextRun.id}) as context
  `
  assert.deepEqual(terminals, { created: 'dingtalk-mobile', context: 'none' })
  const [count] = await database<{ count: number }[]>`
    select count(*)::integer as count from run_attempts
     where tenant_id = 'tenant-dsh-work' and run_id = ${created.id}
  `
  assert.equal(count?.count, 2)
  const attempts = await database<{ manifest: RuntimeManifest }[]>`
    select manifest from run_attempts
     where tenant_id = 'tenant-dsh-work' and run_id = ${created.id}
     order by attempt_no
  `
  const expectedHistory = [
    { role: 'user', content: '重试前的上下文' },
    { role: 'assistant', content: 'M3 真实回答' },
  ]
  assert.deepEqual(attempts[0]?.manifest.input.conversation_history, expectedHistory)
  assert.deepEqual(attempts[1]?.manifest.input.conversation_history, expectedHistory)
})

test('generic retry rejects a historical delegated Task', async () => {
  const task = await tasks.createTask({
    tenantId: 'tenant-dsh-work', requestedBy: 'U00001', sourceType: 'delegation',
    sourceRef: 'task-parent-retry-guard', correlationKey: `delegation-retry-guard-${randomUUID()}`,
    workspaceId: 'ws-personal-U00001',
  })
  const run = await runs.createRun({
    tenantId: 'tenant-dsh-work', taskId: task.id, sessionId: null,
    workspaceId: task.workspaceId, requestedBy: task.requestedBy,
    idempotencyKey: `delegation-retry-guard-${randomUUID()}`,
  })
  await runs.transitionRun('tenant-dsh-work', run.id, 'cancelled')

  await assert.rejects(
    orchestration.retry(run.id, 'U00001'),
    /委派子任务不支持重试/,
  )
  assert.equal((await runs.getRun('tenant-dsh-work', run.id))?.currentAttemptId, null)
})

test('a retry continues from the partial output preserved by a timed-out Attempt', async () => {
  const session = await orchestration.createSession({ userId: 'U00001', title: 'M3 超时续跑' })
  const created = await orchestration.startRun({
    userId: 'U00001', sessionId: session.id, prompt: '超时中断保留部分回答', idempotencyKey: randomUUID(),
  })
  assert.ok(created)
  await waitForTask(created.id, 'failed')
  const failedTask = await conversations.getTask(created.id, 'U00001')
  assert.match(failedTask?.messages.at(-1)?.content ?? '', /中断前的部分回答/)
  assert.match(failedTask?.messages.at(-1)?.content ?? '', /执行超时中断/)
  assert.equal(failedTask?.result.error?.code, 'RUN_TIMEOUT')
  // I-06：失败执行的核验状态为 not_achieved，结构化错误收敛在结果外层。
  assert.equal(failedTask?.result.outcome, 'not_achieved')
  assert.equal(failedTask?.result.execution, 'failed')

  await orchestration.retry(created.id, 'U00001')
  await waitForTask(created.id, 'succeeded')
  const attempts = await database<{ manifest: RuntimeManifest }[]>`
    select manifest from run_attempts
     where tenant_id = 'tenant-dsh-work' and run_id = ${created.id}
     order by attempt_no
  `
  assert.equal(attempts.length, 2)
  const retriedHistory = attempts[1]?.manifest.input.conversation_history ?? []
  // 顺序：原始用户问题 → 已提交的部分回答 → 续写指令作为 manifest message
  assert.equal(retriedHistory.at(-2)?.role, 'user')
  assert.match(retriedHistory.at(-2)?.content ?? '', /超时中断保留部分回答/)
  assert.equal(retriedHistory.at(-1)?.role, 'assistant')
  assert.match(retriedHistory.at(-1)?.content ?? '', /中断前的部分回答/)
  assert.match(attempts[1]?.manifest.input.message ?? '', /从已有内容的断点处继续/)
  assert.equal(attempts[0]?.manifest.input.message, '超时中断保留部分回答')
})

test('unknown MCP effect appears in every result projection and blocks generic retry', async () => {
  const session = await orchestration.createSession({ userId: 'U00001', title: 'MCP 未知效果重试门禁' })
  const created = await orchestration.startRun({
    userId: 'U00001', sessionId: session.id, prompt: '超时中断保留部分回答', idempotencyKey: randomUUID(),
  })
  assert.ok(created)
  await waitForTask(created.id, 'failed')
  const original = await runs.getRun('tenant-dsh-work', created.id)
  assert.ok(original?.currentAttemptId)
  const connectorId = `connector-mcp-test-${randomUUID()}`
  await database`
    insert into connectors (
      id, tenant_id, key, name, connector_type, status, system, protocol,
      endpoint, auth_type, scope_description, created_by
    ) values (
      ${connectorId}, 'tenant-dsh-work', ${connectorId}, 'MCP 未知效果测试', 'mcp', 'healthy',
      'MCP', 'mcp', 'http://127.0.0.1:54418/mcp', 'none', '隔离测试', 'U00001'
    )
  `
  await database`
    insert into mcp_invocation_audits (
      id, tenant_id, run_id, attempt_id, connector_id, actor_user_id,
      call_id, capability_name, parameter_digest, result
    ) values (
      ${`mcp-audit-${randomUUID()}`}, 'tenant-dsh-work', ${created.id}, ${original.currentAttemptId},
      ${connectorId}, 'U00001', ${`call-${randomUUID()}`}, 'put_receipt', ${'a'.repeat(64)}, 'unknown'
    )
  `

  const task = await conversations.getTask(created.id, 'U00001')
  assert.equal(task?.result.pendingItems.some(item => item.kind === 'external_effect_unknown'), true)
  assert.equal(task?.result.error?.retryable, false)
  const standalone = await conversations.getTaskResult(created.id, 'U00001')
  assert.equal(standalone?.result.pendingItems.some(item => item.kind === 'external_effect_unknown'), true)
  const outcomes = await conversations.getTaskResultOutcomes([created.id])
  assert.equal(outcomes.get(created.id), 'not_achieved')
  await assert.rejects(orchestration.retry(created.id, 'U00001'), /外部操作结果可能未确定/)
  await database`update mcp_invocation_audits set resolved_result = 'success' where run_id = ${created.id}`
  const applied = await conversations.getTask(created.id, 'U00001')
  assert.equal(applied?.result.pendingItems.some(item => item.kind === 'external_effect_applied'), true)
  assert.equal(applied?.result.error?.retryable, false)
  await assert.rejects(orchestration.retry(created.id, 'U00001'), /已确认生效/)
  await database`update mcp_invocation_audits set resolved_result = null where run_id = ${created.id}`
  const [count] = await database<{ count: number }[]>`
    select count(*)::integer as count from run_attempts
     where tenant_id = 'tenant-dsh-work' and run_id = ${created.id}
  `
  assert.equal(count?.count, 1)

  const completed = await orchestration.startRun({
    userId: 'U00001', sessionId: session.id, prompt: '查询已完成但外部效果未知', idempotencyKey: randomUUID(),
  })
  assert.ok(completed)
  await waitForTask(completed.id, 'succeeded')
  const completedRun = await runs.getRun('tenant-dsh-work', completed.id)
  assert.ok(completedRun?.currentAttemptId)
  await database`
    insert into mcp_invocation_audits (
      id, tenant_id, run_id, attempt_id, connector_id, actor_user_id,
      call_id, capability_name, parameter_digest, result
    ) values (
      ${`mcp-audit-${randomUUID()}`}, 'tenant-dsh-work', ${completed.id}, ${completedRun.currentAttemptId},
      ${connectorId}, 'U00001', ${`call-${randomUUID()}`}, 'put_receipt', ${'b'.repeat(64)}, 'unknown'
    )
  `
  const completedOutcomes = await conversations.getTaskResultOutcomes([completed.id])
  assert.equal(completedOutcomes.get(completed.id), 'unverified')
})

test('platform write effect blocks generic retry until reconciled as not applied', async () => {
  const start = async (prompt: string) => {
    const session = await orchestration.createSession({ userId: 'U00001', title: '平台写操作重试门禁' })
    const created = await orchestration.startRun({ userId: 'U00001', sessionId: session.id, prompt, idempotencyKey: randomUUID() })
    assert.ok(created)
    return created.id
  }
  const register = async (runId: string) => {
    const run = await runs.getRun('tenant-dsh-work', runId)
    assert.ok(run?.currentAttemptId)
    const { operation } = await tasks.acceptOperation({
      tenantId: 'tenant-dsh-work', taskId: run.taskId, runId, attemptId: run.currentAttemptId,
      operationKey: `tool:${runId}`, actionType: 'platform-tool-write', actionRef: 'project_task_create',
      parameterDigest: taskOperationParameterDigest({ runId }), receipt: { callId: 'call-1' },
    })
    return operation
  }
  const settle = (operationId: string, status: 'completed' | 'unknown', receipt: Record<string, string>) =>
    tasks.resolveOperation({ tenantId: 'tenant-dsh-work', operationId, status, receipt })
  const reconcile = async (operation: { id: string; taskId: string }, body: Record<string, unknown>) => {
    const response = await fetch(`${apiBaseUrl}/api/admin/v1/task-executions/${operation.taskId}/operations/${operation.id}/resolve`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    })
    assert.equal(response.status, 200)
  }
  const effects = async (runId: string) => {
    const task = await conversations.getTask(runId, 'U00001')
    return task?.result.pendingItems.map(item => item.kind).filter(kind => kind.startsWith('external_effect_'))
  }
  const failedPrompt = '超时中断保留部分回答'

  // 取消时写入仍在处理：执行中不提示，取消后按效果未知拦截；直接核对为已生效后继续拦截。
  const cancelled = await start('等待取消')
  await waitForTask(cancelled, 'running')
  const inFlight = await register(cancelled)
  assert.deepEqual(await effects(cancelled), [])
  await orchestration.cancel(cancelled, 'U00001')
  await waitForTask(cancelled, 'cancelled')
  assert.deepEqual(await effects(cancelled), ['external_effect_unknown'])
  await assert.rejects(orchestration.retry(cancelled, 'U00001'), /外部操作结果可能未确定/)
  await reconcile(inFlight, { status: 'completed', receipt: { note: '已落库' } })
  // 同一核对结果重复提交仍是幂等的。
  await reconcile(inFlight, { status: 'completed', receipt: { note: '已落库' } })
  assert.deepEqual(await effects(cancelled), ['external_effect_applied'])
  await assert.rejects(orchestration.retry(cancelled, 'U00001'), /已确认生效/)

  const applied = await start(failedPrompt)
  await waitForTask(applied, 'failed')
  const appliedOperation = await register(applied)
  await settle(appliedOperation.id, 'unknown', { reason: 'timeout' })
  await assert.rejects(orchestration.retry(applied, 'U00001'), /外部操作结果可能未确定/)
  await reconcile(appliedOperation, { status: 'completed', receipt: { reconciled: 'false' } })
  assert.deepEqual(await effects(applied), ['external_effect_applied'])
  assert.equal((await conversations.getTask(applied, 'U00001'))?.result.error?.retryable, false)
  await assert.rejects(orchestration.retry(applied, 'U00001'), /已确认生效/)

  // 核对为未生效，或工具自己正常写完后运行才失败：可以重试。
  const notApplied = await start(failedPrompt)
  await waitForTask(notApplied, 'failed')
  const notAppliedOperation = await register(notApplied)
  await settle(notAppliedOperation.id, 'unknown', { reason: 'timeout' })
  await reconcile(notAppliedOperation, { status: 'failed', receipt: { note: '未落库' }, errorCode: 'NOT_EXECUTED' })
  const finished = await start(failedPrompt)
  await waitForTask(finished, 'failed')
  await settle((await register(finished)).id, 'completed', { result: 'ok' })
  assert.equal((await register(notApplied)).id, notAppliedOperation.id, '同一 Attempt 内不重新登记')
  for (const runId of [notApplied, finished]) {
    assert.deepEqual(await effects(runId), [])
    await orchestration.retry(runId, 'U00001')
    await waitForTask(runId, 'succeeded')
  }
  // 重试中参数相同的写入：确认未生效的重新执行并保留旧记录，已完成的只返回原回执。
  const reaccepted = await register(notApplied)
  assert.notEqual(reaccepted.id, notAppliedOperation.id)
  assert.equal(reaccepted.status, 'accepted')
  assert.equal((await tasks.getOperation('tenant-dsh-work', notAppliedOperation.id))?.status, 'failed')
  assert.equal((await register(notApplied)).id, reaccepted.id)
  assert.equal((await register(finished)).status, 'completed')
})

test('MCP Attempt cannot retry until its invocation audit is finalized', async () => {
  const session = await orchestration.createSession({ userId: 'U00001', title: 'MCP 撤权审计竞态' })
  const created = await orchestration.startRun({
    userId: 'U00001', sessionId: session.id, prompt: '超时中断保留部分回答', idempotencyKey: randomUUID(),
  })
  assert.ok(created)
  await waitForTask(created.id, 'failed')
  const run = await runs.getRun('tenant-dsh-work', created.id)
  assert.ok(run?.currentAttemptId)
  await database`
    update run_attempts
       set error_code = 'AUTHORIZATION_REVOKED',
           manifest = jsonb_set(manifest, '{mcp_connections}', '[{"connector_id":"connector-mcp-test"}]'::jsonb)
     where tenant_id = 'tenant-dsh-work' and id = ${run.currentAttemptId}
  `

  assert.equal(await conversations.hasUnresolvedExternalEffects(run.id, run.currentAttemptId), false)
  assert.equal(await conversations.isMcpInvocationAuditFinalized(run.id, run.currentAttemptId), false)
  await assert.rejects(orchestration.retry(run.id, 'U00001'), /外部操作结果可能未确定/)
  const [count] = await database<{ count: number }[]>`
    select count(*)::integer as count from run_attempts
     where tenant_id = 'tenant-dsh-work' and run_id = ${run.id}
  `
  assert.equal(count?.count, 1)

  await database`
    update run_attempts set mcp_audit_finalized_at = now()
     where tenant_id = 'tenant-dsh-work' and id = ${run.currentAttemptId}
  `
  await orchestration.retry(run.id, 'U00001')
  await waitForTask(run.id, 'succeeded')
  const [afterFinalization] = await database<{ count: number }[]>`
    select count(*)::integer as count from run_attempts
     where tenant_id = 'tenant-dsh-work' and run_id = ${run.id}
  `
  assert.equal(afterFinalization?.count, 2)
})

test('deleting a conversation archives it only after active Runs stop', async () => {
  const session = await orchestration.createSession({ userId: 'U00001', title: 'M3 删除对话' })
  const created = await orchestration.startRun({
    userId: 'U00001', sessionId: session.id, prompt: '等待取消', idempotencyKey: randomUUID(),
  })
  assert.ok(created)
  await waitForTask(created.id, 'running')

  await assert.rejects(
    conversations.archiveSession(session.id, 'U00001'),
    /请先停止当前运行/,
  )

  await orchestration.cancel(created.id, 'U00001')
  await waitForTask(created.id, 'cancelled')
  const archived = await conversations.archiveSession(session.id, 'U00001')

  assert.deepEqual(archived, { sessionId: session.id, title: 'M3 删除对话', archived: true, removedFromHistory: true, physicalDeletion: false })
  assert.equal(await conversations.getTask(created.id, 'U00001'), null)
  assert.equal((await conversations.listTasks('U00001')).some(task => task.sessionId === session.id), false)
  await assert.rejects(conversations.requireSession(session.id, 'U00001'), /不存在或不可访问/)
})

test('archiving a conversation and creating a Run are serialized by the Session lock', async () => {
  const session = await orchestration.createSession({ userId: 'U00001', title: 'M3 删除并发保护' })
  const archive = beginSessionArchive(session.id)

  await archive.checkedActiveRuns
  const rejectedCreation = assert.rejects(
    runs.createRun({
      tenantId: 'tenant-dsh-work',
      sessionId: session.id,
      requestedBy: 'U00001',
      idempotencyKey: randomUUID(),
    }),
    /Session 不存在或不可访问/,
  )
  archive.continueArchive()
  await archive.done
  await rejectedCreation

  const [persisted] = await database<{ count: number }[]>`
    select count(*)::integer as count from runs
     where tenant_id = 'tenant-dsh-work' and session_id = ${session.id}
  `
  assert.equal(persisted?.count, 0)
})

test('archiving a conversation and retrying a Run are serialized by the Session lock', async () => {
  const session = await orchestration.createSession({ userId: 'U00001', title: 'M3 重试并发保护' })
  const run = await runs.createRun({
    tenantId: 'tenant-dsh-work',
    sessionId: session.id,
    requestedBy: 'U00001',
    idempotencyKey: randomUUID(),
  })
  await runs.transitionRun(run.tenantId, run.id, 'cancelled')
  const archive = beginSessionArchive(session.id)

  await archive.checkedActiveRuns
  const rejectedAttempt = assert.rejects(
    runs.createAttempt({
      tenantId: run.tenantId,
      runId: run.id,
      manifest: { runId: run.id },
      manifestSha256: 'c'.repeat(64),
      modelRouteSnapshot: {},
    }),
    /所属 Session 已归档/,
  )
  archive.continueArchive()
  await archive.done
  await rejectedAttempt

  assert.equal((await runs.getRun(run.tenantId, run.id))?.status, 'cancelled')
  const [persisted] = await database<{ count: number }[]>`
    select count(*)::integer as count from run_attempts
     where tenant_id = 'tenant-dsh-work' and run_id = ${run.id}
  `
  assert.equal(persisted?.count, 0)
})

test('file safety gate blocks executable signatures and Tool audit is persisted', async () => {
  await assert.rejects(
    content.storeWorkspaceFile('ws-supply', '伪装文档.md', 'text/markdown', Buffer.from('MZ unsafe executable'), 'U00001'),
    /安全检查未通过/,
  )
  const run = await database<{ runId: string; attemptId: string }[]>`
    select r.id as "runId", a.id as "attemptId" from runs r
    join run_attempts a on a.tenant_id = r.tenant_id and a.run_id = r.id
    where r.tenant_id = 'tenant-dsh-work' and r.status = 'succeeded'
    order by r.created_at desc limit 1
  `
  const target = run[0]
  assert.ok(target)
  await operations.recordToolAudit({
    runId: target.runId,
    attemptId: target.attemptId,
    traceId: `trace-${target.runId}`,
    metadata: { tool_name: 'read', data_scope: 'workspace' },
  })
  const [count] = await database<{ count: number }[]>`
    select count(*)::integer as count from tool_audit_logs
     where tenant_id = 'tenant-dsh-work' and run_id = ${target.runId}
  `
  assert.ok((count?.count ?? 0) >= 1)
})

async function waitForTask(runId: string, expected: 'running' | 'succeeded' | 'cancelled' | 'failed') {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    const task = await conversations.getTask(runId, 'U00001')
    if (task?.status === expected) return task
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(`等待 Run 状态超时：${expected}`)
}

async function waitForRun(runId: string, expected: 'running' | 'succeeded' | 'cancelled' | 'failed') {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    const run = await runs.getRun('tenant-dsh-work', runId)
    if (run?.status === expected) return run
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(`等待无 Session Run 状态超时：${expected}`)
}

function beginSessionArchive(sessionId: string) {
  let notifyChecked: () => void = () => undefined
  let continueArchive: () => void = () => undefined
  const checkedActiveRuns = new Promise<void>((resolve) => { notifyChecked = resolve })
  const continueSignal = new Promise<void>((resolve) => { continueArchive = resolve })
  const done = database.begin(async (transaction) => {
    await transaction`
      select w.id from sessions s
      join workspaces w on w.tenant_id = s.tenant_id and w.id = s.workspace_id
       where s.tenant_id = 'tenant-dsh-work' and s.id = ${sessionId}
       for update of w
    `
    await transaction`
      select id from sessions
       where tenant_id = 'tenant-dsh-work' and id = ${sessionId}
       for update
    `
    const [activeRun] = await transaction<{ id: string }[]>`
      select id from runs
       where tenant_id = 'tenant-dsh-work' and session_id = ${sessionId}
         and status in ('queued', 'running', 'waiting', 'cancel_requested')
       limit 1
    `
    if (activeRun) throw new Error(`测试前置条件失败，仍有活动 Run：${activeRun.id}`)
    notifyChecked()
    await continueSignal
    await transaction`
      update sessions set status = 'archived', last_active_at = now()
       where tenant_id = 'tenant-dsh-work' and id = ${sessionId}
    `
  })
  return { checkedActiveRuns, continueArchive, done }
}

interface Execution {
  manifest: RuntimeManifest
  events: RuntimeEvent[]
  listeners: Set<RuntimeEventListener>
  snapshot: RuntimeExecutionSnapshot
  resolve: (snapshot: RuntimeExecutionSnapshot) => void
  done: Promise<RuntimeExecutionSnapshot>
  completionGate: Promise<void> | null
}

class DeterministicRuntime implements AgentRuntimePort {
  private readonly executions = new Map<string, Execution>()
  private readonly attemptCounts = new Map<string, number>()
  /** 测试闸门：设置后由下一次 execute 消费（随执行记录走并置空），该执行停在 running 直到放行。 */
  completionGate: Promise<void> | null = null

  async execute(manifest: RuntimeManifest): Promise<RuntimeExecutionHandle> {
    let resolveDone: (snapshot: RuntimeExecutionSnapshot) => void = () => undefined
    const done = new Promise<RuntimeExecutionSnapshot>((resolve) => { resolveDone = resolve })
    const now = new Date().toISOString()
    const snapshot: RuntimeExecutionSnapshot = {
      runId: manifest.run_id, attemptId: manifest.attempt_id, status: 'queued', acceptedAt: now,
      startedAt: null, endedAt: null, manifestSha256: 'test', attemptDirectory: '/tmp/test',
      errorCode: null, errorMessage: null,
    }
    const execution: Execution = { manifest, events: [], listeners: new Set(), snapshot, resolve: resolveDone, done, completionGate: this.completionGate }
    this.completionGate = null
    this.executions.set(manifest.run_id, execution)
    const count = (this.attemptCounts.get(manifest.run_id) ?? 0) + 1
    this.attemptCounts.set(manifest.run_id, count)
    this.emit(execution, 'run.queued', '已排队')
    setTimeout(() => {
      execution.snapshot.status = 'running'
      execution.snapshot.startedAt = new Date().toISOString()
      this.emit(execution, 'run.started', '已启动')
      if (manifest.input.message === '等待取消' && count === 1) return
      if (manifest.input.message === '超时中断保留部分回答' && count === 1) {
        this.emit(execution, 'assistant.delta', '中断前的部分回答')
        this.emit(execution, 'assistant.completed', '中断前的部分回答\n\n---\n*本轮回答因执行超时中断，以上为已生成内容。*')
        execution.snapshot.status = 'failed'
        execution.snapshot.errorCode = 'RUN_TIMEOUT'
        this.emit(execution, 'run.failed', '任务执行失败', { error_code: 'RUN_TIMEOUT' })
        this.finish(execution)
        return
      }
      if (manifest.input.message === '登记成果后失败' && count === 1) {
        // I-06 跨 Attempt 夹具：保持在 running 等测试在窗口内登记成果，
        // 闸门释放后失败——重试的新 Attempt 不得继承本次登记的成果。
        const fail = async () => {
          await execution.completionGate
          if (execution.snapshot.status !== 'running') return
          execution.snapshot.status = 'failed'
          execution.snapshot.errorCode = 'RUNTIME_EXECUTION_FAILED'
          this.emit(execution, 'run.failed', '任务执行失败', { error_code: 'RUNTIME_EXECUTION_FAILED' })
          this.finish(execution)
        }
        void fail()
        return
      }
      if (manifest.input.message === '工具调用有一次失败') {
        // EX-01 夹具：工具调用实时以 tool.started 开始、tool.completed 结束，终态声明失败次数；
        // c3 只开始、没有结果。
        this.emit(execution, 'tool.started', 'read：正在调用', { call_id: 'c1', tool_name: 'read', status: 'running', live: true })
        this.emit(execution, 'tool.completed', 'read：调用成功', { call_id: 'c1', tool_name: 'read', status: 'succeeded', error_code: null })
        this.emit(execution, 'tool.started', 'demo_tool：正在调用', { call_id: 'c2', tool_name: 'demo_tool', status: 'running', live: true })
        this.emit(execution, 'tool.started', 'web_fetch：正在调用', { call_id: 'c3', tool_name: 'web_fetch', status: 'running', live: true })
        this.emit(execution, 'tool.completed', 'demo_tool：调用失败，调用参数不符合工具要求', {
          call_id: 'c2', tool_name: 'demo_tool', status: 'failed', error_code: 'TOOL_INPUT_INVALID', reason: '调用参数不符合工具要求',
        })
        this.emit(execution, 'assistant.completed', '已改用其他方式完成')
        execution.snapshot.status = 'completed'
        this.emit(execution, 'run.completed', '已完成', { tool_call_count: 2, tool_result_count: 2, tool_failed_count: 1 })
        this.finish(execution)
        return
      }
      if (manifest.input.message === '声明成果但未登记' && count === 1) {
        // I-06 反例夹具：Runtime 自述生成 2 个成果但平台登记为 0——
        // 执行成功不能显示为业务目标达成。
        this.emit(execution, 'assistant.delta', '已生成两份报告')
        this.emit(execution, 'assistant.completed', '已生成两份报告')
        execution.snapshot.status = 'completed'
        this.emit(execution, 'run.completed', '已完成', { artifact_count: 2 })
        this.finish(execution)
        return
      }
      this.emit(execution, 'assistant.delta', 'M3 真实回答')
      const complete = async () => {
        await execution.completionGate
        if (execution.snapshot.status !== 'running') return
        this.emit(execution, 'assistant.completed', 'M3 真实回答')
        execution.snapshot.status = 'completed'
        this.emit(execution, 'run.completed', '已完成', {
          tool_call_count: 0,
          usage_source: 'unavailable',
        })
        this.finish(execution)
      }
      void complete()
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
  async health() { return { status: 'healthy' as const, runtimeId: 'runtime-local-01', activeExecutions: 0, acceptingRuns: true, dshRepository: '/tmp', transport: 'acp-stdio' as const, message: 'test' } }
  async close() { return undefined }

  private emit(execution: Execution, eventType: RuntimeEvent['event_type'], display: string, safeMetadata: Record<string, unknown> = {}) {
    const event: RuntimeEvent = {
      event_id: randomUUID(), run_id: execution.manifest.run_id, attempt_id: execution.manifest.attempt_id,
      sequence: execution.events.length + 1, event_type: eventType, occurred_at: new Date().toISOString(),
      display_message: display, safe_metadata: safeMetadata, trace_id: `trace-${execution.manifest.run_id}`,
      parent_event_id: execution.events.at(-1)?.event_id ?? null,
    }
    execution.events.push(event)
    execution.listeners.forEach((listener) => listener(event))
  }

  private finish(execution: Execution) {
    execution.snapshot.endedAt = new Date().toISOString()
    execution.resolve(structuredClone(execution.snapshot))
  }
}

test('2b-2: compliant files are published, non-compliant ones are skipped with a reason, and re-publishing agrees', async () => {
  const session = await orchestration.createSession({ userId: 'U00001', title: '运行命令生成成果' })
  const root = await mkdtemp(join(tmpdir(), 'dsh-work-artifact-policy-'))
  const workspaceDirectory = join(root, 'workspace')
  const output = join(workspaceDirectory, 'output')
  await mkdir(join(output, 'tmp'), { recursive: true })
  await writeFile(join(root, 'host-secret.md'), '# host\n')
  await writeFile(join(output, '周报.md'), '# 周报\n')
  await writeFile(join(output, '数据.xlsx'), minimalXlsx())
  await writeFile(join(output, '宏.xlsx'), minimalXlsx({ 'xl/vbaProject.bin': 'macro' }))
  await writeFile(join(output, '图.svg'), '<svg/>')
  await writeFile(join(output, '伪装.pdf'), Buffer.from('89504e470d0a1a0a00', 'hex'))
  await writeFile(join(output, '.草稿.md'), '# hidden\n')
  await writeFile(join(output, '大文件.txt'), Buffer.alloc(20 * 1024 * 1024 + 1, 0x61))
  await writeFile(join(output, '说明.docx'), minimalDocx())
  await symlink(join(root, 'host-secret.md'), join(output, '链接.md'))
  const fifo = spawnSync('mkfifo', [join(output, '管道.txt')]).status === 0

  let release: () => void = () => undefined
  runtime.completionGate = new Promise<void>(resolve => { release = resolve })
  try {
    const created = await orchestration.startRun({ userId: 'U00001', sessionId: session.id, prompt: '整理数据', idempotencyKey: randomUUID() })
    assert.ok(created)
    await waitForTask(created.id, 'running')
    const attempt = await runs.getAttempt('tenant-dsh-work', created.currentAttemptId!)
    const manifest = attempt!.manifest as unknown as RuntimeManifest

    const first = await content.publishRuntimeArtifacts({ manifest, workspaceDirectory })
    assert.deepEqual(first.published.map(item => item.name).sort(), ['周报.md', '数据.xlsx', '说明.docx'].sort())
    const reasons = Object.fromEntries(first.skipped.map(item => [item.name, item.reason]))
    assert.deepEqual(reasons, {
      'tmp': 'not_regular_file',
      '宏.xlsx': 'active_content',
      '图.svg': 'unsupported_format',
      '伪装.pdf': 'content_mismatch',
      '.草稿.md': 'hidden_file',
      '大文件.txt': 'too_large',
      '链接.md': 'not_regular_file',
      ...(fifo ? { '管道.txt': 'not_regular_file' } : {}),
    })
    assert.equal(first.skippedTotal, first.skipped.length)
    // 判断只依赖文件名与内容：重复发布得到相同结果。
    assert.deepEqual(await content.publishRuntimeArtifacts({ manifest, workspaceDirectory }), first)
    release()
    await waitForTask(created.id, 'succeeded')
    assert.deepEqual(await content.publishRuntimeArtifacts({ manifest, workspaceDirectory }), first, 'idempotent after success')

    const task = await conversations.getTask(created.id, 'U00001')
    const byName = new Map(task!.result.artifacts.map(artifact => [artifact.name, artifact]))
    assert.equal(byName.get('数据.xlsx')?.type, 'xlsx')
    assert.equal(byName.get('说明.docx')?.type, 'docx')
    // 二进制成果没有解析文本也可引用：执行容器为必需，挂载原始文件（2b-4、方案 4.9）。
    assert.equal(byName.get('数据.xlsx')?.canReference, true)
    assert.equal(byName.get('周报.md')?.canReference, true)
    const fileId = await content.artifactFileId(byName.get('数据.xlsx')!.id, 1, 'U00001')
    const downloaded = await content.readFile(fileId, 'U00001')
    assert.equal(downloaded.mimeType, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    assert.ok(downloaded.bytes.equals(minimalXlsx()))
    const stored = await database<{ name: string }[]>`
      select original_name as name from file_objects
       where tenant_id = 'tenant-dsh-work' and session_id = ${session.id}`
    assert.deepEqual(stored.map(row => row.name).sort(), ['周报.md', '数据.xlsx', '说明.docx'].sort(), 'skipped files are never stored')
  } finally {
    release()
  }
})

test('2b-4: with bash, inputs also mount their originals and a binary artifact is revised to V2; without bash it is refused', async () => {
  const bashConversations = new PostgresConversationRepository(database)
  const withBash = new RunOrchestrationService(
    runs, bashConversations, new ModelGovernanceService(new PostgresModelGovernanceRepository(database)), runtime,
    content, new PostgresOperationsService(database), undefined, undefined, new PostgresAuthorizationService(database),
    { tasks: new PostgresTaskRepository(database) },
  )
  const session = await withBash.createSession({ userId: 'U00001', title: '修改表格成果' })
  const turn = async (service: RunOrchestrationService, prompt: string, fileIds: string[], output: Record<string, Buffer>) => {
    const workspaceDirectory = await mkdtemp(join(tmpdir(), 'dsh-work-original-mounts-'))
    await mkdir(join(workspaceDirectory, 'output'))
    let release: () => void = () => undefined
    runtime.completionGate = new Promise<void>(resolve => { release = resolve })
    try {
      const created = await service.startRun({ userId: 'U00001', sessionId: session.id, prompt, idempotencyKey: randomUUID(), fileIds })
      assert.ok(created)
      await waitForTask(created.id, 'running')
      const attempt = await runs.getAttempt('tenant-dsh-work', created.currentAttemptId!)
      const manifest = attempt!.manifest as unknown as RuntimeManifest
      const publish = async (files: Record<string, Buffer>) => {
        for (const [name, bytes] of Object.entries(files)) await writeFile(join(workspaceDirectory, 'output', name), bytes)
        return content.publishRuntimeArtifacts({ manifest, workspaceDirectory })
      }
      return { created, manifest, publish, release, first: Object.keys(output).length ? await publish(output) : null }
    } catch (error) {
      release()
      throw error
    }
  }

  // V1: a binary artifact from an earlier round.
  const v1 = await turn(withBash, '生成数据表', [], { '数据.xlsx': minimalXlsx() })
  v1.release()
  await waitForTask(v1.created.id, 'succeeded')
  const artifact = (await bashConversations.getTask(v1.created.id, 'U00001'))!.result.artifacts.find(item => item.name === '数据.xlsx')!
  assert.equal(artifact.canReference, true, 'the execution container mounts the original')
  const upload = await content.storeSessionFile(session.id, '明细.csv', 'text/csv', Buffer.from('物料,数量\nA,3\n'), 'U00001')

  // With bash disabled by the Runtime a binary artifact cannot be an input: refused before an Attempt exists.
  const operations = new PostgresOperationsService(database, runtime)
  const runtimeRow = (await operations.getRuntimes()).find(item => item.id === 'runtime-local-01')!
  const setDisabled = (disabledTools: string[]) => operations.updateRuntimeConfiguration({
    runtimeId: runtimeRow.id, maxConcurrentWorkers: runtimeRow.maxConcurrentWorkers,
    attemptTimeoutMinutes: runtimeRow.attemptTimeoutMinutes, schedulingStatus: runtimeRow.schedulingStatus, disabledTools, actor: 'U00008',
  })
  await setDisabled(['bash'])
  try {
    await assert.rejects(
      withBash.startRun({ userId: 'U00001', sessionId: session.id, prompt: '改一下', idempotencyKey: randomUUID(), fileIds: [artifact.fileId!] }),
      /需要运行命令的能力/,
    )
  } finally {
    await setDisabled([])
  }

  const v2 = await turn(withBash, '把 A 的数量改成 5', [artifact.fileId!, upload.id], {})
  try {
    const { manifest } = v2
    assert.deepEqual(manifest.input.file_mounts.map(mount => mount.source_name), ['明细.csv'], 'only the upload has extracted text')
    // With bash both inputs also mount their originals: the binary artifact only that way.
    assert.deepEqual(manifest.input.original_mounts?.map(mount => mount.source_name), ['数据.xlsx', '明细.csv'])
    const [xlsxMount, csvMount] = manifest.input.original_mounts!
    assert.match(xlsxMount!.mount_path, /^\/workspace\/input\/original\/01-[A-Za-z0-9._-]+\.xlsx$/)
    assert.match(csvMount!.mount_path, /^\/workspace\/input\/original\/02-[A-Za-z0-9._-]+\.csv$/)
    assert.deepEqual(xlsxMount!.artifact_revision, { artifact_id: artifact.id, version: 1 })
    const [binding] = await database<{ extractionId: string | null }[]>`
      select extraction_id as "extractionId" from run_input_files
       where tenant_id = 'tenant-dsh-work' and run_id = ${v2.created.id} and file_id = ${artifact.fileId!}`
    assert.equal(binding?.extractionId, null)

    // The Adapter reads originals by Run binding only.
    assert.ok((await content.readRuntimeOriginal(manifest, artifact.fileId!)).equals(minimalXlsx()))
    const stranger = await content.storeSessionFile(session.id, '无关.csv', 'text/csv', Buffer.from('x\n'), 'U00001')
    await assert.rejects(content.readRuntimeOriginal(manifest, stranger.id), /不属于本次运行/)

    // An unchanged copy is not a new version; a modified file is V2 of the same artifact.
    const unchanged = await v2.publish({ '数据.xlsx': minimalXlsx() })
    assert.deepEqual(unchanged.published, [])
    const revised = await v2.publish({ '数据.xlsx': minimalXlsx({ 'xl/worksheets/sheet1.xml': '<worksheet>A=5</worksheet>' }) })
    assert.deepEqual(revised.published.map(item => item.name), ['数据.xlsx'])
    v2.release()
    await waitForTask(v2.created.id, 'succeeded')
    const versions = await database<{ versionNo: number }[]>`
      select version_no as "versionNo" from artifact_versions where tenant_id = 'tenant-dsh-work' and artifact_id = ${artifact.id} order by version_no`
    assert.deepEqual(versions.map(row => row.versionNo), [1, 2])
  } finally {
    v2.release()
  }
})

test('2b-3: binary artifacts get container-extracted text, failures are recorded, and outages are backfilled', async () => {
  const calls: string[][] = []
  let outage = false
  const extractor: ArtifactTextExtractorPort = {
    async extract(files) {
      calls.push(files.map(file => file.type))
      if (outage) throw new Error('no extraction capacity')
      return files.map((file): ArtifactTextExtraction => file.type === 'pdf'
        ? { ok: false, detectedType: 'pdf', code: 'PDF_UNREADABLE', message: 'PDF 无法读取' }
        : { ok: true, detectedType: file.type, text: `# ${file.type} 解析文本\n华东\t1200`, pageCount: file.type === 'pptx' ? 1 : null, sheetCount: file.type === 'xlsx' ? 1 : null, rowCount: 2 })
    },
  }
  const extracting = new PostgresContentService(
    database, new LocalObjectStorage(`/tmp/dsh-work-m3-extract-${randomUUID()}`), new PostgresAuthorizationService(database),
    undefined, undefined, { artifactTextExtractor: extractor },
  )
  const operations = new PostgresOperationsService(database, runtime)
  const orchestrator = new RunOrchestrationService(
    runs, new PostgresConversationRepository(database),
    new ModelGovernanceService(new PostgresModelGovernanceRepository(database)), runtime,
    extracting, operations, undefined, undefined, new PostgresAuthorizationService(database),
    { tasks: new PostgresTaskRepository(database) },
  )
  // The execution container is always required (plan 4.9); a run goes without bash only when the Runtime disables it.
  const runtimeRow = (await operations.getRuntimes()).find(item => item.id === 'runtime-local-01')!
  const setDisabled = (disabledTools: string[]) => operations.updateRuntimeConfiguration({
    runtimeId: runtimeRow.id, maxConcurrentWorkers: runtimeRow.maxConcurrentWorkers,
    attemptTimeoutMinutes: runtimeRow.attemptTimeoutMinutes, schedulingStatus: runtimeRow.schedulingStatus, disabledTools, actor: 'U00008',
  })
  const session = await orchestrator.createSession({ userId: 'U00001', title: '解析二进制成果' })
  const turn = async (orchestrator: RunOrchestrationService, prompt: string, fileIds: string[], output: Record<string, Buffer>) => {
    const workspaceDirectory = await mkdtemp(join(tmpdir(), 'dsh-work-binary-text-'))
    await mkdir(join(workspaceDirectory, 'output'))
    for (const [name, bytes] of Object.entries(output)) await writeFile(join(workspaceDirectory, 'output', name), bytes)
    let release: () => void = () => undefined
    runtime.completionGate = new Promise<void>(resolve => { release = resolve })
    try {
      const created = await orchestrator.startRun({ userId: 'U00001', sessionId: session.id, prompt, idempotencyKey: randomUUID(), fileIds })
      assert.ok(created)
      await waitForTask(created.id, 'running')
      const manifest = (await runs.getAttempt('tenant-dsh-work', created.currentAttemptId!))!.manifest as unknown as RuntimeManifest
      const published = Object.keys(output).length ? await extracting.publishRuntimeArtifacts({ manifest, workspaceDirectory }) : null
      release()
      await waitForTask(created.id, 'succeeded')
      return { created, manifest, published }
    } finally {
      release()
    }
  }
  const pdf = Buffer.from('%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n', 'latin1')

  // One container call for all binary artifacts of the turn; text artifacts keep their own text.
  const first = await turn(orchestrator, '生成报告', [], {
    '数据.xlsx': minimalXlsx(), '说明.docx': minimalDocx(), '概览.pptx': minimalPptx(), '报告.pdf': pdf, '周报.md': Buffer.from('# 周报\n'),
  })
  assert.equal(first.published?.published.length, 5)
  assert.equal(calls.length, 1, 'one extraction container per turn')
  assert.deepEqual([...calls[0]!].sort(), ['docx', 'pdf', 'pptx', 'xlsx'])
  const extractions = await database<{ name: string; version: string; type: string; status: string; code: string | null; pages: number | null; sheets: number | null }[]>`
    select f.original_name as name, fe.extractor_version as version, fe.detected_type as type, fe.status, fe.error_code as code,
           fe.page_count as pages, fe.sheet_count as sheets
      from file_extractions fe join file_objects f on f.tenant_id = fe.tenant_id and f.id = fe.file_id
     where fe.tenant_id = 'tenant-dsh-work' and f.session_id = ${session.id} order by f.original_name`
  assert.deepEqual(Object.fromEntries(extractions.map(row => [row.name, [row.version, row.type, row.status, row.code, row.pages, row.sheets]])), {
    '数据.xlsx': ['exec-office-v2', 'xlsx', 'succeeded', null, null, 1],
    '说明.docx': ['exec-office-v2', 'docx', 'succeeded', null, null, null],
    '概览.pptx': ['exec-office-v2', 'pptx', 'succeeded', null, 1, null],
    '报告.pdf': ['exec-office-v2', 'pdf', 'failed', 'PDF_UNREADABLE', null, null],
    '周报.md': ['m4-basic-v1', 'text', 'succeeded', null, null, null],
  })

  // A binary artifact can always be revised in a later turn: the execution container mounts its original.
  const artifacts = (await new PostgresConversationRepository(database).getTask(first.created.id, 'U00001'))!.result.artifacts
  const workbook = artifacts.find(item => item.name === '数据.xlsx')!
  assert.equal(workbook.canReference, true)
  // 我的文件: with text the xlsx can start a new conversation; the PDF whose extraction failed cannot.
  const personal = await extracting.listPersonalFiles({ actorUserId: 'U00001', source: 'artifact', limit: 50 })
  const listed = Object.fromEntries(personal.items.filter(item => item.sessionId === session.id).map(item => [item.name, [item.parseStatus, item.canReference]]))
  assert.deepEqual(listed['数据.xlsx'], ['succeeded', true])
  assert.deepEqual(listed['报告.pdf'], ['failed', false])
  // With bash disabled the xlsx is an input through its text only.
  await setDisabled(['bash'])
  const report = artifacts.find(item => item.name === '报告.pdf')!
  try {
    const textOnly = await turn(orchestrator, '总结表格', [workbook.fileId!], {})
    assert.deepEqual(textOnly.manifest.input.file_mounts.map(mount => [mount.source_name, mount.content]), [['数据.xlsx', '# xlsx 解析文本\n华东\t1200']])
    assert.equal(textOnly.manifest.input.original_mounts, undefined)
    // A binary artifact whose extraction failed is refused without bash.
    await assert.rejects(
      orchestrator.startRun({ userId: 'U00001', sessionId: session.id, prompt: '读报告', idempotencyKey: randomUUID(), fileIds: [report.fileId!] }),
      /需要运行命令的能力/,
    )
  } finally {
    await setDisabled([])
  }
  // With bash it gets both the text and the original.
  const both = await turn(orchestrator, '改表格', [workbook.fileId!], {})
  assert.deepEqual(both.manifest.input.file_mounts.map(mount => mount.source_name), ['数据.xlsx'])
  assert.deepEqual(both.manifest.input.original_mounts?.map(mount => mount.source_name), ['数据.xlsx'])

  // 2b-5: artifacts say whether their text can be previewed, and the text reads with download permission.
  const preview = (items: Array<{ name: string; textPreview?: string; textPreviewError?: string }>) =>
    Object.fromEntries(items.map(item => [item.name, [item.textPreview ?? null, item.textPreviewError ?? null]]))
  const expectedPreview = {
    '数据.xlsx': ['available', null], '说明.docx': ['available', null], '概览.pptx': ['available', null],
    '报告.pdf': ['failed', 'PDF 无法读取'], '周报.md': [null, null],
  }
  assert.deepEqual(preview(artifacts), expectedPreview)
  assert.deepEqual(preview((await extracting.listArtifacts('U00001')).filter(item => item.runId === first.created.id)), expectedPreview)
  const sheetText = await extracting.readArtifactText(workbook.id, 1, 'U00001')
  assert.deepEqual(sheetText, { status: 'available', type: 'xlsx', text: '# xlsx 解析文本\n华东\t1200', pageCount: null, sheetCount: 1, rowCount: 2 })
  assert.deepEqual(await extracting.readArtifactText(report.id, 1, 'U00001'), { status: 'failed', type: 'pdf', message: 'PDF 无法读取' })
  const weekly = artifacts.find(item => item.name === '周报.md')!
  await assert.rejects(extracting.readArtifactText(weekly.id, 1, 'U00001'), /没有解析文本预览/)
  await assert.rejects(extracting.readArtifactText(workbook.id, 1, 'U00008'), /不存在或不可访问/)
  await assert.rejects(extracting.readArtifactText(workbook.id, 9, 'U00001'), /不存在或不可访问/)

  // The container cannot run: the artifact is published without any extraction, and the backfill adds it later.
  outage = true
  const later = await turn(orchestrator, '再生成一份', [], { '补充.docx': minimalDocx({ 'word/extra.xml': '<x/>' }) })
  assert.deepEqual(later.published?.published.map(item => item.name), ['补充.docx'])
  const [missing] = await database<{ count: number }[]>`
    select count(*)::integer as count from file_extractions fe join file_objects f on f.tenant_id = fe.tenant_id and f.id = fe.file_id
     where f.tenant_id = 'tenant-dsh-work' and f.original_name = '补充.docx' and f.session_id = ${session.id}`
  assert.equal(missing?.count, 0)
  const supplement = (await new PostgresConversationRepository(database).getTask(later.created.id, 'U00001'))!.result.artifacts.find(item => item.name === '补充.docx')!
  assert.equal(supplement.textPreview, 'pending')
  assert.deepEqual(await extracting.readArtifactText(supplement.id, 1, 'U00001'), { status: 'pending', type: 'docx' })
  outage = false
  calls.length = 0
  const backfilled = await extracting.backfillBinaryArtifactExtractions()
  assert.ok(backfilled.extracted >= 1)
  assert.equal(calls.flat().includes('pdf'), false, 'the recorded PDF failure is not retried')
  const [recorded] = await database<{ status: string; version: string }[]>`
    select fe.status, fe.extractor_version as version from file_extractions fe join file_objects f on f.tenant_id = fe.tenant_id and f.id = fe.file_id
     where f.tenant_id = 'tenant-dsh-work' and f.original_name = '补充.docx' and f.session_id = ${session.id}`
  assert.deepEqual(recorded, { status: 'succeeded', version: 'exec-office-v2' })
  // Nothing readable is left: another backfill records nothing new.
  const again = await extracting.backfillBinaryArtifactExtractions()
  assert.equal(again.extracted + again.failed, 0)
})

test('DLP-S2 输入预检：本条消息含密钥时不创建 Run，消息带标记且不进入后续历史', async () => {
  const secret = 's' + 'k-abcdefghijklmnopqrstuvwx1234'
  const session = await orchestration.createSession({ userId: 'U00001', title: '数据防护预检' })
  const first = await orchestration.startRun({ userId: 'U00001', sessionId: session.id, prompt: '第一条普通消息', idempotencyKey: randomUUID() })
  await waitForTask(first!.id, 'succeeded')

  await assert.rejects(
    orchestration.startRun({ userId: 'U00001', sessionId: session.id, prompt: `帮我看 ${secret}`, idempotencyKey: randomUUID() }),
    (error: { status?: number; code?: string; message?: string }) => error.status === 422 && error.code === 'DATA_POLICY_BLOCKED' && !error.message!.includes(secret),
  )
  const runCount = await database<{ count: number }[]>`select count(*)::int as count from runs where session_id = ${session.id}`
  assert.equal(runCount[0]!.count, 1, '没有创建新 Run')
  const blocks = await database`select * from data_protection_input_blocks where session_id = ${session.id}`
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0]!['secret_count'], 1)
  assert.equal(JSON.stringify(blocks).includes(secret), false, '审计不含原值')

  const shown = await conversations.getTask(first!.id, 'U00001')
  const blockedMessage = shown!.messages.find(message => message.content.includes(secret))
  assert.equal(blockedMessage?.notSentToModel, true, '消息保留并带标记')

  const next = await orchestration.startRun({ userId: 'U00001', sessionId: session.id, prompt: '第三条普通消息', idempotencyKey: randomUUID() })
  await waitForTask(next!.id, 'succeeded')
  const history = await conversations.getConversationHistory(session.id, next!.id)
  assert.equal(history.some(message => message.content.includes(secret)), false, '下一轮历史不含被拦截的消息')
  assert.equal(history.some(message => message.content === '第一条普通消息'), true)

  routeTrustLevel = 'internal'
  try {
    const internal = await orchestration.startRun({ userId: 'U00001', sessionId: session.id, prompt: `内部模型 ${secret}`, idempotencyKey: randomUUID() })
    await waitForTask(internal!.id, 'succeeded')
  } finally {
    routeTrustLevel = 'external'
  }
})

test('DLP-S2 输入预检：首条被拦截不保存正文并清掉标题，已受理的请求重放不改判', async () => {
  const secret = 's' + 'k-abcdefghijklmnopqrstuvwx9876'
  const prompt = `帮我看 ${secret}`
  const session = await orchestration.createSession({ userId: 'U00001', title: prompt })
  const key = randomUUID()
  await assert.rejects(orchestration.startRun({ userId: 'U00001', sessionId: session.id, prompt, idempotencyKey: key }), { code: 'DATA_POLICY_BLOCKED' })
  await assert.rejects(orchestration.startRun({ userId: 'U00001', sessionId: session.id, prompt, idempotencyKey: key }), { code: 'DATA_POLICY_BLOCKED' })
  const stored = await database`select content from messages where session_id = ${session.id}`
  assert.equal(stored.length, 0, '没有 Run 的会话不保存被拦截的正文')
  const [row] = await database<{ title: string }[]>`select title from sessions where id = ${session.id}`
  assert.equal(row!.title, '未发送的对话')
  const blocks = await database`select id from data_protection_input_blocks where session_id = ${session.id}`
  assert.equal(blocks.length, 1, '重放只记一条审计')

  // 内部路由时受理，改成外部后同一幂等键重放返回原 Run。
  const replaySession = await orchestration.createSession({ userId: 'U00001', title: '重放' })
  const replayKey = randomUUID()
  routeTrustLevel = 'internal'
  let accepted
  try {
    accepted = await orchestration.startRun({ userId: 'U00001', sessionId: replaySession.id, prompt, idempotencyKey: replayKey })
  } finally {
    routeTrustLevel = 'external'
  }
  await waitForTask(accepted!.id, 'succeeded')
  const replayed = await orchestration.startRun({ userId: 'U00001', sessionId: replaySession.id, prompt, idempotencyKey: replayKey })
  assert.equal(replayed!.id, accepted!.id)
})

test('DLP-S2 输入预检：task-executions 接口命中密钥时不创建 Run', async () => {
  await assert.rejects(orchestration.startTaskExecution({
    userId: 'U00001',
    workspaceId: 'ws-personal-U00001',
    agentVersionId: 'agent-version-dsh-work-assistant-1',
    prompt: 's' + 'k-abcdefghijklmnopqrstuvwx5555',
    correlationKey: randomUUID(),
    sourceType: 'api',
  }), { code: 'DATA_POLICY_BLOCKED' })
})
