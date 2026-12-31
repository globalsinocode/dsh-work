import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, test } from 'node:test'

import type { DatabaseClient } from './database.ts'
import { createThrowawayDatabase, type ThrowawayDatabase } from './test-database.ts'
import { PromptEnhancementService } from '../../modules/prompt-enhancement/postgres-prompt-enhancement-service.ts'

const tenantId = 'tenant-dsh-work'
const suffix = randomUUID().slice(0, 8)
const userId = `U-prompt-service-${suffix}`
const workspaceId = `ws-personal-${userId}`
let throwaway: ThrowawayDatabase
let database: DatabaseClient
let service: PromptEnhancementService

before(async () => {
  throwaway = await createThrowawayDatabase({ namePrefix: 'dsh_work_prompt_service', maxConnections: 3 })
  database = throwaway.client
  await database`insert into tenants (id, name, status) values (${tenantId}, '测试租户', 'active') on conflict (id) do nothing`
  await database`insert into users (id, tenant_id, external_subject, display_name, status) values (${userId}, ${tenantId}, ${userId}, '测试员工', 'active')`
  service = new PromptEnhancementService(database, 'test-prompt-enhancement-digest-key')
})

after(async () => {
  await throwaway?.dispose()
})

test('提示词增强：幂等、在途槽位、取消与成功终态', async () => {
  const first = await service.create({ userId, workspaceId, requestId: 'req-1', draft: '帮我写一个周报' })
  assert.equal(first.status, 'pending')
  assert.equal((await service.create({ userId, workspaceId, requestId: 'req-1', draft: '帮我写一个周报' })).id, first.id)
  await assert.rejects(service.create({ userId, workspaceId, requestId: 'req-1', draft: '不同的草稿' }), /不一致/)
  await assert.rejects(service.create({ userId, workspaceId, requestId: 'req-2', draft: '另一个草稿' }), /正在处理/)

  const cancelled = await service.cancel({ userId, workspaceId, id: first.id })
  assert.equal(cancelled.status, 'cancelled')
  assert.equal((await service.cancel({ userId, workspaceId, id: first.id })).status, 'cancelled')

  const second = await service.create({ userId, workspaceId, requestId: 'req-2', draft: '另一个草稿' })
  await database`update prompt_enhancements set status = 'running', started_at = now() where id = ${second.id}`
  await service.complete({ id: second.id, text: '请帮我写一份结构清晰的周报，包含进展、风险和下周计划。' })
  const succeeded = await service.get({ userId, workspaceId, id: second.id })
  assert.equal(succeeded.status, 'succeeded')
  assert.match(succeeded.enhancedText ?? '', /周报/)
  assert.equal((await service.cancel({ userId, workspaceId, id: second.id })).status, 'succeeded')
})

test('提示词增强：跨用户不可读，失败终态释放槽位后可再次创建', async () => {
  const created = await service.create({ userId, workspaceId, requestId: 'req-3', draft: '再试一次' })
  await service.fail({ id: created.id, code: 'PROMPT_ENHANCEMENT_FAILED' })
  const failed = await service.get({ userId, workspaceId, id: created.id })
  assert.equal(failed.status, 'failed')
  assert.equal(failed.failureCode, 'PROMPT_ENHANCEMENT_FAILED')
  assert.equal(failed.enhancedText, null)
  await assert.rejects(service.get({ userId: 'U-other', workspaceId, id: created.id }), /不存在/)
  const fourth = await service.create({ userId, workspaceId, requestId: 'req-4', draft: '槽位已释放' })
  assert.equal(fourth.status, 'pending')
  await service.cancel({ userId, workspaceId, id: fourth.id })
})

test('提示词增强：旧槽租约过期时先把满 90 秒的旧 pending 稳定失败，才允许新请求占槽', async () => {
  const stale = await service.create({ userId, workspaceId, requestId: 'req-stale-pending', draft: '排队超时' })
  await database`update prompt_enhancements set created_at = now() - interval '91 seconds' where id = ${stale.id}`
  await database`update prompt_enhancement_slots set lease_expires_at = now() - interval '1 second' where enhancement_id = ${stale.id}`

  const fresh = await service.create({ userId, workspaceId, requestId: 'req-after-stale-pending', draft: '新的增强' })

  const expired = await service.get({ userId, workspaceId, id: stale.id })
  assert.equal(expired.status, 'failed')
  assert.equal(expired.failureCode, 'PROMPT_ENHANCEMENT_QUEUE_TIMEOUT')
  assert.equal(fresh.status, 'pending')
  const [slot] = await database<{ enhancementId: string }[]>`
    select enhancement_id as "enhancementId" from prompt_enhancement_slots
     where tenant_id = ${tenantId} and user_id = ${userId}
  `
  assert.equal(slot?.enhancementId, fresh.id)
  await service.cancel({ userId, workspaceId, id: fresh.id })
})

