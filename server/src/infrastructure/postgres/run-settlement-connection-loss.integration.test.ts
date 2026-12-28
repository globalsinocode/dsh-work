/**
 * 任务收尾时数据库断线：真实调度器、事件记录器、预算与仓储，Runtime 与授权复核用替身。
 *
 * 数据库断线不会让进程退出，也就没有“重启后把中断的运行收为失败”这一步；断线时没写完的终态必须由
 * 本进程补写，否则运行一直停在“运行中”，占着 Worker 名额，员工也停不掉。
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, describe, test, type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'

import type { RuntimeEvent, RuntimeEventListener, RuntimeManifest } from '../../modules/runtime/runtime-types.ts'
import { AttemptBudget } from '../../modules/run/orchestration/attempt-budget.ts'
import { AttemptScheduler } from '../../modules/run/orchestration/attempt-scheduler.ts'
import type { ExecutionAuthorizationGate } from '../../modules/run/orchestration/execution-authorization-gate.ts'
import type { OrchestrationDependencies } from '../../modules/run/orchestration/orchestration-dependencies.ts'
import { RunEventRecorder } from '../../modules/run/orchestration/run-event-recorder.ts'
import { PostgresRunRepository } from '../../modules/run/postgres-run-repository.ts'
import { PostgresTaskRepository } from '../../modules/task/postgres-task-repository.ts'
import { closeInOrder, startShutdownDeadlines } from '../../shutdown.ts'
import { createDatabase } from './database.ts'
import { testAttemptManifest } from './test-attempt-manifest.ts'
import { proxiedDatabaseUrl, type DroppableProxy } from './test-connection-proxy.ts'
import { createThrowawayDatabase, type ThrowawayDatabase } from './test-database.ts'

const tenantId = 'tenant-dsh-work'
type Emit = (eventType: string, metadata?: Record<string, unknown>) => void

describe('任务收尾时数据库断线', () => {
  let throwaway: ThrowawayDatabase
  let proxy: DroppableProxy
  let proxiedUrl: string

  before(async () => {
    throwaway = await createThrowawayDatabase({ namePrefix: 'dsh_work_settlement_loss_test' })
    ;({ proxy, url: proxiedUrl } = await proxiedDatabaseUrl(throwaway.url))
  })

  after(async () => {
    await proxy.close()
    await throwaway.dispose()
  })

  /** 经代理执行一次任务；`execute` 是 Runtime 替身，`recheck` 是启动前的授权复核替身。 */
  async function start(t: TestContext, options: {
    execute: (emit: Emit) => Promise<void>
    recheck?: () => Promise<{ denied: false }>
    beforeEnqueue?: () => void
    /** Runtime 关闭：真实适配器在这里结束执行中的任务并发出终态。 */
    closeRuntime?: (emit: Emit) => void
    url?: string
  }) {
    const direct = new PostgresRunRepository(throwaway.client)
    const task = await new PostgresTaskRepository(throwaway.client).createTask({
      tenantId, requestedBy: 'U00001', sourceType: 'event', sourceRef: 'test://settlement',
      correlationKey: randomUUID(), workspaceId: 'ws-personal-U00001',
    })
    const run = await direct.createRun({
      tenantId, taskId: task.id, sessionId: null, workspaceId: 'ws-personal-U00001', requestedBy: 'U00001', idempotencyKey: randomUUID(),
    })
    const attempt = await direct.createAttempt({
      tenantId, runId: run.id, runtimeId: 'runtime-local-01', manifest: testAttemptManifest(task.id, run.id),
      manifestSha256: 'a'.repeat(64), modelRouteSnapshot: {},
    })
    const database = createDatabase({ url: options.url ?? proxiedUrl, maxConnections: 4 })
    await database`select 1`

    let listener: RuntimeEventListener = () => undefined
    let sequence = 0
    let executions = 0
    const emit: Emit = (eventType, metadata = {}) => listener({
      event_id: `event-${randomUUID()}`, run_id: run.id, attempt_id: attempt.id, sequence: ++sequence, event_type: eventType,
      display_message: eventType, safe_metadata: metadata, trace_id: 'trace-settlement', occurred_at: new Date().toISOString(),
    } as RuntimeEvent)
    const deps = {
      runs: new PostgresRunRepository(database),
      tasks: new PostgresTaskRepository(database),
      runtime: {
        execute: async () => {
          executions += 1
          return { done: sleep(20).then(() => options.execute(emit)) }
        },
        subscribe: (_runId: string, next: RuntimeEventListener) => { listener = next; return () => undefined },
        close: async () => options.closeRuntime?.(emit),
      },
      automationMaxConcurrent: 1,
      timezone: 'Asia/Shanghai',
    } as unknown as OrchestrationDependencies
    const gate = {
      recheckExecutionAuthorization: options.recheck ?? (async () => ({ denied: false })),
    } as unknown as ExecutionAuthorizationGate
    const scheduler = new AttemptScheduler(deps, gate, new RunEventRecorder(deps, new AttemptBudget(deps)))
    t.after(async () => {
      await scheduler.close()
      await database.end({ timeout: 1 })
    })
    options.beforeEnqueue?.()
    scheduler.enqueue({ ...run, currentAttemptId: attempt.id }, {
      ...attempt.manifest, attempt_id: attempt.id, purpose: 'task',
    } as unknown as RuntimeManifest)

    const state = async () => {
      const [row] = await throwaway.client<{ run: string; attempt: string; errorCode: string | null; budget: string }[]>`
        select r.status as run, a.status as attempt, a.error_code as "errorCode", b.status as budget
          from runs r join run_attempts a on a.id = r.current_attempt_id
          join attempt_budget_usage b on b.attempt_id = a.id
         where r.id = ${run.id}
      `
      return row!
    }
    return {
      scheduler,
      database,
      state,
      executions: () => executions,
      async settled() {
        for (let waited = 0; waited < 12_000; waited += 50) {
          const current = await state()
          if (['succeeded', 'failed', 'cancelled'].includes(current.run)) return current
          await sleep(50)
        }
        return state()
      },
      terminalEvents: async () => (await throwaway.client<{ type: string; late: boolean }[]>`
        select event_type as type, coalesce((safe_metadata->>'late')::boolean, false) as late from run_events
         where run_id = ${run.id} and event_type in ('run.completed', 'run.failed', 'run.cancelled')
      `).map(row => ({ ...row })),
    }
  }

  const completed = { run: 'succeeded', attempt: 'succeeded', errorCode: null, budget: 'settled' }
  for (const how of ['fin', 'rst', 'fatal'] as const) {
    for (const [skip, step] of ['预算结算', 'Attempt 终态', 'Run 终态'].entries()) {
      test(`写入${step}时断线（${how}）：仍收为已完成`, async t => {
        const execution = await start(t, {
          execute: async emit => {
            emit('run.started')
            await sleep(150)
            // 收尾依次写预算、Attempt、Run 三次 'succeeded'，每次一个事务。
            proxy.interruptWhenSent('succeeded', how, { skip })
            emit('run.completed')
          },
        })
        assert.deepEqual({ ...await execution.settled() }, completed)
        assert.ok(proxy.trapped, '应当在收尾写入时中断')
        assert.deepEqual(await execution.terminalEvents(), [{ type: 'run.completed', late: false }])
      })
    }
  }

  test('数据库停止期间收到失败结果：恢复后收为失败并保留原因', async t => {
    const execution = await start(t, {
      execute: async emit => {
        emit('run.started')
        await sleep(150)
        const restore = await proxy.outage()
        emit('run.failed', { error_code: 'MODEL_INVOCATION_FAILED' })
        await sleep(1_500)
        await restore()
      },
    })
    assert.deepEqual({ ...await execution.settled() }, { run: 'failed', attempt: 'failed', errorCode: 'MODEL_INVOCATION_FAILED', budget: 'settled' })
    assert.deepEqual(await execution.terminalEvents(), [{ type: 'run.failed', late: false }])
  })

  test('数据库停止期间启动失败：进程不退出，恢复后收为失败', async t => {
    const execution = await start(t, {
      execute: async () => undefined,
      recheck: async () => {
        const restore = await proxy.outage()
        setTimeout(() => void restore(), 1_500)
        throw Object.assign(new Error('write CONNECTION_CLOSED'), { code: 'CONNECTION_CLOSED' })
      },
    })
    const settled = await execution.settled()
    assert.deepEqual([settled.run, settled.attempt, settled.errorCode], ['failed', 'failed', 'RUNTIME_DISPATCH_FAILED'])
    assert.equal(execution.executions(), 0)
  })

  test('领取已提交但确认丢失：任务仍会执行', async t => {
    const execution = await start(t, {
      execute: async emit => { emit('run.started'); emit('run.completed') },
      beforeEnqueue: () => proxy.interruptWhenSent('commit', 'fin', { delivered: true }),
    })
    assert.deepEqual({ ...await execution.settled() }, completed)
    assert.equal(execution.executions(), 1)
  })

  test('数据库停止期间停机：不等数据库恢复', async t => {
    let restore: (() => Promise<void>) | undefined
    const execution = await start(t, {
      execute: async emit => {
        emit('run.started')
        await sleep(150)
        restore = await proxy.outage()
        for (let index = 0; index < 20; index += 1) emit('assistant.delta')
        emit('run.failed')
      },
    })
    while (!restore) await sleep(20)
    await sleep(500)
    const started = performance.now()
    await execution.scheduler.close()
    const elapsed = performance.now() - started
    await restore()
    assert.ok(elapsed < 3_000, `停机用了 ${Math.round(elapsed)} ms`)
    assert.equal((await execution.state()).run, 'running', '留给下次启动时收敛')
  })

  const shutdownFailure = (emit: Emit) => emit('run.failed', { error_code: 'SERVICE_SHUTDOWN' })

  test('停机时数据库正常：执行中的任务写入终态', async t => {
    let started = false
    const execution = await start(t, {
      execute: async emit => { emit('run.started'); started = true; await sleep(1_000) },
      closeRuntime: shutdownFailure,
    })
    while (!started) await sleep(20)
    await closeInOrder([['orchestration', () => execution.scheduler.close()]])
    assert.deepEqual({ ...await execution.state() }, { run: 'failed', attempt: 'failed', errorCode: 'SERVICE_SHUTDOWN', budget: 'settled' })
  })

  test('停机时数据库不再回应：到时限强制断开，Runtime 仍会关闭，收尾能结束', async t => {
    const stalled = await proxiedDatabaseUrl(throwaway.url)
    t.after(() => stalled.proxy.close())
    let isStalled = false
    let runtimeClosed = false
    const execution = await start(t, {
      url: stalled.url,
      execute: async emit => {
        emit('run.started')
        await sleep(150)
        stalled.proxy.stallAll()
        isStalled = true
        emit('assistant.completed')
        await sleep(100)
      },
      closeRuntime: emit => { runtimeClosed = true; shutdownFailure(emit) },
    })
    while (!isStalled) await sleep(20)
    // 收尾真的卡住时，测试自己的清理也结束不了：由兜底时限以失败退出，不能沿用停机的退出码 0。
    const deadlines = startShutdownDeadlines(execution.database, { databaseMs: 500, hardMs: 10_000, exit: () => process.exit(1) })
    t.after(() => deadlines.cancel())
    const finished = await Promise.race([
      closeInOrder([
        ['stuck transaction', () => execution.database.begin(sql => Promise.all([sql`select ${1}::int`, sql`select ${2}::int`]))],
        ['orchestration', () => execution.scheduler.close()],
      ]).then(() => true),
      sleep(3_000, false, { ref: false }),
    ])
    assert.ok(finished, '收尾 3 秒内没有结束')
    assert.ok(runtimeClosed)
    assert.equal((await execution.state()).run, 'running', '留给下次启动时收敛')
  })
})
