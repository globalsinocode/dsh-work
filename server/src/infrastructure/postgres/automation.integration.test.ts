import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, test } from 'node:test'

import { authorizationDenied } from '../../domain/authorization-errors.ts'
import { nextSlotUtc } from '../../domain/execution-schedule.ts'
import { PostgresAgentService } from '../../modules/agent/postgres-agent-service.ts'
import { PostgresAuthorizationService } from '../../modules/authorization/postgres-authorization-service.ts'
import { AutomationService, automationFailureContext, type AutomationInputPolicy } from '../../modules/automation/automation-service.ts'
import { AutomationTriggerSweep } from '../../modules/automation/automation-trigger-sweep.ts'
import { PostgresAutomationRepository } from '../../modules/automation/postgres-automation-repository.ts'
import { defaultAutomationConfig } from '../../modules/automation/automation-types.ts'
import { ModelGovernanceService } from '../../modules/model/model-governance-service.ts'
import { PostgresModelGovernanceRepository } from '../../modules/model/postgres-model-governance-repository.ts'
import { PostgresRunRepository } from '../../modules/run/postgres-run-repository.ts'
import { RunOrchestrationService } from '../../modules/run/run-orchestration-service.ts'
import type {
  AgentRuntimePort,
  RuntimeExecutionHandle,
  RuntimeExecutionSnapshot,
  RuntimeHealth,
  RuntimeManifest,
} from '../../modules/runtime/runtime-types.ts'
import { PostgresContentService } from '../../modules/workbench/application/postgres-content-service.ts'
import { PostgresConversationRepository } from '../../modules/workbench/application/postgres-conversation-repository.ts'
import { createDatabase, type DatabaseClient } from './database.ts'
import { proxiedDatabaseUrl, type DroppableProxy } from './test-connection-proxy.ts'
import { createThrowawayDatabase, type ThrowawayDatabase } from './test-database.ts'
import { testAttemptManifest } from './test-attempt-manifest.ts'
import { LocalObjectStorage } from '../storage/local-object-storage.ts'
import { fixtureAgentSpec } from '../../testing/agent-spec-fixture.ts'
import { grantRoleVisibility } from '../../testing/visibility-fixture.ts'

const tenantId = 'tenant-dsh-work'

let throwaway: ThrowawayDatabase
let database: DatabaseClient
let automations: PostgresAutomationRepository
let service: AutomationService
let sweep: AutomationTriggerSweep
let conversations: PostgresConversationRepository
let content: PostgresContentService
let runs: PostgresRunRepository
let authorization: PostgresAuthorizationService
let agents: PostgresAgentService
let orchestration: RunOrchestrationService

/** 永不完成的 Runtime：执行只停在 queued，保证「未终结」重叠窗口确定。 */
class HoldingRuntime implements AgentRuntimePort {
  readonly manifests: RuntimeManifest[] = []

  async execute(manifest: RuntimeManifest): Promise<RuntimeExecutionHandle> {
    this.manifests.push(manifest)
    return {
      runId: manifest.run_id,
      attemptId: manifest.attempt_id,
      acceptedAt: new Date().toISOString(),
      done: new Promise(() => undefined),
    }
  }

  subscribe() { return () => undefined }
  async cancel() { return { accepted: false } }
  status(): RuntimeExecutionSnapshot | undefined { return undefined }
  async health(): Promise<RuntimeHealth> {
    return {
      status: 'healthy', runtimeId: 'runtime-automation-test', activeExecutions: 0,
      acceptingRuns: true, dshRepository: '/tmp', transport: 'acp-stdio', message: 'test',
    }
  }
  async close() {}
}

const runtime = new HoldingRuntime()

before(async () => {
  throwaway = await createThrowawayDatabase({ namePrefix: 'dsh_work_automation_test', maxConnections: 6 })
  database = throwaway.client
  automations = new PostgresAutomationRepository(database)
  conversations = new PostgresConversationRepository(database)
  runs = new PostgresRunRepository(database)
  authorization = new PostgresAuthorizationService(database)
  agents = new PostgresAgentService(database)
  content = new PostgresContentService(database, new LocalObjectStorage(`/tmp/dsh-work-automation-test-${randomUUID()}`), authorization)
  orchestration = new RunOrchestrationService(
    runs,
    conversations,
    new ModelGovernanceService(new PostgresModelGovernanceRepository(database)),
    runtime,
    undefined,
    undefined,
    agents,
    undefined,
    authorization,
  )
  service = automationServiceWith(authorization)
  sweep = new AutomationTriggerSweep(database, automations, service, defaultAutomationConfig)
})

function automationServiceWith(subjectAuthorization: PostgresAuthorizationService, inputPolicy?: AutomationInputPolicy) {
  return new AutomationService(
    database,
    automations,
    conversations,
    runs,
    orchestration,
    subjectAuthorization,
    agents,
    content,
    undefined,
    defaultAutomationConfig,
    inputPolicy,
  )
}

after(async () => {
  await sweep.close()
  await throwaway.dispose()
})

let sequence = 0

/** 种子：员工（个人空间由 0013 触发器自动创建）+ 已发布 Agent。 */
async function seedOwner(prefix: string) {
  const userId = `${prefix}-owner-${sequence++}`
  await database`
    insert into users (id, tenant_id, external_subject, display_name, status, identity_provider, business_user)
    values (${userId}, ${tenantId}, ${`local:${userId}`}, '自动任务测试用户', 'active', 'local', true)
  `
  await database`
    insert into user_roles (tenant_id, user_id, role_id)
    values (${tenantId}, ${userId}, 'role-employee') on conflict do nothing
  `
  const [workspace] = await database<{ id: string }[]>`
    select id from workspaces
     where tenant_id = ${tenantId} and workspace_type = 'personal' and created_by = ${userId}
  `
  if (!workspace) throw new Error('个人空间未自动创建')
  const agentId = `${prefix}-agent`
  const versionId = `${prefix}-version`
  await database`
    insert into agents (id, tenant_id, name, description, welcome_message, owner_user_id, created_by, status, active_version_id)
    values (${agentId}, ${tenantId}, '自动任务测试 Agent', '', '', ${userId}, ${userId}, 'published', null)
  `
  await database`
    insert into agent_versions (
      id, tenant_id, agent_id, version, status, created_by, agent_spec
    ) values (
      ${versionId}, ${tenantId}, ${agentId}, '1.0.0', 'published', ${userId}, ${database.json(fixtureAgentSpec({ agentId: agentId, version: '1.0.0', name: '自动任务测试 Agent', description: '', systemPrompt: '你是自动任务集成测试 Agent，请准确完成任务输入。', skills: [] }))}
    )
  `
  await grantRoleVisibility(database, 'agent', agentId, ['role-employee'])
  await database`
    update agents set active_version_id = ${versionId}
     where tenant_id = ${tenantId} and id = ${agentId}
  `
  // New Agents never inherit their human owner's roles; this fixture must
  // explicitly grant the Agent executor the capabilities the test exercises.
  return { userId, workspaceId: workspace.id, agentId, versionId }
}

test('创建为草稿并携带 Agent 展示字段；启用后算出下一槽位', async () => {
  const { userId, workspaceId, agentId } = await seedOwner('lifecycle')
  const created = await service.create(userId, {
    name: '每日摘要',
    agentId,
    workspaceId,
    schedule: { kind: 'daily', timezone: 'UTC', timeOfDay: '09:00' },
    inputTemplate: { prompt: '生成摘要' },
  })
  assert.equal(created.status, 'draft')
  assert.equal(created.agentId, agentId)
  assert.equal(created.agentName, '自动任务测试 Agent')
  assert.equal(created.agentVersion, '1.0.0')

  const enabled = await service.enable(userId, created.id)
  assert.equal(enabled.status, 'enabled')
  assert.ok(enabled.nextSlotUtc)
  // Agent 不再持有岗位角色（RO-S3）：角色上限恒为空。
  assert.deepEqual(enabled.scopeCeiling.roleIds, [])

  const list = await service.listMine(userId)
  assert.equal(list.length, 1)
  assert.equal(list[0]!.name, '每日摘要')
  assert.equal(list[0]!.lastExecution, null)
})