test('提示词增强：旧槽租约过期但旧 running 未收敛时拒绝新逻辑在途', async () => {
  const running = await service.create({ userId, workspaceId, requestId: 'req-running-lease', draft: '正在执行' })
  const runId = `run-prompt-${suffix}`
  await database`
    insert into tasks (id, tenant_id, requested_by, source_type, correlation_key, workspace_id, budget_scope_task_id, status)
    values (${`task-${runId}`}, ${tenantId}, ${userId}, 'system', ${`prompt:${runId}`}, ${workspaceId}, ${`task-${runId}`}, 'running')
  `
  await database`
    insert into runs (id, tenant_id, task_id, session_id, requested_by, idempotency_key, status)
    values (${runId}, ${tenantId}, ${`task-${runId}`}, null, ${userId}, ${`prompt:${runId}`}, 'running')
  `
  await service.markRunning({ id: running.id, runId })
  await database`update prompt_enhancement_slots set lease_expires_at = now() - interval '1 second' where enhancement_id = ${running.id}`

  await assert.rejects(
    service.create({ userId, workspaceId, requestId: 'req-running-collision', draft: '不能并发' }),
    /正在处理/,
  )
  assert.equal((await service.get({ userId, workspaceId, id: running.id })).status, 'running')
  await service.onRunTerminal({ runId, status: 'failed' })
})

test('提示词增强：pending 未到排队时限时即使租约过期也不能被新请求顶替', async () => {
  const pending = await service.create({ userId, workspaceId, requestId: 'req-young-expired-lease', draft: '仍在排队' })
  await database`update prompt_enhancement_slots set lease_expires_at = now() - interval '1 second' where enhancement_id = ${pending.id}`

  await assert.rejects(
    service.create({ userId, workspaceId, requestId: 'req-young-collision', draft: '不能顶替' }),
    /正在处理/,
  )
  assert.equal((await service.get({ userId, workspaceId, id: pending.id })).status, 'pending')
  await service.cancel({ userId, workspaceId, id: pending.id })
})

test('提示词增强：启动和周期收敛 pending/running 超时及重启后的 Run 终态并释放槽位', async () => {
  const pending = await service.create({ userId, workspaceId, requestId: 'req-sweep-pending', draft: '遗留排队' })
  await database`update prompt_enhancements set created_at = now() - interval '91 seconds' where id = ${pending.id}`
  await database`update prompt_enhancement_slots set lease_expires_at = now() - interval '1 second' where enhancement_id = ${pending.id}`
  const pendingResult = await service.reconcileActive()
  assert.equal(pendingResult.queueTimedOut, 1)
  assert.equal((await service.get({ userId, workspaceId, id: pending.id })).failureCode, 'PROMPT_ENHANCEMENT_QUEUE_TIMEOUT')

  const running = await service.create({ userId, workspaceId, requestId: 'req-sweep-running', draft: '遗留执行' })
  const runId = `run-prompt-restart-${suffix}`
  await database`
    insert into tasks (id, tenant_id, requested_by, source_type, correlation_key, workspace_id, budget_scope_task_id, status)
    values (${`task-${runId}`}, ${tenantId}, ${userId}, 'system', ${`prompt:${runId}`}, ${workspaceId}, ${`task-${runId}`}, 'failed')
  `
  await database`
    insert into runs (id, tenant_id, task_id, session_id, requested_by, idempotency_key, status)
    values (${runId}, ${tenantId}, ${`task-${runId}`}, null, ${userId}, ${`prompt:${runId}`}, 'failed')
  `
  await database`update runs set updated_at = now() - interval '31 seconds' where id = ${runId}`
  await service.markRunning({ id: running.id, runId })
  const runningResult = await service.reconcileActive()
  assert.equal(runningResult.runTerminated, 1)
  const recovered = await service.get({ userId, workspaceId, id: running.id })
  assert.equal(recovered.status, 'failed')
  assert.equal(recovered.failureCode, 'PROMPT_ENHANCEMENT_RUN_TERMINATED')
  await service.onRunTerminal({ runId, status: 'succeeded', output: '迟到的成功结果' })
  const stable = await service.get({ userId, workspaceId, id: running.id })
  assert.equal(stable.status, 'failed')
  assert.equal(stable.failureCode, 'PROMPT_ENHANCEMENT_RUN_TERMINATED')
  assert.equal(stable.enhancedText, null)

  const next = await service.create({ userId, workspaceId, requestId: 'req-after-recovery', draft: '恢复后继续' })
  assert.equal(next.status, 'pending')
  await service.cancel({ userId, workspaceId, id: next.id })
})

