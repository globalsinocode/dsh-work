import { tenantId } from '../../domain/tenant.ts'
import { randomUUID } from 'node:crypto'
import type { DatabaseClient, DatabaseTransaction } from '../../infrastructure/postgres/database.ts'
import type { AgentRecommendationView, GroupRecommendationView } from '../../domain/types.ts'
import { headOf } from '../../domain/conversation-context.ts'
import { recommendationReasonMaxChars, suggestedPromptMaxChars, type AutoReplyColleague, type AutoReplyRecommendation } from '../../domain/group-auto-reply.ts'
import type { RuntimeManifest } from '../runtime/runtime-types.ts'
import { PlatformToolError, toolPreconditionFailed } from '../runtime/platform-tool-contract.ts'
import { withoutUnmentionedLinks } from '../runtime/web-fetch-check.ts'
import { isAuthorizationDenial } from '../../domain/authorization-errors.ts'
import type { PostgresAuthorizationService } from '../authorization/postgres-authorization-service.ts'
import { runAcceptedSql } from './accepted-run.ts'
import type { PostgresAgentService } from './postgres-agent-service.ts'

const MAX_COLLEAGUES = 50
const MAX_REASON_LENGTH = recommendationReasonMaxChars
const MAX_SUGGESTED_PROMPT_LENGTH = suggestedPromptMaxChars

export type { AgentRecommendationView }

/** 可以推荐的一位 AI 同事。群聊中 `inGroup` 为在群里且可用，`canChatPrivately` 为提问者自己能用。 */
type Colleague = AutoReplyColleague

/** 群里的一次推荐里的一位，供“交给它”使用。 */
export interface GroupRecommendation {
  id: string
  workspaceId: string
  sessionId: string
  /** 作出推荐的那次执行：原问题与附件都取它的。 */
  runId: string
  agentName: string
  privateOnly: boolean
  /** 同一次推荐里已经有一位接手（只受理一次）。 */
  handedOff: boolean
  /** 在群里且可用的成员；不在群里或已停用时为 null。 */
  agentMemberId: string | null
}

interface GroupRecommendationRow extends GroupRecommendation {
  agentId: string
  suggestedPrompt: string | null
  askerUserId: string
  handedOffUserId: string | null
  handedOffUserName: string | null
  replyMessageId: string | null
}

/**
 * dsh-work 助手与群助手推荐 AI 同事（功能规则 2.4）。
 *
 * 群聊（GC-S4）中只有群助手能推荐，范围是群里可用的 Agent 加上原提问者能用的 Agent。同一次推荐只能交给其中一位；
 * 问题涉及个人信息的只能由原提问者去单聊。
 *
 * 可见性与运行授权的执行前复核同一口径：发起员工在平台中的当前角色（authorizeWorkbench，
 * 无会话角色时读 user_roles），再按 Agent 已发布、执行身份启用、可见角色求交
 * （listWorkbenchAgents）。不使用 Manifest 中已与当前 Agent 授权求交的 role_ids。
 */
export class AgentRecommendationService {
  private readonly database: DatabaseClient
  private readonly agents: Pick<PostgresAgentService, 'listWorkbenchAgents'>
  private readonly authorization: Pick<PostgresAuthorizationService, 'authorizeWorkbench'>

  constructor(
    database: DatabaseClient,
    agents: Pick<PostgresAgentService, 'listWorkbenchAgents'>,
    authorization: Pick<PostgresAuthorizationService, 'authorizeWorkbench'>,
  ) {
    this.database = database
    this.agents = agents
    this.authorization = authorization
  }

  /** `list_colleague_agents`：发起员工当前可用、且不是本 Agent 的 AI 同事；群聊中另有群里可用的 Agent。 */
  async listColleagues(manifest: RuntimeManifest, signal?: AbortSignal) {
    assertAlive(signal)
    const colleagues = await this.colleaguesFor(manifest)
    return {
      agents: colleagues.slice(0, MAX_COLLEAGUES).map(agent => ({
        agentId: agent.id,
        name: agent.name,
        description: agent.description,
        examplePrompts: agent.examplePrompts.slice(0, 3),
        ...(manifest.group_context ? { inGroup: agent.inGroup, canChatPrivately: agent.canChatPrivately } : {}),
      })),
    }
  }

