import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'

import { createThrowawayDatabase, type ThrowawayDatabase } from './test-database.ts'
import type { DatabaseClient } from './database.ts'
import { AgentRoutineService } from '../../modules/automation/agent-routine-service.ts'
import { PostgresAuthorizationService } from '../../modules/authorization/postgres-authorization-service.ts'
import { ModelGovernanceService } from '../../modules/model/model-governance-service.ts'
import { PostgresModelGovernanceRepository } from '../../modules/model/postgres-model-governance-repository.ts'
import { PostgresRunRepository } from '../../modules/run/postgres-run-repository.ts'
import { PostgresTaskRepository } from '../../modules/task/postgres-task-repository.ts'
import { RunOrchestrationService } from '../../modules/run/run-orchestration-service.ts'
import { PostgresAgentService } from '../../modules/agent/postgres-agent-service.ts'
import { PostgresConversationRepository } from '../../modules/workbench/application/postgres-conversation-repository.ts'
import type { AgentRuntimePort, RuntimeExecutionHandle, RuntimeExecutionSnapshot, RuntimeHealth, RuntimeManifest } from '../../modules/runtime/runtime-types.ts'
import { assertCurrentExecutionAuthorization } from '../../modules/run/current-execution-authorization.ts'
import { DataProtectionInputPreflight } from '../../modules/data-protection/data-protection-input-preflight.ts'
import { PostgresDataProtectionStore } from '../../modules/data-protection/data-protection-service.ts'

const tenantId = 'tenant-dsh-work'
const agentId = 'agent-dsh-work-assistant'
const versionId = 'agent-version-dsh-work-assistant-1'
let throwaway: ThrowawayDatabase
let database: DatabaseClient
let service: AgentRoutineService
let authorization: PostgresAuthorizationService
let orchestration: RunOrchestrationService
let runs: PostgresRunRepository

class HoldingRuntime implements AgentRuntimePort {
  async execute(manifest: RuntimeManifest): Promise<RuntimeExecutionHandle> {
    return { runId: manifest.run_id, attemptId: manifest.attempt_id,
      acceptedAt: new Date().toISOString(), done: new Promise(() => undefined) }
  }
  subscribe() { return () => undefined }
  async cancel() { return { accepted: false } }
  status(): RuntimeExecutionSnapshot | undefined { return undefined }
  async health(): Promise<RuntimeHealth> {
    return { status: 'healthy', runtimeId: 'runtime-agent-routine-test', activeExecutions: 0,
      acceptingRuns: true, dshRepository: '/tmp', transport: 'acp-stdio', message: 'test' }
  }
  async close() {}
}

before(async () => {
  throwaway = await createThrowawayDatabase({ namePrefix: 'dsh_work_agent_routine', maxConnections: 8 })
  database = throwaway.client
  await database`
    insert into users (id, tenant_id, external_subject, display_name, status, identity_provider, business_user)
    values ('U00002', ${tenantId}, 'directory:routine-recipient-U00002', '主动任务新接收人', 'active', 'local', true)
  `
  await database`
    insert into user_roles (tenant_id, user_id, role_id)
    values (${tenantId}, 'U00002', 'role-employee') on conflict do nothing
  `
  authorization = new PostgresAuthorizationService(database)
  runs = new PostgresRunRepository(database)
  const conversations = new PostgresConversationRepository(database)
  orchestration = new RunOrchestrationService(runs, conversations,
    new ModelGovernanceService(new PostgresModelGovernanceRepository(database)),
    new HoldingRuntime(), undefined, undefined, new PostgresAgentService(database),
    undefined, authorization, { tasks: new PostgresTaskRepository(database) })
  service = new AgentRoutineService(database, authorization, runs, orchestration, conversations)
})
after(async () => { await throwaway?.dispose() })

