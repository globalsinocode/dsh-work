import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'

import type { RequestIdentity } from '../modules/identity/types.ts'
import { PostgresAuthorizationService } from '../modules/authorization/postgres-authorization-service.ts'
import { PostgresAgentService } from '../modules/agent/postgres-agent-service.ts'
import { ModelGovernanceService } from '../modules/model/model-governance-service.ts'
import { PostgresModelGovernanceRepository } from '../modules/model/postgres-model-governance-repository.ts'
import { RunOrchestrationService } from '../modules/run/run-orchestration-service.ts'
import { PostgresRunRepository } from '../modules/run/postgres-run-repository.ts'
import { PostgresTaskRepository } from '../modules/task/postgres-task-repository.ts'
import type {
  AgentRuntimePort,
  RuntimeEvent,
  RuntimeExecutionHandle,
  RuntimeExecutionSnapshot,
  RuntimeHealth,
  RuntimeManifest,
} from '../modules/runtime/runtime-types.ts'
import { PostgresContentService } from '../modules/workbench/application/postgres-content-service.ts'
import { PostgresConversationRepository } from '../modules/workbench/application/postgres-conversation-repository.ts'
import { PostgresProjectService } from '../modules/workbench/application/postgres-project-service.ts'
import { ProjectTaskTools } from '../modules/workbench/application/project-task-tools.ts'
import { PostgresWorkspaceAgentMemberService } from '../modules/workbench/application/postgres-workspace-agent-member-service.ts'
import type { DatabaseClient } from '../infrastructure/postgres/database.ts'
import { createThrowawayDatabase, type ThrowawayDatabase } from '../infrastructure/postgres/test-database.ts'
import { LocalObjectStorage } from '../infrastructure/storage/local-object-storage.ts'
import { Router } from './router.ts'
import { registerConversationRoutes } from './workbench/conversation-routes.ts'
import { registerProjectRoutes } from './workbench/project-routes.ts'
import { registerWorkspaceActivityRoutes } from './workbench/workspace-activity-routes.ts'
import { PostgresWorkspaceActivityService } from '../modules/workbench/application/postgres-workspace-activity-service.ts'
import { PostgresWorkspaceService } from '../modules/workbench/application/postgres-workspace-service.ts'
import { registerWorkspaceAgentMemberRoutes } from './workbench/workspace-agent-member-routes.ts'
import { fixtureAgentSpec } from '../testing/agent-spec-fixture.ts'
import { grantRoleVisibility } from '../testing/visibility-fixture.ts'

const tenantId = 'tenant-dsh-work'
const base = '/api/workbench/v1'

let database: DatabaseClient
let throwaway: ThrowawayDatabase
let storageRoot: string
let server: Server
let baseUrl = ''
let runtime: ControlledRuntime
let content: PostgresContentService
let orchestration: RunOrchestrationService
let projects: PostgresProjectService

interface TaskView {
  id: string
  status: string
  sessionId: string | null
  latestRunId: string | null
  assignee: { type: string; agentMemberId?: string; userId?: string }
  completionNote: string | null
  allowedActions: string[]
  progress?: string | null
  progressUpdatedAt?: string | null
  latestRunStatus?: string | null
  schedule?: { kind: string; timezone: string; timeOfDay?: string; weekdays?: number[] } | null
  scheduleState?: string | null
  scheduleReason?: string | null
  nextRunAt?: string | null
}

// ---------------------------------------------------------------------------
// 项目简报
// ---------------------------------------------------------------------------

test('项目简报：成员都能保存新版本，非成员拒绝，归档后只读', async () => {
  const ws = await seedSpace('brief')
  assert.equal((await api('GET', `${base}/workspaces/${ws.id}/brief`, { as: ws.viewer })).body.data, null)

  const denied = await api('PUT', `${base}/workspaces/${ws.id}/brief`, { as: ws.outsider, body: { content: '非成员不能改' } })
  assert.equal(denied.status, 403)
  assert.equal((await api('PUT', `${base}/workspaces/${ws.id}/brief`, { as: ws.owner, body: { content: '  ' } })).status, 422)
  assert.equal((await api('PUT', `${base}/workspaces/${ws.id}/brief`, { as: ws.owner, body: { content: '目标', dueDate: '2026/12/31' } })).status, 422)

  const first = await api('PUT', `${base}/workspaces/${ws.id}/brief`, {
    as: ws.owner, body: { content: '目标：华东缺货率降到 3%', dueDate: '2026-12-31' },
  })
  assert.equal(first.status, 200)
  assert.deepEqual(pick(first.body.data, ['versionNo', 'content', 'dueDate']), { versionNo: 1, content: '目标：华东缺货率降到 3%', dueDate: '2026-12-31' })
  const second = await api('PUT', `${base}/workspaces/${ws.id}/brief`, { as: ws.admin, body: { content: '目标：缺货率 2%', dueDate: null } })
  assert.deepEqual(pick(second.body.data, ['versionNo', 'dueDate']), { versionNo: 2, dueDate: null })
  const viewerRead = await api('GET', `${base}/workspaces/${ws.id}/brief`, { as: ws.viewer })
  assert.equal((viewerRead.body.data as { content: string }).content, '目标：缺货率 2%')
  assert.equal((await activityKinds(ws.id)).filter(kind => kind === 'brief_updated').length, 2)

  await archive(ws.id)
  assert.equal((await api('GET', `${base}/workspaces/${ws.id}/brief`, { as: ws.viewer })).status, 200)
  assert.equal((await api('PUT', `${base}/workspaces/${ws.id}/brief`, { as: ws.owner, body: { content: '归档后不能改' } })).status, 403)
  assert.equal((await api('GET', `${base}/workspaces/${ws.id}/brief`, { as: ws.outsider })).status, 403)
})

// ---------------------------------------------------------------------------
// 员工任务
// ---------------------------------------------------------------------------

test('员工任务：成员创建并指派，承接人推进到完成，非成员被拒', async () => {
  const ws = await seedSpace('employee')
  assert.equal((await api('POST', `${base}/workspaces/${ws.id}/project-tasks`, {
    as: ws.outsider, body: { title: '非成员不能建', assignee: { type: 'employee', id: ws.member } },
  })).status, 403)
  assert.equal((await api('POST', `${base}/workspaces/${ws.id}/project-tasks`, {
    as: ws.member, body: { title: '指派给非成员', assignee: { type: 'employee', id: ws.outsider } },
  })).status, 422)
  assert.equal((await api('POST', `${base}/workspaces/${ws.id}/project-tasks`, {
    as: ws.member, body: { title: '员工任务不能带输入文件', assignee: { type: 'employee', id: ws.admin }, inputFileIds: ['file-x'] },
  })).status, 422)

  const created = await api('POST', `${base}/workspaces/${ws.id}/project-tasks`, {
    as: ws.member, body: { title: '整理供应商名单', description: '按区域分组', assignee: { type: 'employee', id: ws.admin } },
  })
  assert.equal(created.status, 201)
  const task = created.body.data as TaskView
  assert.equal(task.status, 'todo')
  assert.deepEqual(task.allowedActions, ['edit', 'remove', 'set_status', 'complete', 'update_progress'])
  // S3：员工任务创建时就有任务对话，首条消息为任务标题与说明。
  assert.ok(task.sessionId)
  const conversation = await api('GET', `${base}/sessions/${task.sessionId}`, { as: ws.viewer })
  assert.deepEqual((conversation.body.data as { messages: Array<{ content: string }> }).messages.map(message => message.content), ['整理供应商名单\n\n按区域分组'])

  // 成员权限相同：其他成员看到的可选动作与创建者一致。
  const viewerList = await api('GET', `${base}/workspaces/${ws.id}/project-tasks`, { as: ws.viewer })
  assert.deepEqual((viewerList.body.data as { items: TaskView[] }).items.map(item => item.allowedActions), [task.allowedActions])

  // 任务详情：现任成员可读；非成员拒绝，不存在返回 404。
  const viewerDetail = await api('GET', `${base}/workspaces/${ws.id}/project-tasks/${task.id}`, { as: ws.viewer })
  assert.equal(viewerDetail.status, 200)
  assert.equal((viewerDetail.body.data as TaskView).id, task.id)
  assert.equal((await api('GET', `${base}/workspaces/${ws.id}/project-tasks/${task.id}`, { as: ws.outsider })).status, 403)
  assert.equal((await api('GET', `${base}/workspaces/${ws.id}/project-tasks/missing-task`, { as: ws.member })).status, 404)

  // 非成员不能推进状态、不能编辑任务。
  assert.equal((await api('POST', `${base}/workspaces/${ws.id}/project-tasks/${task.id}/status`, {
    as: ws.outsider, body: { status: 'in_progress' },
  })).status, 403)
  assert.equal((await api('PATCH', `${base}/workspaces/${ws.id}/project-tasks/${task.id}`, {
    as: ws.outsider, body: { title: '改名' },
  })).status, 403)

  assert.equal((await api('POST', `${base}/workspaces/${ws.id}/project-tasks/${task.id}/status`, {
    as: ws.admin, body: { status: 'in_progress' },
  })).status, 200)
  const done = await api('POST', `${base}/workspaces/${ws.id}/project-tasks/${task.id}/status`, {
    as: ws.admin, body: { status: 'done', completionNote: '已按华东、华南分组' },
  })
  assert.equal((done.body.data as TaskView).status, 'done')
  assert.equal((done.body.data as TaskView).completionNote, '已按华东、华南分组')
  // S3：状态推进与完成写入任务事件，现任成员（含只读）可读。
  const events = await api('GET', `${base}/workspaces/${ws.id}/project-tasks/${task.id}/events`, { as: ws.viewer })
  assert.equal(events.status, 200)
  const eventRows = events.body.data as Array<{ kind: string; actor: { userId: string }; metadata: Record<string, unknown> }>
  assert.deepEqual(eventRows.map(event => event.kind), ['status_changed', 'completed'])
  assert.deepEqual(eventRows[0]!.metadata, { from: 'todo', to: 'in_progress' })
  assert.equal(eventRows[1]!.metadata['note'], '已按华东、华南分组')
  assert.equal(eventRows[1]!.actor.userId, ws.admin)
  assert.equal((await api('GET', `${base}/workspaces/${ws.id}/project-tasks/${task.id}/events`, { as: ws.outsider })).status, 403)
  assert.deepEqual((await activityKinds(ws.id)).sort(), ['project_task_completed', 'project_task_created'])

  // 成员移除；移除后不再出现在列表。
  assert.equal((await api('DELETE', `${base}/workspaces/${ws.id}/project-tasks/${task.id}`, { as: ws.outsider })).status, 403)
  assert.equal((await api('DELETE', `${base}/workspaces/${ws.id}/project-tasks/${task.id}`, { as: ws.member })).status, 200)
  assert.equal(((await api('GET', `${base}/workspaces/${ws.id}/project-tasks`, { as: ws.member })).body.data as { items: unknown[] }).items.length, 0)
  assert.equal((await api('GET', `${base}/workspaces/${ws.id}/project-tasks/${task.id}`, { as: ws.member })).status, 404)

  // 归档后任务只读：负责人与创建人看到的任务都不再带任何写动作。
  const kept = await api('POST', `${base}/workspaces/${ws.id}/project-tasks`, {
    as: ws.member, body: { title: '归档前的任务', assignee: { type: 'employee', id: ws.member } },
  })
  assert.equal(kept.status, 201)
  await archive(ws.id)
  for (const as of [ws.owner, ws.member]) {
    const archivedList = await api('GET', `${base}/workspaces/${ws.id}/project-tasks`, { as })
    assert.deepEqual((archivedList.body.data as { items: TaskView[] }).items.map(item => item.allowedActions), [[]])
  }
  const archivedDetail = await api('GET', `${base}/workspaces/${ws.id}/project-tasks/${(kept.body.data as TaskView).id}`, { as: ws.member })
  assert.equal(archivedDetail.status, 200)
  assert.deepEqual((archivedDetail.body.data as TaskView).allowedActions, [])
})

