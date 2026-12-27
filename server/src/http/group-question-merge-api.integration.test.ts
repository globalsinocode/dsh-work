import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, afterEach, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import type { DatabaseClient } from '../infrastructure/postgres/database.ts'
import { createThrowawayDatabase, type ThrowawayDatabase } from '../infrastructure/postgres/test-database.ts'
import { LocalObjectStorage } from '../infrastructure/storage/local-object-storage.ts'
import { PostgresAgentService } from '../modules/agent/postgres-agent-service.ts'
import { PostgresAuthorizationService } from '../modules/authorization/postgres-authorization-service.ts'
import type { RequestIdentity } from '../modules/identity/types.ts'
import { ModelGovernanceService } from '../modules/model/model-governance-service.ts'
import { PostgresModelGovernanceRepository } from '../modules/model/postgres-model-governance-repository.ts'
import { PostgresErrorRecordsService } from '../modules/observability/postgres-error-records-service.ts'
import { PostgresUsageAnalyticsService } from '../modules/observability/postgres-usage-analytics-service.ts'
import { PostgresRunRepository } from '../modules/run/postgres-run-repository.ts'
import { RunOrchestrationService } from '../modules/run/run-orchestration-service.ts'
import type { AgentRuntimePort, RuntimeEvent, RuntimeExecutionHandle, RuntimeExecutionSnapshot, RuntimeHealth, RuntimeManifest } from '../modules/runtime/runtime-types.ts'
import { PostgresTaskRepository } from '../modules/task/postgres-task-repository.ts'
import { PostgresContentService } from '../modules/workbench/application/postgres-content-service.ts'
import { PostgresConversationRepository } from '../modules/workbench/application/postgres-conversation-repository.ts'
import { PostgresProjectService } from '../modules/workbench/application/postgres-project-service.ts'
import { PostgresWorkspaceAgentMemberService } from '../modules/workbench/application/postgres-workspace-agent-member-service.ts'
import { PostgresWorkspaceService } from '../modules/workbench/application/postgres-workspace-service.ts'
import { PostgresWorkspaceTimelineService, type WorkspaceTimelineItem, type WorkspaceTimelinePage } from '../modules/workbench/application/postgres-workspace-timeline-service.ts'
import { fixtureAgentSpec } from '../testing/agent-spec-fixture.ts'
import { grantRoleVisibility } from '../testing/visibility-fixture.ts'
import { Router } from './router.ts'
import { registerContentRoutes } from './workbench/content-routes.ts'
import { registerConversationRoutes } from './workbench/conversation-routes.ts'
import { registerProjectRoutes } from './workbench/project-routes.ts'
import { registerWorkspaceTimelineRoutes } from './workbench/workspace-timeline-routes.ts'

// 群聊里同一个人连续 @ 同一个 Agent（功能规则第 3 节）：还没调用工具的前一次并入后一次，已经调用过的先执行完。

const tenantId = 'tenant-dsh-work'
const base = '/api/workbench/v1'

let throwaway: ThrowawayDatabase
let database: DatabaseClient
let storageRoot = ''
let server: Server
let baseUrl = ''
let runtime: ControlledRuntime
let runs: PostgresRunRepository
let content: PostgresContentService
let conversations: PostgresConversationRepository
let createOrchestration: () => RunOrchestrationService
let orchestration: RunOrchestrationService

/** 受理后保持运行，直到测试调用工具、给出回复或失败。 */
class ControlledRuntime implements AgentRuntimePort {
  private readonly executions = new Map<string, {
    manifest: RuntimeManifest; events: RuntimeEvent[]; listeners: Set<(event: RuntimeEvent) => void>; toolUsed: boolean; superseded?: boolean
    emit: (type: RuntimeEvent['event_type'], text: string, metadata?: Record<string, unknown>) => void
    end?: (events: Array<[RuntimeEvent['event_type'], string, Record<string, unknown>?]>) => void
  }>()

  manifest(runId: string) { return this.executions.get(runId)?.manifest }
  reply(runId: string, text: string) { this.executions.get(runId)?.end?.([['assistant.completed', text], ['run.completed', '已完成']]) }
  say(runId: string, text: string) { this.executions.get(runId)?.emit('assistant.delta', text) }
  fail(runId: string) { this.executions.get(runId)?.end?.([['run.failed', '执行失败']]) }
  endAll() { for (const runId of this.executions.keys()) this.fail(runId) }
  /** `silent`：Runtime 已经知道，事件还没写入。 */
  useTool(runId: string, options: { silent?: boolean } = {}) {
    const state = this.executions.get(runId)!
    state.toolUsed = true
    if (!options.silent) state.emit('tool.started', '查询：正在调用', { tool_name: 'query' })
  }