test('AE-05 Agent routine pins Agent initiator, recipient, version and budget without a Session', async () => {
  const [workspace] = await database<{ id: string }[]>`
    select id from workspaces where tenant_id = ${tenantId} and workspace_type = 'personal' and created_by = 'U00001'
  `
  assert.ok(workspace)
  const routine = await service.create('U00008', {
    agentId, agentVersionId: versionId, workspaceId: workspace.id, recipientUserId: 'U00001',
    name: 'Agent 日常巡检', schedule: { kind: 'manual', timezone: 'Asia/Taipei' },
    inputTemplate: { prompt: '核对今日事项', budget: { maxToolCalls: 3 } },
  })
  assert.equal(routine.status, 'draft')
  await assert.rejects(service.runNow('U00008', agentId, routine.id, 'before-enable'),
    (error: unknown) => typeof error === 'object' && error !== null && 'code' in error && error.code === 'state_conflict')
  // 岗位角色已删除（RO-S3）：启用不再批准角色上限，旧客户端传入的角色与数据范围被忽略。
  const enabled = await service.enable('U00008', agentId, routine.id, {
    expectedRevision: routine.revision,
  })
  assert.equal(enabled.status, 'enabled')
  const first = await service.runNow('U00008', agentId, routine.id, 'trigger-1')
  assert.equal(first.admissionStatus, 'accepted')
  assert.ok(first.runId)
  assert.deepEqual(await service.runNow('U00008', agentId, routine.id, 'trigger-1'), first)
  const overlap = await service.runNow('U00008', agentId, routine.id, 'trigger-2')
  assert.equal(overlap.admissionStatus, 'skipped')
  assert.equal(overlap.reasonCode, 'overlap')
  const [row] = await database<{
    initiatedBy: string; executedAs: string; requestedBy: string; sessionId: string | null;
    sourceType: string; manifest: RuntimeManifest
  }[]>`
    select task.initiated_by_principal_id as "initiatedBy", task.executed_as_principal_id as "executedAs",
      task.requested_by as "requestedBy", task.source_type as "sourceType", run.session_id as "sessionId",
      attempt.manifest
      from runs run join tasks task on task.tenant_id = run.tenant_id and task.id = run.task_id
      join run_attempts attempt on attempt.tenant_id = run.tenant_id and attempt.run_id = run.id
     where run.tenant_id = ${tenantId} and run.id = ${first.runId}
  `
  assert.equal(row?.initiatedBy, row?.executedAs)
  assert.notEqual(row?.initiatedBy, 'principal-human-U00001')
  assert.equal(row?.requestedBy, 'U00001')
  assert.equal(row?.sourceType, 'agent_routine')
  assert.equal(row?.sessionId, null)
  assert.equal(row?.manifest.purpose, 'agent-routine')
  assert.equal(row?.manifest.agent_version_id, versionId)
  // "今日" in the prompt means the routine's local day: the Manifest carries its schedule zone.
  assert.equal(row?.manifest.timezone, 'Asia/Taipei')
  await assertCurrentExecutionAuthorization(authorization, undefined, row!.manifest)
  await service.setStatus('U00008', agentId, routine.id, 'paused')
  await assert.rejects(assertCurrentExecutionAuthorization(authorization, undefined, row!.manifest))
  await service.setStatus('U00008', agentId, routine.id, 'disabled')
  const run = await runs.getRun(tenantId, first.runId!)
  assert.ok(run?.currentAttemptId)
  await runs.transitionAttempt(tenantId, run.currentAttemptId, 'cancelled')
  await runs.transitionRun(tenantId, run.id, 'cancelled')
  await assert.rejects(orchestration.retry(run.id, 'U00001'),
    /Agent 主动任务不支持通用重试/)
  const [attemptCount] = await database<{ count: number }[]>`
    select count(*)::integer as count from run_attempts where tenant_id = ${tenantId} and run_id = ${run.id}
  `
  assert.equal(attemptCount?.count, 1)
  await assert.rejects(service.enable('U00008', agentId, routine.id, {
    expectedRevision: routine.revision,
  }))
})