// ---------------------------------------------------------------------------
// Agent 任务：线程即任务
// ---------------------------------------------------------------------------

test('Agent 任务：启动生成任务线程并带上当前简报，线程内回复无需 @，执行中拒绝再回复', async () => {
  const ws = await seedSpace('agent')
  const agentMemberId = await joinAgent(ws, 'agent')
  await api('PUT', `${base}/workspaces/${ws.id}/brief`, { as: ws.owner, body: { content: '目标：本季度缺货率降到 3%' } })

  const created = await api('POST', `${base}/workspaces/${ws.id}/project-tasks`, {
    as: ws.member, body: { title: '分析缺货原因', description: '列出前三个原因', assignee: { type: 'agent', id: agentMemberId } },
  })
  const task = created.body.data as TaskView
  assert.equal(task.status, 'todo')
  assert.ok(task.allowedActions.includes('start'))
  assert.ok(task.sessionId, 'S3：Agent 任务创建时就有任务对话')
  // 未指定执行规则时默认手动：不排下次时间点，由人发起执行。
  assert.equal(task.schedule?.kind, 'manual')
  assert.equal(task.nextRunAt, null)
  assert.equal((await api('POST', `${base}/workspaces/${ws.id}/project-tasks/${task.id}/start`, { as: ws.member, body: {} })).status, 422)
  // 未开始执行前可以先评论（不触发执行）。
  assert.equal((await api('POST', `${base}/sessions/${task.sessionId}/messages`, {
    as: ws.other, body: { content: '先等华南数据', idempotencyKey: `early-comment-${task.id}` },
  })).status, 201)

  const started = await api('POST', `${base}/workspaces/${ws.id}/project-tasks/${task.id}/start`, {
    as: ws.member, body: { idempotencyKey: `start-${task.id}` },
  })
  assert.equal(started.status, 202, JSON.stringify(started.body))
  const running = started.body.data as TaskView
  assert.equal(running.sessionId, task.sessionId, '在创建时的任务对话中执行')
  assert.ok(running.latestRunId)
  // 成员“立即执行”记本次请求的终端（UO-S1）。
  const [startedTerminal] = await database<{ clientTerminal: string | null }[]>`
    select client_terminal as "clientTerminal" from runs where tenant_id = ${tenantId} and id = ${running.latestRunId}`
  assert.equal(startedTerminal?.clientTerminal, 'desktop-browser')
  assert.equal(running.status, 'in_progress')
  assert.ok(running.allowedActions.includes('start'), 'S4：立即执行在任何规则下可用，执行中由 409 拒绝')
  assert.equal((await api('POST', `${base}/workspaces/${ws.id}/project-tasks/${task.id}/start`, {
    as: ws.member, body: { idempotencyKey: `start-again-${task.id}` },
  })).status, 409)

  const manifest = await waitForManifest(running.latestRunId!)
  assert.equal(manifest?.input.message, '请开始执行任务“分析缺货原因”。')
  assert.equal(manifest?.project_context?.brief?.content, '目标：本季度缺货率降到 3%')
  assert.equal(manifest?.project_context?.brief?.version_no, 1)

  // 执行中：线程内再回复被拒绝（同一时间只允许一个执行），改派与移除同样被拒。
  const busy = await api('POST', `${base}/sessions/${running.sessionId}/runs`, {
    as: ws.other, body: { prompt: '再补充一点', idempotencyKey: `busy-${task.id}` },
  })
  assert.equal(busy.status, 409)
  assert.equal((await api('DELETE', `${base}/workspaces/${ws.id}/project-tasks/${task.id}`, { as: ws.member })).status, 409)
  // “仅评论”：执行中仍可发表评论，不产生新的执行。
  assert.equal((await api('POST', `${base}/sessions/${running.sessionId}/messages`, {
    as: ws.other, body: { content: '原因二的口径要和上周一致', idempotencyKey: `busy-comment-${task.id}` },
  })).status, 201)

  runtime.releaseAll()
  await waitForRun(running.latestRunId!)
  const afterRun = await taskById(ws, task.id)
  assert.equal(afterRun.status, 'in_progress', 'S4：执行成功不改任务状态，由人标记完成')
  assert.equal(afterRun.latestRunStatus, 'succeeded')
  // 执行成功写进最近动态：带 Agent 名，读取时解析任务标题。
  await waitForCondition(async () => (await activityKinds(ws.id)).includes('project_task_run_succeeded'))
  const feed = (await api('GET', `${base}/workspaces/${ws.id}/activity?limit=5`, { as: ws.viewer })).body.data as {
    items: Array<{ kind: string; taskTitle: string | null; safeMetadata: Record<string, unknown> }>
  }
  const runItem = feed.items.find(item => item.kind === 'project_task_run_succeeded')
  assert.equal(runItem?.taskTitle, '分析缺货原因')
  assert.equal(runItem?.safeMetadata['runId'], running.latestRunId)
  assert.ok(typeof runItem?.safeMetadata['agentName'] === 'string' && runItem.safeMetadata['agentName'])
  // 执行成功后取最终回复首句写入当前进展；TK-S1：自动进展不写任务事件（任务对话不多一条系统记录）。
  assert.equal(runItem?.safeMetadata['progressUpdated'], true)
  const progressed = await taskById(ws, task.id)
  assert.equal(progressed.progress, '项目空间测试回答')
  assert.ok(progressed.progressUpdatedAt)
  const autoProgress = ((await api('GET', `${base}/workspaces/${ws.id}/project-tasks/${task.id}/events`, { as: ws.member })).body.data as Array<{ kind: string; metadata: Record<string, unknown> }>)
    .filter(event => event.kind === 'progress_updated')
  assert.deepEqual(autoProgress, [])
  // 同一 Run 的结束通知重复到达：不能用旧摘要覆盖之后更新的进展，也不再记“进展已更新”。
  const progressPath = `${base}/workspaces/${ws.id}/project-tasks/${task.id}/progress`
  assert.equal((await api('PUT', progressPath, { as: ws.member, body: { progress: '成员补充：华南数据待确认' } })).status, 200)
  await projects.noteTaskRunTerminal(running.sessionId!, 'succeeded', { id: running.latestRunId!, requestedBy: ws.member, output: '项目空间测试回答' })
  assert.equal((await taskById(ws, task.id)).progress, '成员补充：华南数据待确认', '重复的结束通知不覆盖更新的进展')
  // 摘要与当前进展相同（没有真正变化）时，执行结果动态不标“进展已更新”。
  await api('PUT', progressPath, { as: ws.member, body: { progress: '项目空间测试回答' } })
  await projects.noteTaskRunTerminal(running.sessionId!, 'succeeded', { id: `run-same-${task.id}`, requestedBy: ws.member, output: '项目空间测试回答' })
  const [sameRun] = await database<{ meta: Record<string, unknown> }[]>`
    select safe_metadata as meta from workspace_activity_events
     where tenant_id = ${tenantId} and workspace_id = ${ws.id} and dedupe_key = ${`project-task-run:run-same-${task.id}`}
  `
  assert.ok(sameRun, '执行结果动态已写入')
  assert.equal(sameRun.meta['progressUpdated'], undefined)

  // 简报更新后，线程内回复（不 @、不带成员关联）交给同一 Agent，并带上新版本简报。
  await api('PUT', `${base}/workspaces/${ws.id}/brief`, { as: ws.owner, body: { content: '目标：缺货率降到 2%' } })
  const reply = await api('POST', `${base}/sessions/${running.sessionId}/runs`, {
    as: ws.other, body: { prompt: '再看看华南', idempotencyKey: `reply-${task.id}` },
  })
  assert.equal(reply.status, 202, JSON.stringify(reply.body))
  const replyRunId = (reply.body.data as { runId?: string; id?: string }).runId ?? (reply.body.data as { id: string }).id
  const replyManifest = await waitForManifest(replyRunId)
  assert.equal(replyManifest?.project_context?.brief?.version_no, 2)
  assert.equal(replyManifest?.user_context.user_id, ws.other, '回复人记为发起人')
  assert.equal((await taskById(ws, task.id)).status, 'in_progress')
  runtime.releaseAll()
  await waitForRun(replyRunId)

  // 任务线程只能交给承接 Agent。
  const otherAgent = await joinAgent(ws, 'agent-other')
  assert.equal((await api('POST', `${base}/sessions/${running.sessionId}/runs`, {
    as: ws.other, body: { prompt: '换个 Agent', idempotencyKey: `wrong-${task.id}`, workspaceAgentMemberId: otherAgent },
  })).status, 422)
})