  async execute(manifest: RuntimeManifest): Promise<RuntimeExecutionHandle> {
    const acceptedAt = new Date().toISOString()
    const state: NonNullable<ReturnType<ControlledRuntime['executions']['get']>> = {
      manifest, events: [], listeners: new Set(), toolUsed: false,
      emit: (type, text, metadata = {}) => {
        const event: RuntimeEvent = {
          event_id: randomUUID(), run_id: manifest.run_id, attempt_id: manifest.attempt_id, sequence: state.events.length + 1,
          event_type: type, occurred_at: new Date().toISOString(), display_message: text, safe_metadata: metadata,
          trace_id: `trace-${manifest.run_id}`, parent_event_id: null,
        }
        state.events.push(event)
        state.listeners.forEach(listener => listener(event))
      },
    }
    this.executions.set(manifest.run_id, state)
    state.emit('run.started', '已启动')
    const done = new Promise<RuntimeExecutionSnapshot>(resolve => {
      state.end = events => {
        state.end = undefined
        for (const [type, text, metadata] of events) state.emit(type, text, metadata)
        resolve({
          runId: manifest.run_id, attemptId: manifest.attempt_id, status: 'completed', acceptedAt, startedAt: acceptedAt,
          endedAt: new Date().toISOString(), manifestSha256: createHash('sha256').update(manifest.run_id).digest('hex'),
          attemptDirectory: '/tmp/test', errorCode: null, errorMessage: null,
        })
      }
    })
    return { runId: manifest.run_id, attemptId: manifest.attempt_id, acceptedAt, done }
  }

  subscribe(runId: string, listener: (event: RuntimeEvent) => void) {
    const state = this.executions.get(runId)
    if (!state) return () => undefined
    state.events.forEach(listener)
    state.listeners.add(listener)
    return () => state.listeners.delete(listener)
  }

  async cancel(runId: string, _requestedBy: string, cause = 'user') {
    const end = this.executions.get(runId)?.end
    end?.([['run.cancel_requested', '已请求停止', { cause }], ['run.cancelled', '已停止', { cause }]])
    return { accepted: Boolean(end) }
  }
  async cancelBeforeToolUse(runId: string, requestedBy: string) {
    const state = this.executions.get(runId)
    if (state?.superseded) return 'cancelled' as const
    if (!state?.end) return 'not_running' as const
    if (state.toolUsed) return 'tool_used' as const
    state.superseded = true
    await this.cancel(runId, requestedBy, 'superseded')
    return 'cancelled' as const
  }
  status(): RuntimeExecutionSnapshot | undefined { return undefined }
  async health(): Promise<RuntimeHealth> {
    return { status: 'healthy', runtimeId: 'runtime-local-01', activeExecutions: 0, acceptingRuns: true, dshRepository: '/tmp', transport: 'acp-stdio', message: 'test' }
  }
  async close() {}
}

before(async () => {
  throwaway = await createThrowawayDatabase({ namePrefix: 'dsh_work_question_merge_test', maxConnections: 8 })
  database = throwaway.client
  await database`update runtimes set capacity = 4 where id = 'runtime-local-01'`
  storageRoot = await mkdtemp(join(tmpdir(), 'dsh-work-question-merge-'))
  const authorization = new PostgresAuthorizationService(database)
  const agents = new PostgresAgentService(database)
  const agentMembers = new PostgresWorkspaceAgentMemberService(database, authorization, agents)
  content = new PostgresContentService(database, new LocalObjectStorage(storageRoot), authorization)
  conversations = new PostgresConversationRepository(database)
  const projects = new PostgresProjectService(database, agentMembers)
  runs = new PostgresRunRepository(database)
  runtime = new ControlledRuntime()
  createOrchestration = () => new RunOrchestrationService(
    runs, conversations, new ModelGovernanceService(new PostgresModelGovernanceRepository(database)), runtime,
    content, undefined, agents, undefined, authorization, { agentMembers, projectTasks: projects, tasks: new PostgresTaskRepository(database) },
  )
  orchestration = createOrchestration()
  projects.attachRunStarter(orchestration)
  const router = new Router({ authenticateApi: request => Promise.resolve(identityOf(String(request.headers['x-test-user-id']))) })
  registerContentRoutes(router, content, authorization, agentMembers)
  registerConversationRoutes(router, conversations, orchestration, runs, agents, authorization, undefined, undefined, agentMembers)
  registerProjectRoutes(router, projects, authorization)
  registerWorkspaceTimelineRoutes(router, new PostgresWorkspaceTimelineService(database, new PostgresWorkspaceService(database)), authorization)
  server = createServer((request, response) => void router.handle(request, response))
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('测试 HTTP Server 没有获得端口')
  baseUrl = `http://127.0.0.1:${address.port}`
})