test('提示词增强：正常 succeeded Attempt 与 Run 终态传播间隙不会误判业务失败', async () => {
  const running = await service.create({ userId, workspaceId, requestId: 'req-success-gap', draft: '正常成功间隙' })
  const runId = `run-prompt-success-gap-${suffix}`
  const attemptId = `attempt-${runId}`
  await database`
    insert into tasks (id, tenant_id, requested_by, source_type, correlation_key, workspace_id, budget_scope_task_id, status)
    values (${`task-${runId}`}, ${tenantId}, ${userId}, 'system', ${`prompt:${runId}`}, ${workspaceId}, ${`task-${runId}`}, 'running')
  `
  await database`
    insert into runs (id, tenant_id, task_id, session_id, requested_by, idempotency_key, status)
    values (${runId}, ${tenantId}, ${`task-${runId}`}, null, ${userId}, ${`prompt:${runId}`}, 'running')
  `
  await service.markRunning({ id: running.id, runId })
  await database`
    insert into run_attempts (id, tenant_id, run_id, attempt_no, runtime_id, manifest, manifest_sha256, model_route_snapshot, status, started_at, ended_at)
    values (${attemptId}, ${tenantId}, ${runId}, 1, null, ${database.json({})}, ${'b'.repeat(64)}, ${database.json({})}, 'succeeded', now() - interval '2 minutes', now())
  `
  await database`update runs set current_attempt_id = ${attemptId} where id = ${runId}`

  const gap = await service.reconcileActive()
  assert.equal(gap.attemptTimedOut, 0)
  assert.equal((await service.get({ userId, workspaceId, id: running.id })).status, 'running')
  await database`update runs set status = 'succeeded', updated_at = now() where id = ${runId}`
  const [propagationGap] = await Promise.all([
    service.reconcileActive(),
    service.onRunTerminal({ runId, status: 'succeeded', output: '请给出目标、范围和期望格式。' }),
  ])
  assert.equal(propagationGap.runTerminated, 0)
  assert.equal((await service.get({ userId, workspaceId, id: running.id })).status, 'succeeded')
})

test('提示词增强：succeeded Attempt/Run 超过传播宽限仍未回调时按重启中断稳定失败', async () => {
  const running = await service.create({ userId, workspaceId, requestId: 'req-success-orphan', draft: '成功回调中断' })
  const runId = `run-prompt-success-orphan-${suffix}`
  const attemptId = `attempt-${runId}`
  await database`
    insert into tasks (id, tenant_id, requested_by, source_type, correlation_key, workspace_id, budget_scope_task_id, status)
    values (${`task-${runId}`}, ${tenantId}, ${userId}, 'system', ${`prompt:${runId}`}, ${workspaceId}, ${`task-${runId}`}, 'running')
  `
  await database`
    insert into runs (id, tenant_id, task_id, session_id, requested_by, idempotency_key, status)
    values (${runId}, ${tenantId}, ${`task-${runId}`}, null, ${userId}, ${`prompt:${runId}`}, 'running')
  `
  await service.markRunning({ id: running.id, runId })
  await database`
    insert into run_attempts (id, tenant_id, run_id, attempt_no, runtime_id, manifest, manifest_sha256, model_route_snapshot, status, started_at, ended_at)
    values (${attemptId}, ${tenantId}, ${runId}, 1, null, ${database.json({})}, ${'d'.repeat(64)}, ${database.json({})}, 'succeeded', now() - interval '2 minutes', now() - interval '31 seconds')
  `
  await database`update runs set current_attempt_id = ${attemptId} where id = ${runId}`

  const result = await service.reconcileActive()
  assert.equal(result.attemptTimedOut, 1)
  assert.equal((await service.get({ userId, workspaceId, id: running.id })).status, 'failed')
  const next = await service.create({ userId, workspaceId, requestId: 'req-after-success-orphan', draft: '中断后继续' })
  await service.cancel({ userId, workspaceId, id: next.id })
})

