import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'

import type { DatabaseClient } from '../../infrastructure/postgres/database.ts'
import type { AgentRoutineService } from './agent-routine-service.ts'
import {
  recordAutomationFailureContext,
  type AutomationService,
} from './automation-service.ts'
import {
  AutomationTriggerSweep,
  type ProjectTaskScheduleSource,
} from './automation-trigger-sweep.ts'
import { defaultAutomationConfig, type AutomationRecord } from './automation-types.ts'
import type { PostgresAutomationRepository } from './postgres-automation-repository.ts'

const config = { ...defaultAutomationConfig, sweepIntervalMs: 1_000 }

/** 到期任务：当前 UTC 分钟正是 daily 槽位，且落在迟到容差内。 */
function dueTask(overrides: Partial<AutomationRecord> = {}): AutomationRecord {
  const minute = new Date()
  minute.setUTCSeconds(0, 0)
  const timeOfDay = `${String(minute.getUTCHours()).padStart(2, '0')}:${String(minute.getUTCMinutes()).padStart(2, '0')}`
  return {
    id: 'auto-1',
    schedule: { kind: 'daily', timezone: 'UTC', timeOfDay },
    nextSlotUtc: minute.toISOString(),
    ...overrides,
  } as unknown as AutomationRecord
}

function fakeAutomations(overrides: Partial<PostgresAutomationRepository> = {}): PostgresAutomationRepository {
  return {
    listDue: async () => [],
    getById: async () => null,
    ...overrides,
  } as unknown as PostgresAutomationRepository
}

function fakeService(overrides: Partial<AutomationService> = {}): AutomationService {
  return {
    recoverInterruptedPreparations: async () => 0,
    processScheduledSlot: async () => null,
    retryAfterRestart: async () => 0,
    ...overrides,
  } as unknown as AutomationService
}

/** 启动路径只需要 reserve/释放会话；advisory lock 取得与每轮持锁复核固定返回成功。 */
function fakeDatabase(): DatabaseClient {
  const connection = Object.assign(
    async () => [{ ok: true, pid: 1, backend_start: '2026-01-01 00:00:00+00' }],
    { release: async () => undefined },
  )
  return Object.assign(async () => [{ held: true }], { reserve: async () => connection }) as unknown as DatabaseClient
}

function makeSweep(input: {
  database?: DatabaseClient
  automations?: PostgresAutomationRepository
  service?: AutomationService
  agentRoutines?: AgentRoutineService
  projectTasks?: ProjectTaskScheduleSource
} = {}): AutomationTriggerSweep {
  return new AutomationTriggerSweep(
    input.database ?? fakeDatabase(),
    input.automations ?? fakeAutomations(),
    input.service ?? fakeService(),
    config,
    input.agentRoutines,
    input.projectTasks,
  )
}

/** 捕获 console.error 的结构化行；node:test 在用例结束后自动还原。 */
function captureLogLines(t: TestContext): string[] {
  const lines: string[] = []
  t.mock.method(console, 'error', (...args: unknown[]) => {
    lines.push(args.map(arg => String(arg)).join(' '))
  })
  return lines
}

function parseEvents(lines: string[]): Record<string, unknown>[] {
  return lines.map((line, index) => {
    assert.equal(line.includes('\n'), false, `第 ${index} 行日志必须是单行 JSON`)
    return JSON.parse(line) as Record<string, unknown>
  })
}

function assertReadableAt(event: Record<string, unknown>) {
  assert.equal(typeof event.at, 'string')
  assert.ok(!Number.isNaN(Date.parse(String(event.at))), 'at 必须是可解析的 ISO 时间')
}