  /**
   * `recommend_agents`：校验后记录 1～3 位推荐；同一 Attempt 再次调用替换上一组。
   * Attempt 已取消时不写入：提交前再查一次，取消发生在写入途中则整组回滚。
   */
  async recommend(manifest: RuntimeManifest, input: Record<string, unknown>, signal?: AbortSignal) {
    assertAlive(signal)
    const items = Array.isArray(input['recommendations']) ? input['recommendations'] as Array<Record<string, unknown>> : []
    if (items.length < 1 || items.length > 3) throw toolPreconditionFailed('每次推荐 1～3 位 AI 同事')
    const colleagues = new Map((await this.colleaguesFor(manifest)).map(agent => [agent.id, agent]))
    const seen = new Set<string>()
    const recommendations = items.map(item => {
      const agentId = typeof item['agentId'] === 'string' ? item['agentId'].trim() : ''
      const reason = typeof item['reason'] === 'string' ? item['reason'].trim() : ''
      const written = typeof item['suggestedPrompt'] === 'string' ? item['suggestedPrompt'].trim() : ''
      // 断开网址会加字，先处理再检查长度。
      const suggestedPrompt = manifest.group_context ? withoutUnmentionedLinks(written, manifest) : written
      const agent = colleagues.get(agentId)
      if (!agent) throw toolPreconditionFailed(`不能推荐这位 AI 同事：${agentId || '未提供'}。只能推荐 list_colleague_agents 返回的同事`)
      if (seen.has(agentId)) throw toolPreconditionFailed(`同一次推荐中重复出现：${agent.name}`)
      if (!reason || reason.length > MAX_REASON_LENGTH) throw toolPreconditionFailed(`推荐理由须为 1～${MAX_REASON_LENGTH} 个字`)
      if (suggestedPrompt.length > MAX_SUGGESTED_PROMPT_LENGTH) throw toolPreconditionFailed(`发给同事的问题不超过 ${MAX_SUGGESTED_PROMPT_LENGTH} 个字`)
      const privateOnly = Boolean(manifest.group_context) && item['privateOnly'] === true
      if (manifest.group_context) {
        if (!suggestedPrompt) throw toolPreconditionFailed(`请为 ${agent.name} 写 suggestedPrompt：不看群聊也能看懂的完整问题`)
        if (privateOnly && !agent.canChatPrivately) throw toolPreconditionFailed(`发问人不能使用 ${agent.name}，涉及个人信息的问题不能推荐它；改为推荐 canChatPrivately 为 true 的同事，没有就如实说明`)
      }
      seen.add(agentId)
      return { agent, reason, privateOnly, suggestedPrompt: suggestedPrompt || null }
    })
    assertAlive(signal)
    await this.database.begin(async transaction => {
      await transaction`delete from agent_recommendations where tenant_id = ${tenantId} and attempt_id = ${manifest.attempt_id}`
      for (const [index, { agent, reason, suggestedPrompt, privateOnly }] of recommendations.entries()) {
        await transaction`
          insert into agent_recommendations (
            id, tenant_id, run_id, attempt_id, session_id, recommended_for_user_id,
            source_agent_version_id, agent_id, reason, suggested_prompt, position, private_only
          )
          -- 推荐给原提问者：由别人代答或重试的执行，发起人不是最初问这件事的人（GC-S4）。
          select ${`agent-recommendation-${randomUUID()}`}, r.tenant_id, r.id, ${manifest.attempt_id},
                 ${manifest.session_id}, coalesce(r.original_asker_id, r.requested_by), ${manifest.agent_version_id}, ${agent.id},
                 ${reason}, ${suggestedPrompt}, ${index + 1}, ${privateOnly}
            from runs r
           where r.tenant_id = ${tenantId} and r.id = ${manifest.run_id}
        `
      }
      assertAlive(signal)
    })
    return {
      recommended: recommendations.map(({ agent }) => ({ agentId: agent.id, name: agent.name })),
      note: manifest.group_context
        ? '推荐已作为按钮显示在你的回复下方。现在结束本轮，不要替同事作答；回复只用一两句话说明为什么交给它，推荐的同事不在群里时写出它的名字。'
        : '推荐已作为卡片显示在你的回复下方；员工点击后会与该同事开始新对话，对话不会转交。',
    }
  }

