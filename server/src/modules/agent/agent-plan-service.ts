import { tenantId } from '../../domain/tenant.ts'
import { randomUUID } from 'node:crypto'
import type { DatabaseClient } from '../../infrastructure/postgres/database.ts'
import type { AgentPlanStep, AgentPlanView } from '../../domain/types.ts'
import type { RuntimeManifest } from '../runtime/runtime-types.ts'
import { PlatformToolError, toolPreconditionFailed } from '../runtime/platform-tool-contract.ts'

const MAX_SUMMARY_LENGTH = 200
const MIN_STEPS = 2
const MAX_STEPS = 10
const MAX_TITLE_LENGTH = 80
const MAX_DETAIL_LENGTH = 200

export type { AgentPlanView }

/**
 * Agent 先出计划（功能规则 2.6）。
 *
 * `propose_plan` 只登记计划：卡片挂在该 Run 最后一条回复下，员工确认或提出修改意见后作为同一会话的
 * 下一条消息发出，由新的 Run 执行或调整。平台不挂起、不恢复原 Attempt。
 */
export class AgentPlanService {
  private readonly database: DatabaseClient

  constructor(database: DatabaseClient) {
    this.database = database
  }

  /** 校验后登记计划；同一 Attempt 再次调用替换上一份。Attempt 已取消时不写入。 */
  async propose(manifest: RuntimeManifest, input: Record<string, unknown>, signal?: AbortSignal) {
    assertAlive(signal)
    if (manifest.purpose || !manifest.session_id || !manifest.agent_version_id) {
      throw toolPreconditionFailed('先出计划只用于员工个人对话')
    }
    const plan = normalizePlan(input)
    assertAlive(signal)
    await this.database.begin(async transaction => {
      await transaction`delete from agent_plans where tenant_id = ${tenantId} and attempt_id = ${manifest.attempt_id}`
      await transaction`
        insert into agent_plans (
          id, tenant_id, run_id, attempt_id, session_id, proposed_to_user_id, source_agent_version_id, summary, steps
        ) values (
          ${`agent-plan-${randomUUID()}`}, ${tenantId}, ${manifest.run_id}, ${manifest.attempt_id},
          ${manifest.session_id}, ${manifest.user_context.user_id}, ${manifest.agent_version_id},
          ${plan.summary}, ${transaction.json(plan.steps as unknown as Parameters<typeof transaction.json>[0])}
        )
      `
      assertAlive(signal)
    })
    return {
      steps: plan.steps.length,
      note: '计划已作为卡片显示在你的回复下方。现在结束本轮：不要开始执行，也不要再调用其他工具；回复只用一两句话说明请员工确认计划。员工确认或提出修改意见后，会作为下一条消息发给你。',
    }
  }

  /** 会话详情的计划卡片：只取各 Run 当前 Attempt 的记录，且只给发起员工本人看。 */
  async loadForRuns(runIds: string[], viewerUserId: string): Promise<AgentPlanView[]> {
    if (!runIds.length) return []
    const rows = await this.database<Array<{ id: string; runId: string; summary: string; steps: AgentPlanStep[] }>>`
      select p.id, p.run_id as "runId", p.summary, p.steps
        from agent_plans p
        join runs r on r.tenant_id = p.tenant_id and r.id = p.run_id and r.current_attempt_id = p.attempt_id
       where p.tenant_id = ${tenantId} and p.run_id = any(${runIds})
         and p.proposed_to_user_id = ${viewerUserId}
       order by r.created_at
    `
    return rows.map(row => ({ id: row.id, runId: row.runId, summary: row.summary, steps: row.steps }))
  }
}

/** 规范并校验计划；任何一步不合规都整次拒绝，提示模型按要求修改后重试。 */
export function normalizePlan(input: Record<string, unknown>): { summary: string; steps: AgentPlanStep[] } {
  const summary = text(input['summary'])
  if (!summary || summary.length > MAX_SUMMARY_LENGTH) throw toolPreconditionFailed(`计划概述须为 1～${MAX_SUMMARY_LENGTH} 个字`)
  const items = Array.isArray(input['steps']) ? input['steps'] as unknown[] : []
  if (items.length < MIN_STEPS || items.length > MAX_STEPS) {
    throw toolPreconditionFailed(`计划须为 ${MIN_STEPS}～${MAX_STEPS} 步；一两步就能完成的任务不需要计划，直接执行`)
  }
  const steps = items.map((raw, index) => {
    const item = typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? raw as Record<string, unknown> : {}
    const title = text(item['title'])
    const detail = text(item['detail'])
    if (!title || title.length > MAX_TITLE_LENGTH) throw toolPreconditionFailed(`第 ${index + 1} 步的标题须为 1～${MAX_TITLE_LENGTH} 个字`)
    if (detail.length > MAX_DETAIL_LENGTH) throw toolPreconditionFailed(`第 ${index + 1} 步的说明不超过 ${MAX_DETAIL_LENGTH} 个字`)
    return { title, ...(detail ? { detail } : {}) }
  })
  return { summary, steps }
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function assertAlive(signal: AbortSignal | undefined) {
  if (signal?.aborted) throw new PlatformToolError({ status: 409, code: 'TOOL_CANCELLED', message: '工具调用已取消' })
}
