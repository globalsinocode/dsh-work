import type { ReservedSql } from 'postgres'

import { slotsBetween } from '../../domain/execution-schedule.ts'
import { diagnosticMessage } from '../../security/safe-observability.ts'
import type { DatabaseClient } from '../../infrastructure/postgres/database.ts'
import type { PostgresAutomationRepository } from './postgres-automation-repository.ts'
import { automationFailureContext, safeAutomationErrorCode, type AutomationService } from './automation-service.ts'
import type { AutomationModuleConfig, AutomationRecord } from './automation-types.ts'
import type { AgentRoutineService } from './agent-routine-service.ts'

/** 项目空间 S4：Agent 任务的定时执行，与自动任务共用调度所有者锁与扫描节奏。 */
export interface ProjectTaskScheduleSource {
  processDueSchedules(now: Date): Promise<void>
  /** 无人值守重试（domain/restart-retry.ts）：重启中断的定时执行重试一次。 */
  retryAfterRestart?(): Promise<number>
}

const OWNER_LOCK_NAME = 'dsh-work-automation-trigger-sweep'
/** 释放调度锁最多等这么久：数据库无响应时停机不能一直等。 */
const OWNER_LOCK_RELEASE_TIMEOUT_MS = 3_000

// 下游：调度失败只写结构化事件（稳定错误码 + 遮盖后的消息），不打印原始异常对象，避免把连接串、令牌等写进日志。
function logStructuredEvent(event: string, fields: Record<string, unknown>): void {
  try {
    console.error(JSON.stringify({ event, at: new Date().toISOString(), ...fields }))
  } catch {
    // 可观测性不能替换真实失败：序列化失败时不回退打印原始异常。
  }
}

function safeErrorFields(error: unknown): { error_code: string; message: string } {
  return {
    error_code: safeAutomationErrorCode(error),
    message: diagnosticMessage(error instanceof Error ? error.message : String(error)),
  }
}

/** 扫描本身失败：可能发生在取任务之前，只带阶段，不伪造任务 id。 */
function logSweepFailure(phase: string, error: unknown): void {
  logStructuredEvent('automation.sweep_failed', { phase, ...safeErrorFields(error) })
}

/** 单个自动任务派发失败：execution_id 只在服务层明确交回时写入，拿不到就 stage=unknown。 */
function logDispatchFailure(automationId: string, error: unknown): void {
  const context = automationFailureContext(error)
  logStructuredEvent('automation.dispatch_failed', {
    automation_id: automationId,
    ...(context?.executionId ? { execution_id: context.executionId } : {}),
    stage: context?.stage ?? 'unknown',
    ...safeErrorFields(error),
  })
}

interface OwnerSession {
  connection: ReservedSql
  pid: number
  /** pg_stat_activity.backend_start 的文本形式（含时区偏移）：与 pid 一起识别会话，防 pid 复用误判。 */
  backendStart: string
}

/** held：锁仍由本进程的会话持有；lost：查询成功但锁已不在；unknown：查询出错，无法判断。 */
type OwnerLockState = 'held' | 'lost' | 'unknown'

/**
 * AG-03 触发扫描（轻量版语义）：
 * - 单一调度所有者：pg advisory lock 持锁进程才有资格扫描；第二个
 *   实例/进程 try-lock 失败即不启动（同机多副本天然防双发）。
 * - 每轮取「enabled 且 next_slot_utc 已到期」的任务；槽位迟到容差内正常
 *   受理，超容差的停机缺口合并为一条 missed 记录，不补跑。
 * - 启动先做「受理中断」收敛（Run 无 Attempt），再恢复未来日历。
 */
