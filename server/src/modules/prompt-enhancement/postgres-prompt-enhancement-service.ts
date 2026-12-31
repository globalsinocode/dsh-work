import { createHmac, randomUUID } from 'node:crypto'

import type { DatabaseClient } from '../../infrastructure/postgres/database.ts'
import { stateConflict, notFound, invalidRequest } from '../../domain/request-errors.ts'
import type { PromptEnhancementStatus } from './prompt-enhancement-state.ts'
import { parsePredictions } from './prompt-prediction.ts'

const tenantId = 'tenant-dsh-work'
const quotaLimit = 20
const predictionQuota = 60
const predictionPrefix = 'prediction:'
const queueTimeoutSeconds = 90
const terminalPropagationGraceSeconds = 30

export interface PromptEnhancementRecord {
  id: string
  status: PromptEnhancementStatus
  enhancedText: string | null
  failureCode: string | null
  createdAt: string
  runId: string | null
}

interface Row {
  id: string
  status: PromptEnhancementStatus
  enhancedText: string | null
  failureCode: string | null
  createdAt: Date
  runId: string | null
  userId: string
  workspaceId: string
  requestId: string
  requestDigest: string
}

/**
 * 提示词增强业务记录（功能规则第 2.5 节）：配额、在途槽位、幂等与终态 CAS 在同一事务完成。
 * 本服务不创建 Run；系统 Run 由 PromptEnhancementLauncher 绑定后调用 markRunning/complete/fail。
 */
export class PromptEnhancementService {
  private readonly database: DatabaseClient
  private readonly digestKey: string

  constructor(database: DatabaseClient, digestKey: string) {
    if (!digestKey) throw new Error('提示词增强 HMAC 密钥未配置')
    this.database = database
    this.digestKey = digestKey
  }

  // 预测复用系统运行的终态、清理和审计。独立限流，不占用员工手动增强的槽位或配额。
  async prediction(input: {
    userId: string; workspaceId: string; sourceRunId: string; context: string; create: boolean
  }) {
    const { userId, workspaceId, sourceRunId, context } = input
    const digest = this.digest(sourceRunId, context)
    const requestId = `${predictionPrefix}${sourceRunId}:${digest}`
    return this.database.begin(async transaction => {
      if (input.create) {
        await transaction`select pg_advisory_xact_lock(hashtext(${`prompt-prediction:${userId}`}))`
        // 短暂故障不能锁住这轮预测七天。保留旧终态与计费事实，一分钟后允许重新申请。
        await transaction`
          update prompt_enhancements set request_id = 'prediction:closed:' || id
           where tenant_id = ${tenantId} and user_id = ${userId} and request_id = ${requestId}
             and id like 'prediction-%' and status in ('failed', 'cancelled')
             and finished_at < now() - interval '1 minute'
        `
      }
      const [existing] = await transaction<Row[]>`
        select ${this.columns()} from prompt_enhancements
         where tenant_id = ${tenantId} and user_id = ${userId} and workspace_id = ${workspaceId}
           and request_id = ${requestId} and id like 'prediction-%'
      `
      if (existing) return { record: this.view(existing), created: false }
      if (!input.create) throw notFound('预测不存在或会话已更新')
      const [quota] = await transaction<{ total: number; active: number }[]>`
        select count(*)::int as total, count(*) filter (where status in ('pending','running'))::int as active
          from prompt_enhancements where tenant_id = ${tenantId} and user_id = ${userId}
           and id like 'prediction-%' and created_at > now() - interval '1 hour'
      `
      if (!quota || quota.total >= predictionQuota || quota.active >= 2) throw stateConflict('预测请求过于频繁，请稍后再试')
      const [row] = await transaction<Row[]>`
        insert into prompt_enhancements (id, tenant_id, user_id, workspace_id, request_id, request_digest, draft_chars, status)
          values (${`prediction-${randomUUID()}`}, ${tenantId}, ${userId}, ${workspaceId}, ${requestId}, ${digest}, ${context.length}, 'pending')
          returning ${this.columns()}
      `
      return { record: this.view(row!), created: true }
    })
  }