  /** 群助手自动回复里的推荐（GC-S5）：与回复同一事务写入，之后与 `recommend_agents` 记录的一样显示和受理。 */
  async recordForAutoReply(transaction: DatabaseTransaction, input: {
    runId: string; sessionId: string; reason: string; agents: readonly AutoReplyRecommendation[]
  }): Promise<void> {
    for (const [index, agent] of input.agents.entries()) {
      await transaction`
        insert into agent_recommendations (
          id, tenant_id, run_id, attempt_id, session_id, recommended_for_user_id,
          source_agent_version_id, agent_id, reason, suggested_prompt, position, private_only
        )
        select ${`agent-recommendation-${randomUUID()}`}, r.tenant_id, r.id, a.id, ${input.sessionId}, r.requested_by,
               a.manifest_agent_version_id, ${agent.agentId}, ${headOf(input.reason, MAX_REASON_LENGTH)}, ${agent.suggestedPrompt},
               ${index + 1}, ${agent.privateOnly}
          from runs r join run_attempts a on a.tenant_id = r.tenant_id and a.id = r.current_attempt_id
         where r.tenant_id = ${tenantId} and r.id = ${input.runId}
      `
    }
  }

  /**
   * 会话详情的推荐卡片：只取各 Run 当前 Attempt 的记录（重试不重复出现旧卡片），
   * 按查看者当前可用的同事重新计算 available。
   */
  async loadForRuns(runIds: string[], viewerUserId: string): Promise<AgentRecommendationView[]> {
    if (!runIds.length) return []
    const rows = await this.database<Array<{ id: string; runId: string; agentId: string; reason: string; suggestedPrompt: string | null; name: string | null; description: string | null }>>`
      select rec.id, rec.run_id as "runId", rec.agent_id as "agentId", rec.reason, rec.suggested_prompt as "suggestedPrompt",
             av.agent_spec #>> '{metadata,name}' as name, av.agent_spec #>> '{metadata,description}' as description
        from agent_recommendations rec
        join runs r on r.tenant_id = rec.tenant_id and r.id = rec.run_id and r.current_attempt_id = rec.attempt_id
        join agents a on a.tenant_id = rec.tenant_id and a.id = rec.agent_id
        left join agent_versions av on av.tenant_id = a.tenant_id and av.id = a.active_version_id
       where rec.tenant_id = ${tenantId} and rec.run_id = any(${runIds})
         and rec.recommended_for_user_id = ${viewerUserId}
       order by r.created_at, rec.position
    `
    if (!rows.length) return []
    const usable = await this.usableAgentIds(viewerUserId)
    return rows.map(row => ({
      id: row.id,
      runId: row.runId,
      agentId: row.agentId,
      name: row.name ?? 'AI 同事',
      description: row.description ?? '',
      reason: row.reason,
      ...(row.suggestedPrompt ? { suggestedPrompt: row.suggestedPrompt } : {}),
      available: usable.has(row.agentId),
    }))
  }

  /**
   * 群聊时间线的推荐（GC-S4）：各 Run 当前 Attempt 的推荐，执行正常结束后才出现，按查看者决定按钮。
   * 预填内容只给原提问者。
   */
  async loadForGroup(runIds: string[], viewerUserId: string): Promise<Array<{
    runId: string
    replyMessageId: string | null
    recommendations: GroupRecommendationView[]
  }>> {
    if (!runIds.length) return []
    const rows = await this.selectGroup(this.database`rec.run_id = any(${runIds})`)
    if (!rows.length) return []
    const usable = await this.usableAgentIds(viewerUserId)
    const byRun = new Map<string, { runId: string; replyMessageId: string | null; recommendations: GroupRecommendationView[] }>()
    for (const row of rows) {
      const handedOffBy = row.handedOffUserId ? { userId: row.handedOffUserId, userName: row.handedOffUserName ?? '成员' } : null
      const inGroup = row.agentMemberId !== null && !row.privateOnly
      const action = handedOffBy || !usable.has(row.agentId) ? null
        : inGroup ? (row.handedOff ? null : 'handoff')
          : row.askerUserId === viewerUserId ? 'chat' : null
      if (!action && !handedOffBy) continue
      const run = byRun.get(row.runId) ?? { runId: row.runId, replyMessageId: row.replyMessageId, recommendations: [] }
      run.recommendations.push({
        id: row.id,
        agentId: row.agentId,
        name: row.agentName,
        action,
        ...(action === 'chat' && row.suggestedPrompt ? { suggestedPrompt: row.suggestedPrompt } : {}),
        handedOffBy,
      })
      byRun.set(row.runId, run)
    }
    return [...byRun.values()]
  }