test('TK-S3 Agent 自主完成：手动任务由成员发起的执行装配 project_task_mark_done，成功收尾时才标记完成', async () => {
  const ws = await seedSpace('markdone')
  const agentMemberId = await joinAgent(ws, 'markdone')
  const tools = new ProjectTaskTools(projects, database)
  const signal = new AbortController().signal
  const createAgentTask = async (title: string, schedule?: unknown) => {
    const created = await api('POST', `${base}/workspaces/${ws.id}/project-tasks`, {
      as: ws.member, body: { title, assignee: { type: 'agent', id: agentMemberId }, ...(schedule ? { schedule } : {}) },
    })
    assert.equal(created.status, 201, JSON.stringify(created.body))
    return created.body.data as TaskView
  }
  const start = async (task: TaskView) => {
    const started = await api('POST', `${base}/workspaces/${ws.id}/project-tasks/${task.id}/start`, {
      as: ws.member, body: { idempotencyKey: `markdone-${task.id}-${randomUUID()}` },
    })
    assert.equal(started.status, 202, JSON.stringify(started.body))
    const runId = (started.body.data as TaskView).latestRunId!
    return { runId, manifest: await waitForManifest(runId) }
  }
  const claimOf = async (runId: string) => (await database<{ outcome: string | null; reason: string | null }[]>`
    select outcome, discard_reason as reason from project_task_completion_claims where tenant_id = ${tenantId} and run_id = ${runId}`)[0]

  // 1. 成功收尾：Agent 登记后任务仍在进行中；执行成功后标记完成，记 Agent 判断，跟进人（即发起成员本人）也收到通知。
  const task = await createAgentTask('汇总本周退货原因')
  const first = await start(task)
  assert.ok(first.manifest.tools.some(tool => tool.id === 'project_task_mark_done'), '手动任务、成员发起的执行装配')
  const registered = await tools.markDone({ completionNote: '已汇总 3 类退货原因' }, first.manifest, signal) as { registered: boolean }
  assert.equal(registered.registered, true)
  assert.equal((await taskById(ws, task.id)).status, 'in_progress', '登记时不改状态')
  runtime.releaseAll()
  await waitForRun(first.runId)
  await waitForCondition(async () => (await taskById(ws, task.id)).status === 'done')
  const done = await taskById(ws, task.id)
  assert.equal(done.completionNote, '已汇总 3 类退货原因')
  assert.notEqual(done.progress, '项目空间测试回答', '完成时不再写当前进展')
  assert.equal((await claimOf(first.runId))?.outcome, 'applied')
  const events = (await api('GET', `${base}/workspaces/${ws.id}/project-tasks/${task.id}/events`, { as: ws.member })).body.data as Array<{ kind: string; actor: { userId: string }; metadata: Record<string, unknown> }>
  const completed = events.find(event => event.kind === 'completed')
  assert.equal(completed?.actor.userId, ws.member, '操作人记为发起执行的成员')
  assert.equal(completed?.metadata['agentJudged'], true)
  assert.equal((completed?.metadata['via'] as { runId?: string } | undefined)?.runId, first.runId)
  const [notified] = await database<{ count: number }[]>`
    select count(*)::int as count from user_notifications
     where tenant_id = ${tenantId} and recipient_user_id = ${ws.member} and kind = 'task_completed' and object_id = ${task.id} and actor_user_id is null`
  assert.equal(notified!.count, 1, '跟进人就是发起成员本人时也收到')
  // 已完成后不能再登记。
  await assert.rejects(tools.markDone({ completionNote: '再来一次' }, first.manifest, signal), /任务已完成/)

  // 2. 执行失败：丢弃登记，不改状态。
  const failing = await createAgentTask('核对返利口径')
  const second = await start(failing)
  await tools.markDone({ completionNote: '已核对' }, second.manifest, signal)
  runtime.failAll()
  await waitForRun(second.runId)
  await waitForCondition(async () => (await claimOf(second.runId))?.outcome === 'discarded')
  assert.equal((await claimOf(second.runId))?.reason, 'run_failed')
  assert.equal((await taskById(ws, failing.id)).status, 'in_progress')

  // 3. 执行中改成定时规则：收尾时丢弃登记。
  const switching = await createAgentTask('整理供应商名单')
  const third = await start(switching)
  await tools.markDone({ completionNote: '名单已整理' }, third.manifest, signal)
  const patched = await api('PATCH', `${base}/workspaces/${ws.id}/project-tasks/${switching.id}`, {
    as: ws.member, body: { schedule: { kind: 'daily', timeOfDay: '09:00', timezone: 'Asia/Shanghai' } },
  })
  assert.equal(patched.status, 200, JSON.stringify(patched.body))
  runtime.releaseAll()
  await waitForRun(third.runId)
  await waitForCondition(async () => (await claimOf(third.runId))?.outcome === 'discarded')
  assert.equal((await claimOf(third.runId))?.reason, 'not_manual')
  assert.equal((await taskById(ws, switching.id)).status, 'in_progress')

  // 3c. 执行中任务被移除：收尾时丢弃登记（不悬而未决）。
  const removing = await createAgentTask('核对样品寄送')
  const removingRun = await start(removing)
  await tools.markDone({ completionNote: '样品已寄出' }, removingRun.manifest, signal)
  await database`update project_tasks set removed_at = now(), removed_by = ${ws.member} where tenant_id = ${tenantId} and id = ${removing.id}`
  runtime.releaseAll()
  await waitForRun(removingRun.runId)
  await waitForCondition(async () => (await claimOf(removingRun.runId))?.outcome === 'discarded')
  assert.equal((await claimOf(removingRun.runId))?.reason, 'task_removed')

  // 4. 定时任务的执行不装配，直接调用也被拒绝；交付文件只能是本空间文件。
  const scheduled = await createAgentTask('每日库存预警', { kind: 'daily', timeOfDay: '09:00', timezone: 'Asia/Shanghai' })
  const fourth = await start(scheduled)
  assert.equal(fourth.manifest.tools.some(tool => tool.id === 'project_task_mark_done'), false, '定时任务不装配')
  await assert.rejects(tools.markDone({ completionNote: '已预警' }, fourth.manifest, signal), /定时执行的任务不会被自动完成/)
  runtime.releaseAll()
  await waitForRun(fourth.runId)
  const fileCheck = await createAgentTask('出具周报')
  const fifth = await start(fileCheck)
  await assert.rejects(tools.markDone({ completionNote: '周报已出', deliverableFileIds: ['file-not-here'] }, fifth.manifest, signal), /只能引用本空间有效的共享文件/)
  await assert.rejects(tools.markDone({ completionNote: '长'.repeat(501) }, fifth.manifest, signal), /500/)
  runtime.releaseAll()
  await waitForRun(fifth.runId)

  // 5. 完成登记不挡住删除空间、任务、执行与 Agent 成员：除租户外的外键全部级联（未处理的登记随之删除）。
  //    空间本身的硬删除另受任务事件、执行事件等既有表的外键限制，与本表无关。
  const foreignKeys = await database<{ table: string; action: string }[]>`
    select confrelid::regclass::text as table, confdeltype as action from pg_constraint
     where conrelid = 'project_task_completion_claims'::regclass and contype = 'f'`
  assert.deepEqual(
    Object.fromEntries(foreignKeys.map(row => [row.table, row.action])),
    { tenants: 'a', runs: 'c', run_attempts: 'c', project_tasks: 'c', workspace_agent_members: 'c' },
  )
})

test('任务线程：停止执行后标注由谁停止', async () => {
  await drainRuntime()
  const ws = await seedSpace('stop')
  const agentMemberId = await joinAgent(ws, 'stop')
  const created = await api('POST', `${base}/workspaces/${ws.id}/project-tasks`, {
    as: ws.member, body: { title: '核对到货承诺', assignee: { type: 'agent', id: agentMemberId } },
  })
  const task = created.body.data as TaskView
  const started = await api('POST', `${base}/workspaces/${ws.id}/project-tasks/${task.id}/start`, {
    as: ws.member, body: { idempotencyKey: `stop-start-${task.id}` },
  })
  const running = started.body.data as TaskView
  await waitForManifest(running.latestRunId!)
  const before = await api('GET', `${base}/runs/${running.latestRunId}`, { as: ws.viewer })
  assert.equal((before.body.data as { stoppedBy?: string | null }).stoppedBy, null, '未停止时不标注')

  // 非成员不能停止；另一位成员停止后，Run 详情与线程执行记录都标注停止人。
  assert.equal((await api('POST', `${base}/runs/${running.latestRunId}/cancel`, { as: ws.outsider })).status, 403)
  assert.equal((await api('POST', `${base}/runs/${running.latestRunId}/cancel`, { as: ws.other })).status, 202)
  await waitForRun(running.latestRunId!)
  const detail = await api('GET', `${base}/runs/${running.latestRunId}`, { as: ws.viewer })
  assert.equal((detail.body.data as { status: string }).status, 'cancelled')
  assert.equal((detail.body.data as { stoppedBy?: string | null }).stoppedBy, 'stop-other')
  const thread = await api('GET', `${base}/sessions/${running.sessionId}`, { as: ws.viewer })
  const runs = (thread.body.data as { runs: Array<{ runId: string; stoppedByName: string | null }> }).runs
  assert.deepEqual(runs.map(run => [run.runId, run.stoppedByName]), [[running.latestRunId, 'stop-other']])
  const stopped = await taskById(ws, task.id)
  assert.equal(stopped.status, 'in_progress', 'S4：停止只体现在最近执行，任务状态不变')
  assert.equal(stopped.latestRunStatus, 'cancelled')
})

test('讨论线程不能设为任务：任务只由成员明确新建；历史列表只为任务对话标注所属任务', async () => {
  const ws = await seedSpace('mark')
  const agentMemberId = await joinAgent(ws, 'mark')
  const discussion = await api('POST', `${base}/sessions`, { as: ws.member, body: { title: '库存讨论', workspaceId: ws.id } })
  const sessionId = (discussion.body.data as { id: string }).id
  const run = await api('POST', `${base}/sessions/${sessionId}/runs`, {
    as: ws.member, body: { prompt: '@助手 看看库存', idempotencyKey: `mark-${sessionId}`, workspaceAgentMemberId: agentMemberId },
  })
  assert.equal(run.status, 202, JSON.stringify(run.body))
  runtime.releaseAll()

  assert.equal((await api('POST', `${base}/workspaces/${ws.id}/sessions/${sessionId}/project-task`, { as: ws.member, body: {} })).status, 404)
  const created = await api('POST', `${base}/workspaces/${ws.id}/project-tasks`, {
    as: ws.member, body: { title: '核对库存', assignee: { type: 'employee', id: ws.member } },
  })
  assert.equal(created.status, 201, JSON.stringify(created.body))
  const task = created.body.data as TaskView

  const history = await api('GET', `${base}/workspaces/${ws.id}/sessions`, { as: ws.member })
  const rows = (history.body.data as { items: Array<{ sessionId: string; projectTaskId: string | null }> }).items
  assert.equal(rows.find(row => row.sessionId === sessionId)?.projectTaskId, null)
  assert.equal(rows.find(row => row.sessionId === task.sessionId)?.projectTaskId, task.id)
})

test('任务分页：同一毫秒内创建的任务按微秒游标逐页取全；sessionId 精确查找线程任务；limit 越界 422（P2-15）', async () => {
  const ws = await seedSpace('paging')
  const ids: string[] = []
  for (const title of ['分页一', '分页二', '分页三']) {
    const created = await api('POST', `${base}/workspaces/${ws.id}/project-tasks`, {
      as: ws.member, body: { title, assignee: { type: 'employee', id: ws.member } },
    })
    assert.equal(created.status, 201, JSON.stringify(created.body))
    ids.push((created.body.data as { id: string }).id)
  }
  // 三个任务落在同一毫秒、不同微秒：毫秒精度的游标会把后两条跳过。
  for (const [index, micros] of ['123456', '123300', '123100'].entries()) {
    await database`
      update project_tasks set created_at = ${`2026-10-18T08:00:00.${micros}Z`}::text::timestamptz
       where tenant_id = ${tenantId} and id = ${ids[index]!}
    `
  }
  const seen: string[] = []
  let cursor: string | null = null
  do {
    const query: string = cursor ? `?limit=1&cursor=${encodeURIComponent(cursor)}` : '?limit=1'
    const pageResponse = await api('GET', `${base}/workspaces/${ws.id}/project-tasks${query}`, { as: ws.viewer })
    assert.equal(pageResponse.status, 200, JSON.stringify(pageResponse.body))
    const pageData = pageResponse.body.data as { items: Array<{ id: string }>; nextCursor: string | null; total: number }
    assert.equal(pageData.total, 3)
    seen.push(...pageData.items.map(item => item.id))
    cursor = pageData.nextCursor
  } while (cursor && seen.length < 10)
  assert.deepEqual(seen, ids)

  const discussion = await api('POST', `${base}/sessions`, { as: ws.member, body: { title: '分页线程', workspaceId: ws.id } })
  const sessionId = (discussion.body.data as { id: string }).id
  // S3 起两类任务都可以绑定任务对话；这里直接把分页任务三绑定到一条讨论线程。
  await database`
    update project_tasks set session_id = ${sessionId}
     where tenant_id = ${tenantId} and id = ${ids[2]!}
  `
  const bySession = await api('GET', `${base}/workspaces/${ws.id}/project-tasks?limit=1&sessionId=${encodeURIComponent(sessionId)}`, { as: ws.member })
  assert.deepEqual((bySession.body.data as { items: Array<{ id: string }> }).items.map(item => item.id), [ids[2]])

  assert.equal((await api('GET', `${base}/workspaces/${ws.id}/project-tasks?limit=101`, { as: ws.member })).status, 422)
  assert.equal((await api('GET', `${base}/workspaces/${ws.id}/project-tasks?cursor=bm90LWEtY3Vyc29y`, { as: ws.member })).status, 422)
})