export class AutomationTriggerSweep {
  private readonly database: DatabaseClient
  private readonly automations: PostgresAutomationRepository
  private readonly service: AutomationService
  private readonly config: AutomationModuleConfig
  private readonly agentRoutines?: AgentRoutineService
  private readonly projectTasks?: ProjectTaskScheduleSource
  private timer?: NodeJS.Timeout
  /** 持锁会话：活性从连接池按 pid + backend_start 查 pg_locks，锁连接本身只用来取锁和解锁。 */
  private owner?: OwnerSession
  private processing = false
  private closed = false
  /** start() 取得过调度所有权：此后每轮都要求持锁，锁丢失时重新竞争而不是停止。 */
  private ownerMode = false

  constructor(
    database: DatabaseClient,
    automations: PostgresAutomationRepository,
    service: AutomationService,
    config: AutomationModuleConfig,
    agentRoutines?: AgentRoutineService,
    projectTasks?: ProjectTaskScheduleSource,
  ) {
    this.database = database
    this.automations = automations
    this.service = service
    this.config = config
    this.agentRoutines = agentRoutines
    this.projectTasks = projectTasks
  }

  /** 返回 false 表示已有其它进程持有调度所有权，本进程不启动扫描。 */
  async start(): Promise<boolean> {
    const owner = await this.acquireOwnerLock()
    if (!owner) {
      console.warn('automation trigger sweep not started: another process holds the owner lock')
      return false
    }
    this.owner = owner
    this.ownerMode = true
    try {
      const recovered = await this.service.recoverInterruptedPreparations()
      const recoveredRoutines = await this.agentRoutines?.recoverInterruptedPreparations() ?? 0
      if (recovered > 0) {
        console.warn(`automation startup recovery: ${recovered} interrupted preparation(s) marked`)
      }
      if (recoveredRoutines > 0) console.warn(`agent routine startup recovery: ${recoveredRoutines} interrupted preparation(s) marked`)
      // 无人值守重试：在收敛之后、首轮扫描之前，把重启中断的定时执行各重试一次（domain/restart-retry.ts）。
      const retried = {
        automations: await this.service.retryAfterRestart(),
        routines: await this.agentRoutines?.retryAfterRestart() ?? 0,
        projectTasks: await this.projectTasks?.retryAfterRestart?.().catch((error: unknown) => {
          logStructuredEvent('project_task.restart_retry_failed', safeErrorFields(error))
          return 0
        }) ?? 0,
      }
      if (retried.automations + retried.routines + retried.projectTasks > 0) {
        console.warn('unattended restart retry completed', retried)
      }
      await this.tick()
    } catch (error) {
      logSweepFailure('startup', error)
      // 启动失败必须连同会话锁一起释放：否则锁挂在游离/归还的池化连接上，
      // 其它实例永远无法取得调度所有权。
      await this.close()
      throw error
    }
    this.timer = setInterval(() => {
      void this.runScheduledTick()
    }, this.config.sweepIntervalMs)
    this.timer.unref()
    return true
  }

  /** 在独占的会话上尝试取得调度所有者锁；已被其它会话持有时返回 undefined。 */
  private async acquireOwnerLock(): Promise<OwnerSession | undefined> {
    const connection = await this.database.reserve()
    try {
      const [held] = await connection<{ ok: boolean, pid: number, backend_start: string }[]>`
        select pg_try_advisory_lock(hashtext(${OWNER_LOCK_NAME})) as ok,
               pg_backend_pid() as pid,
               (select backend_start::text from pg_stat_activity where pid = pg_backend_pid()) as backend_start
      `
      if (held?.ok) return { connection, pid: held.pid, backendStart: held.backend_start }
    } catch (error) {
      await connection.release()
      throw error
    }
    await connection.release()
    return undefined
  }