  async findForGroup(recommendationId: string): Promise<GroupRecommendation | null> {
    const [row] = await this.selectGroup(this.database`rec.id = ${recommendationId}`)
    return row ?? null
  }

  /**
   * 受理“交给它”：锁住同一次推荐的全部同事，还没有交给任何一位时，在同一事务里建立执行并记下是谁交的；已经交出时
   * 返回 null。`createRun` 收到这一位上次没执行成的执行（没有时为 null），用来得到不同的幂等键。
   */
  async acceptHandoff<T extends { id: string }>(
    input: { recommendationId: string; userId: string },
    createRun: (transaction: DatabaseTransaction, previousRunId: string | null) => Promise<T>,
  ): Promise<T | null> {
    let accepted: T | null = null
    await this.database.begin(async (transaction) => {
      // 先取得行锁，再用新的语句读取状态：等锁期间别人受理的执行也能读到。按固定顺序加锁，同时点不同的同事不会互相等待。
      await transaction`
        select id from agent_recommendations
         where tenant_id = ${tenantId}
           and attempt_id = (select attempt_id from agent_recommendations where tenant_id = ${tenantId} and id = ${input.recommendationId})
         order by id for update
      `
      const [row] = await transaction<Array<{ handedOff: boolean; previousRunId: string | null }>>`
        select ${handedOff(transaction)} as "handedOff", rec.handoff_run_id as "previousRunId"
          from agent_recommendations rec
          join runs r on r.tenant_id = rec.tenant_id and r.id = rec.run_id and r.current_attempt_id = rec.attempt_id
            and r.status = 'succeeded' and r.removed_at is null
         where rec.tenant_id = ${tenantId} and rec.id = ${input.recommendationId} and not rec.private_only
      `
      if (!row || row.handedOff) return
      const run = await createRun(transaction, row.previousRunId)
      await transaction`
        update agent_recommendations
           set handoff_run_id = ${run.id}, handed_off_by_user_id = ${input.userId}, handed_off_at = now()
         where tenant_id = ${tenantId} and id = ${input.recommendationId}
      `
      accepted = run
    })
    return accepted
  }

  private selectGroup(condition: ReturnType<DatabaseClient>) {
    const accepted = runAcceptedSql(this.database, 'rec', 'handoff_run_id')
    return this.database<GroupRecommendationRow[]>`
      select rec.id, rec.run_id as "runId", rec.agent_id as "agentId", a.name as "agentName",
             rec.suggested_prompt as "suggestedPrompt", rec.private_only as "privateOnly",
             rec.recommended_for_user_id as "askerUserId", s.workspace_id as "workspaceId", s.id as "sessionId",
             ${handedOff(this.database)} as "handedOff",
             case when ${accepted} then rec.handed_off_by_user_id end as "handedOffUserId",
             handler.display_name as "handedOffUserName",
             (select wam.id from workspace_agent_members wam
                join agent_versions wav on wav.tenant_id = wam.tenant_id and wav.id = wam.agent_version_id and wav.status = 'published'
               where wam.tenant_id = rec.tenant_id and wam.workspace_id = s.workspace_id and wam.agent_id = rec.agent_id
                 and wam.status = 'available' and a.status = 'published') as "agentMemberId",
             (select m.id from messages m
               where m.tenant_id = rec.tenant_id and m.run_id = rec.run_id and m.role = 'assistant'
               order by m.created_at desc, m.id desc limit 1) as "replyMessageId"
        from agent_recommendations rec
        join runs r on r.tenant_id = rec.tenant_id and r.id = rec.run_id and r.current_attempt_id = rec.attempt_id
          and r.status = 'succeeded' and r.removed_at is null
        -- 自动回复的执行不绑定会话，推荐记着它写入的那段讨论（GC-S5）。
        join sessions s on s.tenant_id = r.tenant_id and s.id = coalesce(r.session_id, rec.session_id)
        join workspaces w on w.tenant_id = s.tenant_id and w.id = s.workspace_id and w.workspace_type = 'team'
        join agents a on a.tenant_id = rec.tenant_id and a.id = rec.agent_id
        left join users handler on handler.tenant_id = rec.tenant_id and handler.id = rec.handed_off_by_user_id
       where rec.tenant_id = ${tenantId} and ${condition}
       order by r.created_at, r.id, rec.position
    `
  }