test('任务线程：并发回复只受理一个执行；启动未能受理时任务可重新启动（P1-1、P1-2）', async () => {
  await drainRuntime()
  const ws = await seedSpace('race')
  const agentMemberId = await joinAgent(ws, 'race')
  const created = await api('POST', `${base}/workspaces/${ws.id}/project-tasks`, {
    as: ws.member, body: { title: '核对库存差异', assignee: { type: 'agent', id: agentMemberId } },
  })
  const task = created.body.data as TaskView

  // 受理前失败（Runtime 不可用）：不留下已绑定线程却从未执行的任务。
  const assertAvailable = runtime.assertAvailable
  runtime.assertAvailable = async () => { throw new Error('Runtime 暂不可用') }
  try {
    const failed = await api('POST', `${base}/workspaces/${ws.id}/project-tasks/${task.id}/start`, {
      as: ws.member, body: { idempotencyKey: `race-fail-${task.id}` },
    })
    assert.notEqual(failed.status, 202)
  } finally {
    runtime.assertAvailable = assertAvailable
  }
  // S3：任务对话在创建时已存在，受理前失败不影响它；任务仍未开始，可重新启动。
  const unstarted = await taskById(ws, task.id)
  assert.equal(unstarted.sessionId, task.sessionId)
  assert.equal(unstarted.latestRunId, null)
  assert.ok(unstarted.allowedActions.includes('start'))

  const started = await api('POST', `${base}/workspaces/${ws.id}/project-tasks/${task.id}/start`, {
    as: ws.member, body: { idempotencyKey: `race-start-${task.id}` },
  })
  assert.equal(started.status, 202, JSON.stringify(started.body))
  const running = started.body.data as TaskView
  await waitForManifest(running.latestRunId!)
  runtime.releaseAll()
  await waitForRun(running.latestRunId!)

  const replies = await Promise.all([0, 1, 2].map(index => api('POST', `${base}/sessions/${running.sessionId}/runs`, {
    as: index % 2 ? ws.other : ws.member, body: { prompt: `并发回复 ${index}`, idempotencyKey: `race-reply-${index}-${task.id}` },
  })))
  assert.deepEqual(replies.map(reply => reply.status).sort(), [202, 409, 409], JSON.stringify(replies.map(reply => reply.body)))
  const [active] = await database<{ count: number }[]>`
    select count(*)::integer as count from runs
     where tenant_id = ${tenantId} and session_id = ${running.sessionId}
       and status in ('queued', 'running', 'waiting', 'cancel_requested')
  `
  assert.equal(active?.count, 1)
  await drainRuntime()
})

test('S3 员工任务对话：承接人首次发言自动进行中，不能交给 Agent；同类改派沿用对话，跨类型改派换新对话', async () => {
  await drainRuntime()
  const ws = await seedSpace('conversation')
  const agentMemberId = await joinAgent(ws, 'conversation')
  const created = await api('POST', `${base}/workspaces/${ws.id}/project-tasks`, {
    as: ws.owner, body: { title: '核对交付差异', assignee: { type: 'employee', id: ws.member } },
  })
  const task = created.body.data as TaskView
  const sessionId = task.sessionId!
  assert.ok(sessionId)

  // 任务说明（首条消息）由平台以创建人身份写入，不算承接人发言：自己承接自己创建的任务仍是待办。
  const own = await api('POST', `${base}/workspaces/${ws.id}/project-tasks`, {
    as: ws.member, body: { title: '自己承接的任务', assignee: { type: 'employee', id: ws.member } },
  })
  assert.equal((own.body.data as TaskView).status, 'todo')

  // 其他成员评论不推进状态；承接人首次发言推进为进行中，并留下自动的状态记录。
  assert.equal((await api('POST', `${base}/sessions/${sessionId}/messages`, {
    as: ws.other, body: { content: '需要周三前完成', idempotencyKey: `conv-other-${task.id}` },
  })).status, 201)
  assert.equal((await taskById(ws, task.id)).status, 'todo')
  assert.equal((await taskById(ws, task.id)).progress, null, '其他成员的发言不写当前进展')
  assert.equal((await api('POST', `${base}/sessions/${sessionId}/messages`, {
    as: ws.member, body: { content: '@同事 已核对前 10 个 SKU', idempotencyKey: `conv-assignee-${task.id}` },
  })).status, 201)
  const started = await taskById(ws, task.id)
  assert.equal(started.status, 'in_progress')
  assert.equal(started.progress, '已核对前 10 个 SKU', 'TK-S1：承接人发言去掉 @提及后写为当前进展')
  const autoEvents = (await api('GET', `${base}/workspaces/${ws.id}/project-tasks/${task.id}/events`, { as: ws.member })).body.data as Array<{ kind: string; metadata: Record<string, unknown> }>
  assert.deepEqual(autoEvents.map(event => [event.kind, event.metadata['auto']]), [['status_changed', true]], '自动进展不写任务事件')
  assert.equal((await activityKinds(ws.id)).filter(kind => kind === 'project_task_progress_updated').length, 0, '自动进展不写动态')
  assert.equal((await api('POST', `${base}/sessions/${sessionId}/messages`, {
    as: ws.member, body: { content: '@同事', idempotencyKey: `conv-assignee-mention-${task.id}` },
  })).status, 201)
  assert.equal((await taskById(ws, task.id)).progress, '已核对前 10 个 SKU', '只有提及的发言不更新进展')

  // 当前进展：成员都能更新，非成员被拒；30 分钟内的多次更新在最近动态里只记一条。
  const progressPath = `${base}/workspaces/${ws.id}/project-tasks/${task.id}/progress`
  assert.equal((await api('PUT', progressPath, { as: ws.outsider, body: { progress: '越权' } })).status, 403)
  assert.equal((await api('PUT', progressPath, { as: ws.member, body: { progress: '   ' } })).status, 422)
  assert.equal((await api('PUT', progressPath, { as: ws.member, body: { progress: '长'.repeat(201) } })).status, 422)
  const firstProgress = await api('PUT', progressPath, { as: ws.member, body: { progress: '  已核对前 20 个\n SKU ' } })
  assert.equal(firstProgress.status, 200, JSON.stringify(firstProgress.body))
  assert.equal((firstProgress.body.data as TaskView).progress, '已核对前 20 个 SKU')
  assert.ok((firstProgress.body.data as TaskView).progressUpdatedAt)
  assert.ok((firstProgress.body.data as TaskView).allowedActions.includes('update_progress'))
  await api('PUT', progressPath, { as: ws.member, body: { progress: '等财务权限，预计明天核完' } })
  await api('PUT', progressPath, { as: ws.member, body: { progress: '等财务权限，预计明天核完' } })
  assert.equal((await taskById(ws, task.id)).progress, '等财务权限，预计明天核完')
  const progressEvents = ((await api('GET', `${base}/workspaces/${ws.id}/project-tasks/${task.id}/events`, { as: ws.viewer })).body.data as Array<{ kind: string; metadata: Record<string, unknown> }>)
    .filter(event => event.kind === 'progress_updated')
  assert.deepEqual(progressEvents.map(event => event.metadata['progress']), ['已核对前 20 个 SKU', '等财务权限，预计明天核完'], '相同内容不重复记录')
  assert.equal((await activityKinds(ws.id)).filter(kind => kind === 'project_task_progress_updated').length, 1)
  assert.ok((await taskById(ws, task.id, ws.other)).allowedActions.includes('update_progress'), '成员权限相同')

  // 员工任务的对话不能 @Agent 发起执行。
  assert.equal((await api('POST', `${base}/sessions/${sessionId}/runs`, {
    as: ws.member, body: { prompt: '@助手 帮忙核对', idempotencyKey: `conv-run-${task.id}`, workspaceAgentMemberId: agentMemberId },
  })).status, 422)

  // 员工换员工：沿用原对话，记一条改派事件。
  const toOther = await api('PATCH', `${base}/workspaces/${ws.id}/project-tasks/${task.id}`, {
    as: ws.owner, body: { assignee: { type: 'employee', id: ws.other } },
  })
  assert.equal(toOther.status, 200, JSON.stringify(toOther.body))
  assert.equal((toOther.body.data as TaskView).sessionId, sessionId)
  const reassignEvents = (await api('GET', `${base}/workspaces/${ws.id}/project-tasks/${task.id}/events`, { as: ws.member })).body.data as Array<{ kind: string }>
  assert.equal(reassignEvents.at(-1)?.kind, 'reassigned')

  // 改派给 Agent：从新的任务对话开始，首条消息仍是任务标题。
  const toAgent = await api('PATCH', `${base}/workspaces/${ws.id}/project-tasks/${task.id}`, {
    as: ws.owner, body: { assignee: { type: 'agent', id: agentMemberId } },
  })
  assert.equal(toAgent.status, 200, JSON.stringify(toAgent.body))
  const agentSessionId = (toAgent.body.data as TaskView).sessionId
  assert.ok(agentSessionId && agentSessionId !== sessionId)
  // 两次改派都写进最近动态，带改派后的负责人名。
  const reassignedFeed = ((await api('GET', `${base}/workspaces/${ws.id}/activity?limit=10`, { as: ws.member })).body.data as {
    items: Array<{ kind: string; taskTitle: string | null; safeMetadata: Record<string, unknown> }>
  }).items.filter(item => item.kind === 'project_task_reassigned')
  assert.equal(reassignedFeed.length, 2)
  assert.deepEqual(reassignedFeed.map(item => item.safeMetadata['assigneeType']), ['agent', 'employee'])
  assert.ok(reassignedFeed.every(item => item.taskTitle === '核对交付差异' && item.safeMetadata['assigneeName']))
  // 从员工改派给 Agent 时同样默认手动。
  assert.equal((toAgent.body.data as TaskView).schedule?.kind, 'manual')
  const fresh = await api('GET', `${base}/sessions/${agentSessionId}`, { as: ws.member })
  assert.deepEqual((fresh.body.data as { messages: Array<{ content: string }> }).messages.map(message => message.content), ['核对交付差异'])
})