  async create(input: {
    userId: string
    workspaceId: string
    requestId: string
    draft: string
    agentVersionId?: string
    agentDisplayName?: string
    skillVersionId?: string
    skillDisplayName?: string
  }): Promise<PromptEnhancementRecord> {
    const draft = input.draft.trim()
    if (!draft || draft.length > 20_000) throw invalidRequest('提示词必须为 1～20000 个字符')
    if (!input.requestId.trim()) throw invalidRequest('requestId 不能为空')
    if (input.requestId.startsWith(predictionPrefix)) throw invalidRequest('requestId 前缀保留')
    const digest = this.digest(input.requestId, draft)
    return this.database.begin(async transaction => {
      await transaction`select pg_advisory_xact_lock(hashtext(${`prompt-enhancement:${input.userId}`}))`
      const [existing] = await transaction<Row[]>`
        select ${this.columns()} from prompt_enhancements
         where tenant_id = ${tenantId} and user_id = ${input.userId} and request_id = ${input.requestId}
      `
      if (existing) {
        if (existing.requestDigest !== digest) throw stateConflict('同一 requestId 的草稿与原请求不一致，请刷新后重试')
        return this.view(existing)
      }
      const [quota] = await transaction<{ count: number }[]>`
        select count(*)::int as count from prompt_enhancements
         where tenant_id = ${tenantId} and user_id = ${input.userId} and created_at > now() - interval '1 hour'
           and id not like 'prediction-%'
      `
      if ((quota?.count ?? 0) >= quotaLimit) throw stateConflict('提示词增强请求过于频繁，请稍后再试')
      const id = `enhancement-${randomUUID()}`
      const [row] = await transaction<Row[]>`
        insert into prompt_enhancements (
          id, tenant_id, user_id, workspace_id, request_id, request_digest, run_id,
          agent_version_id, agent_display_name, skill_version_id, skill_display_name, draft_chars, status
        ) values (
          ${id}, ${tenantId}, ${input.userId}, ${input.workspaceId}, ${input.requestId}, ${digest}, null,
          ${input.agentVersionId ?? null}, ${input.agentDisplayName ?? null}, ${input.skillVersionId ?? null}, ${input.skillDisplayName ?? null},
          ${draft.length}, 'pending'
        ) returning ${this.columns()}
      `
      const [currentSlot] = await transaction<{ enhancementId: string; status: PromptEnhancementStatus }[]>`
        select s.enhancement_id as "enhancementId", e.status
          from prompt_enhancement_slots s
          join prompt_enhancements e on e.tenant_id = s.tenant_id and e.id = s.enhancement_id
         where s.tenant_id = ${tenantId} and s.user_id = ${input.userId}
         for update of s, e
      `
      if (currentSlot) {
        if (currentSlot.status === 'pending') {
          await transaction`
            update prompt_enhancements
               set status = 'failed', failure_code = 'PROMPT_ENHANCEMENT_QUEUE_TIMEOUT', finished_at = now()
             where tenant_id = ${tenantId} and id = ${currentSlot.enhancementId} and status = 'pending'
               and created_at <= now() - make_interval(secs => ${queueTimeoutSeconds})
          `
          await transaction`
            delete from prompt_enhancement_slots
             where tenant_id = ${tenantId} and user_id = ${input.userId} and enhancement_id = ${currentSlot.enhancementId}
               and not exists (
                 select 1 from prompt_enhancements where tenant_id = ${tenantId} and id = ${currentSlot.enhancementId} and status in ('pending', 'running')
               )
          `
        } else if (currentSlot.status !== 'running') {
          await transaction`
            delete from prompt_enhancement_slots
             where tenant_id = ${tenantId} and user_id = ${input.userId} and enhancement_id = ${currentSlot.enhancementId}
          `
        }
      }
      const [slot] = await transaction<{ enhancementId: string }[]>`
        insert into prompt_enhancement_slots (tenant_id, user_id, enhancement_id, lease_expires_at)
        values (${tenantId}, ${input.userId}, ${id}, now() + make_interval(secs => ${queueTimeoutSeconds}))
        on conflict (tenant_id, user_id) do nothing
        returning enhancement_id as "enhancementId"
      `
      if (!slot) throw stateConflict('已有提示词增强正在处理，请稍后重试')
      return this.view(row!)
    })
  }

  async get(input: { userId: string; workspaceId: string; id: string }): Promise<PromptEnhancementRecord> {
    if (input.id.startsWith('prediction-')) throw notFound('提示词增强不存在')
    const [row] = await this.database<Row[]>`
      select ${this.columns()} from prompt_enhancements
       where tenant_id = ${tenantId} and user_id = ${input.userId} and workspace_id = ${input.workspaceId} and id = ${input.id}
    `
    if (!row) throw notFound('提示词增强不存在')
    return this.view(row)
  }

