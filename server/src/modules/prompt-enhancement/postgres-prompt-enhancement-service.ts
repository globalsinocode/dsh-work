import { createHmac, randomUUID } from 'node:crypto'

import type { DatabaseClient } from '../../infrastructure/postgres/database.ts'
import { stateConflict, notFound, invalidRequest } from '../../domain/request-errors.ts'
import type { PromptEnhancementStatus } from './prompt-enhancement-state.ts'

const tenantId = 'tenant-dsh-work'
const quotaLimit = 20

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
      const [slot] = await transaction<{ enhancementId: string }[]>`
        insert into prompt_enhancement_slots (tenant_id, user_id, enhancement_id, lease_expires_at)
        values (${tenantId}, ${input.userId}, ${id}, now() + interval '120 seconds')
        on conflict (tenant_id, user_id) do update
          set enhancement_id = excluded.enhancement_id, lease_expires_at = excluded.lease_expires_at, updated_at = now()
          where prompt_enhancement_slots.lease_expires_at < now()
        returning enhancement_id as "enhancementId"
      `
      if (!slot) throw stateConflict('已有提示词增强正在处理，请稍后重试')
      return this.view(row!)
    })
  }

  async get(input: { userId: string; workspaceId: string; id: string }): Promise<PromptEnhancementRecord> {
    const [row] = await this.database<Row[]>`
      select ${this.columns()} from prompt_enhancements
       where tenant_id = ${tenantId} and user_id = ${input.userId} and workspace_id = ${input.workspaceId} and id = ${input.id}
    `
    if (!row) throw notFound('提示词增强不存在')
    return this.view(row)
  }

  /** 授权复核：只有仍为 running 且绑定该 Run 的记录可继续执行。 */
  async assertCurrent(runId: string): Promise<boolean> {
    const [row] = await this.database<{ status: string }[]>`
      select status from prompt_enhancements where tenant_id = ${tenantId} and run_id = ${runId}
    `
    return row?.status === 'running'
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
          await this.complete({ id: row.id, text })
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
    await this.database`update prompt_enhancement_slots set lease_expires_at = now() + interval '120 seconds', updated_at = now() where tenant_id = ${tenantId} and enhancement_id = ${input.id}`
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