test('团队空间自动任务创建/更新时要求 Agent 已加入该空间', async () => {
  const { userId, agentId, versionId } = await seedOwner('team-agent-member')
  const workspaceId = `ws-team-automation-${randomUUID()}`
  await database`
    insert into workspaces (id, tenant_id, name, description, workspace_type, created_by, status)
    values (${workspaceId}, ${tenantId}, '自动任务团队空间', '', 'team', ${userId}, 'active')
  `
  await database`
    insert into workspace_members (tenant_id, workspace_id, user_id, member_role, added_by)
    values (${tenantId}, ${workspaceId}, ${userId}, 'owner', ${userId})
  `
  await database`
    insert into workspace_capability_grants (tenant_id, workspace_id, capability_type, capability_version_id)
    values (${tenantId}, ${workspaceId}, 'agent', ${versionId})
  `

  await assert.rejects(
    () => service.create(userId, {
      name: '团队任务',
      agentId,
      workspaceId,
      schedule: { kind: 'manual', timezone: 'UTC' },
      inputTemplate: { prompt: '执行' },
    }),
    /Agent 未加入该团队空间/,
  )

  await database`
    insert into workspace_agent_members (id, tenant_id, workspace_id, agent_id, agent_version_id, status, added_by)
    values (${`wam-${randomUUID()}`}, ${tenantId}, ${workspaceId}, ${agentId}, ${versionId}, 'available', ${userId})
  `
  const created = await service.create(userId, {
    name: '团队任务',
    agentId,
    workspaceId,
    schedule: { kind: 'manual', timezone: 'UTC' },
    inputTemplate: { prompt: '执行' },
  })
  assert.equal(created.workspaceId, workspaceId)

  const otherWorkspaceId = `ws-team-automation-other-${randomUUID()}`
  await database`
    insert into workspaces (id, tenant_id, name, description, workspace_type, created_by, status)
    values (${otherWorkspaceId}, ${tenantId}, '未加入 Agent 的团队空间', '', 'team', ${userId}, 'active')
  `
  await database`
    insert into workspace_members (tenant_id, workspace_id, user_id, member_role, added_by)
    values (${tenantId}, ${otherWorkspaceId}, ${userId}, 'owner', ${userId})
  `
  await database`
    insert into workspace_capability_grants (tenant_id, workspace_id, capability_type, capability_version_id)
    values (${tenantId}, ${otherWorkspaceId}, 'agent', ${versionId})
  `
  await assert.rejects(
    () => service.update(userId, created.id, { workspaceId: otherWorkspaceId }),
    /Agent 未加入该团队空间/,
  )
})

test('runNow 原子受理：Session/Run/执行记录齐备；同幂等键重放不产生新 Run', async () => {
  const { userId, workspaceId, agentId } = await seedOwner('runnow')
  const created = await service.create(userId, {
    name: '手动任务',
    agentId,
    workspaceId,
    schedule: { kind: 'manual', timezone: 'UTC' },
    inputTemplate: { prompt: '手动执行' },
  })
  await service.enable(userId, created.id)

  const key = randomUUID()
  const first = await service.runNow(userId, created.id, key)
  assert.equal(first.admissionStatus, 'accepted')
  assert.ok(first.sessionId && first.runId)
  assert.equal(first.kind, 'manual')

  const replay = await service.runNow(userId, created.id, key)
  assert.equal(replay.id, first.id)
  assert.equal(replay.runId, first.runId)

  const executions = await service.listExecutions(userId, created.id)
  assert.equal(executions.length, 1)
  // I-06：受理≠执行完成≠业务达成。dispatch 在后台并发推进，读取时 Run
  // 可以仍在 queued，也可以已经 running；两种状态的核验结果都必须是 pending。
  assert.ok(['queued', 'running'].includes(executions[0]!.runStatus ?? ''))
  assert.equal(executions[0]!.resultOutcome, 'pending')

  // 列表“最近一次”与执行记录同源投影，只带摘要不带冻结配置。
  const [listed] = await service.listMine(userId)
  assert.equal(listed!.lastExecution?.id, first.id)
  assert.equal(listed!.lastExecution?.admissionStatus, 'accepted')
  assert.equal(listed!.lastExecution?.resultOutcome, 'pending')
  assert.equal('executionConfig' in (listed!.lastExecution ?? {}), false)
})

test('重叠触发被跳过并记录 overlap 原因', async () => {
  const { userId, workspaceId, agentId } = await seedOwner('overlap')
  const created = await service.create(userId, {
    name: '重叠任务',
    agentId,
    workspaceId,
    schedule: { kind: 'manual', timezone: 'UTC' },
    inputTemplate: { prompt: '执行' },
  })
  await service.enable(userId, created.id)

  const first = await service.runNow(userId, created.id, randomUUID())
  assert.equal(first.admissionStatus, 'accepted')

  // 第一个 Run 停在 queued（HoldingRuntime 不完成）→ 新幂等键触发被判重叠
  const second = await service.runNow(userId, created.id, randomUUID())
  assert.equal(second.admissionStatus, 'skipped')
  assert.equal(second.reasonCode, 'overlap')
  assert.equal(second.runId, null)

  // I-06：未受理（无关联 Run）的执行没有结果核验状态。
  const listed = await service.listExecutions(userId, created.id)
  assert.equal(listed.find(execution => execution.id === second.id)?.resultOutcome, null)
  // NC-04：所有者本人“立即运行”被当场拒绝时页面已提示，不发站内通知。
  assert.deepEqual(await automationNotifications(userId), [])
})

test('触发扫描受理到期槽位且推进游标；二次扫描不重复', async () => {
  const { userId, workspaceId, agentId } = await seedOwner('sweep')
  // timeOfDay 取「5 分钟前」的 UTC 墙钟：今天的槽位在迟到容差内 → 正常受理。
  const slotTime = new Date(Date.now() - 5 * 60_000)
  const timeOfDay = slotTime.toISOString().slice(11, 16)
  const created = await service.create(userId, {
    name: '定时任务',
    agentId,
    workspaceId,
    schedule: { kind: 'daily', timezone: 'UTC', timeOfDay },
    inputTemplate: { prompt: '定时执行' },
  })
  await service.enable(userId, created.id)

  // enable 算的下一槽是明天；把游标拨回今天的槽位制造「到期」。
  const dueSlot = new Date(slotTime)
  dueSlot.setUTCSeconds(0, 0)
  await database`
    update agent_automations set next_slot_utc = ${dueSlot.toISOString()}
     where tenant_id = ${tenantId} and id = ${created.id}
  `

  await sweep.tick()
  const executions = await service.listExecutions(userId, created.id)
  assert.equal(executions.length, 1)
  assert.equal(executions[0]!.kind, 'scheduled')
  assert.equal(executions[0]!.admissionStatus, 'accepted')
  assert.ok(executions[0]!.runId)

  const refreshed = await service.getMine(userId, created.id)
  assert.ok(refreshed.nextSlotUtc! > new Date().toISOString())

  await sweep.tick()
  assert.equal((await service.listExecutions(userId, created.id)).length, 1)
})

test('账号停用后触发被跳过且记录授权原因', async () => {
  const { userId, workspaceId, agentId } = await seedOwner('revoked')
  const created = await service.create(userId, {
    name: '撤权任务',
    agentId,
    workspaceId,
    schedule: { kind: 'manual', timezone: 'UTC' },
    inputTemplate: { prompt: '执行' },
  })
  await service.enable(userId, created.id)
  await database`update users set status = 'disabled' where tenant_id = ${tenantId} and id = ${userId}`

  const execution = await service.runNow(userId, created.id, randomUUID())
  assert.equal(execution.admissionStatus, 'skipped')
  // 主体解析（账号停用）在授权决策之前失败 → subject_invalid；
  // authorization_denied 留给角色/范围交集阶段的拒绝。
  assert.equal(execution.reasonCode, 'subject_invalid')
  assert.equal(execution.runId, null)
})