  /** 授权复核：只有仍为 running 且绑定该 Run 的记录可继续执行。 */
  async assertCurrent(runId: string, loadContext?: (sourceRunId: string, userId: string) => Promise<string | null>): Promise<boolean> {
    const [row] = await this.database<Pick<Row, 'id' | 'status' | 'requestId' | 'userId' | 'requestDigest'>[]>`
      select id, status, request_id as "requestId", user_id as "userId", request_digest as "requestDigest"
        from prompt_enhancements where tenant_id = ${tenantId} and run_id = ${runId}
    `
    if (row?.status !== 'running') return false
    if (!row.id.startsWith('prediction-')) return true
    const sourceRunId = row.requestId.slice(predictionPrefix.length, row.requestId.lastIndexOf(':'))
    const context = await loadContext?.(sourceRunId, row.userId)
    return Boolean(context && this.digest(sourceRunId, context) === row.requestDigest)
  }

  /** 系统 Run 终结：按 run_id 幂等收敛业务记录并释放槽位。 */
  async onRunTerminal(input: { runId: string; status: 'succeeded' | 'failed' | 'cancelled'; output?: string }): Promise<boolean> {
    const [row] = await this.database<Pick<Row, 'id' | 'userId' | 'workspaceId' | 'status'>[]>`
      select id, user_id as "userId", workspace_id as "workspaceId", status
        from prompt_enhancements where tenant_id = ${tenantId} and run_id = ${input.runId}
    `
    if (!row) return false
    if (input.status === 'succeeded') {
      const text = input.output?.trim()
      if (!text) await this.fail({ id: row.id, code: 'PROMPT_ENHANCEMENT_EMPTY_OUTPUT' })
      else {
        try {
          await this.complete({ id: row.id, text: row.id.startsWith('prediction-') ? JSON.stringify(parsePredictions(text)) : text })
        } catch {
          await this.fail({ id: row.id, code: 'PROMPT_ENHANCEMENT_OUTPUT_INVALID' })
        }
      }
    } else if (input.status === 'cancelled') await this.cancelRunning(row.id)
    else await this.fail({ id: row.id, code: 'PROMPT_ENHANCEMENT_FAILED' })
    return true
  }

  async markRunning(input: { id: string; runId: string }): Promise<void> {
    const result = await this.database`
      update prompt_enhancements
         set status = 'running', run_id = ${input.runId}, started_at = now()
       where tenant_id = ${tenantId} and id = ${input.id} and status = 'pending'
    `
    if (!result.count) throw stateConflict('提示词增强已取消或已开始执行，不能再绑定 Run')
    await this.database`update prompt_enhancement_slots set lease_expires_at = now() + make_interval(secs => ${queueTimeoutSeconds}), updated_at = now() where tenant_id = ${tenantId} and enhancement_id = ${input.id}`
  }

  async complete(input: { id: string; text: string }): Promise<void> {
    const text = input.text.trim()
    if (!text || text.length > 20_000) throw invalidRequest('增强结果为空或超过 20000 个字符')
    const result = await this.database`
      update prompt_enhancements
         set status = 'succeeded', enhanced_text = ${text}, enhanced_chars = ${text.length}, finished_at = now()
       where tenant_id = ${tenantId} and id = ${input.id} and status = 'running'
    `
    if (!result.count) return
    await this.release(input.id)
  }

  async fail(input: { id: string; code: string }): Promise<void> {
    const result = await this.database`
      update prompt_enhancements
         set status = 'failed', failure_code = ${input.code}, finished_at = now()
       where tenant_id = ${tenantId} and id = ${input.id} and status in ('pending', 'running')
    `
    if (!result.count) return
    await this.release(input.id)
  }

  /** run_id 为空时直接 CAS pending → cancelled；已绑定 Run 由调用方转交 Run cancellation。 */
  async cancel(input: { userId: string; workspaceId: string; id: string }): Promise<PromptEnhancementRecord> {
    const [current] = await this.database<Row[]>`
      select ${this.columns()} from prompt_enhancements
       where tenant_id = ${tenantId} and user_id = ${input.userId} and workspace_id = ${input.workspaceId} and id = ${input.id}
    `
    if (!current) throw notFound('提示词增强不存在')
    if (current.status === 'pending' && !current.runId) {
      const result = await this.database`
        update prompt_enhancements set status = 'cancelled', finished_at = now()
         where tenant_id = ${tenantId} and id = ${input.id} and status = 'pending' and run_id is null
      `
      if (result.count) await this.release(input.id)
    }
    return this.get(input)
  }