test('S4 执行规则：默认手动、保存并立即执行、由人标记完成，完成后停止定时、重新打开恢复', async () => {
  await drainRuntime()
  const ws = await seedSpace('schedule')
  const agentMemberId = await joinAgent(ws, 'schedule')
  const tasksPath = `${base}/workspaces/${ws.id}/project-tasks`

  // 规则校验：员工任务不能带执行规则；每周必须选星期；手动规则没有下次时间点。
  assert.equal((await api('POST', tasksPath, {
    as: ws.member, body: { title: '员工带规则', assignee: { type: 'employee', id: ws.member }, schedule: { kind: 'daily', timeOfDay: '09:00' } },
  })).status, 422)
  assert.equal((await api('POST', tasksPath, {
    as: ws.member, body: { title: '每周无星期', assignee: { type: 'agent', id: agentMemberId }, schedule: { kind: 'weekly', timeOfDay: '09:00', weekdays: [] } },
  })).status, 422)
  const manual = (await api('POST', tasksPath, {
    as: ws.member, body: { title: '手动任务', assignee: { type: 'agent', id: agentMemberId }, schedule: { kind: 'manual' } },
  })).body.data as TaskView
  assert.equal(manual.schedule?.kind, 'manual')
  assert.equal(manual.nextRunAt, null)
  assert.equal(manual.status, 'todo')

  // 保存并立即执行：任务创建后立刻受理第一次执行，进入进行中。
  const created = await api('POST', tasksPath, {
    as: ws.member, body: {
      title: '每日缺货汇总', assignee: { type: 'agent', id: agentMemberId },
      schedule: { kind: 'weekly', timeOfDay: '18:30', weekdays: [5, 1, 2, 3, 4] }, startNow: true,
    },
  })
  assert.equal(created.status, 201, JSON.stringify(created.body))
  const task = created.body.data as TaskView
  assert.deepEqual(task.schedule?.weekdays, [1, 2, 3, 4, 5])
  assert.equal(task.status, 'in_progress')
  assert.ok(task.latestRunId)
  // 先等 Runtime 收到这次执行再放行；否则 releaseAll 时执行尚未登记，放行落空。
  await waitForManifest(task.latestRunId!)
  runtime.releaseAll()
  await waitForRun(task.latestRunId!)
  assert.equal((await taskById(ws, task.id)).status, 'in_progress')

  // 修改规则：写入系统记录，修改人接管归因。
  const changed = await api('PATCH', `${tasksPath}/${task.id}`, {
    as: ws.admin, body: { schedule: { kind: 'daily', timeOfDay: '07:00' } },
  })
  assert.equal(changed.status, 200, JSON.stringify(changed.body))
  assert.equal((changed.body.data as TaskView).schedule?.timeOfDay, '07:00')
  const [setter] = await database<{ setBy: string }[]>`
    select schedule_set_by as "setBy" from project_tasks where tenant_id = ${tenantId} and id = ${task.id}
  `
  assert.equal(setter?.setBy, ws.admin)

  // Agent 任务由人标记完成：停止定时、不能再立即执行或在对话中交给 Agent；档案已下线，不再登记成果。
  assert.equal((await api('POST', `${tasksPath}/${task.id}/status`, { as: ws.outsider, body: { status: 'done' } })).status, 403)
  const done = await api('POST', `${tasksPath}/${task.id}/status`, { as: ws.member, body: { status: 'done', completionNote: '本月汇总完毕' } })
  assert.equal(done.status, 200, JSON.stringify(done.body))
  const doneTask = done.body.data as TaskView
  assert.equal(doneTask.status, 'done')
  assert.equal(doneTask.scheduleState, 'stopped')
  assert.equal(doneTask.scheduleReason, 'completed')
  assert.equal(doneTask.nextRunAt, null)
  assert.equal(doneTask.allowedActions.includes('start'), false)
  assert.equal((await api('POST', `${tasksPath}/${task.id}/start`, { as: ws.member, body: { idempotencyKey: `done-${task.id}` } })).status, 409)
  assert.equal((await api('POST', `${base}/sessions/${task.sessionId}/runs`, {
    as: ws.member, body: { prompt: '再跑一次', idempotencyKey: `done-reply-${task.id}` },
  })).status, 409)
  const events = (await api('GET', `${tasksPath}/${task.id}/events`, { as: ws.viewer })).body.data as Array<{ kind: string }>
  assert.ok(events.some(event => event.kind === 'schedule_changed'))
  assert.ok(events.some(event => event.kind === 'completed'))

  // 重新打开：定时从当前时刻恢复。
  const reopened = (await api('POST', `${tasksPath}/${task.id}/status`, { as: ws.member, body: { status: 'in_progress' } })).body.data as TaskView
  assert.equal(reopened.scheduleState, 'active')
  assert.ok(reopened.nextRunAt)

  // 改派给员工：删除执行规则。
  const reassigned = (await api('PATCH', `${tasksPath}/${task.id}`, {
    as: ws.member, body: { assignee: { type: 'employee', id: ws.other } },
  })).body.data as TaskView
  assert.equal(reassigned.schedule, null)
  assert.equal(reassigned.scheduleState, null)
  await drainRuntime()
})

test('S4 定时执行：到点以 Agent 身份执行、执行中跳过、停机错过不补跑、过截止停止、规则设置人失效暂停', async () => {
  await drainRuntime()
  const ws = await seedSpace('tick')
  const agentMemberId = await joinAgent(ws, 'tick')
  const tasksPath = `${base}/workspaces/${ws.id}/project-tasks`
  const task = (await api('POST', tasksPath, {
    as: ws.member, body: { title: '每日到货跟踪', assignee: { type: 'agent', id: agentMemberId } },
  })).body.data as TaskView
  const timezone = task.schedule!.timezone

  // 把规则设为“两分钟前”的时刻，并把下次时间点拨到该时刻，模拟到点。
  const fireSoon = async () => {
    const slot = new Date(Math.floor((Date.now() - 2 * 60_000) / 60_000) * 60_000)
    await api('PATCH', `${tasksPath}/${task.id}`, { as: ws.member, body: { schedule: { kind: 'daily', timeOfDay: wallClock(slot, timezone) } } })
    await database`update project_tasks set next_slot_utc = ${slot} where tenant_id = ${tenantId} and id = ${task.id}`
    await projects.processDueSchedules(new Date())
  }
  const kinds = async () => ((await api('GET', `${tasksPath}/${task.id}/events`, { as: ws.viewer })).body.data as Array<{ kind: string; metadata: Record<string, unknown> }>)

  await fireSoon()
  const scheduled = (await kinds()).filter(event => event.kind === 'scheduled_run')
  assert.equal(scheduled.length, 1)
  const runId = String(scheduled[0]!.metadata.runId)
  const manifest = await waitForManifest(runId)
  assert.match(manifest.input.message, /没有新进展时以“无变化”开头/)
  assert.equal(manifest.user_context.user_id, ws.member, '规则设置人只作为归因')
  const running = await taskById(ws, task.id)
  assert.equal(running.status, 'in_progress', '第一次执行开始时进入进行中')
  assert.ok(running.nextRunAt && new Date(running.nextRunAt).getTime() > Date.now())

  // 上一执行未结束：本次跳过，不排队。
  await fireSoon()
  assert.ok((await kinds()).some(event => event.kind === 'execution_skipped' && event.metadata.reason === 'busy'))
  runtime.releaseAll()
  await waitForRun(runId)

  // 停机错过的时间点合并为一条“错过”记录，不补跑。
  await database`update project_tasks set next_slot_utc = now() - interval '3 days' where tenant_id = ${tenantId} and id = ${task.id}`
  await projects.processDueSchedules(new Date())
  const missed = (await kinds()).filter(event => event.kind === 'execution_missed')
  assert.equal(missed.length, 1)
  assert.ok(Number(missed[0]!.metadata.count) >= 2)

  // 规则设置人离开空间：暂停，由其他成员恢复后接管。
  await database`delete from workspace_members where tenant_id = ${tenantId} and workspace_id = ${ws.id} and user_id = ${ws.member}`
  const slot = new Date(Math.floor((Date.now() - 60_000) / 60_000) * 60_000)
  await database`
    update project_tasks set schedule = ${database.json({ kind: 'daily', timezone, timeOfDay: wallClock(slot, timezone) })}, next_slot_utc = ${slot}
     where tenant_id = ${tenantId} and id = ${task.id}
  `
  await projects.processDueSchedules(new Date())
  const paused = await taskById(ws, task.id, ws.owner)
  assert.equal(paused.scheduleState, 'paused')
  assert.equal(paused.scheduleReason, 'setter_ineligible')
  assert.equal((await api('POST', `${tasksPath}/${task.id}/schedule/resume`, { as: ws.outsider })).status, 403)
  const resumed = await api('POST', `${tasksPath}/${task.id}/schedule/resume`, { as: ws.owner })
  assert.equal(resumed.status, 200, JSON.stringify(resumed.body))
  assert.equal((resumed.body.data as TaskView).scheduleState, 'active')

  // 过了截止日期：停止定时，任务保持进行中。
  await database`update project_tasks set due_date = current_date - 2, next_slot_utc = now() - interval '1 minute' where tenant_id = ${tenantId} and id = ${task.id}`
  await projects.processDueSchedules(new Date())
  const overdue = await taskById(ws, task.id, ws.owner)
  assert.equal(overdue.scheduleState, 'stopped')
  assert.equal(overdue.scheduleReason, 'due_passed')
  assert.equal(overdue.status, 'in_progress')
  await drainRuntime()
})

test('无人值守重试：定时执行被服务重启中断后在同一任务对话重试一次，重试不再被重试', async () => {
  await drainRuntime()
  const ws = await seedSpace('restart-retry')
  const agentMemberId = await joinAgent(ws, 'restart-retry')
  const tasksPath = `${base}/workspaces/${ws.id}/project-tasks`
  const task = (await api('POST', tasksPath, {
    as: ws.member, body: { title: '每日巡检', assignee: { type: 'agent', id: agentMemberId } },
  })).body.data as TaskView
  const slot = new Date(Math.floor((Date.now() - 2 * 60_000) / 60_000) * 60_000)
  await api('PATCH', `${tasksPath}/${task.id}`, { as: ws.member, body: { schedule: { kind: 'daily', timeOfDay: wallClock(slot, task.schedule!.timezone) } } })
  await database`update project_tasks set next_slot_utc = ${slot} where tenant_id = ${tenantId} and id = ${task.id}`
  await projects.processDueSchedules(new Date())
  const events = async () => ((await api('GET', `${tasksPath}/${task.id}/events`, { as: ws.viewer })).body.data as Array<{ kind: string; metadata: Record<string, unknown> }>)
  const runId = String((await events()).find(event => event.kind === 'scheduled_run')!.metadata.runId)
  await waitForManifest(runId)
  runtime.releaseAll()
  await waitForRun(runId)
  /** 模拟重启恢复的结果：当前 Attempt 记为 SERVICE_RESTARTED，Run 失败。 */
  const interrupt = async (id: string) => {
    await database`update run_attempts a set status = 'failed', error_code = 'SERVICE_RESTARTED'
      from runs r where r.tenant_id = a.tenant_id and r.current_attempt_id = a.id and r.tenant_id = ${tenantId} and r.id = ${id}`
    await database`update runs set status = 'failed' where tenant_id = ${tenantId} and id = ${id}`
  }
  await interrupt(runId)

  await projects.retryAfterRestart()
  const retried = (await events()).filter(event => event.kind === 'scheduled_run' && event.metadata.retryOf === runId)
  assert.equal(retried.length, 1)
  const retryRunId = String(retried[0]!.metadata.runId)
  assert.notEqual(retryRunId, runId)
  const manifest = await waitForManifest(retryRunId)
  assert.equal(manifest.user_context.user_id, ws.member, '重试沿用规则设置人归因')
  runtime.releaseAll()
  await waitForRun(retryRunId)

  await interrupt(retryRunId)
  await projects.retryAfterRestart()
  assert.equal((await events()).filter(event => event.kind === 'scheduled_run').length, 2, '每次定时执行最多重试一次')
  await drainRuntime()
})