test('后台身份只复核账号状态与当前角色：停用后既有自动任务拒绝触发', async () => {
  const owner = await seedOwner('subject-status')
  const task = await service.create(owner.userId, {
    name: '身份状态门禁', agentId: owner.agentId, workspaceId: owner.workspaceId,
    schedule: { kind: 'manual', timezone: 'UTC' }, inputTemplate: { prompt: '检查身份状态' },
  })
  await service.enable(owner.userId, task.id)
  assert.equal((await authorization.resolveAutomationSubject(owner.userId)).id, owner.userId)
  const accepted = await service.runNow(owner.userId, task.id, randomUUID())
  assert.equal(accepted.admissionStatus, 'accepted')
  await database`update users set status = 'disabled' where id = ${owner.userId}`
  await assert.rejects(authorization.resolveAutomationSubject(owner.userId), /已停用/)
})

test('受理已提交但 Attempt 未建的执行在启动恢复时收敛为 interrupted', async () => {
  const { userId, workspaceId, agentId, versionId } = await seedOwner('recovery')
  const created = await service.create(userId, {
    name: '恢复任务',
    agentId,
    workspaceId,
    schedule: { kind: 'manual', timezone: 'UTC' },
    inputTemplate: { prompt: '执行' },
  })
  await service.enable(userId, created.id)

  // 手工构造「受理提交后、dispatch 前进程中断」现场：Session+Run+accepted 执行，
  // Run 停在无 Attempt 的 queued。
  const session = await conversations.createSession({
    userId, title: '恢复现场', workspaceId, agentVersionId: versionId,
  })
  const run = await runs.createRun({
    tenantId, sessionId: session.id, requestedBy: userId, idempotencyKey: randomUUID(),
  })
  await database.begin(async (tx) => {
    await automations.insertExecution(tx, {
      automationId: created.id,
      triggerId: `manual|${created.id}|${randomUUID()}`,
      kind: 'manual',
      plannedSlotUtc: new Date().toISOString(),
      taskRevision: 1,
      scheduleRevision: 1,
      sessionId: session.id,
      runId: run.id,
      admissionStatus: 'accepted',
    })
  })

  const recovered = await service.recoverInterruptedPreparations()
  assert.ok(recovered >= 1)
  const executions = await service.listExecutions(userId, created.id)
  const target = executions.find(item => item.runId === run.id)
  assert.equal(target?.admissionStatus, 'interrupted')
  // 重启恢复没有上游错误码：保留主码语义，detail 固定 unknown。
  assert.equal(target?.reasonCode, 'dispatch_interrupted:unknown')
  const [runRow] = await database<{ status: string }[]>`
    select status from runs where tenant_id = ${tenantId} and id = ${run.id}
  `
  assert.equal(runRow?.status, 'failed')
  // NC-04：受理后未能开始通知所有者一次（收敛 Run 为 failed 不再另发）。
  assert.deepEqual(await automationNotifications(userId), [{ outcome: 'interrupted', sessionId: session.id }])
})

test('派发失败写受控 dispatch_interrupted:<code>，真实执行记录交给扫描层并照常通知', async () => {
  const { userId, workspaceId, agentId } = await seedOwner('dispatch-detail')
  const created = await service.create(userId, {
    name: '派发失败任务',
    agentId,
    workspaceId,
    schedule: { kind: 'manual', timezone: 'UTC' },
    inputTemplate: { prompt: '执行' },
  })
  await service.enable(userId, created.id)

  // 模拟已受理并创建执行记录后 dispatch 失败：上游错误带白名单形态的错误码。
  const dispatchError = Object.assign(new Error('runtime unavailable'), { code: 'dependency_unavailable' })
  const failingOrchestration = new Proxy(orchestration, {
    get(target, prop, receiver) {
      if (prop === 'dispatchAutomation') return async () => { throw dispatchError }
      return Reflect.get(target, prop, receiver)
    },
  })
  const failingService = new AutomationService(
    database, automations, conversations, runs, failingOrchestration,
    authorization, agents, content, undefined, defaultAutomationConfig,
  )
  await assert.rejects(() => failingService.runNow(userId, created.id, randomUUID()), /runtime unavailable/)

  const target = (await service.listExecutions(userId, created.id)).find(item => item.admissionStatus === 'interrupted')
  assert.equal(target?.reasonCode, 'dispatch_interrupted:dependency_unavailable')
  // 服务层交回真实执行记录标识与可证阶段；扫描层日志据此写 execution_id。
  assert.equal(automationFailureContext(dispatchError)?.executionId, target?.id)
  assert.equal(automationFailureContext(dispatchError)?.stage, 'after_execution_record')
  // 通知判定按首个冒号前的主码：带 detail 的派发失败仍要通知。
  assert.deepEqual(await automationNotifications(userId), [{ outcome: 'interrupted', sessionId: target?.sessionId }])
})

test('派发失败不拼接原始异常 message：不可识别错误码固定 unknown', async () => {
  const { userId, workspaceId, agentId } = await seedOwner('dispatch-detail-unknown')
  const created = await service.create(userId, {
    name: '原始文案不落库任务',
    agentId,
    workspaceId,
    schedule: { kind: 'manual', timezone: 'UTC' },
    inputTemplate: { prompt: '执行' },
  })
  await service.enable(userId, created.id)

  const dispatchError = Object.assign(new Error('token=super-secret-value'), { code: 'bad code with token=super-secret-value' })
  const failingOrchestration = new Proxy(orchestration, {
    get(target, prop, receiver) {
      if (prop === 'dispatchAutomation') return async () => { throw dispatchError }
      return Reflect.get(target, prop, receiver)
    },
  })
  const failingService = new AutomationService(
    database, automations, conversations, runs, failingOrchestration,
    authorization, agents, content, undefined, defaultAutomationConfig,
  )
  await assert.rejects(() => failingService.runNow(userId, created.id, randomUUID()), /token=super-secret-value/)

  const target = (await service.listExecutions(userId, created.id)).find(item => item.admissionStatus === 'interrupted')
  assert.equal(target?.reasonCode, 'dispatch_interrupted:unknown')
  assert.ok(!target?.reasonCode?.includes('super-secret'))
})

test('NC-04 定时执行失败、被跳过或错过时通知所有者；本人造成的跳过不通知', async () => {
  const { userId, workspaceId, agentId, versionId } = await seedOwner('notify')
  const created = await service.create(userId, {
    name: '通知任务',
    agentId,
    workspaceId,
    schedule: { kind: 'manual', timezone: 'UTC' },
    inputTemplate: { prompt: '执行' },
  })
  await service.enable(userId, created.id)
  const insert = (input: { kind: 'scheduled' | 'missed'; reasonCode: string }) => database.begin(tx => automations.insertExecution(tx, {
    automationId: created.id,
    triggerId: `${input.kind}|${created.id}|${randomUUID()}`,
    kind: input.kind,
    plannedSlotUtc: input.kind === 'scheduled' ? new Date().toISOString() : null,
    missedFromUtc: input.kind === 'missed' ? new Date(Date.now() - 7_200_000).toISOString() : null,
    missedToUtc: input.kind === 'missed' ? new Date(Date.now() - 3_600_000).toISOString() : null,
    taskRevision: 1,
    scheduleRevision: 1,
    admissionStatus: 'skipped',
    reasonCode: input.reasonCode,
  }))

  await insert({ kind: 'missed', reasonCode: 'slot_expired' })
  await insert({ kind: 'scheduled', reasonCode: 'overlap' })
  // 同一结果已有未读通知时合并为一条（长时间重叠不刷屏）。
  await insert({ kind: 'scheduled', reasonCode: 'overlap' })
  // 所有者自己暂停或改了计划而作废的时间点不通知。
  await insert({ kind: 'scheduled', reasonCode: 'task_paused' })
  await insert({ kind: 'scheduled', reasonCode: 'schedule_changed' })

  // 已受理的执行之后失败：通知带这次执行的对话。
  const session = await conversations.createSession({ userId, title: '失败现场', workspaceId, agentVersionId: versionId })
  const run = await runs.createRun({ tenantId, sessionId: session.id, requestedBy: userId, idempotencyKey: randomUUID() })
  await database.begin(tx => automations.insertExecution(tx, {
    automationId: created.id,
    triggerId: `scheduled|${created.id}|${randomUUID()}`,
    kind: 'scheduled',
    plannedSlotUtc: new Date().toISOString(),
    taskRevision: 1,
    scheduleRevision: 1,
    sessionId: session.id,
    runId: run.id,
    admissionStatus: 'accepted',
  }))
  await runs.transitionRun(tenantId, run.id, 'failed')
  await runs.transitionRun(tenantId, run.id, 'failed')

  assert.deepEqual((await automationNotifications(userId)).map(item => item.outcome).sort(), ['failed', 'missed', 'skipped'])
  assert.equal((await automationNotifications(userId)).find(item => item.outcome === 'failed')?.sessionId, session.id)

  // 所有者读过之后再被跳过，另起一条。
  await database`update user_notifications set read_at = now() where tenant_id = ${tenantId} and recipient_user_id = ${userId}`
  await insert({ kind: 'scheduled', reasonCode: 'overlap' })
  assert.equal((await automationNotifications(userId)).filter(item => item.outcome === 'skipped').length, 2)
})

