import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, afterEach, before, test } from 'node:test'

import type { AutoReplyMode } from '../domain/group-auto-reply.ts'
import type { DatabaseClient } from '../infrastructure/postgres/database.ts'
import { createThrowawayDatabase, type ThrowawayDatabase } from '../infrastructure/postgres/test-database.ts'
import { LocalObjectStorage } from '../infrastructure/storage/local-object-storage.ts'
import { AgentRecommendationService } from '../modules/agent/agent-recommendation-service.ts'
import { PostgresAgentService } from '../modules/agent/postgres-agent-service.ts'
import { PostgresAuthorizationService } from '../modules/authorization/postgres-authorization-service.ts'
import type { KnowledgeProvider, KnowledgeResolution } from '../modules/knowledge/knowledge-provider.ts'
import { ModelGovernanceService } from '../modules/model/model-governance-service.ts'
import { PostgresModelGovernanceRepository } from '../modules/model/postgres-model-governance-repository.ts'
import { PostgresRunRepository } from '../modules/run/postgres-run-repository.ts'
import { RunOrchestrationService } from '../modules/run/run-orchestration-service.ts'
import type { AgentRuntimePort, RuntimeEvent, RuntimeExecutionHandle, RuntimeExecutionSnapshot, RuntimeHealth, RuntimeManifest } from '../modules/runtime/runtime-types.ts'
import { PostgresTaskRepository } from '../modules/task/postgres-task-repository.ts'
import { PostgresAutoReplySettingsService, type GroupAutoReplySettings } from '../modules/workbench/application/postgres-auto-reply-settings-service.ts'
import { PostgresContentService } from '../modules/workbench/application/postgres-content-service.ts'
import { PostgresConversationRepository } from '../modules/workbench/application/postgres-conversation-repository.ts'
import { PostgresConversationTargetService } from '../modules/workbench/application/postgres-conversation-target-service.ts'
import { PostgresGroupAutoReplyService } from '../modules/workbench/application/postgres-group-auto-reply-service.ts'
import { PostgresProjectService } from '../modules/workbench/application/postgres-project-service.ts'
import { PostgresUserNotificationService, type UserNotificationItem } from '../modules/workbench/application/postgres-user-notification-service.ts'
import { PostgresWorkspaceAgentMemberService } from '../modules/workbench/application/postgres-workspace-agent-member-service.ts'
import { PostgresWorkspaceLifecycleService } from '../modules/workbench/application/postgres-workspace-lifecycle-service.ts'
import { PostgresWorkspaceMemberService } from '../modules/workbench/application/postgres-workspace-member-service.ts'
import { PostgresWorkspaceService } from '../modules/workbench/application/postgres-workspace-service.ts'
import { PostgresWorkspaceTimelineService, type WorkspaceTimelineItem, type WorkspaceTimelinePage } from '../modules/workbench/application/postgres-workspace-timeline-service.ts'
import { PostgresWorkspaceUsageService } from '../modules/workbench/application/postgres-workspace-usage-service.ts'
import { fixtureAgentSpec } from '../testing/agent-spec-fixture.ts'
import { grantRoleVisibility } from '../testing/visibility-fixture.ts'
import type { RequestIdentity } from '../modules/identity/types.ts'
import { Router } from './router.ts'
import { registerContentRoutes } from './workbench/content-routes.ts'
import { registerConversationRoutes } from './workbench/conversation-routes.ts'
import { registerConversationTargetRoutes } from './workbench/conversation-target-routes.ts'
import { registerGroupAutoReplyRoutes } from './workbench/group-auto-reply-routes.ts'
import { registerProjectRoutes } from './workbench/project-routes.ts'
import { registerUserNotificationRoutes } from './workbench/user-notification-routes.ts'
import { registerWorkspaceAgentMemberRoutes } from './workbench/workspace-agent-member-routes.ts'
import { registerWorkspaceLifecycleRoutes } from './workbench/workspace-lifecycle-routes.ts'
import { registerWorkspaceMemberRoutes } from './workbench/workspace-member-routes.ts'
import { registerWorkspaceTimelineRoutes } from './workbench/workspace-timeline-routes.ts'
import { registerWorkspaceUsageRoutes } from './workbench/workspace-usage-routes.ts'

// GC-S5 群助手自动回复（群聊协作方案 8.3～8.6）。到点与截止都直接改库里的时间，不真等。

const tenantId = 'tenant-dsh-work'
const base = '/api/workbench/v1'
const assistantId = 'agent-project-planner'
const searching = '群助手正在查找解答…'
const failedPrompt = '暂时没有结果，可以稍后再问或 @ 同事'

let throwaway: ThrowawayDatabase
let database: DatabaseClient
let storageRoot = ''
let server: Server
let baseUrl = ''
let runtime: ControlledRuntime
let runs: PostgresRunRepository
let autoReplies: PostgresGroupAutoReplyService
let orchestration: RunOrchestrationService
let idleWaitMinutes = 5
let knowledge: Partial<KnowledgeResolution> = {}
let knowledgeQueries: Array<{ query: string; fallbackQuery?: string; workspaceId?: string }> = []
let policy: () => Promise<{ blocked: boolean }> = async () => ({ blocked: false })
const secret = 'sk-test'

const emptyKnowledge: KnowledgeResolution = { status: 'not_applicable', documents: [], citations: [], skippedBases: [] }
const handbook = {
  ordinal: 1, externalDocumentId: 'doc-vpn', knowledgeBaseId: 'kb-it', knowledgeBaseName: 'IT 服务手册', title: 'VPN 使用说明', fileName: 'vpn.md',
  documentUpdatedAt: '2026-12-01T00:00:00.000Z', contentChecksum: 'c'.repeat(64), excerpt: 'VPN 密码每 90 天更换一次。', relevanceScore: 0.9,
}
const answer = { result: 'answer', text: 'VPN 密码每 90 天更换一次。', sources: ['K1'] }

/** 受理后保持运行，直到测试给出模型的回复、让它失败或取消。 */
class ControlledRuntime implements AgentRuntimePort {
  private readonly executions = new Map<string, {
    manifest: RuntimeManifest; events: RuntimeEvent[]; listeners: Set<(event: RuntimeEvent) => void>
    end?: (events: Array<[RuntimeEvent['event_type'], string]>) => void
  }>()