test('tick 在取得任务前失败：automation.sweep_failed 可读且不带伪造 id', async (t) => {
  const lines = captureLogLines(t)
  const sweep = makeSweep({
    automations: fakeAutomations({
      listDue: async () => {
        throw new Error('listDue db down https://db.internal:5432/x?token=secret')
      },
    }),
  })

  await sweep.runScheduledTick()

  const [event] = parseEvents(lines)
  assert.equal(event?.event, 'automation.sweep_failed')
  assert.equal(event?.phase, 'periodic_tick')
  assert.equal(event?.error_code, 'unknown')
  assertReadableAt(event!)
  assert.equal('automation_id' in event!, false)
  assert.equal('execution_id' in event!, false)
  assert.match(String(event?.message), /listDue db down/)
  // diagnosticMessage 遮盖 URL 查询串：原始凭据不进入日志。
  assert.doesNotMatch(String(event?.message), /token=secret/)
})

test('单任务失败且没有执行记录：automation.dispatch_failed 带真实 automation_id、无 execution_id、stage=unknown', async (t) => {
  const lines = captureLogLines(t)
  const failure = Object.assign(
    new Error('dispatch transport failed Authorization: Bearer abcdef123456'),
    { code: 'ECONNRESET' },
  )
  const sweep = makeSweep({
    automations: fakeAutomations({ listDue: async () => [dueTask()] }),
    service: fakeService({
      processScheduledSlot: async () => {
        throw failure
      },
    }),
  })

  await sweep.tick()

  const [event] = parseEvents(lines)
  assert.equal(event?.event, 'automation.dispatch_failed')
  assert.equal(event?.automation_id, 'auto-1')
  assert.equal('execution_id' in event!, false)
  assert.equal(event?.stage, 'unknown')
  assert.equal(event?.error_code, 'ECONNRESET')
  assertReadableAt(event!)
  assert.match(String(event?.message), /dispatch transport failed/)
  assert.doesNotMatch(String(event?.message), /abcdef123456/)
})

test('单任务失败且服务层交回执行记录：只写真实 execution_id', async (t) => {
  const lines = captureLogLines(t)
  const failure = new Error('runtime unavailable')
  recordAutomationFailureContext(failure, {
    stage: 'after_execution_record',
    executionId: 'autexec-real',
  })
  const sweep = makeSweep({
    automations: fakeAutomations({ listDue: async () => [dueTask({ id: 'auto-real' })] }),
    service: fakeService({
      processScheduledSlot: async () => {
        throw failure
      },
    }),
  })

  await sweep.tick()

  const [event] = parseEvents(lines)
  assert.equal(event?.event, 'automation.dispatch_failed')
  assert.equal(event?.automation_id, 'auto-real')
  assert.equal(event?.execution_id, 'autexec-real')
  assert.equal(event?.stage, 'after_execution_record')
  assert.equal(event?.error_code, 'unknown')
})

test('项目任务扫描失败：project_task.schedule_sweep_failed 不写 automation_id/execution_id', async (t) => {
  const lines = captureLogLines(t)
  const sweep = makeSweep({
    projectTasks: {
      processDueSchedules: async () => {
        throw new Error('project schedule db down')
      },
    },
  })

  await sweep.tick()

  const [event] = parseEvents(lines)
  assert.equal(event?.event, 'project_task.schedule_sweep_failed')
  assert.equal('automation_id' in event!, false)
  assert.equal('execution_id' in event!, false)
  assert.match(String(event?.message), /project schedule db down/)
  assertReadableAt(event!)
})

test('启动首次扫描失败：记录 automation.sweep_failed 后仍释放锁并向上抛', async (t) => {
  const lines = captureLogLines(t)
  const sweep = makeSweep({
    automations: fakeAutomations({
      listDue: async () => {
        throw Object.assign(new Error('startup listDue failed'), { code: '57P01' })
      },
    }),
  })

  await assert.rejects(() => sweep.start(), /startup listDue failed/)

  const [event] = parseEvents(lines)
  assert.equal(event?.event, 'automation.sweep_failed')
  assert.equal(event?.phase, 'startup')
  // SQLSTATE 不是白名单形态的错误码，固定 unknown——不把原文或数字当 code 写出。
  assert.equal(event?.error_code, 'unknown')
  assertReadableAt(event!)
  assert.equal('automation_id' in event!, false)
  assert.equal('execution_id' in event!, false)
  // 启动失败后锁会话已释放，扫描不能继续。
  assert.equal((sweep as unknown as { closed: boolean }).closed, true)
})