afterEach(async () => {
  await database`update runtimes set scheduling_status = 'accepting' where id = 'runtime-local-01'`
  await until('执行全部结束', async () => {
    runtime.endAll()
    const [row] = await database<{ count: number }[]>`
      select count(*)::integer as count from runs where tenant_id = ${tenantId} and status in ('queued', 'running', 'cancel_requested')`
    return row!.count === 0
  }, 20_000)
})

after(async () => {
  await orchestration?.close()
  if (server?.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  await throwaway?.dispose()
  await rm(storageRoot, { recursive: true, force: true })
})

test('前一次还没调用工具：停下并入后一次，两条提问和附件一起回答，只留一个进度', async () => {
  const group = await createGroup('merge')
  const [plan, budget] = [await upload(group, '方案.md'), await upload(group, '预算.md')]
  const first = await ask(group, group.member, '@分析师 看下方案', { fileIds: [plan] })
  await waitForManifest(first)
  const second = await ask(group, group.member, '@分析师 再对一下预算', { fileIds: [budget] })
  const manifest = await waitForManifest(second)

  assert.equal(manifest.input.message, '@分析师 看下方案\n\n@分析师 再对一下预算')
  assert.deepEqual(historyText(manifest), [], '并入的提问不再出现在历史里')
  assert.deepEqual(manifest.input.file_mounts.map(file => file.file_id).sort(), [plan, budget].sort())
  assert.equal((await runs.getRun(tenantId, first))!.status, 'cancelled')

  const items = await discussion(group)
  assert.deepEqual(items.filter(item => item.kind === 'run').map(item => item.runId), [second])
  const questions = items.filter(item => item.kind === 'message')
  assert.deepEqual(questions.map(item => [item.content, item.attachments]), [
    ['@分析师 看下方案', ['方案.md']], ['@分析师 再对一下预算', ['预算.md']],
  ])

  runtime.reply(second, '方案与预算一致')
  await finished(second)
  const detail = (await api('GET', `${base}/runs/${second}`, { as: group.member })).body.data as { messages: Array<{ role: string }> }
  assert.deepEqual(detail.messages.map(message => message.role), ['user', 'user', 'assistant'], '执行详情显示两条提问')
  // 停下的那次不通知、不能单独重试，也不算出错。
  assert.deepEqual((await notices(group.member)).map(item => item.runId), [second])
  await assert.rejects(orchestration.retry(first, group.member), /已并入后一次执行/)
  const problems = await new PostgresErrorRecordsService(database).listRunProblems({ range: '7d', q: first })
  assert.deepEqual(problems.items, [])

  // 之后的提问照常看到两条原话与回答。
  const third = await ask(group, group.member, '@分析师 谢谢')
  assert.deepEqual(historyText(await waitForManifest(third)), ['@分析师 看下方案', '@分析师 再对一下预算', '方案与预算一致'])
})

test('前一次已经调用过工具：照常执行完，后一次排队，带着它的回答再开始', async () => {
  const group = await createGroup('queue')
  const first = await ask(group, group.member, '@分析师 查销量')
  await waitForManifest(first)
  runtime.useTool(first)
  await until('工具事件写入', async () => (await runs.readEvents(tenantId, first)).some(event => event.eventType === 'tool.started'))
  const second = await ask(group, group.member, '@分析师 和上月比呢')
  await new Promise(resolve => setTimeout(resolve, 400))
  assert.equal((await runs.getRun(tenantId, first))!.status, 'running')
  assert.deepEqual([(await runs.getRun(tenantId, second))!.status, runtime.manifest(second)], ['queued', undefined])
  const entries = (await discussion(group)).filter(item => item.kind === 'run')
  assert.deepEqual(entries.map(item => [item.runId, item.status, item.agentName]), [[first, 'running', '分析师'], [second, 'queued', '分析师']])

  // 重放同一请求：返回同一次执行，不再派发。
  const key = randomUUID()
  const [a, b] = await Promise.all([ask(group, group.member, '@分析师 列个表', { idempotencyKey: key }), ask(group, group.member, '@分析师 列个表', { idempotencyKey: key })])
  assert.equal(a, b)

  runtime.reply(first, '本月 120 件')
  const manifest = await waitForManifest(a)
  assert.equal(manifest.input.message, '@分析师 和上月比呢\n\n@分析师 列个表', '排队中的第二条并入第三条')
  assert.deepEqual(historyText(manifest), ['@分析师 查销量', '本月 120 件'])
  assert.equal((await runs.getRun(tenantId, second))!.status, 'cancelled')
  const [attempts] = await database<{ count: number }[]>`select count(*)::integer as count from run_attempts where run_id = ${a}`
  assert.equal(attempts!.count, 1)
})

test('停下的那一刻刚开始调用工具：不停，改为排队，时间线照常显示', async () => {
  const group = await createGroup('race')
  const first = await ask(group, group.member, '@分析师 查库存')
  await waitForManifest(first)
  runtime.useTool(first, { silent: true })
  const second = await ask(group, group.member, '@分析师 只看华东')
  await new Promise(resolve => setTimeout(resolve, 300))
  assert.deepEqual((await discussion(group)).filter(item => item.kind === 'run').map(item => [item.runId, item.status]), [[first, 'running'], [second, 'queued']])
  runtime.fail(first)
  const manifest = await waitForManifest(second)
  assert.equal(manifest.input.message, '@分析师 只看华东', '前一次失败也接着执行，不带它的提问')
  assert.deepEqual(historyText(manifest), ['@分析师 查库存'])
})

test('还在排队的几条连续提问并成一次；他人重试时带上全部提问', async () => {
  const group = await createGroup('chain')
  await database`update runtimes set scheduling_status = 'draining' where id = 'runtime-local-01'`
  const asked: string[] = []
  for (const text of ['一', '二', '三']) asked.push(await ask(group, group.member, `@分析师 ${text}`))
  await orchestration.settleBackgroundDispatches()
  await database`update runtimes set scheduling_status = 'accepting' where id = 'runtime-local-01'`
  const last = asked.at(-1)!
  assert.equal((await waitForManifest(last)).input.message, '@分析师 一\n\n@分析师 二\n\n@分析师 三')
  assert.deepEqual(asked.slice(0, 2).map(id => runtime.manifest(id)), [undefined, undefined])
  runtime.fail(last)
  await finished(last)
  const retried = await orchestration.retry(last, group.other)
  assert.equal((await waitForManifest(retried!.id)).input.message, '@分析师 一\n\n@分析师 二\n\n@分析师 三')
})

test('不同的人、不同的 Agent 同时进行', async () => {
  const group = await createGroup('parallel')
  const own = await ask(group, group.member, '@分析师 我的问题')
  const colleague = await ask(group, group.other, '@分析师 同事的问题')
  const another = await ask(group, group.member, '@校对 看下文字', { agent: 'proofreader' })
  for (const [runId, text] of [[own, '@分析师 我的问题'], [colleague, '@分析师 同事的问题'], [another, '@校对 看下文字']] as const) {
    assert.equal((await waitForManifest(runId)).input.message, text)
  }
})

test('放不下时不合并：附件超过 5 个，或各自引用了不同的消息', async () => {
  const group = await createGroup('limits')
  const files: string[] = []
  for (let index = 0; index < 6; index += 1) files.push(await upload(group, `附件${index}.md`))
  const first = await ask(group, group.member, '@分析师 看前三个', { fileIds: files.slice(0, 3) })
  await waitForManifest(first)
  const second = await ask(group, group.member, '@分析师 再看后三个', { fileIds: files.slice(3) })
  await new Promise(resolve => setTimeout(resolve, 300))
  assert.equal((await runs.getRun(tenantId, first))!.status, 'running')
  runtime.reply(first, '看完了')
  assert.equal((await waitForManifest(second)).input.file_mounts.length, 3)
  runtime.reply(second, '也看完了')
  await finished(second)

  const quoted = (await discussion(group)).flatMap(item => item.kind === 'message' && item.role === 'assistant' ? [item.id.slice(2)] : [])
  const third = await ask(group, group.member, '@分析师 展开说', { replyToMessageId: quoted[0] })
  await waitForManifest(third)
  const fourth = await ask(group, group.member, '@分析师 这个也展开', { replyToMessageId: quoted[1] })
  await new Promise(resolve => setTimeout(resolve, 300))
  assert.equal((await runs.getRun(tenantId, third))!.status, 'running')
  const fifth = await ask(group, group.member, '@分析师 简短些')
  runtime.reply(third, '好')
  const manifest = await waitForManifest(fifth)
  assert.equal(manifest.input.message, '@分析师 这个也展开\n\n@分析师 简短些')
  assert.ok(manifest.input.quoted_message && 'content' in manifest.input.quoted_message && manifest.input.quoted_message.content === '也看完了', '并入的提问的引用照常带上')
  assert.equal((await runs.getRun(tenantId, fourth))!.status, 'cancelled')
})

test('排队中的可以停止，之后不再开始；Agent 移出后排队的不再执行', async () => {
  const group = await createGroup('stop')
  const first = await ask(group, group.member, '@分析师 查一')
  await waitForManifest(first)
  runtime.useTool(first)
  const second = await ask(group, group.member, '@分析师 查二')
  await orchestration.cancel(second, group.member)
  assert.equal((await runs.getRun(tenantId, second))!.status, 'cancelled')
  assert.ok((await discussion(group)).some(item => item.kind === 'run' && item.runId === second && item.stoppedByName === 'stop-member'))
  const third = await ask(group, group.member, '@分析师 查三')
  assert.ok((await runs.listActiveRunsForAgentMember(tenantId, group.id, group.agents.analyst)).some(run => run.id === third), '撤权清扫看得到排队的')
  await database`update workspace_agent_members set status = 'disabled' where id = ${group.agents.analyst}`
  runtime.reply(first, '好了')
  await until('排队的执行失败', async () => (await runs.getRun(tenantId, third))!.status === 'failed')
  assert.deepEqual([runtime.manifest(second), runtime.manifest(third)], [undefined, undefined])
})

test('服务重启：排队的提问接着等，前一次中断后照常执行', async () => {
  const group = await createGroup('restart')
  const first = await ask(group, group.member, '@分析师 查一')
  await waitForManifest(first)
  runtime.useTool(first)
  await until('工具事件写入', async () => (await runs.readEvents(tenantId, first)).some(event => event.eventType === 'tool.started'))
  // 另一个实例受理后停机：提问留在队列里。
  const stopping = createOrchestration()
  const second = (await stopping.startRun({ userId: group.member, sessionId: group.session, prompt: '@分析师 查二', idempotencyKey: randomUUID(), workspaceAgentMemberId: group.agents.analyst }))!.id
  await stopping.close()
  assert.equal((await runs.getRun(tenantId, second))!.status, 'queued')
  const drain = fileURLToPath(new URL('../infrastructure/postgres/runtime-drain.ts', import.meta.url))
  const { stdout } = await promisify(execFile)(process.execPath, ['--experimental-strip-types', '--no-warnings', drain, 'running'], {
    env: { ...process.env, DSH_WORK_DATABASE_URL: throwaway.url },
  })
  assert.equal(stdout.trim(), '1', '发版前只等正在执行的那次，不等排队的提问')
  await orchestration.recoverAfterServiceRestart()
  assert.equal((await runs.getRun(tenantId, first))!.status, 'failed')
  const manifest = await waitForManifest(second)
  assert.equal(manifest.input.message, '@分析师 查二')
})

test('合并中途断线：请求照常受理，后台接着把两条提问一起回答', async () => {
  const group = await createGroup('merge-loss')
  const first = await ask(group, group.member, '@分析师 一')
  await waitForManifest(first)
  const restore = failOnce(runs, 'listEarlierGroupQuestions', 3)
  try {
    const second = await ask(group, group.member, '@分析师 二')
    assert.equal((await waitForManifest(second)).input.message, '@分析师 一\n\n@分析师 二')
  } finally { restore() }
})

test('没停下来又没能撤销标记：下一轮清掉，前一次照常显示', async () => {
  const group = await createGroup('unmark-loss')
  const first = await ask(group, group.member, '@分析师 一')
  await waitForManifest(first)
  runtime.useTool(first, { silent: true })
  const restore = failOnce(runs, 'setSupersededBy', 2)
  let second = ''
  try { second = await ask(group, group.member, '@分析师 二') } finally { restore() }
  runtime.reply(first, '第一次的回答')
  assert.equal((await waitForManifest(second)).input.message, '@分析师 二')
  assert.equal(await runs.isSuperseded(tenantId, first), false)
})

test('合并时后一次刚好被停止：前一次不受影响', async () => {
  const group = await createGroup('stop-later')
  const first = await ask(group, group.member, '@分析师 一')
  await waitForManifest(first)
  const original = conversations.getGroupQuestion.bind(conversations)
  conversations.getGroupQuestion = async runId => {
    conversations.getGroupQuestion = original
    const [later] = await database<{ id: string }[]>`select id from runs where session_id = ${group.session} and status = 'queued'`
    await runs.cancelQueuedRun(tenantId, later!.id)
    return original(runId)
  }
  const second = await ask(group, group.member, '@分析师 二')
  assert.equal((await runs.getRun(tenantId, second))!.status, 'cancelled')
  assert.equal((await runs.getRun(tenantId, first))!.status, 'running')
  assert.equal(await runs.isSuperseded(tenantId, first), false)
})

test('后一次没能开始或排队中被停止：重试时带上全部提问与自己的附件', async () => {
  const group = await createGroup('retry-undispatched')
  const file = await upload(group, '清单.md')
  const first = await ask(group, group.member, '@分析师 一')
  await waitForManifest(first)
  const before = conversations.getRunQuestion.bind(conversations)
  conversations.getRunQuestion = async () => { throw new Error('准备失败') }
  const second = await ask(group, group.member, '@分析师 二', { fileIds: [file] })
  try { await finished(second) } finally { conversations.getRunQuestion = before }
  assert.equal((await runs.getRun(tenantId, second))!.status, 'failed')
  await orchestration.retry(second, group.member)
  const manifest = await waitForManifest(second)
  assert.equal(manifest.input.message, '@分析师 一\n\n@分析师 二')
  assert.deepEqual(manifest.input.file_mounts.map(item => item.file_id), [file])

  runtime.useTool(second)
  const third = await ask(group, group.member, '@分析师 三', { fileIds: [file] })
  await orchestration.cancel(third, group.member)
  const byColleague = await orchestration.retry(third, group.other)
  const taken = await waitForManifest(byColleague!.id)
  assert.equal(taken.input.message, '@分析师 三')
  assert.deepEqual(taken.input.file_mounts.map(item => item.file_id), [file])
})

test('排队的追问沿用当时的附件与本次的时限，不带入排队期间发给别的 Agent 的文件', async () => {
  const group = await createGroup('carried')
  const [original, contract] = [await upload(group, '原始.md'), await upload(group, '合同.md')]
  const first = await ask(group, group.member, '@分析师 查销量', { fileIds: [original] })
  await waitForManifest(first)
  runtime.useTool(first)
  const second = (await orchestration.startRun({
    userId: group.member, sessionId: group.session, prompt: '@分析师 和上月比呢', idempotencyKey: randomUUID(),
    workspaceAgentMemberId: group.agents.analyst, cumulativeBudget: { maxDurationMs: 60_000 },
  }))!.id
  await waitForManifest(await ask(group, group.member, '@校对 看合同', { agent: 'proofreader', fileIds: [contract] }))
  runtime.reply(first, '120 件')
  const manifest = await waitForManifest(second)
  assert.deepEqual(manifest.input.file_mounts.map(item => item.file_id), [original])
  assert.equal(manifest.limits.timeout_seconds, 60)
})

test('合并时沿用附件看先后：已选过附件的不再补旧附件，先问后选的两份都带', async () => {
  const group = await createGroup('carried-merge')
  const [old, plan] = [await upload(group, '旧.md'), await upload(group, '方案.md')]
  for (const [fileIds, expected] of [[[[plan], []], [plan]], [[[], [plan]], [old, plan]]] as const) {
    const first = await ask(group, group.member, '@分析师 看旧的', { fileIds: [old] })
    await waitForManifest(first)
    runtime.useTool(first)
    const waiting = await ask(group, group.member, '@分析师 一', { fileIds: [...fileIds[0]] })
    const last = await ask(group, group.member, '@分析师 二', { fileIds: [...fileIds[1]] })
    await until('并入', async () => runs.isSuperseded(tenantId, waiting))
    assert.equal((await runs.getRun(tenantId, waiting))!.currentAttemptId, null)
    runtime.reply(first, '好')
    assert.deepEqual((await waitForManifest(last)).input.file_mounts.map(item => item.file_id).sort(), [...expected].sort())
    runtime.reply(last, '好')
    await finished(last)
  }
})

test('并入的执行不计入使用次数；“交给它”带上并入提问的引用', async () => {
  const group = await createGroup('usage')
  const said = await ask(group, group.other, '@校对 被引用的话', { agent: 'proofreader' })
  const first = await ask(group, group.member, '@分析师 这个展开', { replyToMessageId: `message-user-${said}` })
  await waitForManifest(first)
  const second = await ask(group, group.member, '@分析师 简短些')
  await waitForManifest(second)
  runtime.reply(second, '好')
  await finished(second)
  const mine = (await new PostgresUsageAnalyticsService(database, 'Asia/Shanghai').person(group.member, '7d'))!
  assert.deepEqual([mine.runs, mine.succeededRuns, mine.finishedRuns], [1, 1, 1])

  await database`update messages set merged = true, reply_to_message_id = ${`message-user-${second}`} where id = ${`message-user-${said}`}`
  await database`insert into messages ${database((await database`select * from messages where id = ${`message-user-${said}`}`).map(row => ({ ...row, id: 'quoted-original', run_id: null, merged: false, reply_to_message_id: null })))}`
  await database`update messages set reply_to_message_id = 'quoted-original' where id = ${`message-user-${first}`}`
  const quoted = await conversations.getRunQuotedMessage(said)
  assert.ok(quoted && 'content' in quoted && quoted.content === '@校对 被引用的话')
})

test('放不下而排队时，不随前一次的每个事件重新核对', async () => {
  const group = await createGroup('misfit')
  const first = await ask(group, group.member, `@分析师 ${'长'.repeat(15_000)}`)
  await waitForManifest(first)
  await ask(group, group.member, `@分析师 ${'长'.repeat(15_000)}`)
  await new Promise(resolve => setTimeout(resolve, 200))
  const original = conversations.getGroupQuestion.bind(conversations)
  let checks = 0
  conversations.getGroupQuestion = runId => { checks += 1; return original(runId) }
  try {
    for (let index = 0; index < 20; index += 1) {
      runtime.say(first, `第 ${index} 段`)
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    await new Promise(resolve => setTimeout(resolve, 200))
  } finally { conversations.getGroupQuestion = original }
  assert.ok(checks <= 2, `核对了 ${checks} 次`)
})

// ---- 工具 ----

/** 第 `call` 次调用时像数据库断线一样失败，其余照常。 */
function failOnce<K extends 'listEarlierGroupQuestions' | 'setSupersededBy'>(target: PostgresRunRepository, method: K, call: number) {
  const original = target[method].bind(target) as (...args: unknown[]) => Promise<unknown>
  let calls = 0
  Object.assign(target, { [method]: async (...args: unknown[]) => {
    calls += 1
    if (calls === call) throw Object.assign(new Error('write CONNECTION_CLOSED'), { code: 'CONNECTION_CLOSED' })
    return original(...args)
  } })
  return () => { delete (target as unknown as Record<string, unknown>)[method] }
}

interface Group { id: string; session: string; owner: string; member: string; other: string; agents: { analyst: string; proofreader: string } }
type DiscussionItem = Extract<WorkspaceTimelineItem, { kind: 'message' | 'run' }>

async function createGroup(label: string): Promise<Group> {
  const users = Object.fromEntries(['owner', 'member', 'other'].map(role => [role, `${label}-${role}-${randomUUID().slice(0, 8)}`])) as Pick<Group, 'owner' | 'member' | 'other'>
  for (const [role, id] of Object.entries(users)) {
    await database`
      insert into users (id, tenant_id, external_subject, display_name, department_id, status, identity_provider, business_user)
      values (${id}, ${tenantId}, ${`directory:${id}`}, ${`${label}-${role}`}, null, 'active', 'local', true)`
    await database`insert into user_roles (tenant_id, user_id, role_id) values (${tenantId}, ${id}, 'role-employee') on conflict do nothing`
  }
  const agentIds = [await publishAgent('分析师'), await publishAgent('校对')]
  const created = await api('POST', `${base}/workspaces`, { as: users.owner, body: { name: `连续提问 ${label}`, agentIds, memberUserIds: [users.member, users.other] } })
  assert.equal(created.status, 201, JSON.stringify(created.body))
  const id = (created.body.data as { id: string }).id
  const members: string[] = []
  for (const agentId of agentIds) {
    const [member] = await database<{ id: string }[]>`select id from workspace_agent_members where workspace_id = ${id} and agent_id = ${agentId}`
    members.push(member!.id)
  }
  const session = await api('POST', `${base}/sessions`, { as: users.owner, body: { title: '讨论', workspaceId: id } })
  assert.equal(session.status, 201, JSON.stringify(session.body))
  return { id, session: (session.body.data as { id: string }).id, ...users, agents: { analyst: members[0]!, proofreader: members[1]! } }
}

async function ask(group: Group, as: string, prompt: string, extra: { agent?: keyof Group['agents']; fileIds?: string[]; replyToMessageId?: string; idempotencyKey?: string } = {}): Promise<string> {
  const { agent = 'analyst', ...body } = extra
  const response = await api('POST', `${base}/sessions/${group.session}/runs`, { as, body: { prompt, workspaceAgentMemberId: group.agents[agent], idempotencyKey: randomUUID(), ...body } })
  assert.equal(response.status, 202, JSON.stringify(response.body))
  return (response.body.data as { id: string }).id
}

async function upload(group: Group, name: string): Promise<string> {
  return (await content.storeSessionFile(group.session, name, 'text/markdown', Buffer.from(`# ${name}\n`), group.member)).id
}

/** 群聊里的发言与执行，旧到新。 */
async function discussion(group: Group): Promise<DiscussionItem[]> {
  const response = await api('GET', `${base}/workspaces/${group.id}/timeline?limit=100`, { as: group.member })
  assert.equal(response.status, 200, JSON.stringify(response.body))
  return (response.body.data as WorkspaceTimelinePage).items.filter((item): item is DiscussionItem => item.kind === 'message' || item.kind === 'run').reverse()
}

function historyText(manifest: RuntimeManifest): string[] {
  return (manifest.input.conversation_history ?? []).map(message => message.content)
}

async function notices(userId: string) {
  return database<{ runId: string }[]>`
    select object_id as "runId" from user_notifications where recipient_user_id = ${userId} and object_type = 'run'`
}

async function finished(runId: string) {
  await until('执行结束', async () => ['succeeded', 'failed', 'cancelled'].includes((await runs.getRun(tenantId, runId))!.status))
}

async function waitForManifest(runId: string): Promise<RuntimeManifest> {
  await until(`Runtime 收到执行 ${runId}`, async () => Boolean(runtime.manifest(runId)))
  return runtime.manifest(runId)!
}

async function publishAgent(name: string): Promise<string> {
  const id = `agent-ask-${randomUUID().slice(0, 8)}`
  await database`
    insert into agents (id, tenant_id, name, description, welcome_message, owner_user_id, created_by, status, active_version_id, allow_workspace_join)
    values (${id}, ${tenantId}, ${name}, '测试', '', 'U00008', 'U00008', 'published', null, true)`
  await database`
    insert into agent_versions (id, tenant_id, agent_id, version, status, created_by, change_summary, agent_spec)
    values (${`${id}-v1`}, ${tenantId}, ${id}, '1.0.0', 'published', 'U00008', '测试', ${database.json(fixtureAgentSpec({
      agentId: id, version: '1.0.0', name, description: '测试', welcomeMessage: '', examplePrompts: ['测试'] as string[],
      systemPrompt: '测试 Agent，按说明给出简洁的结论。', maxOutputBytes: 65536, maxToolCalls: 20, timeoutSeconds: 300, skills: [] as string[],
    }))})`
  await database`update agents set active_version_id = ${`${id}-v1`} where tenant_id = ${tenantId} and id = ${id}`
  await grantRoleVisibility(database, 'agent', id, ['role-employee'])
  return id
}

async function until(what: string, check: () => Promise<boolean>, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await new Promise(resolve => setTimeout(resolve, 30))
  }
  throw new Error(`等待超时：${what}`)
}

function identityOf(userId: string): RequestIdentity {
  return {
    audience: 'workbench', applicationId: 'test-workbench', sessionHash: `test-session-${userId}`, userId, subject: `directory:${userId}`,
    profile: { id: userId, name: userId, title: '员工', department: '测试部门', avatarText: '测', role: 'employee' },
    roleIds: ['role-employee'], permissions: ['workbench:use'], dataScopes: [], authorizationVersion: 1, identityProvider: 'local-password',
  }
}

async function api(method: string, path: string, options: { as: string; body?: unknown }) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { Accept: 'application/json', 'x-test-user-id': options.as, ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  })
  return { status: response.status, body: await response.json().catch(() => null) as { data?: unknown; error?: { message: string } } }
}