  /**
   * 已确认锁不在（verifyOwnerLock 返回 lost）时调用：锁连接已断开，PG 已随会话释放锁。
   * 丢弃旧连接并重新竞争：取得即继续本轮；其它进程持有或数据库仍不可用时跳过本轮，
   * 下一轮再试，不永久停止扫描。
   */
  private async regainOwnerLock(): Promise<boolean> {
    // 已断开的锁连接不用 release()：postgres.js 在连接关闭时已把它收回连接池。
    this.owner = undefined
    try {
      const owner = await this.acquireOwnerLock()
      if (!owner) {
        console.warn('automation trigger sweep owner lock lost and held by another process; skipping this pass')
        return false
      }
      if (this.closed) {
        await this.releaseOwnerLock(owner)
        return false
      }
      this.owner = owner
      console.warn('automation trigger sweep owner lock lost and regained')
      return true
    } catch (error) {
      logSweepFailure('owner_lock_reacquire', error)
      return false
    }
  }

  /**
   * 调度锁活性检查：锁绑定在 ReservedSql 会话上，连接断开时 PG 已释放锁而本进程
   * 无从感知——每轮 tick 探活，锁已不在即重新竞争（regainOwnerLock），竞争不到就
   * 不扫描，避免与新的持锁实例形成双调度者。
   * - 从连接池查 pg_locks，不在锁连接上发查询：未打补丁的 postgres.js 在已断开的保留连接上查询会让进程
   *   崩溃，或落到不持锁的新会话上而误报仍持锁。现有补丁（patches/postgres@3.4.9.patch）已让这类查询以
   *   连接中断失败（releaseOwnerLock 依赖这一点），探活仍不依赖它。pid 与 backend_start 一起匹配，pid 被
   *   复用给别的会话时不会误判。
   * - 查询出错（连接池打满、超时、数据库短暂不可用）返回 unknown 而不是 lost：此时锁很可能
   *   仍在本进程的锁连接上，若当成丢锁去重新竞争，新会话会被自己的旧会话挡住，此后每轮都按
   *   “他人持锁”跳过，扫描永久停止。
   * - 不能用 pg_try_advisory_lock 探活：会话级 advisory lock 对持有者可重入且计数
   *   累加，会让 close() 解不干净，锁随连接归还连接池而泄漏。
   */
  private async verifyOwnerLock(owner: OwnerSession): Promise<OwnerLockState> {
    try {
      const [row] = await this.database<{ held: boolean }[]>`
        select exists (
          select 1 from pg_locks l
          join pg_stat_activity a on a.pid = l.pid
          where l.locktype = 'advisory' and l.granted and l.pid = ${owner.pid}
            and l.objid = hashtext(${OWNER_LOCK_NAME})::oid and l.objsubid = 1
            and l.database = (select oid from pg_database where datname = current_database())
            -- 参数按 text 传入再在库内转换：作为 timestamptz 参数时 postgres.js 会经 JS Date
            -- 序列化而丢掉微秒，永远匹配不上。
            and a.backend_start = (${owner.backendStart}::text)::timestamptz
        ) as held
      `
      return row?.held === true ? 'held' : 'lost'
    } catch (error) {
      logSweepFailure('owner_lock_check', error)
      return 'unknown'
    }
  }

  /** 每轮扫描前确认调度所有权；返回 false 表示本轮不扫描。 */
  private async ensureOwnerLock(): Promise<boolean> {
    const state = this.owner ? await this.verifyOwnerLock(this.owner) : 'lost'
    // 检查期间已开始停机：锁由 close() 释放，不能再当成丢锁去重新竞争。
    if (this.closed) return false
    if (state === 'held') return true
    if (state === 'unknown') {
      console.warn('automation trigger sweep cannot confirm the owner lock; skipping this pass')
      return false
    }
    return this.regainOwnerLock()
  }

  /** 定时器每轮入口：失败只记结构化事件，不让异常逃出定时器。 */
  async runScheduledTick(): Promise<void> {
    await this.tick().catch((error: unknown) => logSweepFailure('periodic_tick', error))
  }