test('S4 连续失败：连续失败 3 次暂停定时执行，成功清零，恢复后继续', async () => {
  await drainRuntime()
  const ws = await seedSpace('failing')
  const agentMemberId = await joinAgent(ws, 'failing')
  const tasksPath = `${base}/workspaces/${ws.id}/project-tasks`
  const task = (await api('POST', tasksPath, {
    as: ws.member, body: { title: '每日对账', assignee: { type: 'agent', id: agentMemberId }, schedule: { kind: 'daily', timeOfDay: '09:00' } },
  })).body.data as TaskView
  const runOnce = async (index: number, outcome: 'fail' | 'succeed', expectedFailures: number) => {
    const started = await api('POST', `${tasksPath}/${task.id}/start`, { as: ws.member, body: { idempotencyKey: `failing-${index}-${task.id}` } })
    assert.equal(started.status, 202, JSON.stringify(started.body))
    const runId = (started.body.data as TaskView).latestRunId!
    await waitForManifest(runId)
    if (outcome === 'fail') runtime.failAll()
    else runtime.releaseAll()
    await waitForRun(runId)
    await waitForCondition(async () => {
      const [row] = await database<{ failures: number }[]>`
        select consecutive_failures as failures from project_tasks where tenant_id = ${tenantId} and id = ${task.id}
      `
      return row?.failures === expectedFailures
    })
  }
  await runOnce(1, 'fail', 1)
  await runOnce(2, 'fail', 2)
  await runOnce(3, 'succeed', 0)
  assert.equal((await taskById(ws, task.id)).scheduleState, 'active', '成功清零')
  await runOnce(4, 'fail', 1)
  await runOnce(5, 'fail', 2)
  await runOnce(6, 'fail', 3)
  await waitForCondition(async () => (await taskById(ws, task.id)).scheduleState === 'paused')
  const paused = await taskById(ws, task.id)
  assert.equal(paused.scheduleReason, 'consecutive_failures')
  assert.equal(paused.status, 'in_progress', '失败不改任务状态')
  assert.equal(paused.latestRunStatus, 'failed')
  assert.ok(paused.allowedActions.includes('resume'))
  assert.ok(paused.allowedActions.includes('start'), '暂停不影响手动执行')
  const events = (await api('GET', `${tasksPath}/${task.id}/events`, { as: ws.viewer })).body.data as Array<{ kind: string }>
  assert.ok(events.some(event => event.kind === 'schedule_paused'))
  // 每次执行结果各写一条最近动态（按 Run 去重）。
  const runActivity = (await activityKinds(ws.id)).filter(kind => kind.startsWith('project_task_run_'))
  assert.equal(runActivity.filter(kind => kind === 'project_task_run_failed').length, 5)
  assert.equal(runActivity.filter(kind => kind === 'project_task_run_succeeded').length, 1)
  const resumed = (await api('POST', `${tasksPath}/${task.id}/schedule/resume`, { as: ws.member })).body.data as TaskView
  assert.equal(resumed.scheduleState, 'active')
  assert.ok(resumed.nextRunAt)
  await drainRuntime()
})

test('任务细节：越界日期 422，停用的 Agent 不能承接（P2-5、P2-13）', async () => {
  await drainRuntime()
  const ws = await seedSpace('detail')
  const invalid = await api('POST', `${base}/workspaces/${ws.id}/project-tasks`, {
    as: ws.member, body: { title: '越界日期', assignee: { type: 'employee', id: ws.member }, dueDate: '2026-02-30' },
  })
  assert.equal(invalid.status, 422, JSON.stringify(invalid.body))

  const agentMemberId = await joinAgent(ws, 'detail')
  await database`update workspace_agent_members set status = 'disabled' where tenant_id = ${tenantId} and id = ${agentMemberId}`
  const disabled = await api('POST', `${base}/workspaces/${ws.id}/project-tasks`, {
    as: ws.member, body: { title: '核对到货', assignee: { type: 'agent', id: agentMemberId } },
  })
  assert.equal(disabled.status, 409, JSON.stringify(disabled.body))
  await drainRuntime()
})

test('个人空间不支持简报与任务', async () => {
  const userId = `user-ps-personal-${randomUUID().slice(0, 8)}`
  await createDirectoryUser(userId, '个人空间员工')
  // 用户创建时由数据库自动建立默认个人空间。
  const personal = `ws-personal-${userId}`
  assert.equal((await api('GET', `${base}/workspaces/${personal}/project-tasks`, { as: userId })).status, 422)
  assert.equal((await api('PUT', `${base}/workspaces/${personal}/brief`, { as: userId, body: { content: 'x' } })).status, 422)
})

// ---------------------------------------------------------------------------
// 项目档案已下线（设计方案 14.5、14.8）
// ---------------------------------------------------------------------------

test('项目档案已下线：接口不存在，任务完成不登记、不触发整理，Agent 任务执行不带档案', async () => {
  await drainRuntime()
  const ws = await seedSpace('archive-retired')
  assert.equal((await api('GET', `${base}/workspaces/${ws.id}/project-archive`, { as: ws.member })).status, 404)
  assert.equal((await api('PUT', `${base}/workspaces/${ws.id}/project-archive`, {
    as: ws.member, body: { baseVersionNo: 0, items: ['x'] },
  })).status, 404)

  await completeEmployeeTask(ws, '整理到货记录', '已核对')
  const [tables] = await database<{ count: number }[]>`
    select count(*)::integer as count from information_schema.tables
     where table_name in ('workspace_archive_versions', 'workspace_archive_inputs', 'workspace_archivist_state')
  `
  assert.equal(tables?.count, 0, '档案表已删除（迁移 0174）')

  const agentMemberId = await joinAgent(ws, 'archive-retired')
  const created = await api('POST', `${base}/workspaces/${ws.id}/project-tasks`, {
    as: ws.member, body: { title: '分析缺货原因', assignee: { type: 'agent', id: agentMemberId } },
  })
  const task = created.body.data as TaskView
  const started = await api('POST', `${base}/workspaces/${ws.id}/project-tasks/${task.id}/start`, {
    as: ws.member, body: { idempotencyKey: `archive-retired-${task.id}` },
  })
  const running = started.body.data as TaskView
  const manifest = await waitForManifest(running.latestRunId!)
  assert.equal(manifest.project_context, undefined, '没有简报时不带项目上下文')
  runtime.releaseAll()
  await waitForRun(running.latestRunId!)
  const [archiveRuns] = await database<{ count: number }[]>`
    select count(*)::integer as count from tasks where tenant_id = ${tenantId} and source_ref = ${`project-archive:${ws.id}`}
  `
  assert.equal(archiveRuns?.count, 0)
})

test('任务对话：带回本页各次执行登记的成果（按 runId），其他成员可读，非成员拒绝（D37）', async () => {
  await drainRuntime()
  const ws = await seedSpace('thread-artifacts')
  const agentMemberId = await joinAgent(ws, 'thread-artifacts')
  const created = await api('POST', `${base}/workspaces/${ws.id}/project-tasks`, {
    as: ws.member, body: { title: '输出库存周报', assignee: { type: 'agent', id: agentMemberId } },
  })
  const task = created.body.data as TaskView
  const started = await api('POST', `${base}/workspaces/${ws.id}/project-tasks/${task.id}/start`, {
    as: ws.member, body: { idempotencyKey: `thread-artifacts-start-${task.id}` },
  })
  const running = started.body.data as TaskView
  await waitForManifest(running.latestRunId!)
  await seedArtifact({
    workspaceId: ws.id, sessionId: running.sessionId!, runId: running.latestRunId!, createdBy: ws.member, label: 'weekly', currentAttempt: true,
  })
  // 同一空间其他讨论里的成果不进入这个任务对话。
  const discussion = await api('POST', `${base}/sessions`, { as: ws.other, body: { title: '临时讨论', workspaceId: ws.id } })
  const discussionId = (discussion.body.data as { id: string }).id
  const asked = await api('POST', `${base}/sessions/${discussionId}/runs`, {
    as: ws.other, body: { prompt: '@助手 汇总一下', idempotencyKey: `thread-artifacts-ask-${discussionId}`, workspaceAgentMemberId: agentMemberId },
  })
  const askedRunId = (asked.body.data as { runId?: string; id?: string }).runId ?? (asked.body.data as { id: string }).id
  await waitForManifest(askedRunId)
  await seedArtifact({ workspaceId: ws.id, sessionId: discussionId, runId: askedRunId, createdBy: ws.other, label: 'other', currentAttempt: true })
  runtime.releaseAll()
  await waitForRun(running.latestRunId!)

  const thread = await api('GET', `${base}/sessions/${running.sessionId}`, { as: ws.viewer })
  assert.equal(thread.status, 200, JSON.stringify(thread.body))
  const artifacts = (thread.body.data as { artifacts: Array<{ name: string; runId: string; fileId: string; version: number }> }).artifacts
  assert.deepEqual(artifacts.map(artifact => [artifact.name, artifact.runId, artifact.version]), [
    [`${ws.id}-weekly.txt`, running.latestRunId, 1],
  ])
  assert.equal(artifacts[0]!.fileId, `file-${ws.id}-weekly`)
  assert.equal((await api('GET', `${base}/sessions/${running.sessionId}`, { as: ws.outsider })).status, 403)
  // 不是任务对话的会话不查成果：讨论线程恒为空数组。
  const discussionThread = await api('GET', `${base}/sessions/${discussionId}`, { as: ws.other })
  assert.deepEqual((discussionThread.body.data as { artifacts: unknown[] }).artifacts, [])
  // 任务对话展开执行步骤时读取 Run 详情：其他成员同样可读。
  assert.equal((await api('GET', `${base}/runs/${running.latestRunId}`, { as: ws.viewer })).status, 200)
})