/** 已启用的每日任务；`trigger` 按当前游标处理下一个时间点。 */
async function seedDaily(prefix: string, target = service) {
  const owner = await seedOwner(prefix)
  const task = await target.create(owner.userId, {
    name: '每日任务', agentId: owner.agentId, workspaceId: owner.workspaceId,
    schedule: { kind: 'daily', timezone: 'UTC', timeOfDay: '00:00' }, inputTemplate: { prompt: '执行' },
  })
  await target.enable(owner.userId, task.id)
  const current = async () => (await automations.getById(task.id))!
  const trigger = async () => {
    const { nextSlotUtc: cursor, schedule } = await current()
    const slot = new Date(cursor!)
    return target.processScheduledSlot(task.id, slot, cursor!, nextSlotUtc(schedule, slot)!.toISOString())
  }
  const setAgent = (status: 'published' | 'disabled') => database`
    update agents set status = ${status} where tenant_id = ${tenantId} and id = ${owner.agentId}
  `
  return { ...owner, id: task.id, current, trigger, setAgent }
}

test('自动暂停：定时触发连续 3 次被拒后暂停，只发一条暂停通知；重新启用后从 0 计数', async () => {
  const task = await seedDaily('auto-pause')
  await task.setAgent('disabled')
  await task.trigger()
  await task.trigger()
  assert.equal((await task.current()).status, 'enabled')
  assert.equal((await task.current()).consecutiveDenials, 2)

  // 手动触发被当场拒绝不计入。
  assert.equal((await service.runNow(task.userId, task.id, randomUUID())).reasonCode, 'authorization_denied')
  assert.equal((await task.current()).consecutiveDenials, 2)

  // 同一时间点并发处理只计一次。
  await Promise.allSettled([task.trigger(), task.trigger()])
  const paused = await task.current()
  assert.equal(paused.status, 'paused')
  assert.equal(paused.pauseReason, 'authorization_denied')
  assert.equal((await service.listExecutions(task.userId, task.id)).filter(item => item.kind === 'scheduled').length, 3)
  // 前两次合并为一条“被跳过”，第 3 次只有“已自动暂停”。
  assert.deepEqual((await automationNotifications(task.userId)).map(item => item.outcome), ['skipped', 'paused'])
  assert.equal(await task.trigger(), null)

  // 未恢复时不能启用，状态与原因保留。
  await assert.rejects(service.enable(task.userId, task.id), /未发布或 Agent 执行身份已停用/)
  assert.equal((await task.current()).pauseReason, 'authorization_denied')
  // 试运行被拒不计入。
  await service.trialRun(task.userId, task.id, randomUUID())
  await task.setAgent('published')
  // 试运行成功也不清除暂停原因，仍由所有者重新启用。
  const trial = await service.trialRun(task.userId, task.id, randomUUID())
  assert.equal(trial.admissionStatus, 'accepted')
  assert.equal((await task.current()).status, 'paused')
  assert.equal((await task.current()).pauseReason, 'authorization_denied')
  await runs.transitionRun(tenantId, trial.runId!, 'failed')
  const enabled = await service.enable(task.userId, task.id)
  assert.equal(enabled.pauseReason, null)
  assert.equal(enabled.consecutiveDenials, 0)
  // 前面提前处理了未来的时间点；真实运行中重新启用后的时间点总是新的，这里把游标移到未处理过的一天。
  await database`update agent_automations set next_slot_utc = next_slot_utc + interval '30 days' where id = ${task.id}`
  assert.equal((await task.trigger())?.admissionStatus, 'accepted')
})

test('自动暂停：成功受理清零；重叠与停机错过不改变次数；手动暂停没有原因', async () => {
  const task = await seedDaily('auto-pause-reset')
  await task.setAgent('disabled')
  await task.trigger()
  await task.trigger()
  const cursor = (await task.current()).nextSlotUtc!
  const next = new Date(Date.parse(cursor) + 86_400_000).toISOString()
  await service.recordMissedRange(task.id, new Date(cursor), new Date(cursor), cursor, next)
  assert.equal((await task.current()).consecutiveDenials, 2)

  await task.setAgent('published')
  assert.equal((await task.trigger())?.admissionStatus, 'accepted')
  assert.equal((await task.current()).consecutiveDenials, 0)

  await database`update agent_automations set consecutive_denials = 2 where id = ${task.id}`
  assert.equal((await task.trigger())?.reasonCode, 'overlap')
  assert.equal((await task.current()).consecutiveDenials, 2)
  assert.equal((await task.current()).status, 'enabled')

  const paused = await service.pause(task.userId, task.id)
  assert.equal(paused.pauseReason, null)
  assert.equal(paused.consecutiveDenials, 0)
})

test('自动暂停：账号停用与输入含密钥同样计入，原因取最后一次；含密钥时不能启用', async () => {
  let blocked = false
  const guarded = automationServiceWith(authorization, {
    check: async () => ({ blocked }), blockedError: () => new Error('输入包含密钥'),
  })
  const task = await seedDaily('auto-pause-policy', guarded)
  await database`update users set status = 'disabled' where tenant_id = ${tenantId} and id = ${task.userId}`
  assert.equal((await task.trigger())?.reasonCode, 'subject_invalid')
  await database`update users set status = 'active' where tenant_id = ${tenantId} and id = ${task.userId}`
  blocked = true
  await task.trigger()
  assert.equal((await task.trigger())?.reasonCode, 'data_policy_blocked')
  assert.equal((await task.current()).status, 'paused')
  assert.equal((await task.current()).pauseReason, 'data_policy_blocked')
  assert.deepEqual((await automationNotifications(task.userId)).map(item => item.outcome), ['skipped', 'paused'])
  await assert.rejects(guarded.enable(task.userId, task.id), /输入包含密钥/)
  blocked = false
  assert.equal((await guarded.enable(task.userId, task.id)).status, 'enabled')
})

test('启用被拒且固定的不是当前版本时，提示编辑保存后改用最新版本', async () => {
  const task = await seedDaily('auto-pause-version')
  await service.pause(task.userId, task.id)
  const nextVersion = `${task.versionId}-2`
  await database`
    insert into agent_versions (id, tenant_id, agent_id, version, status, created_by, agent_spec)
    select ${nextVersion}, tenant_id, agent_id, '2.0.0', 'published', created_by,
           ${database.json(fixtureAgentSpec({ agentId: task.agentId, version: '2.0.0', name: '自动任务测试 Agent', description: '', systemPrompt: '你是自动任务集成测试 Agent，请准确完成任务输入。', skills: [] }))}
      from agent_versions where id = ${task.versionId}
  `
  await database`update agents set active_version_id = ${nextVersion} where id = ${task.agentId}`
  const denying = new Proxy(authorization, {
    get(target, prop, receiver) {
      if (prop === 'authorizeRuntime') return async () => { throw authorizationDenied('Agent 有未批准的能力：测试') }
      return Reflect.get(target, prop, receiver)
    },
  })
  await assert.rejects(automationServiceWith(denying).enable(task.userId, task.id), (error: Error & { suggestion?: string; status?: number }) => {
    assert.match(error.message, /未批准的能力/)
    assert.equal(error.status, 403)
    assert.match(error.suggestion ?? '', /编辑并保存后可改用最新版本/)
    return true
  })
  await service.update(task.userId, task.id, { agentId: task.agentId })
  assert.equal((await service.enable(task.userId, task.id)).agentVersionId, nextVersion)
})