test('提示词增强：新近 failed Attempt 在宽限期内保持 running，避免终态传播竞态误判', async () => {
  const running = await service.create({ userId, workspaceId, requestId: 'req-failure-grace', draft: '失败宽限' })
  const runId = `run-prompt-failure-grace-${suffix}`
  const attemptId = `attempt-${runId}`
  await database`
    insert into tasks (id, tenant_id, requested_by, source_type, correlation_key, workspace_id, budget_scope_task_id, status)
    values (${`task-${runId}`}, ${tenantId}, ${userId}, 'system', ${`prompt:${runId}`}, ${workspaceId}, ${`task-${runId}`}, 'running')
  `
  await database`
    insert into runs (id, tenant_id, task_id, session_id, requested_by, idempotency_key, status)
    values (${runId}, ${tenantId}, ${`task-${runId}`}, null, ${userId}, ${`prompt:${runId}`}, 'running')
  `
  await service.markRunning({ id: running.id, runId })
  await database`
    insert into run_attempts (id, tenant_id, run_id, attempt_no, runtime_id, manifest, manifest_sha256, model_route_snapshot, status, started_at, ended_at, error_code)
    values (${attemptId}, ${tenantId}, ${runId}, 1, null, ${database.json({})}, ${'c'.repeat(64)}, ${database.json({})}, 'failed', now() - interval '2 minutes', now(), 'ATTEMPT_TIMEOUT')
  `
  await database`update runs set current_attempt_id = ${attemptId} where id = ${runId}`

  const result = await service.reconcileActive()
  assert.equal(result.attemptTimedOut, 0)
  assert.equal((await service.get({ userId, workspaceId, id: running.id })).status, 'running')
  await service.onRunTerminal({ runId, status: 'failed' })
})

test('提示词增强：failed Attempt 经重读和宽限后稳定失败，迟到成功不可覆盖且释放槽位', async () => {
  const running = await service.create({ userId, workspaceId, requestId: 'req-attempt-timeout', draft: '执行超时' })
  const runId = `run-prompt-timeout-${suffix}`
  await database`
    insert into tasks (id, tenant_id, requested_by, source_type, correlation_key, workspace_id, budget_scope_task_id, status)
    values (${`task-${runId}`}, ${tenantId}, ${userId}, 'system', ${`prompt:${runId}`}, ${workspaceId}, ${`task-${runId}`}, 'running')
  `
  await database`
    insert into runs (id, tenant_id, task_id, session_id, requested_by, idempotency_key, status)
    values (${runId}, ${tenantId}, ${`task-${runId}`}, null, ${userId}, ${`prompt:${runId}`}, 'running')
  `
  await service.markRunning({ id: running.id, runId })
  const attemptId = `attempt-${runId}`
  await database`
    insert into run_attempts (id, tenant_id, run_id, attempt_no, runtime_id, manifest, manifest_sha256, model_route_snapshot, status, started_at, ended_at, error_code)
    values (${attemptId}, ${tenantId}, ${runId}, 1, null, ${database.json({})}, ${'a'.repeat(64)}, ${database.json({})}, 'failed', now() - interval '2 minutes', now() - interval '31 seconds', 'ATTEMPT_TIMEOUT')
  `
  await database`update runs set current_attempt_id = ${attemptId} where id = ${runId}`

  const result = await service.reconcileActive()
  assert.equal(result.attemptTimedOut, 1)
  const timedOut = await service.get({ userId, workspaceId, id: running.id })
  assert.equal(timedOut.status, 'failed')
  assert.equal(timedOut.failureCode, 'PROMPT_ENHANCEMENT_ATTEMPT_TIMEOUT')
  await service.onRunTerminal({ runId, status: 'succeeded', output: '迟到结果' })
  assert.equal((await service.get({ userId, workspaceId, id: running.id })).failureCode, 'PROMPT_ENHANCEMENT_ATTEMPT_TIMEOUT')

  const next = await service.create({ userId, workspaceId, requestId: 'req-after-attempt-timeout', draft: '超时后继续' })
  assert.equal(next.status, 'pending')
  await service.cancel({ userId, workspaceId, id: next.id })
})