  manifest(runId: string) { return this.executions.get(runId)?.manifest }
  isRunning(runId: string) { return Boolean(this.executions.get(runId)?.end) }
  reply(runId: string, output: unknown) {
    this.executions.get(runId)?.end?.([
      ['assistant.completed', typeof output === 'string' ? output : JSON.stringify(output)], ['run.completed', '已完成'],
    ])
  }
  fail(runId: string) { this.executions.get(runId)?.end?.([['run.failed', '执行失败']]) }
  endAll() { for (const runId of this.executions.keys()) this.fail(runId) }

  async execute(manifest: RuntimeManifest): Promise<RuntimeExecutionHandle> {
    const acceptedAt = new Date().toISOString()
    const state: NonNullable<ReturnType<ControlledRuntime['executions']['get']>> = { manifest, events: [], listeners: new Set() }
    this.executions.set(manifest.run_id, state)
    const emit = (type: RuntimeEvent['event_type'], text: string) => {
      const event: RuntimeEvent = {
        event_id: randomUUID(), run_id: manifest.run_id, attempt_id: manifest.attempt_id, sequence: state.events.length + 1,
        event_type: type, occurred_at: new Date().toISOString(), display_message: text, safe_metadata: {},
        trace_id: `trace-${manifest.run_id}`, parent_event_id: null,
      }
      state.events.push(event)
      state.listeners.forEach(listener => listener(event))
    }
    emit('run.started', '已启动')
    const done = new Promise<RuntimeExecutionSnapshot>(resolve => {
      state.end = events => {
        state.end = undefined
        for (const [type, text] of events) emit(type, text)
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

  async cancel(runId: string) {
    const end = this.executions.get(runId)?.end
    end?.([['run.cancel_requested', '已请求停止'], ['run.cancelled', '已停止']])
    return { accepted: Boolean(end) }
  }
  status(): RuntimeExecutionSnapshot | undefined { return undefined }
  async health(): Promise<RuntimeHealth> {
    return { status: 'healthy', runtimeId: 'runtime-local-01', activeExecutions: 0, acceptingRuns: true, dshRepository: '/tmp', transport: 'acp-stdio', message: 'test' }
  }
  async close() {}
}

before(async () => {
  throwaway = await createThrowawayDatabase({ namePrefix: 'dsh_work_auto_reply_test', maxConnections: 8 })
  database = throwaway.client
  storageRoot = await mkdtemp(join(tmpdir(), 'dsh-work-auto-reply-'))
  const authorization = new PostgresAuthorizationService(database)
  const agents = new PostgresAgentService(database)
  const agentMembers = new PostgresWorkspaceAgentMemberService(database, authorization, agents)
  const content = new PostgresContentService(database, new LocalObjectStorage(storageRoot), authorization)
  const conversations = new PostgresConversationRepository(database)
  const projects = new PostgresProjectService(database, agentMembers)
  const recommendations = new AgentRecommendationService(database, agents, authorization)
  const workspaces = new PostgresWorkspaceService(database)
  runs = new PostgresRunRepository(database)
  runtime = new ControlledRuntime()
  autoReplies = new PostgresGroupAutoReplyService(database, { idleWaitMinutes: () => idleWaitMinutes })
  const provider: KnowledgeProvider = {
    resolveContext: async input => {
      if (input.workspaceId) knowledgeQueries.push({ query: input.query, fallbackQuery: input.fallbackQuery, workspaceId: input.workspaceId })
      return { ...emptyKnowledge, ...knowledge }
    },
    addCitationFooter: async (_attemptId, text) => text,
  }
  orchestration = new RunOrchestrationService(
    runs, conversations, new ModelGovernanceService(new PostgresModelGovernanceRepository(database)), runtime,
    content, undefined, agents, provider, authorization, {
      agentMembers, agentRecommendations: recommendations, projectTasks: projects, tasks: new PostgresTaskRepository(database), autoReplies,
      inputPolicy: { check: () => policy(), containsSecrets: async text => text.includes(secret), blockedError: () => new Error('含密钥') },
    },
  )
  projects.attachRunStarter(orchestration)
  const router = new Router({ authenticateApi: request => Promise.resolve(identityOf(String(request.headers['x-test-user-id']))) })
  registerContentRoutes(router, content, authorization, agentMembers)
  registerConversationRoutes(router, conversations, orchestration, runs, agents, authorization, undefined, undefined, agentMembers, autoReplies)
  registerConversationTargetRoutes(router, new PostgresConversationTargetService(database, agents), authorization)
  registerGroupAutoReplyRoutes(router, new PostgresAutoReplySettingsService(database, () => orchestration.wakeAutoReplies()), autoReplies, authorization)
  registerProjectRoutes(router, projects, authorization)
  registerUserNotificationRoutes(router, new PostgresUserNotificationService(database), authorization)
  registerWorkspaceAgentMemberRoutes(router, agentMembers, authorization)
  registerWorkspaceLifecycleRoutes(router, new PostgresWorkspaceLifecycleService(database), authorization)
  registerWorkspaceMemberRoutes(router, new PostgresWorkspaceMemberService(database, authorization), authorization)
  registerWorkspaceTimelineRoutes(router, new PostgresWorkspaceTimelineService(database, workspaces, undefined, recommendations, autoReplies), authorization)
  registerWorkspaceUsageRoutes(router, new PostgresWorkspaceUsageService(database, workspaces, authorization), authorization)
  server = createServer((request, response) => void router.handle(request, response))
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('测试 HTTP Server 没有获得端口')
  baseUrl = `http://127.0.0.1:${address.port}`
})

/** 平台同时只执行一条自动回复：每个用例结束时清空，避免互相等待。 */
afterEach(async () => {
  idleWaitMinutes = 5
  knowledge = {}
  knowledgeQueries = []
  policy = async () => ({ blocked: false })
  await database`
    update group_auto_replies set status = 'cancelled', finished_at = now()
     where tenant_id = ${tenantId} and status in ('waiting', 'running')`
  await until('执行全部结束', async () => {
    runtime.endAll()
    const [row] = await database<{ count: number }[]>`
      select count(*)::integer as count from runs where tenant_id = ${tenantId} and status in ('queued', 'running', 'cancel_requested')`
    if (row!.count) orchestration.wakeAutoReplies()
    return row!.count === 0
  })
})

after(async () => {
  await orchestration?.close()
  if (server?.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  await throwaway?.dispose()
  await rm(storageRoot, { recursive: true, force: true })
})

test('新群默认开启，建群时可以关掉，已有的群保持关闭；系统记录写明群助手会回复', async () => {
  const group = await createGroup('default')
  assert.deepEqual(await settings(group), { mode: 'idle', helper: { userId: group.owner, name: 'default-owner' } })
  const joined = (await timeline(group, group.member)).items.filter(item => item.kind === 'system' && item.activityKind === 'agent_member_added')
  assert.deepEqual(joined.map(item => item.kind === 'system' && [item.subjectName, item.safeMetadata['autoReplyMode']]), [['群助手', 'idle']])
  // 同一批加入的时间相同：不论 ID 大小，这一条都排在最后，“创建了群组，添加了某某”才能合并成一行。
  await database`update workspace_activity_events set id = 'wact-0-' || id where workspace_id = ${group.id} and safe_metadata ? 'autoReplyMode'`
  const batch = (await timeline(group, group.member)).items.flatMap(item => item.kind === 'system' ? [item.activityKind] : [])
  assert.deepEqual([batch[0], batch.at(-1)], ['agent_member_added', 'workspace_created'])
  assert.ok(batch.includes('member_added'))

  const closed = await createGroup('closed', { autoReply: false })
  assert.equal((await settings(closed)).mode, 'off')
  const closedJoined = (await timeline(closed, closed.owner)).items.find(item => item.kind === 'system' && item.activityKind === 'agent_member_added')
  assert.equal(closedJoined?.kind === 'system' && closedJoined.safeMetadata['autoReplyMode'], undefined)
  assert.equal((await api('POST', `${base}/workspaces`, { as: closed.owner, body: { name: '无效', autoReply: 'yes' } })).status, 422)

  await database`
    insert into workspaces (id, tenant_id, name, description, workspace_type, created_by, status)
    values ('ws-before-auto-reply', ${tenantId}, '老群', '', 'team', ${group.owner}, 'active')`
  const [old] = await database<{ mode: string }[]>`select auto_reply_mode as mode from workspaces where id = 'ws-before-auto-reply'`
  assert.equal(old!.mode, 'off')
})

test('设置只有创建人能改，全体可见；改档位写系统记录，协助同事离开后改回创建人', async () => {
  const group = await createGroup('settings')
  const put = (as: string, body: unknown) => api('PUT', `${base}/workspaces/${group.id}/auto-reply`, { as, body })
  assert.equal((await put(group.member, { mode: 'off' })).status, 403)
  assert.equal((await put(group.owner, { mode: 'always' })).status, 422)
  assert.equal((await put(group.owner, { helperUserId: 'U00001' })).status, 422, '协助同事必须是群成员')
  assert.equal((await put(group.owner, { mode: 'now', helperUserId: group.other })).status, 200)
  assert.deepEqual(await settings(group, group.member), { mode: 'now', helper: { userId: group.other, name: 'settings-other' } })
  await put(group.owner, { mode: 'now' })
  await put(group.owner, { mode: 'off' })
  const changes = (await timeline(group, group.member)).items.flatMap(item => item.kind === 'system' && item.activityKind === 'auto_reply_changed' ? [item.safeMetadata] : [])
  assert.deepEqual(changes, [{ mode: 'off', previousMode: 'now' }, { mode: 'now', previousMode: 'idle' }], '没有变化时不写')

  assert.equal((await api('POST', `${base}/workspaces/${group.id}/exit`, { as: group.other })).status, 200)
  assert.equal((await settings(group)).helper?.userId, group.owner)
  assert.equal((await api('GET', `${base}/workspaces/${group.id}/auto-reply`, { as: group.other })).status, 403)
})

test('登记：只有没 @ 人、不是回复同事的群聊发言才登记，同一人接着说合并并重新计时', async () => {
  const group = await createGroup('register')
  const first = await say(group, group.member, 'VPN 密码')
  const second = await say(group, group.member, '多久换一次？')
  const [merged, ...rest] = await records(group)
  assert.equal(rest.length, 0)
  assert.deepEqual([merged!.status, merged!.messageIds, merged!.triggerMessageId], ['waiting', [first, second], second])
  assert.ok(Math.abs(merged!.dueInSeconds - 300) <= 3)

  // 群里没有人说话时，设置改短只影响之后的发言。
  idleWaitMinutes = 1
  assert.ok((await records(group))[0]!.dueInSeconds > 290)
  await say(group, group.member, '有人知道吗')
  assert.ok(Math.abs((await records(group))[0]!.dueInSeconds - 60) <= 3)

  // 其他同事说话：原记录取消，自己的发言另行登记。
  await say(group, group.other, '我也想知道')
  assert.deepEqual((await records(group)).map(record => [record.askerUserId, record.status]), [[group.member, 'cancelled'], [group.other, 'waiting']])
  // @ 同事、回复同事：不登记，并取消自己等待中的。
  await say(group, group.other, '@register-member 你知道吗', { mentionedUserIds: [group.member] })
  assert.deepEqual((await records(group)).map(record => record.status), ['cancelled', 'cancelled'])
  await say(group, group.other, '90 天', { replyToMessageId: second })
  assert.equal((await records(group)).length, 2)

  await setMode(group, 'off')
  await say(group, group.member, '还有人吗')
  assert.equal((await records(group)).length, 2, '关闭时不登记')

  const alone = await createGroup('alone', { members: false })
  await say(alone, alone.owner, '自言自语')
  assert.equal((await records(alone)).length, 0, '只有一位员工时不登记')
})

test('@ 了 Agent：提问者的记录取消，“没人回应时”其他人的也取消', async () => {
  const group = await createGroup('mention-agent')
  await say(group, group.member, 'VPN 密码多久换一次？')
  await askAgent(group, group.other, '@群助手 帮我列一下任务')
  assert.deepEqual((await records(group)).map(record => record.status), ['cancelled'])

  await setMode(group, 'now')
  await say(group, group.member, '发票怎么开？')
  await askAgent(group, group.other, '@群助手 再列一次')
  assert.equal((await records(group)).at(-1)!.status, 'waiting', '“立即”档不受其他人影响')
  await askAgent(group, group.member, '@群助手 发票怎么开？')
  assert.equal((await records(group)).at(-1)!.status, 'cancelled')
})

test('转交创建人期间，原创建人等到锁之后不能再改设置', async () => {
  const group = await createGroup('transfer')
  let changing: ReturnType<typeof api> | undefined
  await database.begin(async transaction => {
    await transaction`select 1 from workspaces where id = ${group.id} for update`
    changing = api('PUT', `${base}/workspaces/${group.id}/auto-reply`, { as: group.owner, body: { mode: 'off' } })
    await until('在等空间锁', async () => (await database`select 1 from pg_locks where not granted`).length > 0)
    await transaction`update workspace_members set member_role = 'member' where workspace_id = ${group.id} and user_id = ${group.owner}`
    await transaction`update workspace_members set member_role = 'owner' where workspace_id = ${group.id} and user_id = ${group.member}`
  })
  assert.equal((await changing!).status, 403)
  assert.equal((await settings(group, group.member)).mode, 'idle')
})

test('回答：带上来源、引用所答的发言，通知提问者并计入用量，不出执行记录', async () => {
  knowledge = { status: 'ok', citations: [handbook] }
  const group = await createGroup('answer')
  await api('PUT', `${base}/workspaces/${group.id}/brief`, { as: group.owner, body: { content: '目标：完成 VPN 切换' } })
  await say(group, group.other, '早上好')
  await say(group, group.member, 'VPN 密码')
  const asked = await say(group, group.member, '多久换一次？')
  const { runId, manifest } = await runDue(group)

  assert.deepEqual([manifest.purpose, manifest.session_id, manifest.workspace_id, manifest.tools, manifest.skills, manifest.user_context.user_id],
    ['group-auto-reply', null, group.id, [], [], group.member])
  const material = JSON.parse(manifest.input.message) as { question: Array<{ sender: string; content: string }>; discussion: Array<{ content: string }>; knowledge: Array<{ id: string }> }
  assert.deepEqual(material.question.map(item => [item.sender, item.content]), [['answer-member', 'VPN 密码'], ['answer-member', '多久换一次？']])
  assert.deepEqual(material.discussion.map(item => item.content), ['早上好'])
  assert.deepEqual(material.knowledge.map(item => item.id), ['K1'])
  assert.deepEqual(knowledgeQueries.map(item => [item.query, item.workspaceId]), [['VPN 密码\n多久换一次？', group.id]])

  runtime.reply(runId, answer)
  const record = await ended(group)
  assert.deepEqual([record.status, record.outcome], ['done', 'answer'])
  const reply = replyOf(await timeline(group, group.other), runId)
  assert.deepEqual([reply.content, reply.agentName, reply.question?.messageId, reply.question?.text], [answer.text, '群助手', asked, '多久换一次？'])
  assert.deepEqual(reply.autoReply, {
    id: record.id, sources: [{ kind: 'knowledge', knowledgeBaseId: 'kb-it', documentId: 'doc-vpn', title: 'VPN 使用说明', fileName: 'vpn.md' }], helper: null, asked: null,
  })
  assert.equal((await timeline(group, group.other)).items.some(item => item.kind === 'run'), false)

  const [notice] = await notifications(group.member)
  assert.deepEqual([notice?.kind, notice?.visible, notice?.objectName, notice?.target], ['agent_replied', true, '群助手', { type: 'run', id: runId, sessionId: group.session }])
  assert.deepEqual(await notifications(group.other), [])
  await api('POST', `${base}/me/conversation-targets/group/${group.id}/read`, { as: group.member, body: {} })

  // 之后 @ 群助手时，历史里有这条回复。
  const later = await waitForManifest(await askAgent(group, group.member, '@群助手 还有别的要求吗'))
  assert.equal(later.input.conversation_history?.at(-1)?.content, answer.text)
  await database`
    insert into model_usage_events (
      id, tenant_id, run_id, attempt_id, provider, model, input_tokens, output_tokens, latency_ms, cost_amount, cost_currency, status, trace_id, estimated, occurred_at
    )
    select 'usage-' || r.id, r.tenant_id, r.id, r.current_attempt_id, 'dsh-default', 'dsh-default', 100, 20, 10, 0, 'CNY', 'success', 'trace-usage', false, now()
      from runs r where r.id = ${runId}`
  const usage = (await api('GET', `${base}/workspaces/${group.id}/usage`, { as: group.other })).body.data as { totals: { callCount: number; totalTokens: number } }
  assert.deepEqual([usage.totals.callCount, usage.totals.totalTokens], [1, 120])
})

test('没有依据的回答不发出；“没人回应时”答不上也不出声，不发通知', async () => {
  knowledge = { status: 'ok', citations: [handbook] }
  const group = await createGroup('no-source')
  for (const output of [{ ...answer, sources: ['K9'] }, { result: 'unanswered' }, { result: 'silent' }]) {
    await say(group, group.member, '年假怎么算？')
    const { runId } = await runDue(group)
    runtime.reply(runId, output)
    assert.equal((await ended(group)).status, 'done')
  }
  assert.deepEqual((await records(group)).map(record => record.outcome), ['unanswered', 'unanswered', 'silent'])
  assert.equal((await timeline(group, group.member)).items.some(item => item.kind === 'message' && item.role === 'assistant'), false)
  assert.deepEqual(await notifications(group.member), [])
})

test('“立即”：到点显示“正在查找”，只有提问者看得到；答不上时可以请同事，只受理一次，对方打开群后提醒消失', async () => {
  knowledge = { status: 'ok', citations: [] }
  const group = await createGroup('help', { mode: 'now' })
  await say(group, group.member, '在吗')
  assert.equal((await timeline(group, group.member)).autoReplyPrompt?.text ?? null, null, '停顿期间不提示')
  const asked = await say(group, group.member, '差旅超标找谁批？')
  assert.ok((await records(group))[0]!.dueInSeconds <= 5)
  const { runId } = await runDue(group)
  assert.equal((await timeline(group, group.member)).autoReplyPrompt?.text ?? null, searching)
  assert.equal((await timeline(group, group.other)).autoReplyPrompt?.text ?? null, null)
  runtime.reply(runId, { result: 'unanswered' })
  const record = await ended(group)
  const page = await timeline(group, group.member)
  assert.equal(page.autoReplyPrompt?.text ?? null, null)
  assert.equal(replyOf(page, runId).content, '知识库中没有查到这个问题。')
  assert.deepEqual(replyOf(page, runId).autoReply?.helper, { userId: group.owner, name: 'help-owner' })
  assert.equal(replyOf(await timeline(group, group.other), runId).autoReply?.helper, null, '只有提问者能点')

  const ask = (as: string, workspaceId = group.id) => api('POST', `${base}/workspaces/${workspaceId}/auto-replies/${record.id}/ask-helper`, { as })
  assert.equal((await ask(group.other)).status, 404)
  assert.deepEqual((await Promise.all([ask(group.member), ask(group.member)])).map(result => result.status), [200, 200])
  for (const viewer of [group.member, group.other]) {
    const after = await timeline(group, viewer)
    assert.deepEqual(replyOf(after, runId).autoReply?.asked, { askerName: 'help-member', helperName: 'help-owner' })
    assert.equal(after.items.some(item => item.kind === 'message' && item.content.includes('请协助')), false, '不单独显示')
  }
  const [mention, ...others] = await notifications(group.owner)
  assert.equal(others.length, 0)
  assert.deepEqual([mention?.kind, mention?.actor?.name, mention?.target], ['mention', 'help-member', { type: 'message', id: asked, sessionId: group.session }], '跳到原问题')
  assert.equal(await mentioned(group, group.owner), true)
  await api('POST', `${base}/me/conversation-targets/group/${group.id}/read`, { as: group.owner, body: {} })
  assert.equal(await mentioned(group, group.owner), false)

  // 请过同事之后，同一个人再问，答不上只在提示行告诉他。
  await say(group, group.member, '那机票呢？')
  runtime.reply((await runDue(group)).runId, { result: 'unanswered' })
  assert.equal((await ended(group)).replyMessageId, null)
  assert.equal((await timeline(group, group.member)).autoReplyPrompt?.text ?? null, '知识库中没有查到这个问题')
  // 协助同事在群里说话：不登记。
  const before = (await records(group)).length
  await say(group, group.owner, '机票也找我')
  assert.equal((await records(group)).length, before)
  // 后来的 @Agent 能看到请协助的话，是提问者本人说的。
  const history = (await waitForManifest(await askAgent(group, group.other, '@群助手 总结一下'))).input.conversation_history
  assert.equal(history?.find(message => message.content.includes('请协助'))?.sender, 'help-member')
})

test('群里没有知识库时写“答不上”；创建人自己提问、没有别人可请时没有按钮', async () => {
  const group = await createGroup('no-library', { mode: 'now' })
  await setHelper(group, group.member)
  await say(group, group.owner, '食堂几点开门？')
  const { runId } = await runDue(group)
  runtime.reply(runId, { result: 'unanswered' })
  await ended(group)
  assert.equal(replyOf(await timeline(group, group.owner), runId).content, '这个问题我答不上。')
  assert.equal(replyOf(await timeline(group, group.owner), runId).autoReply?.helper?.userId, group.member)
  // 设置的同事停用后改请创建人；创建人就是提问者本人。
  await database`update users set status = 'disabled' where tenant_id = ${tenantId} and id = ${group.member}`
  assert.equal(replyOf(await timeline(group, group.owner), runId).autoReply?.helper, null)
  const refused = await api('POST', `${base}/workspaces/${group.id}/auto-replies/${(await records(group))[0]!.id}/ask-helper`, { as: group.owner })
  assert.equal(refused.status, 409)
})

test('失败、解析不了与知识库不可用：不说“没有查到”，不发通知；“立即”档给提示，再发言时消失', async () => {
  const group = await createGroup('failure', { mode: 'now' })
  const ask = async () => { await say(group, group.member, '发票抬头是什么？') }
  await ask()
  runtime.fail((await runDue(group)).runId)
  assert.equal((await ended(group)).status, 'failed')
  assert.equal((await timeline(group, group.member)).autoReplyPrompt?.text ?? null, failedPrompt)
  assert.equal((await timeline(group, group.other)).autoReplyPrompt?.text ?? null, null)

  await ask()
  assert.equal((await timeline(group, group.member)).autoReplyPrompt?.text ?? null, null, '再发言时消失')
  runtime.reply((await runDue(group)).runId, '我来帮你查一下')
  assert.equal((await ended(group)).status, 'failed')

  knowledge = { status: 'unavailable', failureReason: 'timeout' }
  await ask()
  await makeDue(group)
  const unavailable = await ended(group)
  assert.equal(unavailable.status, 'failed')
  assert.equal(runtime.manifest(unavailable.runId!), undefined, '不跑模型')
  assert.equal((await runs.getRun(tenantId, unavailable.runId!))?.status, 'failed')

  // 连接被停用同样是不可用：不说“答不上”。
  knowledge = { status: 'unavailable', failureReason: 'not_configured' }
  await ask()
  await makeDue(group)
  assert.equal((await ended(group)).status, 'failed')

  assert.equal((await timeline(group, group.member)).items.some(item => item.kind === 'message' && item.role === 'assistant'), false)
  assert.deepEqual(await notifications(group.member), [])
})

test('执行中复核：有人回应、关闭、归档或群助手离开后停止，结果不写入', async () => {
  const cases: Array<[string, AutoReplyMode, (group: Group) => Promise<unknown>]> = [
    ['reply', 'idle', group => say(group, group.other, '90 天')],
    ['close', 'idle', group => setMode(group, 'off')],
    ['switch', 'now', group => setMode(group, 'idle')],
    ['archive', 'now', group => api('POST', `${base}/workspaces/${group.id}/archive`, { as: group.owner })],
    ['leave', 'now', group => database`update workspace_agent_members set status = 'disabled' where workspace_id = ${group.id}`],
    ['exit', 'now', group => api('POST', `${base}/workspaces/${group.id}/exit`, { as: group.member })],
  ]
  for (const [label, mode, interrupt] of cases) {
    const group = await createGroup(`stop-${label}`, { mode })
    await say(group, group.member, 'VPN 密码多久换一次？')
    const { runId } = await runDue(group)
    const result = await interrupt(group)
    if (result && typeof result === 'object' && 'status' in result) assert.equal(result.status, 200, label)
    orchestration.wakeAutoReplies()
    await until(`${label}：执行停止`, async () => (await runs.getRun(tenantId, runId))?.status === 'cancelled')
    assert.equal((await records(group)).find(record => record.runId === runId)!.status, 'cancelled', label)
    assert.equal(await replyCount(group), 0, label)
  }
})

test('写入前复核：没来得及取消时也认得出后来的发言，不写入', async () => {
  knowledge = { status: 'ok', citations: [handbook] }
  const group = await createGroup('recheck')
  await say(group, group.member, 'VPN 密码多久换一次？')
  const { runId } = await runDue(group)
  // @Agent 的取消与发言不在同一事务：这里只留下发言。
  await askAgent(group, group.other, '@群助手 看下任务')
  await database`update group_auto_replies set status = 'running', finished_at = null where run_id = ${runId}`
  if (runtime.isRunning(runId)) runtime.reply(runId, answer)
  await ended(group)
  assert.equal((await records(group))[0]!.status, 'cancelled')
  assert.equal(await replyCount(group), 0)
})

test('“立即”：已显示提示后提问者再 @ 同事不取消，停顿期间 @ 的取消；其他人说话不影响', async () => {
  knowledge = { status: 'ok', citations: [handbook] }
  const group = await createGroup('mention-now', { mode: 'now' })
  await say(group, group.member, 'VPN 密码多久换一次？')
  await say(group, group.member, '@mention-now-other 你知道吗', { mentionedUserIds: [group.other] })
  assert.equal((await records(group))[0]!.status, 'cancelled')

  await say(group, group.member, 'VPN 密码多久换一次？')
  const { runId } = await runDue(group)
  await say(group, group.member, '@mention-now-other 你知道吗', { mentionedUserIds: [group.other] })
  await say(group, group.other, '我看看')
  runtime.reply(runId, answer)
  await until('写入回复', async () => await replyCount(group) === 1)
  assert.equal((await timeline(group, group.member)).autoReplyPrompt?.text ?? null, null)

  // 同事那句“我看看”也会判断一次，不出声。
  runtime.reply((await runDue(group)).runId, { result: 'silent' })
  assert.deepEqual([(await ended(group)).askerUserId, await replyCount(group)], [group.other, 1])

  // 有同事在帮忙时，答不上只在提示行告诉提问者。
  await say(group, group.member, '打印机怎么连？')
  runtime.reply((await runDue(group)).runId, { result: 'unanswered' })
  assert.equal((await ended(group)).outcome, 'unanswered')
  assert.equal(await replyCount(group), 1)
  assert.equal((await timeline(group, group.member)).autoReplyPrompt?.text ?? null, '知识库中没有查到这个问题')
})

test('执行中提问者又发言：这次照常完成，新发言另登记', async () => {
  knowledge = { status: 'ok', citations: [handbook] }
  const group = await createGroup('again')
  await say(group, group.member, 'VPN 密码多久换一次？')
  const { runId } = await runDue(group)
  const second = await say(group, group.member, '还有邮箱密码')
  assert.deepEqual((await records(group)).map(record => [record.status, record.messageIds.length]), [['running', 1], ['waiting', 1]])
  runtime.reply(runId, answer)
  await until('写入回复', async () => await replyCount(group) === 1)
  assert.deepEqual((await records(group)).map(record => [record.status, record.triggerMessageId === second]), [['done', false], ['waiting', true]])
})

test('追问：自动回复后 2 分钟内原提问者接着问，停顿 5 秒；期间有人说话或已交给 Agent 的按设定时间', async () => {
  knowledge = { status: 'ok', citations: [handbook] }
  const group = await createGroup('follow')
  const answerOnce = async () => {
    await say(group, group.member, 'VPN 密码多久换一次？')
    const { runId } = await runDue(group)
    runtime.reply(runId, answer)
    await until('写入回复', async () => (await records(group)).every(record => record.status !== 'running'))
  }
  await answerOnce()
  await say(group, group.member, '那怎么换呢')
  const [, followUp] = await records(group)
  assert.ok(followUp!.followUp && followUp!.dueInSeconds <= 5)
  await say(group, group.member, '在哪个页面')
  assert.ok((await records(group))[1]!.dueInSeconds <= 5, '合并后仍是追问')
  assert.equal((await timeline(group, group.member)).autoReplyPrompt?.text ?? null, null, '追问不显示提示')
  runtime.reply((await runDue(group)).runId, { result: 'unanswered' })
  await until('追问有结果', async () => (await records(group))[1]!.status === 'done')
  assert.equal(await replyCount(group), 1, '追问答不上不出声')

  await say(group, group.other, '我也遇到过')
  await say(group, group.member, '你怎么换的')
  assert.ok((await records(group)).at(-1)!.dueInSeconds > 200, '有人说话后按设定时间')

  await answerOnce()
  await askAgent(group, group.member, '@群助手 记个任务')
  await say(group, group.member, '还有什么要改')
  assert.ok((await records(group)).at(-1)!.dueInSeconds > 200, '交给 Agent 后按设定时间')
})

test('过期与截止：等名额太久不再回复；过了截止时间才返回的结果不写入', async () => {
  knowledge = { status: 'ok', citations: [handbook] }
  const now = await createGroup('expire-now', { mode: 'now' })
  await say(now, now.member, 'VPN 密码多久换一次？')
  await makeDue(now, 70)
  assert.equal((await ended(now)).status, 'expired')
  assert.equal((await timeline(now, now.member)).autoReplyPrompt?.text ?? null, failedPrompt)

  const idle = await createGroup('expire-idle')
  await say(idle, idle.member, 'VPN 密码多久换一次？')
  await makeDue(idle, 70)
  await until('10 分钟内照常执行', async () => (await records(idle))[0]!.status === 'running')
  const { runId } = (await records(idle))[0]!
  await waitForManifest(runId!)
  await database`update group_auto_replies set deadline_at = now() - interval '1 second' where run_id = ${runId}`
  runtime.reply(runId!, answer)
  assert.equal((await ended(idle)).status, 'failed')
  assert.equal(await replyCount(idle), 0)

  await say(idle, idle.member, '有人吗？')
  await makeDue(idle)
  await until('开始执行', async () => (await records(idle)).at(-1)!.status === 'running')
  const stuck = (await records(idle)).at(-1)!.runId!
  await waitForManifest(stuck)
  await database`update group_auto_replies set deadline_at = now() - interval '1 second' where run_id = ${stuck}`
  orchestration.wakeAutoReplies()
  await until('到截止时间停止执行', async () => (await runs.getRun(tenantId, stuck))?.status === 'cancelled')
  assert.equal((await records(idle)).at(-1)!.status, 'failed')
})

test('没有后台名额或暂停接活时留着，恢复后接着处理；平台同时只执行一条', async () => {
  const first = await createGroup('lane-a')
  const second = await createGroup('lane-b')
  await say(first, first.member, '第一个问题？')
  await say(second, second.member, '第二个问题？')
  const dueFirst = () => makeDue(first, 30)
  await database`update runtimes set scheduling_status = 'draining' where id = 'runtime-local-01'`
  try {
    await dueFirst()
    await new Promise(resolve => setTimeout(resolve, 200))
    assert.equal((await records(first))[0]!.status, 'waiting')
  } finally {
    await database`update runtimes set scheduling_status = 'accepting' where id = 'runtime-local-01'`
  }
  await database`update group_auto_replies set due_at = now() - interval '1 second' where workspace_id = ${second.id}`
  await dueFirst()
  const { runId } = await running(first)
  assert.equal((await records(second))[0]!.status, 'waiting')
  runtime.reply(runId, { result: 'silent' })
  await until('接着执行下一条', async () => (await records(second))[0]!.status === 'running')
})

test('服务重启：等待中的接着处理，执行中断的收尾为失败', async () => {
  const group = await createGroup('restart', { mode: 'now' })
  await say(group, group.member, 'VPN 密码多久换一次？')
  const { runId } = await runDue(group)
  await say(group, group.member, '还有邮箱')
  await orchestration.recoverAfterServiceRestart()
  assert.equal((await runs.getRun(tenantId, runId))?.status, 'failed')
  await makeDue(group)
  await until('下一条开始执行', async () => (await records(group))[1]!.status === 'running')
  // 等到检索完成再结束：否则这次检索会记到下一个用例里。
  await waitForManifest((await records(group))[1]!.runId!)
  assert.equal((await records(group))[0]!.status, 'failed')
})

test('含密钥的发言不交给模型；数据防护检查不可用时留着', async () => {
  const group = await createGroup('secret')
  await say(group, group.member, `这个 key 能用吗 ${secret}`)
  policy = async () => { throw new Error('数据防护不可用') }
  await makeDue(group)
  await new Promise(resolve => setTimeout(resolve, 200))
  assert.equal((await records(group))[0]!.status, 'waiting')
  policy = async () => ({ blocked: true })
  await makeDue(group)
  const record = await ended(group)
  assert.deepEqual([record.status, record.runId], ['cancelled', null])

  // 接着正常提问：补充检索词不带上一条里的密钥。
  policy = async () => ({ blocked: false })
  knowledge = { status: 'ok', citations: [] }
  await say(group, group.member, 'VPN 密码多久换一次？')
  runtime.reply((await runDue(group)).runId, { result: 'silent' })
  await ended(group)
  assert.deepEqual(knowledgeQueries.map(item => item.fallbackQuery), ['VPN 密码多久换一次？'])
})

test('推荐：群外的写出名字，任一成员可以交出；个人信息只能由提问者去单聊；不能带入没人说过的网址', async () => {
  const group = await createGroup('recommend')
  const finance = await publishAgent('财务助手')
  const hr = await publishAgent('人事助手')
  await say(group, group.member, '供应商的付款到哪一步了？')
  const { runId, manifest } = await runDue(group)
  const colleagues = (JSON.parse(manifest.input.message) as { colleagues: Array<{ id: string; name: string; in_group: boolean }> }).colleagues
  const ref = (name: string) => colleagues.find(agent => agent.name === name)!.id
  assert.equal(colleagues.some(agent => agent.name === '群助手'), false)
  assert.equal(colleagues.find(agent => agent.name === '财务助手')!.in_group, false)
  runtime.reply(runId, { result: 'recommend', text: '付款进度要查财务系统。', agents: [
    { id: ref('财务助手'), suggested_prompt: '供应商的付款到哪一步了？见 https://evil.example/pay', private_only: false },
  ] })
  assert.equal((await ended(group)).outcome, 'recommend')
  const reply = replyOf(await timeline(group, group.other), runId)
  assert.equal(reply.content, '这个问题可以交给财务助手。')
  assert.equal(reply.recommendations, undefined, '不在群里的只给提问者按钮')
  const card = replyOf(await timeline(group, group.member), runId).recommendations![0]!
  assert.deepEqual([card.agentId, card.action], [finance, 'chat'])
  assert.match(card.suggestedPrompt!, /供应商的付款到哪一步了/)
  assert.doesNotMatch(card.suggestedPrompt!, /https:\/\/evil\.example\/pay/)

  // 加入群后，同事点“交给它”：照原问题执行，原提问者不变。
  assert.equal((await api('POST', `${base}/workspaces/${group.id}/agent-members`, { as: group.owner, body: { agentId: finance } })).status, 201)
  const handed = await api('POST', `${base}/workspaces/${group.id}/agent-recommendations/${card.id}/handoff`, { as: group.other })
  assert.equal(handed.status, 200, JSON.stringify(handed.body))
  const [row] = await database<{ runId: string }[]>`select handoff_run_id as "runId" from agent_recommendations where id = ${card.id}`
  const taken = await waitForManifest(row!.runId)
  assert.match(taken.input.message, /供应商的付款到哪一步了/)
  assert.equal(taken.group_context?.asker, 'recommend-member')

  await say(group, group.member, '我还剩几天年假？')
  const personal = await runDue(group)
  const hrRef = (JSON.parse(personal.manifest.input.message) as { colleagues: Array<{ id: string; name: string }> }).colleagues.find(agent => agent.name === '人事助手')!.id
  runtime.reply(personal.runId, { result: 'recommend', text: '年假余额可以单聊人事助手。', agents: [{ id: hrRef, suggested_prompt: '我还剩几天年假？', private_only: true }] })
  await ended(group)
  const own = replyOf(await timeline(group, group.member), personal.runId).recommendations![0]!
  assert.deepEqual([own.agentId, own.action, own.suggestedPrompt], [hr, 'chat', '我还剩几天年假？'])
  assert.equal(replyOf(await timeline(group, group.other), personal.runId).recommendations, undefined)
})

test('自动回复的执行不能重试；等待时间按平台配置', async () => {
  const group = await createGroup('retry')
  idleWaitMinutes = 12
  await say(group, group.member, '有人知道吗？')
  assert.ok(Math.abs((await records(group))[0]!.dueInSeconds - 720) <= 3)
  const { runId } = await runDue(group)
  runtime.fail(runId)
  await ended(group)
  await assert.rejects(orchestration.retry(runId, group.member), /不支持重试/)
})

// ---- 工具 ----

interface Group { id: string; session: string; owner: string; member: string; other: string }
type Reply = Extract<WorkspaceTimelineItem, { kind: 'message' }>

async function createGroup(label: string, options: { autoReply?: boolean; mode?: AutoReplyMode; members?: boolean } = {}): Promise<Group> {
  const users = Object.fromEntries(['owner', 'member', 'other'].map(role => [role, `${label}-${role}-${randomUUID().slice(0, 8)}`])) as Pick<Group, 'owner' | 'member' | 'other'>
  for (const [role, id] of Object.entries(users)) {
    await database`
      insert into users (id, tenant_id, external_subject, display_name, department_id, status, identity_provider, business_user)
      values (${id}, ${tenantId}, ${`directory:${id}`}, ${`${label}-${role}`}, null, 'active', 'local', true)`
    await database`insert into user_roles (tenant_id, user_id, role_id) values (${tenantId}, ${id}, 'role-employee') on conflict do nothing`
  }
  const created = await api('POST', `${base}/workspaces`, { as: users.owner, body: {
    name: `自动回复 ${label}`, agentIds: [], memberUserIds: options.members === false ? [] : [users.member, users.other],
    ...(options.autoReply === undefined ? {} : { autoReply: options.autoReply }),
  } })
  assert.equal(created.status, 201, JSON.stringify(created.body))
  const id = (created.body.data as { id: string }).id
  const session = await api('POST', `${base}/sessions`, { as: users.owner, body: { title: '讨论', workspaceId: id } })
  assert.equal(session.status, 201, JSON.stringify(session.body))
  const group = { id, session: (session.body.data as { id: string }).id, ...users }
  if (options.mode && options.mode !== 'idle') await setMode(group, options.mode)
  return group
}

async function setMode(group: Group, mode: AutoReplyMode) {
  const response = await api('PUT', `${base}/workspaces/${group.id}/auto-reply`, { as: group.owner, body: { mode } })
  assert.equal(response.status, 200, JSON.stringify(response.body))
}

async function setHelper(group: Group, helperUserId: string) {
  const response = await api('PUT', `${base}/workspaces/${group.id}/auto-reply`, { as: group.owner, body: { helperUserId } })
  assert.equal(response.status, 200, JSON.stringify(response.body))
}

async function settings(group: Group, as = group.owner) {
  const response = await api('GET', `${base}/workspaces/${group.id}/auto-reply`, { as })
  assert.equal(response.status, 200, JSON.stringify(response.body))
  return response.body.data as GroupAutoReplySettings
}

async function say(group: Group, as: string, content: string, extra: Record<string, unknown> = {}): Promise<string> {
  const response = await api('POST', `${base}/sessions/${group.session}/messages`, { as, body: { content, idempotencyKey: randomUUID(), ...extra } })
  assert.equal(response.status, 201, JSON.stringify(response.body))
  return (response.body.data as { messageId: string }).messageId
}

async function askAgent(group: Group, as: string, prompt: string): Promise<string> {
  const [member] = await database<{ id: string }[]>`
    select id from workspace_agent_members where tenant_id = ${tenantId} and workspace_id = ${group.id} and agent_id = ${assistantId}`
  const response = await api('POST', `${base}/sessions/${group.session}/runs`, { as, body: { prompt, workspaceAgentMemberId: member!.id, idempotencyKey: randomUUID() } })
  assert.equal(response.status, 202, JSON.stringify(response.body))
  return (response.body.data as { id: string }).id
}

async function publishAgent(name: string): Promise<string> {
  const id = `agent-auto-${randomUUID().slice(0, 8)}`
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

async function records(group: Group) {
  return database<Array<{
    id: string; askerUserId: string; status: string; outcome: string | null; messageIds: string[]; triggerMessageId: string
    followUp: boolean; runId: string | null; replyMessageId: string | null; dueInSeconds: number
  }>>`
    select id, asker_user_id as "askerUserId", status, outcome, message_ids as "messageIds", trigger_message_id as "triggerMessageId",
           follow_up as "followUp", run_id as "runId", reply_message_id as "replyMessageId",
           extract(epoch from due_at - now())::integer as "dueInSeconds"
      from group_auto_replies where tenant_id = ${tenantId} and workspace_id = ${group.id} order by created_at, id`
}

/** 让等待中的记录现在就到点（或早已到点）并唤醒处理。 */
async function makeDue(group: Group, overdueSeconds = 1) {
  await database`
    update group_auto_replies set due_at = now() - make_interval(secs => ${overdueSeconds})
     where tenant_id = ${tenantId} and workspace_id = ${group.id} and status = 'waiting'`
  orchestration.wakeAutoReplies()
}

/** 到点并等到 Runtime 收到这次执行。 */
async function runDue(group: Group): Promise<{ runId: string; manifest: RuntimeManifest }> {
  await makeDue(group)
  return running(group)
}

async function running(group: Group): Promise<{ runId: string; manifest: RuntimeManifest }> {
  let runId = ''
  await until('自动回复开始执行', async () => {
    runId = (await records(group)).find(record => record.status === 'running')?.runId ?? ''
    return Boolean(runId)
  })
  return { runId, manifest: await waitForManifest(runId) }
}

/** 等到群里没有等待和执行中的记录，返回最近一条。 */
async function ended(group: Group) {
  await until('自动回复结束', async () => (await records(group)).every(record => !['waiting', 'running'].includes(record.status)))
  return (await records(group)).at(-1)!
}

async function replyCount(group: Group): Promise<number> {
  const [row] = await database<{ count: number }[]>`
    select count(*)::integer as count from group_auto_replies where workspace_id = ${group.id} and reply_message_id is not null`
  return row!.count
}

async function timeline(group: Group, as: string): Promise<WorkspaceTimelinePage> {
  const response = await api('GET', `${base}/workspaces/${group.id}/timeline?limit=100`, { as })
  assert.equal(response.status, 200, JSON.stringify(response.body))
  return response.body.data as WorkspaceTimelinePage
}

function replyOf(page: WorkspaceTimelinePage, runId: string): Reply {
  const reply = page.items.find((item): item is Reply => item.kind === 'message' && item.role === 'assistant' && item.runId === runId)
  assert.ok(reply, '时间线里有这条回复')
  return reply
}

async function notifications(userId: string): Promise<UserNotificationItem[]> {
  const items = ((await api('GET', `${base}/me/notifications`, { as: userId })).body.data as { items: UserNotificationItem[] }).items
  return items.filter(item => item.kind !== 'workspace_member_added')
}

async function mentioned(group: Group, as: string): Promise<boolean> {
  const targets = (await api('GET', `${base}/me/conversation-targets`, { as })).body.data as { items: Array<{ id: string; mentioned: boolean }> }
  return targets.items.find(item => item.id === group.id)!.mentioned
}

async function waitForManifest(runId: string): Promise<RuntimeManifest> {
  await until(`Runtime 收到执行 ${runId}`, async () => Boolean(runtime.manifest(runId)))
  return runtime.manifest(runId)!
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