/** 本人的定时任务通知（站内通知 NC-S3），按产生顺序。 */
async function automationNotifications(userId: string) {
  const rows = await database<{ outcome: string; sessionId: string | null }[]>`
    select safe_metadata ->> 'outcome' as outcome, safe_metadata ->> 'sessionId' as "sessionId"
      from user_notifications
     where tenant_id = ${tenantId} and recipient_user_id = ${userId} and kind = 'automation_failed'
     order by created_at, id
  `
  return rows.map(row => ({ outcome: row.outcome, sessionId: row.sessionId }))
}

test('暂停后触发跳过；非 owner 不可见', async () => {
  const { userId, workspaceId, agentId } = await seedOwner('pause')
  const created = await service.create(userId, {
    name: '暂停任务',
    agentId,
    workspaceId,
    schedule: { kind: 'manual', timezone: 'UTC' },
    inputTemplate: { prompt: '执行' },
  })
  await service.enable(userId, created.id)
  await service.pause(userId, created.id)

  await assert.rejects(() => service.runNow(userId, created.id, randomUUID()), /未启用/)

  await assert.rejects(() => service.getMine('U-other', created.id))
  assert.equal((await service.listMine('U-other')).length, 0)
})

test('暂停收敛已受理但未开始的执行：queued Run/Attempt 一并取消', async () => {
  const { userId, workspaceId, agentId, versionId } = await seedOwner('pause-converge')
  const created = await service.create(userId, {
    name: '暂停收敛任务',
    agentId,
    workspaceId,
    schedule: { kind: 'manual', timezone: 'UTC' },
    inputTemplate: { prompt: '执行' },
  })
  await service.enable(userId, created.id)

  // 构造「已受理、Attempt 已建、仍 queued 未领取」的执行现场。
  const session = await conversations.createSession({
    userId, title: '暂停收敛现场', workspaceId, agentVersionId: versionId,
  })
  const run = await runs.createRun({
    tenantId, sessionId: session.id, requestedBy: userId, idempotencyKey: randomUUID(),
  })
  const attempt = await runs.createAttempt({
    attemptId: `attempt-${randomUUID()}`,
    tenantId,
    runId: run.id,
    runtimeId: 'runtime-local-01',
    manifest: testAttemptManifest(run.taskId, run.id, { purpose: 'automation' }),
    manifestSha256: 'test-manifest-sha',
    modelRouteSnapshot: {},
  })
  await database.begin(async (tx) => {
    await automations.insertExecution(tx, {
      automationId: created.id,
      triggerId: `manual|${created.id}|${randomUUID()}`,
      kind: 'manual',
      plannedSlotUtc: new Date().toISOString(),
      taskRevision: 1,
      scheduleRevision: 1,
      sessionId: session.id,
      runId: run.id,
      admissionStatus: 'accepted',
    })
  })

  await service.pause(userId, created.id)

  const [runRow] = await database<{ status: string; currentAttemptId: string | null }[]>`
    select status, current_attempt_id as "currentAttemptId"
      from runs where tenant_id = ${tenantId} and id = ${run.id}
  `
  assert.equal(runRow?.status, 'cancelled')
  const [attemptRow] = await database<{ status: string }[]>`
    select status from run_attempts where tenant_id = ${tenantId} and id = ${attempt.id}
  `
  assert.equal(attemptRow?.status, 'cancelled')
  const target = (await service.listExecutions(userId, created.id))
    .find(item => item.runId === run.id)
  assert.equal(target?.admissionStatus, 'interrupted')
  assert.equal(target?.reasonCode, 'task_paused')
})

test('weekly 规则按语义比较：jsonb 键序差异不误增 schedule_revision', async () => {
  const { userId, workspaceId, agentId } = await seedOwner('sched-order')
  const created = await service.create(userId, {
    name: '周更任务',
    agentId,
    workspaceId,
    schedule: { kind: 'weekly', timezone: 'Asia/Shanghai', timeOfDay: '09:30', weekdays: [1, 3, 5] },
    inputTemplate: { prompt: '执行' },
  })
  const before = await service.getMine(userId, created.id)

  // 键序不同的同义规则（模拟 jsonb 读回重排）：不应判定为调度变更。
  const reordered = JSON.parse(
    '{"weekdays":[1,3,5],"timeOfDay":"09:30","timezone":"Asia/Shanghai","kind":"weekly"}',
  )
  const updated = await service.update(userId, created.id, { schedule: reordered })
  assert.equal(updated.scheduleRevision, before.scheduleRevision)

  // 真实调度变更仍会递增 schedule_revision。
  const changed = await service.update(userId, created.id, {
    schedule: { kind: 'weekly', timezone: 'Asia/Shanghai', timeOfDay: '10:00', weekdays: [1, 3, 5] },
  })
  assert.equal(changed.scheduleRevision, before.scheduleRevision + 1)
})

test('授权基础设施错误不落 skipped：异常抛出、游标不动、恢复后重试成功', async () => {
  const { userId, workspaceId, agentId } = await seedOwner('authz-flaky')
  const created = await service.create(userId, {
    name: '授权抖动任务',
    agentId,
    workspaceId,
    schedule: { kind: 'daily', timezone: 'UTC', timeOfDay: '00:00' },
    inputTemplate: { prompt: '执行' },
  })
  await service.enable(userId, created.id)
  const enabled = await service.getMine(userId, created.id)
  const slot = new Date(enabled.nextSlotUtc!)
  const next = nextSlotUtc(enabled.schedule, slot)?.toISOString() ?? null

  // 注入一次非授权类错误（模拟 DB/网络抖动）：不应落成 authorization_denied。
  let injected: Error | null = new Error('simulated connection reset')
  const flakyAuthorization = new Proxy(authorization, {
    get(target, prop, receiver) {
      if (prop === 'authorizeRuntime') {
        return (...args: Parameters<PostgresAuthorizationService['authorizeRuntime']>) => {
          if (injected) {
            const error = injected
            injected = null
            return Promise.reject(error)
          }
          return target.authorizeRuntime(...args)
        }
      }
      return Reflect.get(target, prop, receiver)
    },
  })
  const flakyService = new AutomationService(
    database, automations, conversations, runs, orchestration,
    flakyAuthorization, agents, content, undefined, defaultAutomationConfig,
  )

  await assert.rejects(
    () => flakyService.processScheduledSlot(created.id, slot, enabled.nextSlotUtc!, next),
    /connection reset/,
  )
  // 游标未推进、也没有落 skipped 记录——槽位保留给下个 tick 重试。
  const after = await service.getMine(userId, created.id)
  assert.equal(after.nextSlotUtc, enabled.nextSlotUtc)
  assert.equal((await service.listExecutions(userId, created.id)).length, 0)

  // 恢复后同一槽位可正常受理。
  const retried = await service.processScheduledSlot(created.id, slot, enabled.nextSlotUtc!, next)
  assert.equal(retried?.admissionStatus, 'accepted')
})

test('cancelQueuedRun 与领取竞态：Attempt 被先锁走时不取消', async () => {
  const { userId, workspaceId, versionId } = await seedOwner('cancel-race')
  const session = await conversations.createSession({
    userId, title: '竞态现场', workspaceId, agentVersionId: versionId,
  })
  const run = await runs.createRun({
    tenantId, sessionId: session.id, requestedBy: userId, idempotencyKey: randomUUID(),
  })
  const attempt = await runs.createAttempt({
    attemptId: `attempt-${randomUUID()}`,
    tenantId,
    runId: run.id,
    runtimeId: 'runtime-local-01',
    manifest: testAttemptManifest(run.taskId, run.id, { purpose: 'automation' }),
    manifestSha256: 'test-manifest-sha',
    modelRouteSnapshot: {},
  })

  // tx 先持 attempt 行锁并推进到 running（模拟 claimAttempt 成功路径）；
  // cancelQueuedRun 必须阻塞并在锁释放后按新状态判定为「不可取消」，
  // 而不是反过来持 run 锁与 claim 成环死锁。
  let cancelPromise: Promise<boolean> | null = null
  await database.begin(async (tx) => {
    await tx`select id from run_attempts where tenant_id = ${tenantId} and id = ${attempt.id} for update`
    cancelPromise = runs.cancelQueuedRun(tenantId, run.id)
    await tx`update run_attempts set status = 'running' where tenant_id = ${tenantId} and id = ${attempt.id}`
    await tx`update runs set status = 'running' where tenant_id = ${tenantId} and id = ${run.id}`
  })
  assert.equal(await cancelPromise!, false)
  const [runRow] = await database<{ status: string }[]>`
    select status from runs where tenant_id = ${tenantId} and id = ${run.id}
  `
  assert.equal(runRow?.status, 'running')
})