test('AE-05 event replay is idempotent and historical results stay with the original recipient', async () => {
  const [workspace] = await database<{ id: string }[]>`
    select id from workspaces where tenant_id = ${tenantId} and workspace_type = 'personal' and created_by = 'U00001'
  `
  const draft = await service.create('U00008', {
    agentId, agentVersionId: versionId, workspaceId: workspace!.id, recipientUserId: 'U00001',
    name: '事件处理', schedule: { kind: 'event', eventType: 'inventory.changed', timezone: 'Asia/Shanghai' },
    inputTemplate: { prompt: '处理库存变化' },
  })
  await service.enable('U00008', agentId, draft.id, {
    expectedRevision: draft.revision,
  })
  await assert.rejects(service.triggerEvent('U00008', agentId, draft.id, {
    eventType: 'wrong.event', source: 'test', eventId: '1',
  }))
  const first = await service.triggerEvent('U00008', agentId, draft.id, {
    eventType: 'inventory.changed', source: 'test', eventId: '1',
  })
  assert.equal(first.admissionStatus, 'accepted')
  assert.deepEqual(first.triggerEvidence, {
    actorUserId: 'U00008', eventType: 'inventory.changed', source: 'test', eventId: '1',
  })
  const replay = await service.triggerEvent('U00008', agentId, draft.id, {
    eventType: 'inventory.changed', source: 'test', eventId: '1',
  })
  assert.deepEqual(replay, first)
  const [concurrentA, concurrentB] = await Promise.all([
    service.triggerEvent('U00008', agentId, draft.id, {
      eventType: 'inventory.changed', source: 'test', eventId: 'concurrent',
    }),
    service.triggerEvent('U00008', agentId, draft.id, {
      eventType: 'inventory.changed', source: 'test', eventId: 'concurrent',
    }),
  ])
  assert.deepEqual(concurrentA, concurrentB)
  assert.equal(concurrentA.reasonCode, 'overlap')
  assert.equal((await service.recipientResults('U00001')).some(result => result.runId === first.runId), true)
  assert.equal((await service.recipientResults('U00002')).some(result => result.runId === first.runId), false)
  const [attempt] = await database<{ manifest: RuntimeManifest }[]>`
    select manifest from run_attempts where tenant_id = ${tenantId} and run_id = ${first.runId}
  `
  await database`
    insert into run_events (id, tenant_id, run_id, attempt_id, sequence, event_type,
      display_message, trace_id, occurred_at)
    values (${`event-${first.id}`}, ${tenantId}, ${first.runId}, ${attempt!.manifest.attempt_id}, 1,
      'assistant.completed', '已完成测试巡检', ${`trace-${first.runId}`}, now())
  `
  assert.equal((await service.recipientResults('U00001')).find(item => item.runId === first.runId)?.answer,
    '已完成测试巡检')
  await database`update roles set status = 'disabled' where tenant_id = ${tenantId} and id = 'role-employee'`
  try {
    assert.equal((await service.recipientResults('U00001')).some(item => item.runId === first.runId), false)
  } finally {
    await database`update roles set status = 'active' where tenant_id = ${tenantId} and id = 'role-employee'`
  }
  await database`update execution_principals set status = 'disabled'
    where tenant_id = ${tenantId} and agent_id = ${agentId} and kind = 'agent'`
  try {
    await assert.rejects(assertCurrentExecutionAuthorization(authorization, undefined, attempt!.manifest))
    const skipped = await service.triggerEvent('U00008', agentId, draft.id, {
      eventType: 'inventory.changed', source: 'test', eventId: '2',
    })
    assert.equal(skipped.reasonCode, 'overlap')
  } finally {
    await database`update execution_principals set status = 'active'
      where tenant_id = ${tenantId} and agent_id = ${agentId} and kind = 'agent'`
  }
  const [newWorkspace] = await database<{ id: string }[]>`
    select id from workspaces where tenant_id = ${tenantId} and workspace_type = 'personal' and created_by = 'U00002'
  `
  assert.ok(newWorkspace)
  const paused = await service.setStatus('U00008', agentId, draft.id, 'paused')
  await service.update('U00008', agentId, draft.id, {
    expectedRevision: paused.revision, recipientUserId: 'U00002', workspaceId: newWorkspace.id,
  })
  assert.equal((await service.recipientResults('U00002')).some(item => item.runId === first.runId), false)
  const original = (await service.recipientResults('U00001')).find(item => item.runId === first.runId)
  assert.equal(original?.workspaceId, workspace!.id)
  assert.equal(original?.answer, '已完成测试巡检')
})