test('团队成果：标注所属项目任务、承接 Agent 版本与发起人，任务移除后不再标注', async () => {
  await drainRuntime()
  const ws = await seedSpace('artifact-origin')
  const agentMemberId = await joinAgent(ws, 'artifact-origin')
  const created = await api('POST', `${base}/workspaces/${ws.id}/project-tasks`, {
    as: ws.member, body: { title: '输出缺货分析报告', assignee: { type: 'agent', id: agentMemberId } },
  })
  const task = created.body.data as TaskView
  const started = await api('POST', `${base}/workspaces/${ws.id}/project-tasks/${task.id}/start`, {
    as: ws.member, body: { idempotencyKey: `origin-start-${task.id}` },
  })
  const running = started.body.data as TaskView
  await waitForManifest(running.latestRunId!)
  await seedArtifact({ workspaceId: ws.id, sessionId: running.sessionId!, runId: running.latestRunId!, createdBy: ws.member, label: 'task' })

  // 普通讨论中 @Agent 产生的成果：没有所属任务，但仍标注 Agent 与发起人。
  const discussion = await api('POST', `${base}/sessions`, { as: ws.other, body: { title: '临时讨论', workspaceId: ws.id } })
  const discussionId = (discussion.body.data as { id: string }).id
  const asked = await api('POST', `${base}/sessions/${discussionId}/runs`, {
    as: ws.other, body: { prompt: '@助手 汇总一下', idempotencyKey: `origin-ask-${discussionId}`, workspaceAgentMemberId: agentMemberId },
  })
  const askedRunId = (asked.body.data as { runId?: string; id?: string }).runId ?? (asked.body.data as { id: string }).id
  await waitForManifest(askedRunId)
  await seedArtifact({ workspaceId: ws.id, sessionId: discussionId, runId: askedRunId, createdBy: ws.other, label: 'discussion' })
  runtime.releaseAll()

  const artifacts = await content.listArtifacts(ws.viewer)
  const byName = (name: string) => artifacts.find(artifact => artifact.name === name)
  assert.deepEqual(byName(`${ws.id}-task.txt`)?.origin, {
    projectTask: { id: task.id, title: '输出缺货分析报告' },
    agent: { name: '项目助手', version: '1.0.0' },
    initiatedBy: 'artifact-origin-member',
  })
  assert.deepEqual(byName(`${ws.id}-discussion.txt`)?.origin, {
    projectTask: null,
    agent: { name: '项目助手', version: '1.0.0' },
    initiatedBy: 'artifact-origin-other',
  })

  // 群组“文件”页签引用成果（2026-12）：列表带版本文件；有解析文本后才可引用。
  assert.equal(byName(`${ws.id}-task.txt`)?.fileId, `file-${ws.id}-task`)
  assert.equal(byName(`${ws.id}-task.txt`)?.canReference, false)
  await database`
    insert into file_extractions (
      id, tenant_id, file_id, extractor_version, detected_type, status,
      text_storage_key, text_sha256, character_count, created_at
    ) values (
      ${`extract-${ws.id}-task`}, ${tenantId}, ${`file-${ws.id}-task`}, 'm4-basic-v1', 'text', 'succeeded',
      ${`text/${ws.id}-task`}, ${'b'.repeat(64)}, 16, now()
    )
  `
  assert.equal((await content.listArtifacts(ws.viewer)).find(artifact => artifact.name === `${ws.id}-task.txt`)?.canReference, true)

  // 任务被移除后成果保留，但不再标注所属任务。
  await waitForRun(running.latestRunId!)
  assert.equal((await api('DELETE', `${base}/workspaces/${ws.id}/project-tasks/${task.id}`, { as: ws.member })).status, 200)
  assert.equal((await content.listArtifacts(ws.viewer)).find(artifact => artifact.name === `${ws.id}-task.txt`)?.origin?.projectTask, null)
})

test('执行结束同步与移除任务锁顺序一致：先空间后任务，不再死锁', async () => {
  await drainRuntime()
  const ws = await seedSpace('terminal-lock')
  const agentMemberId = await joinAgent(ws, 'terminal-lock')
  const tasksPath = `${base}/workspaces/${ws.id}/project-tasks`
  const task = (await api('POST', tasksPath, {
    as: ws.member, body: { title: '锁顺序', assignee: { type: 'agent', id: agentMemberId } },
  })).body.data as TaskView
  const started = (await api('POST', `${tasksPath}/${task.id}/start`, {
    as: ws.member, body: { idempotencyKey: `terminal-lock-${task.id}` },
  })).body.data as TaskView
  await waitForManifest(started.latestRunId!)
  runtime.releaseAll()
  await waitForRun(started.latestRunId!)
  await waitForCondition(async () => (await activityKinds(ws.id)).includes('project_task_run_succeeded'))

  // 模拟移除任务的第一步：持有空间行锁。同步应在空间行上等待，而不是先拿走任务行锁。
  let sync: Promise<void> | undefined
  await database.begin(async (transaction) => {
    const [{ pid }] = await transaction<{ pid: number }[]>`select pg_backend_pid() as pid`
    await transaction`select id from workspaces where tenant_id = ${tenantId} and id = ${ws.id} for update`
    sync = projects.noteTaskRunTerminal(started.sessionId!, 'succeeded', { id: `run-lock-${task.id}`, requestedBy: ws.member })
    await waitForCondition(async () => {
      // 只认同步对空间行的 KEY SHARE 等待，避免其他后台事务先被挡住而提前放行。
      const blocked = await database<{ pid: number }[]>`
        select pid from pg_stat_activity
         where ${pid}::integer = any(pg_blocking_pids(pid)) and query ilike '%from workspaces%for key share%'
      `
      return blocked.length > 0
    })
    const locked = await transaction`
      select id from project_tasks where tenant_id = ${tenantId} and id = ${task.id} and removed_at is null for update nowait
    `
    assert.equal(locked.length, 1)
    await transaction`update project_tasks set removed_at = now(), removed_by = ${ws.member} where tenant_id = ${tenantId} and id = ${task.id}`
  })
  // 任务已在同步等待期间移除：同步不再写动态。
  await sync
  assert.equal((await activityKinds(ws.id)).filter(kind => kind === 'project_task_run_succeeded').length, 1)
})

// ---------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------

/** 规则时区下的墙钟 HH:mm。 */
function wallClock(instant: Date, timezone: string): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone: timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(instant)
}

async function waitForCondition(check: () => Promise<boolean>, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  throw new Error('等待条件超时')
}

async function seedSpace(label: string) {
  const id = `ws-ps-${label}-${randomUUID().slice(0, 8)}`
  const users = {
    owner: `${id}-owner`, admin: `${id}-admin`, member: `${id}-member`, other: `${id}-other`,
    viewer: `${id}-viewer`, outsider: `${id}-outsider`,
  }
  for (const [role, userId] of Object.entries(users)) await createDirectoryUser(userId, `${label}-${role}`)
  await database`
    insert into workspaces (id, tenant_id, name, description, workspace_type, created_by, status)
    values (${id}, ${tenantId}, '项目空间测试', '', 'team', ${users.owner}, 'active')
  `
  for (const [userId, role] of [[users.owner, 'owner'], [users.admin, 'member'], [users.member, 'member'], [users.other, 'member'], [users.viewer, 'member']]) {
    await database`
      insert into workspace_members (tenant_id, workspace_id, user_id, member_role, added_by)
      values (${tenantId}, ${id}, ${userId}, ${role}, ${users.owner})
    `
  }
  return { id, ...users }
}

async function joinAgent(ws: { id: string; owner: string }, label: string): Promise<string> {
  const agentId = `agent-ps-${label}-${randomUUID().slice(0, 8)}`
  const versionId = `${agentId}-v1`
  await database`
    insert into agents (id, tenant_id, name, description, welcome_message, owner_user_id, created_by, status, active_version_id, allow_workspace_join)
    values (${agentId}, ${tenantId}, '项目助手', '项目空间集成测试。', '', 'U00008', 'U00008', 'published', null, true)
  `
  await database`
    insert into agent_versions (
      id, tenant_id, agent_id, version, status, created_by, change_summary, agent_spec
    ) values (
      ${versionId}, ${tenantId}, ${agentId}, '1.0.0', 'published', 'U00008', '测试版本', ${database.json(fixtureAgentSpec({ agentId: agentId, version: '1.0.0', name: '项目助手', description: '测试。', welcomeMessage: '', examplePrompts: ['测试'] as string[], systemPrompt: '你是项目空间集成测试 Agent，负责按任务说明给出简洁的分析结论。', maxOutputBytes: 65536, maxToolCalls: 20, timeoutSeconds: 300, skills: [] as string[] }))}
    )
  `
  await database`
    update agents set active_version_id = ${versionId}
     where tenant_id = ${tenantId} and id = ${agentId}
  `
  await grantRoleVisibility(database, 'agent', agentId, ['role-employee'])
  const joined = await api('POST', `${base}/workspaces/${ws.id}/agent-members`, { as: ws.owner, body: { agentId } })
  assert.equal(joined.status, 201, JSON.stringify(joined.body))
  return (joined.body.data as { id: string }).id
}

async function taskById(ws: { id: string; member: string }, taskId: string, as = ws.member): Promise<TaskView> {
  const list = await api('GET', `${base}/workspaces/${ws.id}/project-tasks`, { as })
  const task = (list.body.data as { items: TaskView[] }).items.find(item => item.id === taskId)
  assert.ok(task, `任务不存在：${taskId}`)
  return task
}

/** 受控 Runtime 不会自行结束执行：用例开始前放行全部执行，直到没有进行中的 Run。 */
async function drainRuntime(timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    runtime.releaseAll()
    const [row] = await database<{ count: number }[]>`
      select count(*)::integer as count from runs
       where tenant_id = ${tenantId} and status in ('queued', 'running', 'waiting', 'cancel_requested')
    `
    if (row!.count === 0) return
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  throw new Error('等待受控 Runtime 清空超时')
}

async function seedArtifact(input: { workspaceId: string; sessionId: string; runId: string; createdBy: string; label: string; currentAttempt?: boolean }) {
  const fileId = `file-${input.workspaceId}-${input.label}`
  const artifactId = `artifact-${input.workspaceId}-${input.label}`
  await database`
    insert into file_objects (
      id, tenant_id, workspace_id, session_id, storage_key, original_name, mime_type,
      size_bytes, sha256, scan_status, uploaded_by
    ) values (
      ${fileId}, ${tenantId}, ${input.workspaceId}, ${input.sessionId}, ${`storage/${fileId}`}, ${`${input.workspaceId}-${input.label}.txt`},
      'text/plain', 16, ${'a'.repeat(64)}, 'clean', ${input.createdBy}
    )
  `
  await database`
    insert into artifacts (id, tenant_id, workspace_id, session_id, name, artifact_type, created_by)
    values (${artifactId}, ${tenantId}, ${input.workspaceId}, ${input.sessionId}, ${`${input.workspaceId}-${input.label}.txt`}, 'text', ${input.createdBy})
  `
  await database`
    insert into artifact_versions (id, tenant_id, artifact_id, version_no, file_object_id, source_run_id)
    values (${`${artifactId}-v1`}, ${tenantId}, ${artifactId}, 1, ${fileId}, ${input.runId})
  `
  // 登记到 Run 当前 Attempt（Runtime 正常发布成果的形态）：任务对话按当前 Attempt 取成果。
  if (input.currentAttempt) {
    await database`
      update artifact_versions av set source_attempt_id = r.current_attempt_id
        from runs r
       where av.tenant_id = ${tenantId} and av.id = ${`${artifactId}-v1`}
         and r.tenant_id = av.tenant_id and r.id = av.source_run_id
    `
  }
}