test('cancelQueuedRun：预读后后台派发刚建好 Attempt 时不只取消 Run（审核 36 竞态）', async () => {
  const { userId, workspaceId, versionId } = await seedOwner('cancel-dispatch-race')
  const session = await conversations.createSession({
    userId, title: '取消与后台派发', workspaceId, agentVersionId: versionId,
  })
  const run = await runs.createRun({
    tenantId, sessionId: session.id, requestedBy: userId, idempotencyKey: randomUUID(),
  })
  const attempt = await runs.createAttempt({
    attemptId: `attempt-${randomUUID()}`,
    tenantId,
    runId: run.id,
    runtimeId: 'runtime-local-01',
    manifest: testAttemptManifest(run.taskId, run.id),
    manifestSha256: 'test-manifest-sha',
    modelRouteSnapshot: {},
  })
  // 回到“无 Attempt 的 queued”：后台知识检索还没结束时的样子。
  await database`update runs set current_attempt_id = null where tenant_id = ${tenantId} and id = ${run.id}`

  // tx 模拟后台派发：持 runs 行锁，取消方预读到“没有 Attempt”后阻塞在 update 上；
  // 派发提交后指针已变，取消必须判定失败，交给调用方按最新状态收尾。
  let cancelPromise: Promise<boolean> | null = null
  await database.begin(async (tx) => {
    await tx`select id from runs where tenant_id = ${tenantId} and id = ${run.id} for update`
    cancelPromise = runs.cancelQueuedRun(tenantId, run.id)
    await new Promise(resolve => setTimeout(resolve, 200))
    await tx`update runs set current_attempt_id = ${attempt.id} where tenant_id = ${tenantId} and id = ${run.id}`
  })
  assert.equal(await cancelPromise!, false)
  const [runRow] = await database<{ status: string }[]>`
    select status from runs where tenant_id = ${tenantId} and id = ${run.id}
  `
  assert.equal(runRow?.status, 'queued')
})

test('claimAttempt：Run 已取消时不领取，并把排队的 Attempt 收为 cancelled', async () => {
  const { userId, workspaceId, versionId } = await seedOwner('claim-cancelled-run')
  const session = await conversations.createSession({
    userId, title: '已取消的 Run', workspaceId, agentVersionId: versionId,
  })
  const run = await runs.createRun({
    tenantId, sessionId: session.id, requestedBy: userId, idempotencyKey: randomUUID(),
  })
  const attempt = await runs.createAttempt({
    attemptId: `attempt-${randomUUID()}`,
    tenantId,
    runId: run.id,
    runtimeId: 'runtime-local-01',
    manifest: testAttemptManifest(run.taskId, run.id),
    manifestSha256: 'test-manifest-sha',
    modelRouteSnapshot: {},
  })
  await database`update runs set status = 'cancelled' where tenant_id = ${tenantId} and id = ${run.id}`

  assert.equal(await runs.claimAttempt(tenantId, attempt.id, 'runtime-local-01'), false)
  assert.equal((await runs.getAttempt(tenantId, attempt.id))?.status, 'cancelled')
})

test('sweep close 完整释放 advisory lock（无重入计数残留）', async () => {
  const probe = new AutomationTriggerSweep(database, automations, service, defaultAutomationConfig)
  assert.equal(await probe.start(), true)
  await probe.close()
  // 从另一会话尝试拿锁：若探活曾用 pg_try_advisory_lock 累积重入计数而
  // close 只解一次，这里会返回 false（锁仍挂在被归还的会话上）。
  // 拿锁与解锁必须在同一会话：池化查询会轮换连接，解锁落到别的会话时
  // 静默无效，锁就泄漏给池里的空闲会话，后续测试的 start() 拿不到所有权。
  const connection = await database.reserve()
  try {
    const [row] = await connection<{ ok: boolean }[]>`
      select pg_try_advisory_lock(hashtext('dsh-work-automation-trigger-sweep')) as ok
    `
    assert.equal(row?.ok, true)
  } finally {
    await connection`select pg_advisory_unlock_all()`
    await connection.release()
  }
})

const sweepLockKey = 'dsh-work-automation-trigger-sweep'

async function sweepLockHolderPid() {
  const [row] = await database<{ pid: number | null }[]>`
    select (select l.pid from pg_locks l
             where l.locktype = 'advisory' and l.granted and l.objid = hashtext(${sweepLockKey})::oid
               and l.database = (select oid from pg_database where datname = current_database())
             limit 1) as pid`
  return row?.pid ?? null
}

/** 记录扫描轮次：tick 走到扫描阶段时 processDueSchedules 才会被调用。 */
function countingScheduleSource() {
  const source = { passes: 0, async processDueSchedules() { source.passes++ } }
  return source
}

test('调度锁连接断开后重新竞争锁，不永久停止扫描', async () => {
  const lockKey = sweepLockKey
  const holderPid = sweepLockHolderPid
  const schedules = countingScheduleSource()
  const probe = new AutomationTriggerSweep(database, automations, service, defaultAutomationConfig, undefined, schedules)
  assert.equal(await probe.start(), true)
  try {
    const first = await holderPid()
    assert.ok(first, 'start() holds the owner lock')

    // 锁连接被断开（数据库重启、网络抖动）且锁已被另一会话取得：本轮不扫描、不抢锁。
    const other = await database.reserve()
    await database`select pg_terminate_backend(${first})`
    await waitFor(async () => (await holderPid()) === null)
    const [taken] = await other<{ ok: boolean }[]>`select pg_try_advisory_lock(hashtext(${lockKey})) as ok`
    assert.equal(taken?.ok, true)
    const passesBeforeLoss = schedules.passes
    await probe.tick()
    const [otherPid] = await other<{ pid: number }[]>`select pg_backend_pid() as pid`
    assert.equal(await holderPid(), otherPid?.pid)
    assert.equal(schedules.passes, passesBeforeLoss, 'no pass while another session holds the lock')

    // 对方释放后，下一轮重新取得所有权并继续扫描。
    await other`select pg_advisory_unlock_all()`
    await other.release()
    await probe.tick()
    const regained = await holderPid()
    assert.ok(regained && regained !== first && regained !== otherPid?.pid, 'the sweep regains the owner lock on a new session')
    assert.equal(schedules.passes, passesBeforeLoss + 1)

    // 新会话被识别为仍持锁：下一轮直接扫描，不换会话。
    await probe.tick()
    assert.equal(await holderPid(), regained)
    assert.equal(schedules.passes, passesBeforeLoss + 2)
  } finally {
    await probe.close()
  }
  assert.equal(await holderPid(), null, 'close() releases the regained lock')
})

test('调度锁检查查询出错时保留锁连接，下一轮恢复扫描', async () => {
  let failPoolQueries = 0
  // 只让连接池上的直接查询失败（连接打满、超时）；reserve() 与保留连接照常工作。
  const flakyDatabase = new Proxy(database, {
    apply(target, thisArg, args) {
      if (failPoolQueries > 0) {
        failPoolQueries--
        return Promise.reject(new Error('simulated pool failure'))
      }
      return Reflect.apply(target, thisArg, args)
    },
  })
  const schedules = countingScheduleSource()
  const probe = new AutomationTriggerSweep(flakyDatabase, automations, service, defaultAutomationConfig, undefined, schedules)
  assert.equal(await probe.start(), true)
  try {
    const holder = await sweepLockHolderPid()
    assert.ok(holder)
    const passes = schedules.passes

    failPoolQueries = 1
    await probe.tick()
    assert.equal(schedules.passes, passes, 'the pass is skipped while the lock cannot be confirmed')
    assert.equal(await sweepLockHolderPid(), holder, 'the lock connection is kept')

    await probe.tick()
    assert.equal(schedules.passes, passes + 1, 'scanning resumes on the next pass')
    assert.equal(await sweepLockHolderPid(), holder)
  } finally {
    await probe.close()
  }
  assert.equal(await sweepLockHolderPid(), null, 'close() releases the lock')
})