test('AE-05 old scheduled slots are recorded as missed and never backfilled', async () => {
  const [workspace] = await database<{ id: string }[]>`
    select id from workspaces where tenant_id = ${tenantId} and workspace_type = 'personal' and created_by = 'U00001'
  `
  // 槽位取离当前时刻 12 小时的整点：CI 恰在 09:00 之后运行时，当天的正常槽位会被受理，断言随时段失败。
  const timeOfDay = `${String((new Date().getUTCHours() + 8 + 12) % 24).padStart(2, '0')}:00`
  const draft = await service.create('U00008', {
    agentId, agentVersionId: versionId, workspaceId: workspace!.id, recipientUserId: 'U00001',
    name: '定时巡检', schedule: { kind: 'daily', timezone: 'Asia/Shanghai', timeOfDay },
    inputTemplate: { prompt: '检查事项' },
  })
  const unchangedSchedule = await service.update('U00008', agentId, draft.id, {
    expectedRevision: draft.revision,
    schedule: { timezone: 'Asia/Shanghai', timeOfDay, kind: 'daily' },
  })
  assert.equal(unchangedSchedule.scheduleRevision, draft.scheduleRevision)
  await service.enable('U00008', agentId, draft.id, {
    expectedRevision: unchangedSchedule.revision,
  })
  const stale = new Date(Date.now() - 48 * 60 * 60 * 1000)
  await database`update agent_routines set next_slot_utc = ${stale} where id = ${draft.id}`
  await service.processDue(new Date())
  const executions = await service.executions('U00008', agentId, draft.id)
  assert.equal(executions.some(item => item.kind === 'missed' && item.reasonCode === 'slot_expired'), true)
  assert.equal(executions.some(item => item.admissionStatus === 'accepted'), false)
})

test('数据防护预检：主动任务的提示词保存时拦截，触发时命中则跳过且不创建运行', async () => {
  let blocked = true
  const checks: string[] = []
  const conversations = new PostgresConversationRepository(database)
  const guarded = new AgentRoutineService(database, authorization, runs, orchestration, conversations, undefined, {
    check: async input => { checks.push(input.entry); return { blocked } },
    blockedError: () => new Error('blocked'),
  })
  const draft = {
    agentId, agentVersionId: versionId, workspaceId: (await database<{ id: string }[]>`
      select id from workspaces where tenant_id = ${tenantId} and workspace_type = 'personal' and created_by = 'U00001' limit 1
    `)[0]!.id, recipientUserId: 'U00001',
    name: '数据防护预检', schedule: { kind: 'manual', timezone: 'Asia/Shanghai' } as const, inputTemplate: { prompt: '含密钥的提示词' },
  }
  await assert.rejects(guarded.create('U00008', draft), /blocked/)
  assert.deepEqual(checks, ['routine-save'])

  blocked = false
  const routine = await guarded.create('U00008', draft)
  await guarded.enable('U00008', agentId, routine.id, { expectedRevision: routine.revision })
  blocked = true
  const execution = await guarded.runNow('U00008', agentId, routine.id, 'trigger-blocked')
  assert.equal(execution.admissionStatus, 'skipped')
  assert.equal(execution.reasonCode, 'data_policy_blocked')
  assert.equal(execution.runId, null)
  assert.equal(checks.at(-1), 'routine-trigger')
})

test('数据防护预检：真实预检写入主动任务的保存与触发审计，不可用时不留执行记录', async () => {
  const conversations = new PostgresConversationRepository(database)
  const real = new DataProtectionInputPreflight({ store: new PostgresDataProtectionStore(database), tenantId, routeTrustLevel: async () => 'external' })
  const clean = '每天检查事项'
  const secret = `检查这个 key：s${'k-'}routineQ7w2e9r4t6y8u1i3o5p0a`
  let unavailable = false
  const guarded = new AgentRoutineService(database, authorization, runs, orchestration, conversations, undefined, {
    check: input => unavailable ? Promise.reject(new Error('policy unavailable')) : real.check(input),
    blockedError: () => real.blockedError(),
  })
  const [workspace] = await database<{ id: string }[]>`
    select id from workspaces where tenant_id = ${tenantId} and workspace_type = 'personal' and created_by = 'U00001' limit 1
  `
  const draft = { agentId, agentVersionId: versionId, workspaceId: workspace!.id, recipientUserId: 'U00001',
    name: '真实预检', schedule: { kind: 'manual', timezone: 'Asia/Shanghai' } as const, inputTemplate: { prompt: secret } }
  const blockCount = async (entry: string) => (await database<{ count: number }[]>`
    select count(*)::integer as count from data_protection_input_blocks where tenant_id = ${tenantId} and entry = ${entry}
  `)[0]!.count
  const saveBlocks = await blockCount('routine-save')
  await assert.rejects(guarded.create('U00008', draft), /密钥/)
  assert.equal(await blockCount('routine-save'), saveBlocks + 1)

  const routine = await guarded.create('U00008', { ...draft, inputTemplate: { prompt: clean } })
  await guarded.enable('U00008', agentId, routine.id, { expectedRevision: routine.revision })

  unavailable = true
  await assert.rejects(guarded.runNow('U00008', agentId, routine.id, 'trigger-unavailable'), /policy unavailable/)
  assert.deepEqual(await guarded.executions('U00008', agentId, routine.id), [])
  unavailable = false

  // 启用后的任务不能经接口改提示词，这里模拟保存时词表还未命中的历史内容。
  await database`update agent_routines set input_template = ${database.json({ prompt: secret })} where id = ${routine.id}`
  const triggerBlocks = await blockCount('routine-trigger')
  const execution = await guarded.runNow('U00008', agentId, routine.id, 'trigger-real-blocked')
  assert.equal(execution.reasonCode, 'data_policy_blocked')
  assert.equal(execution.runId, null)
  assert.equal(await blockCount('routine-trigger'), triggerBlocks + 1)
})