test('提示词增强：只清理终态满 7 天的记录，不删在途记录', async () => {
  const old = await service.create({ userId, workspaceId, requestId: 'req-6', draft: '将被清理' })
  await service.fail({ id: old.id, code: 'PROMPT_ENHANCEMENT_FAILED' })
  const active = await service.create({ userId, workspaceId, requestId: 'req-5', draft: '仍在处理' })
  await database`update prompt_enhancements set finished_at = now() - interval '8 days' where id = ${old.id}`
  await database`update prompt_enhancements set created_at = now() - interval '8 days' where id = ${old.id}`
  assert.equal(await service.purgeExpired(), 1)
  await assert.rejects(service.get({ userId, workspaceId, id: old.id }), /不存在/)
  assert.equal((await service.get({ userId, workspaceId, id: active.id })).status, 'pending')
  await service.cancel({ userId, workspaceId, id: active.id })
})

test('预测并发去重，独立于增强槽位，读取和执行时必须仍匹配原会话', async () => {
  const actor = `U-predict-${suffix}`
  const identity = { userId: actor, workspaceId: `ws-personal-${actor}` }
  await database`insert into users (id, tenant_id, external_subject, display_name, status)
    values (${actor}, ${tenantId}, ${actor}, '预测测试', 'active')`
  const input = { ...identity, sourceRunId: 'run-source', context: '当前会话', create: true }
  const reservations = await Promise.all([service.prediction(input), service.prediction(input)])
  assert.equal(reservations.filter(row => row.created).length, 1)
  const id = reservations[0]!.record.id
  assert.equal(reservations[1]!.record.id, id)
  const manual = await service.create({ ...identity, requestId: 'manual', draft: '增强' })
  assert.equal(manual.status, 'pending')
  await assert.rejects(service.get({ ...identity, id }), /不存在/)
  await assert.rejects(service.create({ ...identity, requestId: 'prediction:fake', draft: '伪造' }), /保留/)
  await assert.rejects(service.prediction({ ...input, context: '变化', create: false }), /不存在/)
  const runId = `run-prediction-${suffix}`
  await database`
    insert into tasks (id, tenant_id, requested_by, source_type, correlation_key, workspace_id, budget_scope_task_id, status)
    values (${`task-${runId}`}, ${tenantId}, ${actor}, 'system', ${`prompt:${runId}`}, ${identity.workspaceId}, ${`task-${runId}`}, 'running')
  `
  await database`
    insert into runs (id, tenant_id, task_id, session_id, requested_by, idempotency_key, status)
    values (${runId}, ${tenantId}, ${`task-${runId}`}, null, ${actor}, ${`prompt:${runId}`}, 'running')
  `
  await service.markRunning({ id, runId })
  assert.equal(await service.assertCurrent(runId, async (source, user) => source === input.sourceRunId && user === actor ? input.context : null), true)
  assert.equal(await service.assertCurrent(runId, async () => '不同内容'), false)
  assert.equal(await service.assertCurrent(runId, async () => null), false)
  const other = { ...input, sourceRunId: 'run-other' }
  const failed = await service.prediction(other)
  await assert.rejects(service.prediction({ ...input, sourceRunId: 'run-extra' }), /频繁/)
  await service.fail({ id: failed.record.id, code: 'UNAVAILABLE' })
  assert.equal((await service.prediction(other)).created, false)
  await database`update prompt_enhancements set finished_at = now() - interval '61 seconds' where id = ${failed.record.id}`
  assert.equal((await service.prediction(other)).created, true)
  await service.onRunTerminal({ runId, status: 'succeeded', output: '["请核对缺口。","@所有人"]' })
  const result = await service.prediction({ ...input, create: false })
  assert.equal(result.record.enhancedText, '["请核对缺口。"]')
  assert.equal((await service.get({ ...identity, id: manual.id })).status, 'pending')
})