/**
 * 停机场景：扫描使用经过代理的独立连接池，锁连接由它持有。用例失败时 `end()` 可能永远不返回，
 * 因此收尾直接结束持锁会话，避免锁留给后面的用例。
 */
async function withStoppingSweep(run: (context: {
  probe: AutomationTriggerSweep
  pool: DatabaseClient
  proxy: DroppableProxy
  failPoolQueries: () => void
}) => Promise<void>) {
  const { proxy, url } = await proxiedDatabaseUrl(throwaway.url)
  const pool = createDatabase({ url, maxConnections: 2 })
  let failing = false
  // 只让连接池上的直接查询失败；reserve() 与保留连接照常工作。
  const flakyPool = new Proxy(pool, {
    apply(target, thisArg, args) {
      return failing ? Promise.reject(new Error('simulated pool failure')) : Reflect.apply(target, thisArg, args)
    },
  })
  const probe = new AutomationTriggerSweep(flakyPool, automations, service, defaultAutomationConfig)
  try {
    assert.equal(await probe.start(), true)
    await run({ probe, pool, proxy, failPoolQueries: () => { failing = true } })
  } finally {
    await proxy.close()
    const holder = await sweepLockHolderPid()
    if (holder) await database`select pg_terminate_backend(${holder})`
    await waitFor(async () => (await sweepLockHolderPid()) === null)
  }
}