  /**
   * 启动及周期收敛：pending 超过排队上限，或 running 绑定的 Run/Attempt 终态超过传播宽限。
   * 状态 CAS 与槽位删除在一个事务中完成；running 不因槽租约到期而被新请求顶替。
   */
  async reconcileActive(): Promise<{ queueTimedOut: number; attemptTimedOut: number; runTerminated: number }> {
    return this.database.begin(async transaction => {
      await transaction`select pg_advisory_xact_lock(hashtext('prompt-enhancement:active-reconciliation'))`
      const queueResult = await transaction`
        update prompt_enhancements
           set status = 'failed', failure_code = 'PROMPT_ENHANCEMENT_QUEUE_TIMEOUT', finished_at = now()
         where tenant_id = ${tenantId} and status = 'pending'
           and created_at <= now() - make_interval(secs => ${queueTimeoutSeconds})
      `
      // Run/Attempt 的终态事件与业务回调分多个事务提交。成功终态必须留给 onRunTerminal
      // 落增强正文；失败/取消也给事件链一个周期的传播宽限，之后再由扫描兜底。
      const runResult = await transaction`
        update prompt_enhancements e
           set status = 'failed', failure_code = 'PROMPT_ENHANCEMENT_RUN_TERMINATED', finished_at = now()
          from runs r
         where e.tenant_id = ${tenantId} and e.status = 'running' and e.run_id = r.id and r.tenant_id = e.tenant_id
           and r.status in ('failed', 'cancelled')
           and r.updated_at <= now() - make_interval(secs => ${terminalPropagationGraceSeconds})
      `
      // 重新从 Run 当前指针连接 Attempt；终态已超过宽限仍未传播到 Run/业务回调才兜底失败。
      // succeeded Attempt 在宽限内可能正处于 Attempt→Run→业务回调传播间隙，不得立即判失败。
      const timeoutResult = await transaction`
        update prompt_enhancements e
           set status = 'failed', failure_code = 'PROMPT_ENHANCEMENT_ATTEMPT_TIMEOUT', finished_at = now()
          from runs r
          join run_attempts a on a.tenant_id = r.tenant_id and a.id = r.current_attempt_id and a.run_id = r.id
         where e.tenant_id = ${tenantId} and e.status = 'running' and e.run_id = r.id and r.tenant_id = e.tenant_id
           and r.status = 'running' and a.status in ('succeeded', 'failed', 'cancelled')
           and a.ended_at <= now() - make_interval(secs => ${terminalPropagationGraceSeconds})
      `
      await transaction`
        delete from prompt_enhancement_slots s
         where s.tenant_id = ${tenantId}
           and not exists (
             select 1 from prompt_enhancements e
              where e.tenant_id = s.tenant_id and e.id = s.enhancement_id and e.status in ('pending', 'running')
           )
      `
      return {
        queueTimedOut: queueResult.count,
        attemptTimedOut: timeoutResult.count,
        runTerminated: runResult.count,
      }
    })
  }

  /** 7 天清理：只删终态记录；在途记录不删。每批最多 5000 行，由独立清理服务互斥调用。 */
  async purgeExpired(limit = 5000): Promise<number> {
    const result = await this.database`
      delete from prompt_enhancements
       where tenant_id = ${tenantId} and id in (
         select id from prompt_enhancements
          where tenant_id = ${tenantId} and finished_at is not null and finished_at < now() - interval '7 days'
          order by finished_at limit ${Math.max(1, Math.min(5000, limit))}
       )
    `
    return result.count
  }

  private async release(id: string) {
    await this.database`delete from prompt_enhancement_slots where tenant_id = ${tenantId} and enhancement_id = ${id}`
  }

  private async cancelRunning(id: string) {
    const result = await this.database`
      update prompt_enhancements set status = 'cancelled', finished_at = now()
       where tenant_id = ${tenantId} and id = ${id} and status = 'running'
    `
    if (result.count) await this.release(id)
  }

  private digest(requestId: string, draft: string) {
    return createHmac('sha256', this.digestKey).update(`${requestId}\0${draft}`).digest('hex')
  }

  private view(row: Row): PromptEnhancementRecord {
    return {
      id: row.id,
      status: row.status,
      enhancedText: row.status === 'succeeded' ? row.enhancedText : null,
      failureCode: row.status === 'failed' ? row.failureCode : null,
      createdAt: row.createdAt.toISOString(),
      runId: row.runId,
    }
  }

  private columns() {
    return this.database`id, status, enhanced_text as "enhancedText", failure_code as "failureCode", created_at as "createdAt",
      run_id as "runId", user_id as "userId", workspace_id as "workspaceId", request_id as "requestId", request_digest as "requestDigest"`
  }
}