  private async colleaguesFor(manifest: RuntimeManifest): Promise<Colleague[]> {
    if (manifest.purpose) throw toolPreconditionFailed('推荐 AI 同事只用于员工发起的对话')
    if (manifest.group_context) return this.groupColleaguesFor(manifest)
    const userId = manifest.user_context.user_id
    const context = await this.authorization.authorizeWorkbench({ userId })
    const [current] = manifest.agent_version_id
      ? await this.database<{ agentId: string }[]>`
          select agent_id as "agentId" from agent_versions
           where tenant_id = ${tenantId} and id = ${manifest.agent_version_id}
        `
      : []
    const agents = await this.agents.listWorkbenchAgents(userId, context.roleIds)
    return agents.filter(agent => agent.id !== current?.agentId).map(agent => ({ ...agent, inGroup: false, canChatPrivately: true }))
  }

  private async groupColleaguesFor(manifest: RuntimeManifest): Promise<Colleague[]> {
    const [run] = await this.database<{ workspaceId: string; askerUserId: string; agentId: string | null }[]>`
      select s.workspace_id as "workspaceId", coalesce(r.original_asker_id, r.requested_by) as "askerUserId",
             (select agent_id from agent_versions av
               where av.tenant_id = r.tenant_id and av.id = ${manifest.agent_version_id ?? null}) as "agentId"
        from runs r join sessions s on s.tenant_id = r.tenant_id and s.id = r.session_id
       where r.tenant_id = ${tenantId} and r.id = ${manifest.run_id}
    `
    if (!run) throw toolPreconditionFailed('本次执行不在群聊中')
    return this.colleaguesInGroup(run)
  }

  /** 群聊：群里可用的 Agent 在前，之后是只有原提问者能用的；都不含本 Agent。 */
  async colleaguesInGroup(run: { workspaceId: string; askerUserId: string; agentId: string | null }): Promise<Colleague[]> {
    const usable = await this.usableAgents(run.askerUserId)
    const usableIds = new Set(usable.map(agent => agent.id))
    const members = await this.database<Array<Pick<Colleague, 'id' | 'name' | 'description' | 'examplePrompts'>>>`
      select a.id, a.name, av.agent_spec #>> '{metadata,description}' as description,
             coalesce(av.agent_spec #> '{catalog,examplePrompts}', '[]'::jsonb) as "examplePrompts"
        from workspace_agent_members wam
        join agents a on a.tenant_id = wam.tenant_id and a.id = wam.agent_id and a.status = 'published'
        join agent_versions av on av.tenant_id = wam.tenant_id and av.id = wam.agent_version_id and av.status = 'published'
       where wam.tenant_id = ${tenantId} and wam.workspace_id = ${run.workspaceId} and wam.status = 'available'
       order by wam.created_at, wam.id
    `
    const memberIds = new Set(members.map(agent => agent.id))
    return [
      ...members.map(agent => ({ ...agent, inGroup: true, canChatPrivately: usableIds.has(agent.id) })),
      ...usable.filter(agent => !memberIds.has(agent.id)).map(agent => ({ ...agent, inGroup: false, canChatPrivately: true })),
    ].filter(agent => agent.id !== run.agentId)
  }

  private async usableAgentIds(userId: string): Promise<Set<string>> {
    return new Set((await this.usableAgents(userId)).map(agent => agent.id))
  }

  private async usableAgents(userId: string) {
    try {
      const context = await this.authorization.authorizeWorkbench({ userId })
      return await this.agents.listWorkbenchAgents(userId, context.roleIds)
    } catch (error) {
      // 这位员工已失去工作台权限：一律不可用；基础设施故障照常抛出，不伪装成不可用。
      if (isAuthorizationDenial(error)) return []
      throw error
    }
  }
}

/** 推荐 `rec` 所在的那一次推荐已经交给其中一位。 */
function handedOff(sql: DatabaseClient | DatabaseTransaction) {
  return sql`exists (
    select 1 from agent_recommendations grouped
     where grouped.tenant_id = rec.tenant_id and grouped.attempt_id = rec.attempt_id
       and ${runAcceptedSql(sql, 'grouped', 'handoff_run_id')}
  )`
}

function assertAlive(signal: AbortSignal | undefined) {
  if (signal?.aborted) throw new PlatformToolError({ status: 409, code: 'TOOL_CANCELLED', message: '工具调用已取消' })
}