async function within(label: string, promise: Promise<unknown>, milliseconds: number) {
  let timer: NodeJS.Timeout | undefined
  try {
    await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label}：${milliseconds} ms 内没有结束`)), milliseconds)
    })])
  } finally {
    clearTimeout(timer)
  }
}

async function assertAnotherSweepTakesOver() {
  const successor = new AutomationTriggerSweep(database, automations, service, defaultAutomationConfig)
  try {
    assert.equal(await successor.start(), true, 'another sweep takes the owner lock')
  } finally {
    await successor.close()
  }
}

test('停机时连接池查询全部失败、锁连接仍活着：close() 释放锁，连接池能正常结束', async () => {
  await withStoppingSweep(async ({ probe, pool, failPoolQueries }) => {
    failPoolQueries()
    await within('close()', probe.close(), 5_000)
    // 必须在 end() 之前确认：连接池结束会断开会话，锁总会随之释放。
    await assertAnotherSweepTakesOver()
    await within('关闭连接池', pool.end(), 3_000)
  })
})

test('停机时连接池被占满：close() 不排队等连接，锁立即释放', async () => {
  await withStoppingSweep(async ({ probe, pool }) => {
    const occupied = await pool.reserve()
    await occupied`select 1`
    await within('close()', probe.close(), 2_000)
    await assertAnotherSweepTakesOver()
    await occupied.release()
    await within('关闭连接池', pool.end(), 3_000)
  })
})

test('停机时锁连接已断开：close() 不报错，连接池能正常结束', async () => {
  await withStoppingSweep(async ({ probe, pool, proxy }) => {
    proxy.dropAll('fin')
    await waitFor(async () => (await sweepLockHolderPid()) === null)
    await within('close()', probe.close(), 5_000)
    await assertAnotherSweepTakesOver()
    await within('关闭连接池', pool.end(), 3_000)
  })
})

test('停机时数据库对解锁没有回应：close() 按时返回，连接池限时结束后锁被释放', async () => {
  await withStoppingSweep(async ({ probe, pool, proxy }) => {
    proxy.stallWhenSent('pg_advisory_unlock_all')
    await within('close()', probe.close(), 5_000)
    assert.ok(proxy.stalled, 'the unlock statement was sent and never answered')
    // 与 main.ts 停机相同：限时结束连接池，断开仍在等回应的锁连接。
    await within('关闭连接池', pool.end({ timeout: 1 }), 3_000)
    await waitFor(async () => (await sweepLockHolderPid()) === null)
    await assertAnotherSweepTakesOver()
  })
})

test('停机与扫描同时进行：锁已由 close() 释放时，进行中的扫描不再重新取锁', async t => {
  await withStoppingSweep(async ({ probe, pool }) => {
    const occupied = await pool.reserve()
    const reserve = t.mock.method(pool, 'reserve')
    // 确认锁的查询在排队，close() 先释放锁；随后该查询得到“锁已不在”。
    const pass = probe.tick()
    await within('close()', probe.close(), 2_000)
    await occupied.release()
    await within('进行中的扫描', pass, 5_000)
    assert.equal(reserve.mock.callCount(), 0, 'the in-flight pass does not compete for the lock again')
    assert.equal(await sweepLockHolderPid(), null)
    await within('关闭连接池', pool.end(), 3_000)
  })
})

async function waitFor(condition: () => Promise<boolean>, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (!await condition()) {
    if (Date.now() > deadline) throw new Error('condition not met in time')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

test('NC-04 服务重启后丢失的定时任务执行记为失败并通知所有者', async () => {
  const { userId, workspaceId, agentId, versionId } = await seedOwner('restart')
  const created = await service.create(userId, {
    name: '重启任务',
    agentId,
    workspaceId,
    schedule: { kind: 'manual', timezone: 'UTC' },
    inputTemplate: { prompt: '执行' },
  })
  await service.enable(userId, created.id)
  // 用单独的、不接受调度的 Runtime：重启恢复按 Runtime 收敛执行，不能波及其他用例仍在运行的执行。
  const runtimeId = `runtime-restart-${randomUUID().slice(0, 8)}`
  await database`
    insert into runtimes (id, tenant_id, node_name, runtime_version, health_status, scheduling_status, capacity)
    values (${runtimeId}, ${tenantId}, 'restart-test', 'test', 'offline', 'disabled', 1)`
  const session = await conversations.createSession({ userId, title: '重启现场', workspaceId, agentVersionId: versionId })
  const run = await runs.createRun({ tenantId, sessionId: session.id, requestedBy: userId, idempotencyKey: randomUUID() })
  const attempt = await runs.createAttempt({
    attemptId: `attempt-${randomUUID()}`,
    tenantId,
    runId: run.id,
    runtimeId,
    manifest: testAttemptManifest(run.taskId, run.id, { purpose: 'automation' }),
    manifestSha256: 'test-manifest-sha',
    modelRouteSnapshot: {},
  })
  await database.begin(async (tx) => {
    await automations.insertExecution(tx, {
      automationId: created.id,
      triggerId: `scheduled|${created.id}|${randomUUID()}`,
      kind: 'scheduled',
      plannedSlotUtc: new Date().toISOString(),
      taskRevision: 1,
      scheduleRevision: 1,
      sessionId: session.id,
      runId: run.id,
      admissionStatus: 'accepted',
    })
    await tx`update run_attempts set status = 'running' where tenant_id = ${tenantId} and id = ${attempt.id}`
    await tx`update runs set status = 'running' where tenant_id = ${tenantId} and id = ${run.id}`
  })

  // 很久以前只写了一半的失败：只补状态，不再发通知。
  await database`update run_attempts set status = 'failed', ended_at = now() - interval '40 days' where tenant_id = ${tenantId} and id = ${attempt.id}`
  assert.ok((await runs.recoverAfterRestart(tenantId, runtimeId)).settled.some(item => item.runId === run.id))
  assert.deepEqual(await automationNotifications(userId), [])
  await database`update run_attempts set status = 'running', ended_at = null where tenant_id = ${tenantId} and id = ${attempt.id}`
  await database`update runs set status = 'running' where tenant_id = ${tenantId} and id = ${run.id}`

  const recovered = await runs.recoverAfterRestart(tenantId, runtimeId)
  assert.ok(recovered.failed.some(item => item.runId === run.id))
  assert.deepEqual(await automationNotifications(userId), [{ outcome: 'failed', sessionId: session.id }])
})

test('无人值守重试：员工停止过、不能确定没有外部操作、或之后已成功执行的不重试', async () => {
  const { userId, workspaceId, agentId } = await seedOwner('restart-blocked')
  const slotTime = new Date(Date.now() - 5 * 60_000)
  const created = await service.create(userId, {
    name: '不该重试的任务', agentId, workspaceId,
    schedule: { kind: 'daily', timezone: 'UTC', timeOfDay: slotTime.toISOString().slice(11, 16) },
    inputTemplate: { prompt: '定时执行' },
  })
  await service.enable(userId, created.id)
  slotTime.setUTCSeconds(0, 0)
  await database`update agent_automations set next_slot_utc = ${slotTime.toISOString()} where tenant_id = ${tenantId} and id = ${created.id}`
  await sweep.tick()
  const [scheduled] = await service.listExecutions(userId, created.id)
  const runId = scheduled!.runId!
  const [current] = await database<{ attemptId: string }[]>`
    select current_attempt_id as "attemptId" from runs where tenant_id = ${tenantId} and id = ${runId}`
  const attemptId = current!.attemptId
  await database`update run_attempts set status = 'failed', started_at = now(), ended_at = now(), error_code = 'SERVICE_SHUTDOWN'
    where tenant_id = ${tenantId} and id = ${attemptId}`
  await database`update runs set status = 'failed' where tenant_id = ${tenantId} and id = ${runId}`
  const eligible = async () => (await automations.listRestartRetryCandidates(2 * 60 * 60_000)).some(item => item.id === scheduled!.id)
  assert.equal(await eligible(), true)

  await database`update runs set cancel_requested_by = ${userId} where tenant_id = ${tenantId} and id = ${runId}`
  assert.equal(await eligible(), false, '员工停止过')
  await database`update runs set cancel_requested_by = null where tenant_id = ${tenantId} and id = ${runId}`

  // MCP 调用审计没有写完整：不知道有没有写过外部系统。
  await database`alter table run_attempts disable trigger user`
  try {
    await database`update run_attempts set manifest = jsonb_set(manifest, '{mcp_connections}', '[{"connector_id":"c"}]') where tenant_id = ${tenantId} and id = ${attemptId}`
    assert.equal(await eligible(), false, 'MCP 审计未写完')
    await database`update run_attempts set mcp_audit_finalized_at = now() where tenant_id = ${tenantId} and id = ${attemptId}`
    assert.equal(await eligible(), true, 'MCP 审计完整且没有调用')
  } finally {
    await database`alter table run_attempts enable trigger user`
  }

  // 执行过能访问外部系统的命令（例如 curl 上传）。
  await database`
    insert into attempt_egress_sessions (tenant_id, attempt_id, run_id, allowlist, upload_limit_bytes)
    values (${tenantId}, ${attemptId}, ${runId}, '[]', 1)`
  assert.equal(await eligible(), false, '命令可以访问外部系统')
  await database`delete from attempt_egress_sessions where tenant_id = ${tenantId} and attempt_id = ${attemptId}`

  const later = await service.runNow(userId, created.id, randomUUID())
  assert.ok(later.runId)
  await database`update runs set status = 'succeeded' where tenant_id = ${tenantId} and id = ${later.runId}`
  assert.equal(await eligible(), false, '之后已成功执行')
  await database`update runs set status = 'failed' where tenant_id = ${tenantId} and id in (${runId}, ${later.runId})`
  assert.equal(await eligible(), true)
  await database`update runs set created_at = now() - interval '3 hours' where tenant_id = ${tenantId} and id = ${runId}`
})

test('无人值守重试：重启中断的定时执行自动重试一次；有外部操作、手动运行与重试本身不再重试', async () => {
  const { userId, workspaceId, agentId } = await seedOwner('restart-retry')
  const slotTime = new Date(Date.now() - 5 * 60_000)
  const created = await service.create(userId, {
    name: '重启重试任务',
    agentId,
    workspaceId,
    schedule: { kind: 'daily', timezone: 'UTC', timeOfDay: slotTime.toISOString().slice(11, 16) },
    inputTemplate: { prompt: '定时执行' },
  })
  await service.enable(userId, created.id)
  const dueSlot = new Date(slotTime)
  dueSlot.setUTCSeconds(0, 0)
  await database`update agent_automations set next_slot_utc = ${dueSlot.toISOString()} where tenant_id = ${tenantId} and id = ${created.id}`
  await sweep.tick()
  const [scheduled] = await service.listExecutions(userId, created.id)
  assert.equal(scheduled?.kind, 'scheduled')
  assert.ok(scheduled?.runId)

  /** 模拟重启恢复的结果：当前 Attempt 记为 SERVICE_RESTARTED，Run 失败。 */
  const interrupt = async (runId: string, errorCode = 'SERVICE_RESTARTED') => {
    const [run] = await database<{ attemptId: string }[]>`
      select current_attempt_id as "attemptId" from runs where tenant_id = ${tenantId} and id = ${runId}`
    await database`update run_attempts set status = 'failed', ended_at = now(), error_code = ${errorCode}
      where tenant_id = ${tenantId} and id = ${run!.attemptId}`
    await database`update runs set status = 'failed', updated_at = now() where tenant_id = ${tenantId} and id = ${runId}`
    return run!.attemptId
  }
  // 执行自身的失败不重试；正常停机（发版）打断的与异常重启一样重试。
  await interrupt(scheduled.runId, 'RUNTIME_EXECUTION_FAILED')
  await service.retryAfterRestart()
  assert.equal((await service.listExecutions(userId, created.id)).length, 1)
  await interrupt(scheduled.runId, 'SERVICE_SHUTDOWN')

  await service.retryAfterRestart()
  const afterRetry = await service.listExecutions(userId, created.id)
  const retry = afterRetry.find(execution => execution.kind === 'retry')
  assert.equal(retry?.retryOfExecutionId, scheduled.id)
  assert.equal(retry?.admissionStatus, 'accepted')
  assert.ok(retry?.runId && retry.runId !== scheduled.runId)
  assert.equal(retry?.plannedSlotUtc, scheduled.plannedSlotUtc)

  // 本用例的执行数：其他用例留下的中断执行也会被重试，只看本任务。
  const count = async () => (await service.listExecutions(userId, created.id)).length
  // 同一执行不再重试；重试本身即使也被重启中断也不再重试。
  await service.retryAfterRestart()
  await interrupt(retry!.runId!)
  await service.retryAfterRestart()
  assert.equal(await count(), 2)

  // 手动“立即运行”被中断：员工可在页面“再次运行”，不自动重试。
  const manual = await service.runNow(userId, created.id, randomUUID())
  await interrupt(manual.runId!)
  await service.retryAfterRestart()
  assert.equal(await count(), 3)

  // 原运行登记过外部操作：不重试，避免重复写入。
  await database`update agent_automations set next_slot_utc = ${dueSlot.toISOString()}, schedule_revision = schedule_revision + 1
    where tenant_id = ${tenantId} and id = ${created.id}`
  await sweep.tick()
  const withEffect = (await service.listExecutions(userId, created.id)).find(execution => execution.kind === 'scheduled' && execution.id !== scheduled.id)
  assert.ok(withEffect?.runId)
  const attemptId = await interrupt(withEffect.runId)
  const [task] = await database<{ taskId: string }[]>`select task_id as "taskId" from runs where tenant_id = ${tenantId} and id = ${withEffect.runId}`
  await database`
    insert into task_operations (id, tenant_id, task_id, run_id, attempt_id, operation_key, action_type, action_ref, parameter_digest, status)
    values (${`op-${randomUUID()}`}, ${tenantId}, ${task!.taskId}, ${withEffect.runId}, ${attemptId}, 'op-1', 'write', 'test', ${'a'.repeat(64)}, 'completed')`
  await service.retryAfterRestart()
  assert.equal(await count(), 4)
})