  async tick(): Promise<void> {
    if (this.processing || this.closed) return
    this.processing = true
    try {
      // 仅在 start() 已持锁后校验活性；测试或外部驱动直接调 tick() 时无锁连接可查。
      if (this.ownerMode && !await this.ensureOwnerLock()) return
      const now = new Date()
      for (const task of await this.automations.listDue(now)) {
        await this.processTask(task, now).catch((error: unknown) => {
          logDispatchFailure(task.id, error)
        })
      }
      await this.agentRoutines?.processDue(now)
      await this.projectTasks?.processDueSchedules(now).catch((error: unknown) => {
        logStructuredEvent('project_task.schedule_sweep_failed', safeErrorFields(error))
      })
    } finally {
      this.processing = false
    }
  }

  private async processTask(task: AutomationRecord, now: Date): Promise<void> {
    const cursor = task.nextSlotUtc
    if (!cursor) return
    // next_slot_utc 本身是下一个未处理槽位，枚举区间要包含它。
    const from = new Date(new Date(cursor).getTime() - 1)
    const slots = slotsBetween(task.schedule, from, now, this.config.maxSlotsPerTaskPerTick)
    if (slots.length === 0) return

    const missed = slots.filter(slot => now.getTime() - slot.getTime() > this.config.maxSlotLatenessMs)
    const fresh = slots.filter(slot => now.getTime() - slot.getTime() <= this.config.maxSlotLatenessMs)

    let expectedCursor: string | null = cursor
    if (missed.length > 0) {
      const lastMissed = missed.at(-1)!
      const after = this.nextSlotAfter(task, lastMissed)
      await this.service.recordMissedRange(
        task.id, missed[0]!, lastMissed, expectedCursor, after?.toISOString() ?? null,
      )
      // 游标推进由事务内条件更新保证；重读任务取真实游标——若已被另一
      // 处理器移动，后续槽位的期望游标不匹配会安全落空。
      const refreshed = await this.automations.getById(task.id)
      expectedCursor = refreshed?.nextSlotUtc ?? null
    }
    for (const slot of fresh) {
      const after = this.nextSlotAfter(task, slot)
      const outcome = await this.service.processScheduledSlot(
        task.id, slot, expectedCursor ?? slot.toISOString(), after?.toISOString() ?? null,
      )
      expectedCursor = after?.toISOString() ?? null
      if (outcome === null) break
    }
  }

  private nextSlotAfter(task: AutomationRecord, slot: Date): Date | null {
    const [next] = slotsBetween(task.schedule, slot, new Date('2100-01-01T00:00:00Z'), 1)
    return next ?? null
  }

  async close(): Promise<void> {
    this.closed = true
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
    const owner = this.owner
    this.owner = undefined
    if (owner) await this.releaseOwnerLock(owner)
  }

  /**
   * 释放调度锁并把连接归还连接池。直接在锁连接上解锁，不先经连接池确认是否仍持锁：连接池占满或数据库
   * 短暂不可用时确认不了，而保留连接不归还，database.end() 就会一直等它。
   * - 解锁成功才归还：一次释放本会话累计持有的全部 advisory lock，防止任何重入计数残留把锁泄漏给池化会话。
   * - 解锁失败不归还：会话已断开时锁随之消亡，连接由 postgres.js 收回；会话仍在时锁可能还在，由停机流程
   *   限时结束连接池（main.ts）来断开会话。
   * - 超时只是不再等待：之后若解锁成功，连接仍会归还；一直没有回应时，同样由停机流程断开会话。
   */
  private async releaseOwnerLock({ connection }: OwnerSession): Promise<void> {
    let timer: NodeJS.Timeout | undefined
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`no response within ${OWNER_LOCK_RELEASE_TIMEOUT_MS} ms`)),
        OWNER_LOCK_RELEASE_TIMEOUT_MS,
      )
    })
    try {
      await Promise.race([
        connection`select pg_advisory_unlock_all()`.then(() => connection.release()),
        timedOut,
      ])
    } catch (error) {
      console.warn('automation trigger sweep could not release the owner lock; it is released when its database session ends', error)
    } finally {
      clearTimeout(timer)
    }
  }
}