async function completeEmployeeTask(ws: { id: string; member: string; admin: string }, title: string, note: string): Promise<TaskView> {
  const created = await api('POST', `${base}/workspaces/${ws.id}/project-tasks`, {
    as: ws.member, body: { title, assignee: { type: 'employee', id: ws.admin } },
  })
  assert.equal(created.status, 201, JSON.stringify(created.body))
  const task = created.body.data as TaskView
  const done = await api('POST', `${base}/workspaces/${ws.id}/project-tasks/${task.id}/status`, {
    as: ws.admin, body: { status: 'done', completionNote: note },
  })
  assert.equal(done.status, 200, JSON.stringify(done.body))
  return task
}

async function activityKinds(workspaceId: string): Promise<string[]> {
  const rows = await database<{ kind: string }[]>`
    select kind from workspace_activity_events where tenant_id = ${tenantId} and workspace_id = ${workspaceId}
  `
  return rows.map(row => row.kind)
}

async function archive(workspaceId: string) {
  await database`update workspaces set status = 'archived', archived_at = now() where tenant_id = ${tenantId} and id = ${workspaceId}`
}

function pick(value: unknown, keys: string[]) {
  const record = value as Record<string, unknown>
  return Object.fromEntries(keys.map(key => [key, record[key]]))
}

/** 调度是异步的：等到 Runtime 实际收到该 Run 的 Manifest。 */
async function waitForManifest(runId: string, timeoutMs = 10_000): Promise<RuntimeManifest> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const manifest = runtime.manifest(runId)
    if (manifest) return manifest
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error(`等待 Runtime 收到 Manifest 超时：${runId}`)
}

async function waitForRun(runId: string, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const [row] = await database<{ status: string }[]>`select status from runs where tenant_id = ${tenantId} and id = ${runId}`
    if (row && ['succeeded', 'failed', 'cancelled'].includes(row.status)) return
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  throw new Error(`等待 Run 终态超时：${runId}`)
}

async function createDirectoryUser(id: string, displayName: string) {
  await database`
    insert into users (id, tenant_id, external_subject, display_name, department_id, status, identity_provider, business_user)
    values (${id}, ${tenantId}, ${`directory:${id}`}, ${displayName}, null, 'active', 'local', true)
  `
  await database`
    insert into user_roles (tenant_id, user_id, role_id)
    values (${tenantId}, ${id}, 'role-employee')
    on conflict do nothing
  `
}

function testApiAuthenticator(request: import('node:http').IncomingMessage): Promise<RequestIdentity> {
  const header = request.headers['x-test-user-id']
  const userId = Array.isArray(header) ? header[0] : header
  if (!userId) {
    const error = new Error('请先登录') as Error & { status: number; code: string }
    error.status = 401
    error.code = 'authentication_required'
    throw error
  }
  return Promise.resolve({
    audience: 'workbench', applicationId: 'test-workbench', sessionHash: `test-session-${userId}`, userId,
    subject: `directory:${userId}`,
    profile: { id: userId, name: userId, title: '员工', department: '测试部门', avatarText: '测', role: 'employee', dataScopes: [] },
    roleIds: ['role-employee'], permissions: ['workbench:use'], dataScopes: [], authorizationVersion: 1,
    identityProvider: 'local-password',
  })
}

async function api(method: string, path: string, options: { as?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = { Accept: 'application/json' }
  if (options.as) headers['x-test-user-id'] = options.as
  const init: RequestInit = { method, headers }
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json'
    init.body = JSON.stringify(options.body)
  }
  const response = await fetch(`${baseUrl}${path}`, init)
  const body = await response.json().catch(() => null) as { data?: unknown; error?: { code: string; message: string } }
  return { status: response.status, body }
}

/** 确定性 Runtime：受理后保持运行，直到测试调用 releaseAll 才完成，便于验证“执行中”状态。 */
class ControlledRuntime implements AgentRuntimePort {
  /** 用例可替换为抛错，模拟受理前 Runtime 不可用。 */
  assertAvailable?: (manifest?: RuntimeManifest) => Promise<void>
  private readonly executions = new Map<string, {
    manifest: RuntimeManifest
    listeners: Set<(event: RuntimeEvent) => void>
    events: RuntimeEvent[]
    finish?: () => void
    cancel?: () => void
    fail?: () => void
  }>()

  manifest(runId: string): RuntimeManifest | undefined {
    return this.executions.get(runId)?.manifest
  }

  releaseAll() {
    for (const state of this.executions.values()) state.finish?.()
  }

  /** 让所有进行中的执行失败（S4 连续失败暂停）。 */
  failAll() {
    for (const state of this.executions.values()) state.fail?.()
  }

  async execute(manifest: RuntimeManifest): Promise<RuntimeExecutionHandle> {
    const now = new Date().toISOString()
    const state: { manifest: RuntimeManifest; listeners: Set<(event: RuntimeEvent) => void>; events: RuntimeEvent[]; finish?: () => void; cancel?: () => void; fail?: () => void } = {
      manifest, listeners: new Set(), events: [],
    }
    this.executions.set(manifest.run_id, state)
    const emit = (eventType: RuntimeEvent['event_type'], display: string) => {
      const event: RuntimeEvent = {
        event_id: randomUUID(), run_id: manifest.run_id, attempt_id: manifest.attempt_id,
        sequence: state.events.length + 1, event_type: eventType, occurred_at: new Date().toISOString(),
        display_message: display, safe_metadata: {}, trace_id: `trace-${manifest.run_id}`,
        parent_event_id: state.events.at(-1)?.event_id ?? null,
      }
      state.events.push(event)
      state.listeners.forEach(listener => listener(event))
    }
    emit('run.queued', '已排队')
    emit('run.started', '已启动')
    const done = new Promise<RuntimeExecutionSnapshot>((resolve) => {
      state.cancel = () => {
        state.finish = undefined
        state.cancel = undefined
        state.fail = undefined
        emit('run.cancel_requested', '已请求停止')
        emit('run.cancelled', '已停止')
        resolve({
          runId: manifest.run_id, attemptId: manifest.attempt_id, status: 'cancelled', acceptedAt: now,
          startedAt: now, endedAt: new Date().toISOString(), manifestSha256: createHash('sha256').update(manifest.run_id).digest('hex'),
          attemptDirectory: '/tmp/test', errorCode: null, errorMessage: null,
        })
      }
      state.fail = () => {
        state.finish = undefined
        state.cancel = undefined
        state.fail = undefined
        emit('run.failed', '执行失败')
        resolve({
          runId: manifest.run_id, attemptId: manifest.attempt_id, status: 'failed', acceptedAt: now,
          startedAt: now, endedAt: new Date().toISOString(), manifestSha256: createHash('sha256').update(manifest.run_id).digest('hex'),
          attemptDirectory: '/tmp/test', errorCode: 'RUNTIME_EXECUTION_FAILED', errorMessage: '测试失败',
        })
      }
      state.finish = () => {
        state.finish = undefined
        state.cancel = undefined
        state.fail = undefined
        emit('assistant.completed', '项目空间测试回答')
        emit('run.completed', '已完成')
        resolve({
          runId: manifest.run_id, attemptId: manifest.attempt_id, status: 'completed', acceptedAt: now,
          startedAt: now, endedAt: new Date().toISOString(), manifestSha256: createHash('sha256').update(manifest.run_id).digest('hex'),
          attemptDirectory: '/tmp/test', errorCode: null, errorMessage: null,
        })
      }
    })
    return { runId: manifest.run_id, attemptId: manifest.attempt_id, acceptedAt: now, done }
  }

  subscribe(runId: string, listener: (event: RuntimeEvent) => void) {
    const state = this.executions.get(runId)
    if (!state) return () => undefined
    state.events.forEach(listener)
    state.listeners.add(listener)
    return () => state.listeners.delete(listener)
  }

  async cancel(runId: string): Promise<{ accepted: boolean }> {
    const state = this.executions.get(runId)
    if (!state?.cancel) return { accepted: false }
    state.cancel()
    return { accepted: true }
  }

  status(): RuntimeExecutionSnapshot | undefined {
    return undefined
  }

  async health(): Promise<RuntimeHealth> {
    return {
      status: 'healthy', runtimeId: 'runtime-local-01', activeExecutions: 0,
      acceptingRuns: true, dshRepository: '/tmp', transport: 'acp-stdio', message: 'test',
    }
  }

  async close() {}
}

before(async () => {
  throwaway = await createThrowawayDatabase({ namePrefix: 'dsh_work_project_space_test', maxConnections: 8 })
  database = throwaway.client
  storageRoot = await mkdtemp(join(tmpdir(), 'dsh-work-project-space-'))
  const authorization = new PostgresAuthorizationService(database)
  const agents = new PostgresAgentService(database)
  const agentMembers = new PostgresWorkspaceAgentMemberService(database, authorization, agents)
  projects = new PostgresProjectService(database, agentMembers)
  content = new PostgresContentService(database, new LocalObjectStorage(storageRoot), authorization)
  const conversations = new PostgresConversationRepository(database)
  const runs = new PostgresRunRepository(database)
  runtime = new ControlledRuntime()
  orchestration = new RunOrchestrationService(
    runs, conversations, new ModelGovernanceService(new PostgresModelGovernanceRepository(database)), runtime,
    content, undefined, agents, undefined, authorization, { agentMembers, projectTasks: projects, tasks: new PostgresTaskRepository(database) },
  )
  projects.attachRunStarter(orchestration)
  const router = new Router({ authenticateApi: testApiAuthenticator })
  registerWorkspaceAgentMemberRoutes(router, agentMembers, authorization)
  registerConversationRoutes(router, conversations, orchestration, runs, agents, authorization, undefined, undefined, agentMembers)
  registerProjectRoutes(router, projects, authorization)
  registerWorkspaceActivityRoutes(router, new PostgresWorkspaceActivityService(database, new PostgresWorkspaceService(database)), authorization)
  server = createServer((request, response) => void router.handle(request, response))
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('测试 HTTP Server 没有获得端口')
  baseUrl = `http://127.0.0.1:${address.port}`
})

after(async () => {
  // 先放行并等待所有 Run 结束（含触发的档案整理），再关闭调度器等待事件写完，最后才关库；
  // 否则排队中的运行事件写入会撞上已关闭的连接（CONNECTION_ENDED）。
  if (runtime) await drainRuntime().catch((error: unknown) => console.error(error))
  if (orchestration) await orchestration.close()
  if (server?.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  await throwaway.dispose()
  await rm(storageRoot, { recursive: true, force: true })
})