test('无人值守重试：事件触发被服务重启中断后重试一次，重试不再被重试', async () => {
  const [workspace] = await database<{ id: string }[]>`
    select id from workspaces where tenant_id = ${tenantId} and workspace_type = 'personal' and created_by = 'U00001'
  `
  const draft = await service.create('U00008', {
    agentId, agentVersionId: versionId, workspaceId: workspace!.id, recipientUserId: 'U00001',
    name: '重启重试', schedule: { kind: 'event', eventType: 'restart.retry', timezone: 'Asia/Shanghai' },
    inputTemplate: { prompt: '处理事件' },
  })
  await service.enable('U00008', agentId, draft.id, {
    expectedRevision: draft.revision,
  })
  const interrupt = async (runId: string) => {
    const run = await runs.getRun(tenantId, runId)
    await database`update run_attempts set status = 'failed', ended_at = now(), error_code = 'SERVICE_RESTARTED'
      where tenant_id = ${tenantId} and id = ${run!.currentAttemptId}`
    await database`update runs set status = 'failed', updated_at = now() where tenant_id = ${tenantId} and id = ${runId}`
  }
  const original = await service.triggerEvent('U00008', agentId, draft.id, {
    eventType: 'restart.retry', source: 'test', eventId: 'restart-1',
  })
  assert.equal(original.admissionStatus, 'accepted')
  await interrupt(original.runId!)
  // 员工停止过的不重试。
  await database`update runs set cancel_requested_by = 'U00001' where tenant_id = ${tenantId} and id = ${original.runId}`
  await service.retryAfterRestart()
  assert.equal((await service.executions('U00008', agentId, draft.id)).length, 1)
  await database`update runs set cancel_requested_by = null where tenant_id = ${tenantId} and id = ${original.runId}`

  // 之后已成功执行过：定时触发不再重跑旧的一次；事件各自独立，仍要重试。
  const later = await service.triggerEvent('U00008', agentId, draft.id, { eventType: 'restart.retry', source: 'test', eventId: 'restart-2' })
  await database`update runs set status = 'succeeded' where tenant_id = ${tenantId} and id = ${later.runId}`
  await database`update agent_routine_executions set kind = 'scheduled' where tenant_id = ${tenantId} and id = ${original.id}`
  await service.retryAfterRestart()
  assert.equal((await service.executions('U00008', agentId, draft.id)).length, 2)
  await database`update agent_routine_executions set kind = 'event' where tenant_id = ${tenantId} and id = ${original.id}`

  await service.retryAfterRestart()
  const executions = await service.executions('U00008', agentId, draft.id)
  const retry = executions.find(execution => execution.kind === 'retry')
  assert.equal(retry?.retryOfExecutionId, original.id)
  assert.equal(retry?.admissionStatus, 'accepted')
  assert.notEqual(retry?.runId, original.runId)

  await interrupt(retry!.runId!)
  await service.retryAfterRestart()
  assert.equal((await service.executions('U00008', agentId, draft.id)).length, 3)
  await service.setStatus('U00008', agentId, draft.id, 'disabled')
})
