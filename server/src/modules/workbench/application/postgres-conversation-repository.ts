import { tenantId } from '../../../domain/tenant.ts'
import { randomUUID } from 'node:crypto'

import type { AgentPlanView, AgentRecommendationView, AgentUserQuestionView, ChatMessage, McpSkipView, RunStep, SkillDraftView, TaskRun, TaskRunError } from '../../../domain/types.ts'
import { deriveTaskResult, type TaskResult, type TaskResultEvidence, type TaskResultOutcome } from '../../../domain/task-result.ts'
import type { DatabaseClient, DatabaseTransaction } from '../../../infrastructure/postgres/database.ts'
import type postgres from 'postgres'
import type { JsonObject, RunState } from '../../../domain/run-state.ts'
import { PostgresWorkspaceService, readableWorkspacePredicate } from './postgres-workspace-service.ts'
import { authorizationDenied, requestInvalid, workspaceAccessDenied } from '../../../domain/authorization-errors.ts'
import { workspaceStateConflict } from './workspace-state-conflict-error.ts'
import { recordMentions } from './message-mentions.ts'
import {
  artifactTextPreviewColumns,
  artifactTextPreviewJoinSql,
  artifactTextPreviewSelectSql,
  withTextPreview,
  type ArtifactTextPreviewState,
  TEXT_EXTRACTOR_VERSIONS,
} from './artifact-text-preview.ts'
import { notFound, stateConflict } from '../../../domain/request-errors.ts'
import { quotedMessage, tailOf, type ContextMessage, type HistoryMessage, type MessagePosition, type QuotedMessage, type StoredConversationSummary } from '../../../domain/conversation-context.ts'
import { groupDiscussionPredicate } from '../../notification/group-discussion.ts'
import { visibleBaseIdsSql } from '../../knowledge/knowledge-access.ts'
import { RECONCILED_RECEIPT_KEY } from '../../task/task-types.ts'
import { stripCitationFooters } from '../../../domain/citation-footer.ts'
import { formatHourMinuteZh, formatMonthDayTimeZh } from '../../../domain/date-format.ts'
import { notifyWorkspaceActivity } from '../../../infrastructure/events/workspace-activity-notifier.ts'

const conversationHistoryMessageLimit = 12
const conversationHistoryCharacterLimit = 24_000
/** SSE 活动轮询跟踪的最近活跃会话数上限（评审 M8 查询边界）。 */
const workspaceSessionActivitySessionLimit = 500
/** 共享线程一次返回的最近消息数上限（评审 M8 查询边界）。 */
const sessionThreadMessageLimit = 500
/**
 * SSE 归档增量 id 集上限（二审残留）：客户端 since 水位线可由请求方给出
 * 任意早的时刻，归档集必须自身有界——超出上限的更老归档由客户端全量
 * resync 兜底，不做无界扫描。
 */
const workspaceSessionArchivedIdsLimit = 2000

interface SessionRow {
  id: string
  workspaceId: string
  workspaceType: 'personal' | 'team'
  workspaceStatus: 'active' | 'archived'
  /** TW-10：团队讨论会话可为 null（首次 @Agent 前不绑定 Agent）。 */
  agentVersionId: string | null
  createdBy: string
  selectedSkillVersionId: string | null
  selectedSkillReference?: string | null
  title: string
  createdAt: Date
}

type WorkbenchSession = Omit<SessionRow, 'createdAt'> & { createdAt: string }
interface AdminSession {
  id: string
  title: string
  createdAt: string
  workspaceId: null
  agentVersionId: null
  selectedSkillVersionId: null
  selectedSkillReference: null
}

interface TaskRow {
  knowledgeUnavailable: boolean
  id: string
  sessionId: string
  status: RunState
  currentAttemptId: string | null
  createdAt: Date
  updatedAt: Date
  title: string
  workspaceId: string
  workspaceName: string
  workspaceType: 'personal' | 'team'
  workspaceStatus: 'active' | 'archived'
  /** TW-10：取当前 Attempt Manifest 记录的 Agent 版本（团队会话逐消息绑定）。 */
  agentVersion: string | null
  agentName: string | null
  owner: string
  requestedBy: string
  errorCode: string | null
  selectedSkillId: string | null
  selectedSkillName: string | null
  selectedSkillVersion: string | null
  /** 已停止的 Run：请求停止的员工姓名（系统撤权取消为 null）。 */
  stoppedByName: string | null
}

/** One Session summary row for the team history list (no message bodies). */
export interface WorkspaceSessionSummary {
  sessionId: string
  title: string
  creatorId: string
  creatorName: string
  lastActiveAt: string
  runCount: number
  latestRun: { id: string; status: RunState } | null
}

/** 团队历史列表的一行：另带所属项目任务（任务线程），普通讨论为 null。 */
export interface TeamSessionSummary extends WorkspaceSessionSummary {
  projectTaskId: string | null
}

export interface WorkspaceSessionPage {
  items: TeamSessionSummary[]
  nextCursor: string | null
}

export interface UserSessionSummary extends WorkspaceSessionSummary {
  workspaceId: string
  workspaceName: string
  workspaceType: 'personal' | 'team'
  workspaceStatus: 'active' | 'archived'
  canContinue: boolean
  canRemove: boolean
  /** 单聊对话的 AI 同事（历史对话据此显示名称并直接进入单聊）；群组对话为 null。 */
  agent: { id: string; name: string } | null
}

/** 按轮删除的结果：removedMessageIds 为空表示这一轮此前已删除或会话已归档（幂等）。 */
export interface RemovedRound {
  sessionId: string
  workspaceId: string
  runId: string | null
  removedMessageIds: string[]
  title: string
  sessionArchived: boolean
}

export interface UserSessionQuery {
  actorUserId: string
  scope?: 'personal' | 'team' | 'all'
  query?: string
  cursor?: string
  limit?: number
}

interface MessageRow {
  notSentToModel?: boolean
  id: string
  role: 'user' | 'assistant'
  content: string
  createdAt: Date
  runId: string | null
  /** TW-10 共享讨论：用户消息的作者（历史消息回退为会话创建者）。 */
  senderId: string | null
  senderName: string | null
  /** 该消息所属 Run 的发起人与执行 Agent（@ 触发归因，assistant 消息用）。 */
  runRequesterId: string | null
  runRequesterName: string | null
  agentName: string | null
  /** D38：该消息登记了提醒的同事。 */
  mentionedUserIds: string[]
}

/** 交给模型的消息行：团队空间另有发言人与发送时间。 */
interface AttributedMessageRow {
  role: 'user' | 'assistant'
  content: string
  team: boolean | null
  /** 员工消息为发言人姓名，Agent 消息为 Agent 名称。 */
  senderName: string | null
  createdAt: string
}

/** 发言人与时间单独成字段，不拼进正文，避免模型照抄；个人与管理会话不带这两项。 */
function toHistoryMessage(row: AttributedMessageRow): HistoryMessage {
  return {
    role: row.role,
    ...(row.team && row.senderName?.trim() ? { sender: row.senderName } : {}),
    ...(row.team ? { sent_at: new Date(row.createdAt).toISOString() } : {}),
    content: row.content,
  }
}

interface EventRow {
  id: string
  eventType: string
  displayMessage: string | null
  /** I-06：终态遥测与截断/中断标记的证据来源。 */
  safeMetadata: JsonObject
  occurredAt: Date
}

interface ToolAuditRow {
  id: string
  parameterSummary: JsonObject
  result: 'success' | 'failed' | 'blocked'
  occurredAt: Date
}

interface ArtifactRow {
  id: string
  artifactVersionId: string
  name: string
  artifactType: 'xlsx' | 'docx' | 'pptx' | 'pdf' | 'png' | 'jpg' | 'markdown' | 'csv' | 'text' | 'html'
  version: number
  sizeBytes: string | number
  createdAt: Date
  workspaceId: string
  fileId: string
  canReference: boolean
  textPreview: ArtifactTextPreviewState | null
  textPreviewError: string | null
}

interface SourceRow {
  id: string
  title: string
  fileName: string
  knowledgeBaseName: string
  updatedAt: Date
  excerpt: string
}

interface AttachmentRow {
  runId: string
  name: string
}

/** 会话详情读取推荐卡片的端口（实现见 agent 模块的推荐服务）。 */
/** 功能规则 5.6：草稿卡片只给提交人本人看。 */
export interface SkillDraftReader {
  loadForRuns(runIds: string[], viewerUserId: string): Promise<SkillDraftView[]>
}

export interface AgentRecommendationReader {
  loadForRuns(runIds: string[], viewerUserId: string): Promise<AgentRecommendationView[]>
}

export interface AgentUserQuestionReader {
  loadForRuns(runIds: string[], viewerUserId: string): Promise<AgentUserQuestionView[]>
  /** 这次执行提出的问题与选项；引用 Agent 的提问时附在原文后面（GC-S3）。 */
  describeForRun(runId: string): Promise<string | null>
}

export interface AgentPlanReader {
  loadForRuns(runIds: string[], viewerUserId: string): Promise<AgentPlanView[]>
}

export interface McpSkipReader {
  loadForRuns(runIds: string[], viewerUserId: string): Promise<McpSkipView[]>
}

/** 群聊提问及并入它的提问（{@link PostgresConversationRepository.getGroupQuestion}）。 */
export interface GroupQuestionInput {
  agentMemberId: string
  textLength: number
  fileIds: string[]
  quotedMessageIds: string[]
  carriesFiles: boolean
}

/** 见 `getRunOrigin`。 */
export interface RunOrigin {
  askerId: string
  questionMessageId: string | null
  replyToMessageId: string | null
  answererId: string | null
  /** 由“交给它”（GC-S4）发起：并入的消息就是原问题。 */
  handedOff: boolean
}

export class PostgresConversationRepository {
  private readonly database: DatabaseClient
  private readonly workspaces: PostgresWorkspaceService
  private recommendations?: AgentRecommendationReader
  private skillDrafts?: SkillDraftReader
  private userQuestions?: AgentUserQuestionReader
  private plans?: AgentPlanReader
  private mcpSkips?: McpSkipReader

  constructor(database: DatabaseClient, workspaces = new PostgresWorkspaceService(database)) {
    this.database = database
    this.workspaces = workspaces
  }

  /** 功能规则 2.4：会话详情装载推荐卡片。生产组装时接入；测试替身未接时详情不含推荐。 */
  setSkillDraftReader(reader: SkillDraftReader) {
    this.skillDrafts = reader
  }

  setRecommendationReader(reader: AgentRecommendationReader) {
    this.recommendations = reader
  }

  /** 功能规则 2.5：会话详情装载提问卡片。生产组装时接入；测试替身未接时详情不含提问。 */
  setUserQuestionReader(reader: AgentUserQuestionReader) {
    this.userQuestions = reader
  }

  /** 功能规则 2.6：会话详情装载计划卡片。生产组装时接入；测试替身未接时详情不含计划。 */
  setPlanReader(reader: AgentPlanReader) {
    this.plans = reader
  }

  /** MCP 员工个人授权方案 5.2：会话详情装载没有加载的个人授权 Connector。测试替身未接时详情不含。 */
  setMcpSkipReader(reader: McpSkipReader) {
    this.mcpSkips = reader
  }

  /**
   * Whether an artifact version (`a`, file `f`) can be attached to a later message: clean, not removed,
   * and either with extracted text, or a binary artifact whose original the execution container mounts
   * (execution isolation 2b-4; the container is always required, plan 4.9). Mirrors the content service's
   * runtime file readiness.
   */
  private canReferenceSql() {
    return this.database`(f.scan_status = 'clean' and f.removed_at is null and (
      exists (
        select 1 from file_extractions fe
         where fe.tenant_id = f.tenant_id and fe.file_id = f.id
           and fe.status = 'succeeded' and fe.extractor_version = any(${TEXT_EXTRACTOR_VERSIONS})
      )
      or a.artifact_type in ('xlsx', 'docx', 'pptx', 'pdf', 'png', 'jpg')
    ))`
  }

  async resolveWorkspaceId(workspaceId: string | null | undefined, userId: string) {
    return (await this.workspaces.resolveAccessibleWorkspace(workspaceId, userId)).id
  }

  async createSession(input: {
    userId: string
    title: string
    workspaceId?: string
    /** TW-10：显式传 null 表示团队讨论会话不绑定 Agent；省略沿用默认助手。 */
    agentVersionId?: string | null
    selectedSkillVersionId?: string
  }, tx?: DatabaseTransaction) {
    const id = `session-${randomUUID()}`
    const agentVersionId = input.agentVersionId === null
      ? null
      : input.agentVersionId ?? 'agent-version-dsh-work-assistant-1'
    const workspaceId = await this.resolveWorkspaceId(input.workspaceId, input.userId)
    const insertSession = async (db: DatabaseClient | DatabaseTransaction) => {
      const [row] = await db<SessionRow[]>`
        insert into sessions (
          id, tenant_id, workspace_id, created_by, agent_version_id, selected_skill_version_id, title, status
        ) values (
          ${id}, ${tenantId}, ${workspaceId}, ${input.userId}, ${agentVersionId}, ${input.selectedSkillVersionId ?? null},
          ${truncateTitle(input.title)}, 'active'
        )
        returning id, workspace_id as "workspaceId", agent_version_id as "agentVersionId",
                  selected_skill_version_id as "selectedSkillVersionId",
                  title, created_at as "createdAt"
      `
      if (!row) throw new Error('Session 创建失败')
      return {
        id: row.id,
        workspaceId: row.workspaceId,
        agentVersionId: row.agentVersionId,
        title: row.title,
        createdAt: row.createdAt.toISOString(),
      }
    }
    // 评审高2：团队会话的 INSERT 必须与「空间活跃 + 仍是成员」的复核
    // 在同一个空间锁事务里完成，否则预检到插入之间归档/撤权仍能穿透。
    // 个人空间保持本人规则不变；调用方已持有事务时（自动化受理）由其自治。
    if (!tx) {
      const [workspace] = await this.database<{ type: 'personal' | 'team' }[]>`
        select workspace_type as type from workspaces
         where tenant_id = ${tenantId} and id = ${workspaceId}
      `
      if (workspace?.type === 'team') {
        const created = await this.database.begin(async transaction => {
          const [locked] = await transaction<{ id: string; status: string }[]>`
            select id, status from workspaces
             where tenant_id = ${tenantId} and id = ${workspaceId}
             for update
          `
          if (!locked || locked.status !== 'active') {
            throw workspaceAccessDenied()
          }
          const [member] = await transaction<{ role: string }[]>`
            select member_role as role from workspace_members
             where tenant_id = ${tenantId} and workspace_id = ${workspaceId}
               and user_id = ${input.userId}
          `
          if (!member) throw workspaceAccessDenied()
          return insertSession(transaction)
        })
        notifyWorkspaceActivity(workspaceId)
        return created
      }
    }
    const created = await insertSession(tx ?? this.database)
    if (!tx) notifyWorkspaceActivity(workspaceId)
    return created
  }

  /**
   * Load a session without the creator gate (TW-10). Team sessions are shared:
   * any current member may read them, so callers perform the membership/role
   * check themselves (see RunOrchestrationService.requireSessionAccess).
   * Creator-scoped paths keep using {@link requireSession}.
   */
  async findSessionRow(sessionId: string, audience: 'workbench' | 'admin' = 'workbench') {
    const [row] = await this.database<SessionRow[]>`
      select s.id, s.workspace_id as "workspaceId", s.agent_version_id as "agentVersionId",
             w.workspace_type as "workspaceType", w.status as "workspaceStatus",
             s.created_by as "createdBy",
             s.selected_skill_version_id as "selectedSkillVersionId",
             selected_skill.skill_id || '@' || selected_skill.version as "selectedSkillReference",
             s.title, s.created_at as "createdAt"
        from sessions s
        join workspaces w on w.tenant_id = s.tenant_id and w.id = s.workspace_id
        left join skill_versions selected_skill
          on selected_skill.tenant_id = s.tenant_id and selected_skill.id = s.selected_skill_version_id
       where s.tenant_id = ${tenantId} and s.id = ${sessionId}
         and s.status = 'active' and s.audience = ${audience}
    `
    return row ? { ...row, createdAt: row.createdAt.toISOString() } : null
  }

  async requireSession(sessionId: string, userId: string, audience?: 'workbench'): Promise<WorkbenchSession>
  async requireSession(sessionId: string, userId: string, audience: 'admin'): Promise<AdminSession>
  async requireSession(sessionId: string, userId: string, audience: 'workbench' | 'admin'): Promise<WorkbenchSession | AdminSession>
  async requireSession(sessionId: string, userId: string, audience: 'workbench' | 'admin' = 'workbench') {
    // Admin conversations are owned by one administrator and deliberately have
    // no Workspace/Agent binding. Do not run the workbench (TW-10) space query.
    // The caller still checks the operation's current admin role before execution.
    if (audience === 'admin') return this.requireAdminSession(sessionId, userId)

    const [row] = await this.database<SessionRow[]>`
      select s.id, s.workspace_id as "workspaceId", s.agent_version_id as "agentVersionId",
             w.workspace_type as "workspaceType", w.status as "workspaceStatus",
             s.created_by as "createdBy",
             s.selected_skill_version_id as "selectedSkillVersionId",
             selected_skill.skill_id || '@' || selected_skill.version as "selectedSkillReference",
             s.title, s.created_at as "createdAt"
        from sessions s
        join workspaces w on w.tenant_id = s.tenant_id and w.id = s.workspace_id
        left join skill_versions selected_skill
          on selected_skill.tenant_id = s.tenant_id and selected_skill.id = s.selected_skill_version_id
       where s.tenant_id = ${tenantId} and s.id = ${sessionId} and s.created_by = ${userId}
         and s.status = 'active' and s.audience = ${audience}
    `
    if (!row) throw authorizationDenied(`Session 不存在或不可访问：${sessionId}`)
    return { ...row, createdAt: row.createdAt.toISOString() }
  }

  private async requireAdminSession(sessionId: string, userId: string): Promise<AdminSession> {
    const [row] = await this.database<{ id: string; title: string; createdAt: Date }[]>`
      select s.id, s.title, s.created_at as "createdAt"
        from sessions s
        join users u on u.tenant_id = s.tenant_id and u.id = s.created_by and u.status = 'active'
        join tenants t on t.id = s.tenant_id and t.status = 'active'
       where s.tenant_id = ${tenantId} and s.id = ${sessionId}
         and s.created_by = ${userId} and s.audience = 'admin' and s.status = 'active'
         and s.workspace_id is null and s.agent_version_id is null
    `
    if (!row) throw authorizationDenied(`Session 不存在或不可访问：${sessionId}`)
    return { ...row, createdAt: row.createdAt.toISOString(), workspaceId: null,
      agentVersionId: null, selectedSkillVersionId: null, selectedSkillReference: null }
  }

  async archiveSession(sessionId: string, userId: string) {
    return this.database.begin(async (transaction) => {
      // Same lock order as Run creation: Workspace -> Session -> Run. A member
      // removal/archive cannot cross this operation after a stale UI check.
      const [workspace] = await transaction<{ id: string; status: string; type: 'personal' | 'team' }[]>`
        select w.id, w.status, w.workspace_type as type from sessions s
        join workspaces w on w.tenant_id = s.tenant_id and w.id = s.workspace_id
         where s.tenant_id = ${tenantId} and s.id = ${sessionId}
           and s.created_by = ${userId} and s.audience = 'workbench'
         for update of w
      `
      if (!workspace) throw authorizationDenied('Session 不存在或不可访问')
      await this.requireWritableWorkspace(workspace.id, userId, transaction)
      // 移除共享会话改变全队入口，属团队写入而非个人隐藏：团队会话的创建者
      // 还必须仍是成员，在空间锁内单独复核——成员移出与归档都在锁序内串行化。
      if (workspace.type === 'team') {
        const [membership] = await transaction<{ role: string }[]>`
          select member_role as role
            from workspace_members
           where tenant_id = ${tenantId}
             and workspace_id = ${workspace.id}
             and user_id = ${userId}
        `
        if (!membership) {
          throw authorizationDenied('当前空间身份没有权限移除该共享会话')
        }
      }
      const [session] = await transaction<{ id: string; title: string; workspaceId: string; status: string }[]>`
        select id, title, workspace_id as "workspaceId", status from sessions
         where tenant_id = ${tenantId} and id = ${sessionId} and created_by = ${userId}
           and audience = 'workbench' and status in ('active', 'archived')
         for update
      `
      if (!session) throw authorizationDenied(`Session 不存在或不可访问：${sessionId}`)
      // 移除会话改变历史入口可见性，属写入：归档团队空间保持只读。
      // 这里不会删除消息、Run 或文件；个人内容按独立保留策略管理。
      if (session.status === 'archived') return { sessionId: session.id, title: session.title,
        archived: true as const, removedFromHistory: true as const, physicalDeletion: false as const }

      await this.archiveLockedSessions(transaction, [sessionId], session.workspaceId)
      return { sessionId: session.id, title: session.title, workspaceId: session.workspaceId,
        archived: true as const, removedFromHistory: true as const, physicalDeletion: false as const }
    }).then(({ workspaceId, ...rest }) => {
      notifyWorkspaceActivity(workspaceId)
      return rest
    })
  }

  /**
   * 归档已在锁内（Workspace → Session）的会话：仍有运行中的 Run 时拒绝。移除对话、删除最后一轮与
   * 删除 AI 同事全部对话共用，调用方先完成锁定与写入校验。
   */
  private async archiveLockedSessions(transaction: DatabaseTransaction, sessionIds: string[], workspaceId: string) {
    if (!sessionIds.length) return
    const [activeRun] = await transaction<{ id: string }[]>`
      select id from runs
       where tenant_id = ${tenantId} and session_id = any(${sessionIds}::text[])
         and status in ('queued', 'running', 'waiting', 'cancel_requested')
       limit 1
    `
    if (activeRun) throw stateConflict('对话当前状态不能删除：仍有运行正在执行，请先停止当前运行')

    await transaction`
      update sessions set status = 'archived', last_active_at = now()
       where tenant_id = ${tenantId} and id = any(${sessionIds}::text[])
    `
    // M-R4：归档对 SSE 是「提交后可见」的变更——last_active_at 用 now()
    // 记的是事务开始时间，晚提交时可能早于观察者的水位线。同一事务里
    //  bump 空间修订号：修订号只在提交后递增，作为与归档一致的变更信号
    // 触发订阅方做无时间过滤的补扫，同时顺带收紧读轨缓存有效期。
    await transaction`
      update workspaces set team_auth_revision = team_auth_revision + 1
       where tenant_id = ${tenantId} and id = ${workspaceId}
    `
  }

  /**
   * 对话删除（CD-S1）：删除个人对话里的一轮——该消息所属 Run 的提问与全部回答；没有 Run 的消息
   * （数据防护拦下的提问）只删它自己。逻辑删除，管理端排障与审计不受影响。
   * 锁序 Workspace → Session → Run；该轮 Run 仍在运行时拒绝。会话历史修订号加一，使旧摘要失效。
   * 删的是标题来源那一轮且标题未改过时，标题换成剩下最早一轮的提问；一轮不剩时归档会话。
   * 已删除的消息或已归档的会话按幂等成功处理。
   */
  async removeRound(input: { sessionId: string; messageId: string; userId: string }): Promise<RemovedRound> {
    const { sessionId, messageId, userId } = input
    return this.database.begin(async (transaction) => {
      const [workspace] = await transaction<{ id: string; type: 'personal' | 'team' }[]>`
        select w.id, w.workspace_type as type from sessions s
        join workspaces w on w.tenant_id = s.tenant_id and w.id = s.workspace_id
         where s.tenant_id = ${tenantId} and s.id = ${sessionId}
           and s.created_by = ${userId} and s.audience = 'workbench'
         for update of w
      `
      if (!workspace) throw authorizationDenied('Session 不存在或不可访问')
      if (workspace.type !== 'personal') throw authorizationDenied('群组里的对话不能删除单轮')
      await this.requireWritableWorkspace(workspace.id, userId, transaction)
      const [session] = await transaction<{ title: string; status: string }[]>`
        select title, status from sessions
         where tenant_id = ${tenantId} and id = ${sessionId} and created_by = ${userId}
           and audience = 'workbench' and status in ('active', 'archived')
         for update
      `
      if (!session) throw authorizationDenied(`Session 不存在或不可访问：${sessionId}`)
      const unchanged = { sessionId, workspaceId: workspace.id, removedMessageIds: [] as string[],
        title: session.title, sessionArchived: session.status === 'archived', runId: null as string | null }
      if (session.status === 'archived') return unchanged

      const [message] = await transaction<{ runId: string | null; removed: boolean }[]>`
        select run_id as "runId", removed_at is not null as removed from messages
         where tenant_id = ${tenantId} and session_id = ${sessionId} and id = ${messageId}
           and role in ('user', 'assistant')
      `
      if (!message) throw notFound('消息不存在')
      if (message.removed) return { ...unchanged, runId: message.runId }

      // 标题来源：删除前最早一条未删除、未被拦下的提问（被拦下的提问从不做标题）。
      const [titleSource] = await transaction<{ id: string; content: string }[]>`
        select id, content from messages
         where tenant_id = ${tenantId} and session_id = ${sessionId}
           and role = 'user' and removed_at is null and not not_sent_to_model
         order by created_at, id limit 1
      `

      let removed: { id: string }[]
      if (message.runId) {
        const [run] = await transaction<{ status: RunState }[]>`
          select status from runs
           where tenant_id = ${tenantId} and id = ${message.runId} and session_id = ${sessionId}
           for update
        `
        if (run && ['queued', 'running', 'waiting', 'cancel_requested'].includes(run.status)) {
          throw stateConflict('这一轮还在运行，请先停止')
        }
        removed = await transaction<{ id: string }[]>`
          update messages set removed_at = now(), removed_by = ${userId}
           where tenant_id = ${tenantId} and session_id = ${sessionId}
             and run_id = ${message.runId} and removed_at is null
          returning id
        `
        await transaction`
          update runs set removed_at = now()
           where tenant_id = ${tenantId} and id = ${message.runId} and removed_at is null
        `
      } else {
        removed = await transaction<{ id: string }[]>`
          update messages set removed_at = now(), removed_by = ${userId}
           where tenant_id = ${tenantId} and id = ${messageId} and removed_at is null
          returning id
        `
      }
      await transaction`
        update sessions set history_revision = history_revision + 1
         where tenant_id = ${tenantId} and id = ${sessionId}
      `

      const [remaining] = await transaction<{ visible: number; content: string | null }[]>`
        select count(*)::integer as visible,
               (select content from messages
                 where tenant_id = ${tenantId} and session_id = ${sessionId}
                   and role = 'user' and removed_at is null and not not_sent_to_model
                 order by created_at, id limit 1) as content
          from messages
         where tenant_id = ${tenantId} and session_id = ${sessionId}
           and role = 'user' and removed_at is null
      `
      let title = session.title
      const removedIds = new Set(removed.map(row => row.id))
      if (titleSource && removedIds.has(titleSource.id) && session.title === truncateTitle(titleSource.content)
        && remaining && remaining.visible > 0) {
        // 数据防护拦下的提问可能含机密，不拿来做标题（同 scrubTitleDerivedFromPrompt）。
        title = remaining.content === null ? '未发送的对话' : truncateTitle(remaining.content)
        await transaction`
          update sessions set title = ${title}
           where tenant_id = ${tenantId} and id = ${sessionId}
        `
      }
      let sessionArchived = false
      if (!remaining || remaining.visible === 0) {
        await this.archiveLockedSessions(transaction, [sessionId], workspace.id)
        sessionArchived = true
      }
      return { sessionId, workspaceId: workspace.id, removedMessageIds: [...removedIds], title, sessionArchived,
        runId: message.runId }
    }).then(result => {
      if (result.removedMessageIds.length) notifyWorkspaceActivity(result.workspaceId)
      return result
    })
  }

  /**
   * 对话删除（CD-S1）：归档本人与这位 AI 同事的全部个人对话（任何 Agent 版本）。有一段仍在运行时
   * 整体拒绝；按会话 id 顺序加锁。没有可删的对话时返回 0（幂等）。
   */
  async archiveAgentSessions(input: { agentId: string; userId: string }): Promise<{ archivedCount: number; sessionIds: string[] }> {
    const { agentId, userId } = input
    const result = await this.database.begin(async (transaction) => {
      const workspaces = await transaction<{ id: string }[]>`
        select w.id from workspaces w
         where w.tenant_id = ${tenantId} and w.workspace_type = 'personal' and w.created_by = ${userId}
           and w.status = 'active'
         order by w.id
         for update
      `
      const archived: string[] = []
      for (const workspace of workspaces) {
        const sessions = await transaction<{ id: string }[]>`
          select s.id from sessions s
          join agent_versions av on av.tenant_id = s.tenant_id and av.id = s.agent_version_id
           where s.tenant_id = ${tenantId} and s.workspace_id = ${workspace.id}
             and s.created_by = ${userId} and s.audience = 'workbench' and s.status = 'active'
             and av.agent_id = ${agentId}
           order by s.id
           for update of s
        `
        if (!sessions.length) continue
        await this.requireWritableWorkspace(workspace.id, userId, transaction)
        const ids = sessions.map(row => row.id)
        await this.archiveLockedSessions(transaction, ids, workspace.id)
        archived.push(...ids)
      }
      return { archived, workspaceIds: workspaces.map(row => row.id) }
    })
    if (result.archived.length) for (const workspaceId of result.workspaceIds) notifyWorkspaceActivity(workspaceId)
    return { archivedCount: result.archived.length, sessionIds: result.archived }
  }

  async appendMessage(input: {
    sessionId: string
    /** 讨论消息为 null；@ 触发消息与 Agent 回复关联到 Run。 */
    runId?: string | null
    role: 'user' | 'assistant'
    content: string
    /** 用户消息作者；Agent 回复为空（归因经 runId → Run 关联）。 */
    senderUserId?: string | null
    messageId?: string
    /** D38：@ 的同事；只为现任成员登记提醒，与消息同一事务写入。 */
    mentionedUserIds?: string[]
    /** 输入预检拦截的消息：不进入会话历史（数据防护 D10）。 */
    notSentToModel?: boolean
    /** GC-S2：回复的消息；调用方已用 assertQuotableMessage 核对，或从原执行的提问带过来。 */
    replyToMessageId?: string | null
    /** GC-S3：并入提问卡片的回答；群聊里不单独显示，不计未读、不进预览。 */
    merged?: boolean
    /** GC-S4：“交给它”转出的原问题，与原消息重复，不进后续历史。 */
    handedOff?: boolean
  }) {
    const id = input.messageId ?? `message-${randomUUID()}`
    const workspaceId = await this.database.begin(async (transaction) => {
      await transaction`
        insert into messages (id, tenant_id, session_id, run_id, role, content, sender_user_id, not_sent_to_model, reply_to_message_id, merged, handed_off)
        values (${id}, ${tenantId}, ${input.sessionId}, ${input.runId ?? null}, ${input.role}, ${input.content},
                ${input.senderUserId ?? null}, ${input.notSentToModel ?? false}, ${input.replyToMessageId ?? null}, ${input.merged ?? false}, ${input.handedOff ?? false})
        on conflict (id) do nothing
      `
      const [sessionRow] = await transaction<{ workspaceId: string | null }[]>`
        update sessions set last_active_at = now()
         where tenant_id = ${tenantId} and id = ${input.sessionId}
         returning workspace_id as "workspaceId"
      `
      if (input.senderUserId && input.mentionedUserIds?.length) {
        await recordMentions(transaction, id, input.sessionId, input.senderUserId, input.mentionedUserIds)
      }
      return sessionRow?.workspaceId ?? null
    })
    notifyWorkspaceActivity(workspaceId)
    return id
  }

  /**
   * TW-10 shared-discussion commit. The orchestration-layer write check is only
   * a fast fail — this transaction takes the same workspaces → sessions lock
   * order as `archiveSession`/`createRun` and re-asserts 「空间活跃 + 会话活跃 +
   * 调用者仍是空间成员」inside the lock, so a demotion, removal or archive
   * landing between the pre-check and the commit cannot slip a message in.
   * Message insert and the activity bump commit together; a client-supplied
   * deterministic message id makes retries idempotent.
   */
  async appendDiscussionMessage(input: {
    sessionId: string
    userId: string
    content: string
    messageId: string
    /** D38：@ 的同事；只为现任成员登记提醒。 */
    mentionedUserIds?: string[]
    /** GC-S2：回复的消息，调用方已用 assertQuotableMessage 核对。 */
    replyToMessageId?: string | null
    /** 新消息写入后、同一事务内执行（如项目任务的自动推进与当前进展）；抛错时消息一并回滚。重放不执行。 */
    afterInsert?: (transaction: DatabaseTransaction) => Promise<void>
  }): Promise<{ messageId: string; created: boolean }> {
    return this.database.begin(async (transaction) => {
      const [locked] = await transaction<{
        workspaceId: string
        sessionStatus: string
      }[]>`
        select w.id as "workspaceId", s.status as "sessionStatus"
          from sessions s
          join workspaces w on w.tenant_id = s.tenant_id and w.id = s.workspace_id
         where s.tenant_id = ${tenantId} and s.id = ${input.sessionId}
           and s.audience = 'workbench' and w.workspace_type = 'team'
           and w.status = 'active'
         for update of w, s
      `
      if (!locked || locked.sessionStatus !== 'active') {
        throw authorizationDenied('Session 不存在或不可访问')
      }
      const [membership] = await transaction<{ role: string }[]>`
        select wm.member_role as role
          from workspace_members wm
          join users u on u.tenant_id = wm.tenant_id and u.id = wm.user_id and u.status = 'active'
         where wm.tenant_id = ${tenantId}
           and wm.workspace_id = ${locked.workspaceId}
           and wm.user_id = ${input.userId}
      `
      if (!membership) {
        throw authorizationDenied('当前空间身份没有权限在该会话中发言')
      }
      const [inserted] = await transaction<{ id: string }[]>`
        insert into messages (id, tenant_id, session_id, run_id, role, content, sender_user_id, reply_to_message_id)
        values (${input.messageId}, ${tenantId}, ${input.sessionId}, null, 'user', ${input.content}, ${input.userId},
                ${input.replyToMessageId ?? null})
        on conflict (id) do nothing
        returning id
      `
      if (inserted) {
        await transaction`
          update sessions set last_active_at = now()
           where tenant_id = ${tenantId} and id = ${input.sessionId}
        `
        if (input.mentionedUserIds?.length) {
          await recordMentions(transaction, input.messageId, input.sessionId, input.userId, input.mentionedUserIds)
        }
        await input.afterInsert?.(transaction)
        return { messageId: input.messageId, created: true, workspaceId: locked.workspaceId }
      }
      // 键冲突即同一次逻辑请求的重放：必须核对确实是「同会话、同发送者、
      // 同消息类型、同正文」的同一条消息（M-R2）——不能仅凭相同内容认定
      // 重放；任一维度不符都按冲突拒绝，绝不静默吞掉或归到别人名下。
      const [existing] = await transaction<{
        sessionId: string
        senderId: string | null
        role: string
        content: string
        replyToMessageId: string | null
      }[]>`
        select session_id as "sessionId", sender_user_id as "senderId", role, content, reply_to_message_id as "replyToMessageId"
          from messages
         where tenant_id = ${tenantId} and id = ${input.messageId}
      `
      if (!existing
        || existing.sessionId !== input.sessionId
        || existing.senderId !== input.userId
        || existing.role !== 'user'
        || existing.content !== input.content
        || existing.replyToMessageId !== (input.replyToMessageId ?? null)) {
        throw workspaceStateConflict('幂等键已被其他消息占用，请更换 idempotencyKey 后重试')
      }
      return { messageId: input.messageId, created: false, workspaceId: null as string | null }
    }).then(({ workspaceId, ...rest }) => {
      if (rest.created) notifyWorkspaceActivity(workspaceId)
      return rest
    })
  }

  /**
   * 会话标题默认取首条消息前 40 字。首条消息被数据防护拦截时换掉标题，
   * 否则密钥会留在会话列表里（团队会话对全组可见）。用户自己改过的标题不动。
   */
  async scrubTitleDerivedFromPrompt(sessionId: string, prompt: string): Promise<void> {
    await this.database`
      update sessions set title = '未发送的对话'
       where tenant_id = ${tenantId} and id = ${sessionId} and title = ${truncateTitle(prompt)}
    `
  }

  /** 对话删除：这一轮（Run）是否已被删除；重试前的快速拒绝，权威复核在创建 Attempt 的 Run 锁内。 */
  async isRunRemoved(runId: string) {
    const [row] = await this.database<{ removed: boolean }[]>`
      select removed_at is not null as removed from runs where tenant_id = ${tenantId} and id = ${runId}
    `
    return row?.removed ?? false
  }

  /**
   * GC-S2：核对回复的消息属于同一个群的讨论（可以在另一段讨论里），不能是任务对话或其他空间的消息。
   * 原消息已删除、所在讨论已删除或未发送给模型时仍可回复，显示与执行时说明原文不可用。
   */
  async assertQuotableMessage(messageId: string, workspaceId: string): Promise<void> {
    const [row] = await this.database<{ id: string }[]>`
      select m.id from messages m
        join sessions s on s.tenant_id = m.tenant_id and s.id = m.session_id
       where m.tenant_id = ${tenantId} and m.id = ${messageId} and m.role in ('user', 'assistant')
         and s.workspace_id = ${workspaceId} and ${groupDiscussionPredicate(this.database)}
    `
    if (!row) throw requestInvalid('只能回复本群讨论中的消息')
  }

  /** 会话是群聊里的讨论（不是任务对话）：群聊的附件延续与回复只在这里适用（GC-S2）。 */
  async isGroupDiscussion(sessionId: string): Promise<boolean> {
    const [row] = await this.database<{ id: string }[]>`
      select s.id from sessions s
       where s.tenant_id = ${tenantId} and s.id = ${sessionId} and ${groupDiscussionPredicate(this.database)}
    `
    return Boolean(row)
  }

  /**
   * GC-S2：这次执行最初由谁提问、提问时回复了哪条消息；他人重试时带到新的执行。`answererId`：由提问卡片上的回答
   * （GC-S3）或“交给它”（GC-S4）发起时是并入的消息算谁说的，重试后仍是这个人，不变成重试的人的发言；其他执行为 null。
   */
  async getRunOrigin(runId: string): Promise<RunOrigin> {
    const [row] = await this.database<RunOrigin[]>`
      select coalesce(r.original_asker_id, r.requested_by) as "askerId", question.id as "questionMessageId",
             coalesce(question.reply_to_message_id, (
               select m.reply_to_message_id from messages m
                where m.tenant_id = r.tenant_id and m.run_id in (${this.supersededRunIdsSql(runId)}) and m.role = 'user'
                  and m.reply_to_message_id is not null
                order by m.created_at desc, m.id desc limit 1
             )) as "replyToMessageId",
             case when question.merged then question.sender_user_id end as "answererId",
             coalesce(question.handed_off, false) as "handedOff"
        from runs r
        left join lateral (
          select m.id, m.reply_to_message_id, m.merged, m.sender_user_id, m.handed_off, m.created_at from messages m
           where m.tenant_id = r.tenant_id and m.run_id = r.id and m.role = 'user'
          union all
          -- 自动回复的执行没有自己的提问消息，取它所答的那条发言（GC-S5）。
          select m.id, m.reply_to_message_id, m.merged, m.sender_user_id, m.handed_off, m.created_at
            from group_auto_replies gar
            join messages m on m.tenant_id = gar.tenant_id and m.id = gar.trigger_message_id
           where gar.tenant_id = r.tenant_id and gar.run_id = r.id
           order by created_at, id limit 1
        ) question on true
       where r.tenant_id = ${tenantId} and r.id = ${runId}
    `
    if (!row) throw notFound(`Run 不存在：${runId}`)
    return row
  }

  /**
   * GC-S2：这次提问引用的原文，执行时读取。没有引用时为 null；原消息已删除、所在讨论已删除或未发送给
   * 模型时只说明不可用。Agent 回复去掉平台追加的资料页脚，与历史消息一致。
   *
   * “交给它”（GC-S4）并入的消息指向原问题，内容也是原问题：改取原问题自己引用的那条。并入本次的提问带的引用同样有效，
   * 引用了不同消息的提问不会合并。
   */
  async getRunQuotedMessage(runId: string): Promise<QuotedMessage | null> {
    const [row] = await this.database<Array<AttributedMessageRow & { available: boolean; runId: string | null }>>`
      select m.role, m.content, m.run_id as "runId", ${this.attributionColumns()},
             m.removed_at is null and not m.not_sent_to_model and s.status = 'active' as available
        from messages question
        join messages replied on replied.tenant_id = question.tenant_id and replied.id = question.reply_to_message_id
        join messages m on m.tenant_id = question.tenant_id
          and m.id = case when question.merged and replied.role = 'user' then coalesce(replied.reply_to_message_id, (
            -- 来源的提问是几条合并的：引用可能在并入的那条上。
            select merged_question.reply_to_message_id from messages merged_question
             where merged_question.tenant_id = ${tenantId} and merged_question.role = 'user' and merged_question.reply_to_message_id is not null
               and merged_question.run_id in (${this.supersededRunIdsSql(this.database`replied.run_id`)})
             order by merged_question.created_at desc limit 1
          )) else replied.id end
        ${this.attributionJoins()}
       where question.tenant_id = ${tenantId} and question.role = 'user'
         and (question.run_id = ${runId} or question.run_id in (${this.supersededRunIdsSql(runId)}))
       order by question.run_id = ${runId} desc, question.created_at desc, question.id desc
       limit 1
    `
    if (!row) return null
    if (!row.available) return { unavailable: true }
    // 提问写在卡片里，不在消息正文中：引用 Agent 的提问时附上问题与选项（GC-S3）。
    const asked = row.role === 'assistant' && row.runId ? await this.userQuestions?.describeForRun(row.runId) : null
    return quotedMessage(toHistoryMessage(row), asked)
  }

  async getRunPrompt(runId: string) {
    return (await this.getRunQuestion(runId)).content
  }

  /**
   * The Run's own user message as history carries it (sender and time in team Sessions). 自动回复的执行没有自己的提问消息，
   * 取它合并的几条发言（GC-S5）。群聊里并入本次的前几条提问按先后接在前面。
   */
  async getRunQuestion(runId: string): Promise<HistoryMessage> {
    const [question] = await this.runMessages(runId, 'user')
    if (question) {
      const earlier = await this.database<{ content: string }[]>`
        select m.content from messages m
         where m.tenant_id = ${tenantId} and m.run_id in (${this.supersededRunIdsSql(runId)}) and m.role = 'user' and m.removed_at is null
         order by m.created_at, m.id
      `
      return earlier.length ? { ...question, content: [...earlier, question].map(message => message.content).join('\n\n') } : question
    }
    const [autoReply] = await this.database<{ messageIds: string[] }[]>`
      select message_ids as "messageIds" from group_auto_replies where tenant_id = ${tenantId} and run_id = ${runId}
    `
    const said = autoReply ? await this.getMessagesByIds(autoReply.messageIds) : []
    if (!said.length) throw new Error(`Run 没有关联的用户消息：${runId}`)
    return { ...said[said.length - 1]!, content: said.map(message => message.content).join('\n') }
  }

  /** 直接或间接并入这次执行的提问的执行（群聊连续提问合并）。`runId` 也可以是外层查询的列。 */
  private supersededRunIdsSql(runId: string | ReturnType<DatabaseClient>) {
    return this.database`
      with recursive superseded as (
        select id from runs where tenant_id = ${tenantId} and superseded_by_run_id = ${runId}
        union
        select earlier.id from runs earlier
          join superseded on earlier.tenant_id = ${tenantId} and earlier.superseded_by_run_id = superseded.id
      )
      select id from superseded
    `
  }

  /**
   * 群聊里直接 @ Agent 的提问，连同已并入它的提问：合并前核对上限、轮到它时重新准备执行。`carriesFiles`：其中有没选附件也没带
   * 引用的，照常沿用本人以前的附件；它前面的提问已选过附件时，沿用的就是那几份，不再往前找。
   */
  async getGroupQuestion(runId: string): Promise<GroupQuestionInput | null> {
    const [row] = await this.database<GroupQuestionInput[]>`
      with asked as (
        select r.id, r.created_at, r.question_file_ids, m.content, m.reply_to_message_id
          from runs r
          join messages m on m.tenant_id = r.tenant_id and m.run_id = r.id and m.role = 'user' and m.removed_at is null
         where r.tenant_id = ${tenantId} and (r.id = ${runId} or r.id in (${this.supersededRunIdsSql(runId)}))
      )
      select r.question_agent_member_id as "agentMemberId",
             coalesce((select sum(length(content) + 2)::integer from asked), 0) as "textLength",
             array(select distinct file_id from asked, unnest(question_file_ids) file_id) as "fileIds",
             array(select distinct reply_to_message_id from asked where reply_to_message_id is not null) as "quotedMessageIds",
             exists (select 1 from asked where question_file_ids = '{}' and reply_to_message_id is null and not exists (
               select 1 from asked before
                where before.question_file_ids <> '{}' and (before.created_at, before.id) < (asked.created_at, asked.id)
             )) as "carriesFiles"
        from runs r
       where r.tenant_id = ${tenantId} and r.id = ${runId} and r.question_agent_member_id is not null
    `
    return row ?? null
  }

  /** 按时间顺序取这几条消息；已删除或未发送给模型的不取。 */
  async getMessagesByIds(messageIds: string[]): Promise<HistoryMessage[]> {
    const rows = await this.database<AttributedMessageRow[]>`
      select m.role, m.content, ${this.attributionColumns()}
        from messages m
        ${this.attributionJoins()}
       where m.tenant_id = ${tenantId} and m.id = any(${messageIds}) and m.removed_at is null and not m.not_sent_to_model
       order by m.created_at, m.id
    `
    return rows.map(toHistoryMessage)
  }

  /** 自动回复（GC-S5）看懂问题用的讨论：同一段讨论里，截至这几条发言的最后一条、最近的 30 条，不含它们自己。 */
  async getDiscussionBefore(messageIds: string[]): Promise<HistoryMessage[]> {
    const rows = await this.database<AttributedMessageRow[]>`
      select m.role, m.content, ${this.attributionColumns()}
        from (
          select session_id, created_at, id from messages
           where tenant_id = ${tenantId} and id = any(${messageIds}) order by created_at desc, id desc limit 1
        ) last
        join messages m on m.tenant_id = ${tenantId} and m.session_id = last.session_id
          and (m.created_at, m.id) < (last.created_at, last.id)
        ${this.attributionJoins()}
       where m.id <> all(${messageIds}) and m.role in ('user', 'assistant')
         and m.removed_at is null and not m.not_sent_to_model and not m.handed_off
         and not (m.merged and mr.current_attempt_id is null and coalesce(mr.status in ('failed', 'cancelled'), false))
       order by m.created_at desc, m.id desc limit 30
    `
    return rows.reverse().map(row => {
      const message = toHistoryMessage(row)
      return message.role === 'assistant' ? { ...message, content: stripCitationFooters(message.content) } : message
    })
  }

  /**
   * Assistant messages committed by earlier Attempts of the same Run — e.g. a
   * partial answer preserved when the Attempt timed out. Unlike
   * getConversationHistory this intentionally returns the Run's own messages
   * so a retry can continue from the confirmed partial output as ordinary
   * conversation context (not a checkpoint resume of the old Attempt).
   * 只取模型写的回答（RunEventRecorder 写入的 `message-assistant-*`）：管理助手取消、失败时平台补写的提示不是中断的回答。
   */
  async getRunAssistantOutputs(runId: string): Promise<HistoryMessage[]> {
    return this.runMessages(runId, 'assistant', this.database`and m.id like 'message-assistant-%'`)
  }

  private async runMessages(runId: string, role: 'user' | 'assistant', condition = this.database``): Promise<HistoryMessage[]> {
    const rows = await this.database<AttributedMessageRow[]>`
      select m.role, m.content, ${this.attributionColumns()}
        from messages m
        ${this.attributionJoins()}
       where m.tenant_id = ${tenantId} and m.run_id = ${runId} and m.role = ${role} ${condition}
       order by m.created_at asc, m.id asc
    `
    return rows.map(toHistoryMessage)
  }

  /**
   * 发言人与时间（{@link AttributedMessageRow}）：Agent 名与群聊时间线同一取法，与 @ 用的名称一致。
   * 由别人重试的提问仍算原提问者说的（GC-S2）；在提问卡片上代答的写明谁替谁回答（GC-S3）；没有执行的并入消息
   * 是提问者点“请协助”写下的，就是本人说的（GC-S5）。
   */
  private attributionColumns() {
    return this.database`
      (w.workspace_type = 'team') as team,
      case when m.role = 'assistant' then ag.name
           when m.merged and m.sender_user_id <> su.id then answerer.display_name || '（替 ' || su.display_name || ' 回答）'
           else su.display_name end as "senderName",
      to_char(m.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "createdAt"
    `
  }

  private attributionJoins() {
    return this.database`
      left join sessions s on s.tenant_id = m.tenant_id and s.id = m.session_id
      left join workspaces w on w.tenant_id = s.tenant_id and w.id = s.workspace_id
      left join runs mr on mr.tenant_id = m.tenant_id and mr.id = m.run_id
      left join users su on su.tenant_id = m.tenant_id
        and su.id = coalesce(mr.original_asker_id, case when not m.merged or m.run_id is null then m.sender_user_id end, mr.requested_by, s.created_by)
      left join users answerer on m.merged and answerer.tenant_id = m.tenant_id and answerer.id = m.sender_user_id
      left join run_attempts ma on ma.tenant_id = mr.tenant_id and ma.id = mr.current_attempt_id
      left join agent_versions mav on mav.tenant_id = mr.tenant_id and mav.id = ma.manifest_agent_version_id
      left join agents ag on ag.tenant_id = mav.tenant_id and ag.id = mav.agent_id
    `
  }

  /**
   * Returns the causal product-Session context that existed before a Run was
   * created. Admin Sessions belong to no workspace. The current Run is excluded so its prompt remains the single
   * authoritative `input.message`, and a retry receives the same preceding
   * conversation instead of later messages from the Session.
   */
  async getConversationHistory(sessionId: string, beforeRunId: string): Promise<HistoryMessage[]> {
    // TW-10：团队会话的讨论消息（run_id 为空）同样进入上下文窗口——@ 触发时
    // Agent 需要看到讨论语境；为区分多位发言人，团队空间里的 user 消息统一加
    // 「发送者：」前缀（个人会话发送者唯一，不加前缀以保持既有契约不变）。
    const recent = await this.database<(HistoryMessage & { senderName: string | null; team: boolean })[]>`
      select m.role, m.content, su.display_name as "senderName",
             coalesce(w.workspace_type = 'team', false) as team
        from messages m
        join runs current_run
          on current_run.tenant_id = m.tenant_id and current_run.id = ${beforeRunId}
        join sessions s on s.tenant_id = m.tenant_id and s.id = m.session_id
        left join workspaces w on w.tenant_id = s.tenant_id and w.id = s.workspace_id
        left join runs mr on mr.tenant_id = m.tenant_id and mr.id = m.run_id
        left join users su
          on su.tenant_id = m.tenant_id
         and su.id = coalesce(m.sender_user_id, mr.requested_by, s.created_by)
       where m.tenant_id = ${tenantId}
         and m.session_id = ${sessionId}
         and current_run.session_id = ${sessionId}
         and m.run_id is distinct from current_run.id
         and m.created_at < current_run.created_at
         and m.role in ('user', 'assistant')
         and not m.not_sent_to_model
         and m.removed_at is null
       order by m.created_at desc, m.id desc
       limit ${conversationHistoryMessageLimit}
    `
    let remaining = conversationHistoryCharacterLimit
    return recent.map(message => {
      // 平台追加的资料页脚不发回模型（domain/citation-footer）；整条只有页脚时保留原文。
      if (message.role === 'assistant') {
        const stripped = stripCitationFooters(message.content)
        if (stripped.trim()) message = { ...message, content: stripped }
      }
      const prefix = message.team && message.role === 'user' && message.senderName
        ? `${message.senderName}：`
        : ''
      const contentBudget = remaining - prefix.length
      const content = contentBudget > 0
        ? `${prefix}${tailOf(message.content, contentBudget)}`
        : ''
      remaining -= content.length
      return { role: message.role, content }
    }).filter(message => message.content).reverse()
  }

  /**
   * EX-02: messages of a workbench Session in chronological order, as input for
   * buildConversationContext. With `beforeRunId` only messages that existed before
   * that Run (excluding its own) are returned, like getConversationHistory. A group question that waited for the
   * same person's earlier questions to the same Agent also sees their answers, and not the questions merged into it; without
   * it the whole Session is returned (used after a Run to decide on a summary).
   * The first user message and the newest 500 messages are loaded; messages of team
   * Sessions carry the sender's name (employee or Agent) and time.
   */
  async getConversationMessages(sessionId: string, beforeRunId: string | null): Promise<ContextMessage[]> {
    const rows = await this.database<Array<AttributedMessageRow & { id: string }>>`
      with scoped as (
        select m.id, m.role, m.content, m.created_at, ${this.attributionColumns()}
          from messages m
          ${this.attributionJoins()}
          left join runs current_run
            on current_run.tenant_id = m.tenant_id and current_run.id = ${beforeRunId}
         where m.tenant_id = ${tenantId}
           and m.session_id = ${sessionId}
           and s.audience = 'workbench'
           and m.role in ('user', 'assistant')
           and not m.not_sent_to_model
           and m.removed_at is null
           -- “交给它”转出的问题在原处已有一条（GC-S4）。
           and not m.handed_off
           -- 没有开始执行的回答不算数：提问恢复可答，会有另一份回答（GC-S3）。
           and not (m.merged and mr.current_attempt_id is null and coalesce(mr.status in ('failed', 'cancelled'), false))
           and (${beforeRunId}::text is null or (
             current_run.session_id = ${sessionId}
             and m.run_id is distinct from current_run.id
             and (m.run_id is null or m.run_id not in (${this.supersededRunIdsSql(beforeRunId ?? '')}))
             and (m.created_at < current_run.created_at or (
               mr.session_id = current_run.session_id and mr.requested_by = current_run.requested_by
               and mr.question_agent_member_id = current_run.question_agent_member_id
               and mr.created_at < current_run.created_at))))
      ),
      selected as (
        (select * from scoped where role = 'user' order by created_at, id limit 1)
        union
        (select * from scoped order by created_at desc, id desc limit 500)
      )
      select id, role, content, team, "senderName", "createdAt"
        from selected
       order by created_at, id
    `
    return rows.map(row => ({ id: row.id, createdAt: row.createdAt, ...toHistoryMessage(row) }))
  }

  /**
   * EX-02: the latest succeeded summary of a Session. 对话删除：只取与会话当前历史修订号一致的摘要——
   * 删除轮次后，已并入旧摘要的内容不再交给模型。
   */
  async getCurrentConversationSummary(sessionId: string): Promise<StoredConversationSummary | null> {
    const [row] = await this.database<Array<{ content: string; messageId: string; createdAt: string; count: number }>>`
      select ss.content, ss.covered_through_message_id as "messageId", ss.covered_message_count as count,
             to_char(ss.covered_through_created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "createdAt"
        from session_summaries ss
        join sessions s on s.tenant_id = ss.tenant_id and s.id = ss.session_id
       where ss.tenant_id = ${tenantId} and ss.session_id = ${sessionId} and ss.status = 'succeeded'
         and ss.history_revision = s.history_revision
       order by ss.covered_through_created_at desc, ss.covered_through_message_id desc, ss.completed_at desc
       limit 1
    `
    return row ? { content: row.content, coveredThrough: { createdAt: row.createdAt, id: row.messageId }, coveredMessageCount: row.count } : null
  }

  /**
   * EX-02: reserves the single pending summary slot of a Session. Pending rows older
   * than 15 minutes are treated as lost and closed first. Returns null when another
   * summary is already pending or the Session is no longer an active workbench Session.
   */
  async beginConversationSummary(input: {
    sessionId: string
    coverThrough: MessagePosition
    coveredMessageCount: number
    /** 读取摘要输入之前读到的会话历史修订号（{@link getSessionHistoryRevision}）；之后删过轮次则不再预留。 */
    historyRevision: number
  }): Promise<string | null> {
    return this.database.begin(async transaction => {
      // 与按轮删除同一把会话锁：删除提交后修订号已变，这里拒绝；删除在后则修订号不一致，摘要不会被采用。
      const [session] = await transaction<{ revision: number }[]>`
        select history_revision as revision from sessions
         where tenant_id = ${tenantId} and id = ${input.sessionId}
           and status = 'active' and audience = 'workbench'
         for update
      `
      if (!session || session.revision !== input.historyRevision) return null
      await transaction`
        update session_summaries
           set status = 'failed', failure_reason = 'stale', completed_at = now()
         where tenant_id = ${tenantId} and session_id = ${input.sessionId}
           and status = 'pending' and created_at < now() - interval '15 minutes'
      `
      const id = `session-summary-${randomUUID()}`
      const inserted = await transaction<{ id: string }[]>`
        insert into session_summaries (
          id, tenant_id, session_id, status, covered_through_message_id,
          covered_through_created_at, covered_message_count, history_revision
        )
        values (${id}, ${tenantId}, ${input.sessionId}, 'pending', ${input.coverThrough.id},
                ${input.coverThrough.createdAt}::timestamptz, ${input.coveredMessageCount}, ${input.historyRevision})
        on conflict (tenant_id, session_id) where status = 'pending' do nothing
        returning id
      `
      return inserted[0]?.id ?? null
    })
  }

  async attachConversationSummaryRun(summaryId: string, runId: string): Promise<void> {
    await this.database`
      update session_summaries set source_run_id = ${runId}
       where tenant_id = ${tenantId} and id = ${summaryId} and status = 'pending'
    `
  }

  /**
   * Closes the pending summary of a summary Run; returns whether one was closed.
   * 生成期间删过轮次（修订号已变）的摘要记为失败（stale_revision），不保存内容。
   */
  async finishConversationSummary(runId: string, result: { content: string; sha256: string } | { failure: string }): Promise<boolean> {
    const rows = 'content' in result
      ? await this.database`
          update session_summaries ss
             set status = case when s.history_revision = ss.history_revision then 'succeeded' else 'failed' end,
                 content = case when s.history_revision = ss.history_revision then ${result.content} end,
                 content_sha256 = case when s.history_revision = ss.history_revision then ${result.sha256} end,
                 failure_reason = case when s.history_revision = ss.history_revision then null else 'stale_revision' end,
                 completed_at = now()
            from sessions s
           where ss.tenant_id = ${tenantId} and ss.source_run_id = ${runId} and ss.status = 'pending'
             and s.tenant_id = ss.tenant_id and s.id = ss.session_id
          returning ss.id
        `
      : await this.database`
          update session_summaries
             set status = 'failed', failure_reason = ${result.failure.slice(0, 200)}, completed_at = now()
           where tenant_id = ${tenantId} and source_run_id = ${runId} and status = 'pending'
          returning id
        `
    return rows.length > 0
  }

  /** 对话删除：会话当前的历史修订号（每删除一轮加一）；会话不存在时为 null。 */
  async getSessionHistoryRevision(sessionId: string): Promise<number | null> {
    const [row] = await this.database<{ revision: number }[]>`
      select history_revision as revision from sessions
       where tenant_id = ${tenantId} and id = ${sessionId}
    `
    return row ? row.revision : null
  }

  /** Closes a reserved summary slot whose Run could not be created or dispatched. */
  async abandonConversationSummary(summaryId: string, reason: string): Promise<void> {
    await this.database`
      update session_summaries set status = 'failed', failure_reason = ${reason.slice(0, 200)}, completed_at = now()
       where tenant_id = ${tenantId} and id = ${summaryId} and status = 'pending'
    `
  }

  /**
   * The Workspace of a Session that may still be summarized (an active workbench
   * Session in an active Workspace), or null.
   */
  async summarizableSessionWorkspace(sessionId: string): Promise<string | null> {
    const [row] = await this.database<{ workspaceId: string }[]>`
      select s.workspace_id as "workspaceId"
        from sessions s
        join workspaces w on w.tenant_id = s.tenant_id and w.id = s.workspace_id
       where s.tenant_id = ${tenantId} and s.id = ${sessionId}
         and s.status = 'active' and s.audience = 'workbench' and w.status = 'active'
    `
    return row?.workspaceId ?? null
  }

  /**
   * Team Session pagination (1B-T1): one row per Session ordered by most recent
   * activity, with the latest Run pointer and Run count. Session identity is the
   * stable list key (方案 §6.2 新增团队历史会话入口使用稳定 Session 身份), and the
   * summary never carries message bodies.
   *
   * Keyset pagination on (last_active_at, id) instead of OFFSET so a parallel run
   * cannot shift a page. Workspace scoping plus the sessions_by_workspace index
   * keep the query bounded; the caller is authorized separately.
   */
  async listWorkspaceSessions(input: {
    workspaceId: string
    query?: string
    cursor?: string
    limit?: number
  }): Promise<WorkspaceSessionPage> {
    const limit = Math.min(Math.max(input.limit ?? 20, 1), 100)
    const cursor = input.cursor ? decodeSessionCursor(input.cursor) : null
    const pattern = input.query?.trim()
      ? `%${input.query.trim().replaceAll(/[\\%_]/g, match => `\\${match}`)}%`
      : null

    const rows = await this.database<{
      sessionId: string
      title: string
      creatorId: string
      creatorName: string
      lastActiveAt: Date
      /** 微秒级游标文本（同个人历史口径）：toISOString 只到毫秒会丢行（评审 M3）。 */
      cursorTimestamp: string
      runCount: number
      latestRunId: string | null
      latestRunStatus: RunState | null
      projectTaskId: string | null
    }[]>`
      select s.id as "sessionId", s.title,
             s.created_by as "creatorId", u.display_name as "creatorName",
             s.last_active_at as "lastActiveAt",
             to_char(s.last_active_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "cursorTimestamp",
             (select count(*)::integer from runs r
               where r.tenant_id = s.tenant_id and r.session_id = s.id and r.superseded_by_run_id is null) as "runCount",
             latest.id as "latestRunId", latest.status as "latestRunStatus",
             pt.id as "projectTaskId"
        from sessions s
        join users u on u.tenant_id = s.tenant_id and u.id = s.created_by
        -- 任务线程：一个线程至多属于一个未移除的项目任务（project_tasks_session_unique）。
        left join project_tasks pt
          on pt.tenant_id = s.tenant_id and pt.session_id = s.id and pt.removed_at is null
        left join lateral (
          select r.id, r.status
            from runs r
           where r.tenant_id = s.tenant_id and r.session_id = s.id
           order by r.created_at desc, r.id desc
           limit 1
        ) latest on true
       where s.tenant_id = ${tenantId}
         and s.workspace_id = ${input.workspaceId}
         and s.status = 'active' and s.audience = 'workbench'
         and ${pattern === null ? this.database`true` : this.database`s.title ilike ${pattern} escape '\\'`}
         and ${cursor === null
           ? this.database`true`
           : this.database`(s.last_active_at, s.id) < (${cursor.lastActiveAt}::text::timestamptz, ${cursor.id})`}
       order by s.last_active_at desc, s.id desc
       limit ${limit + 1}
    `

    const hasMore = rows.length > limit
    const items = rows.slice(0, limit).map(row => ({
      sessionId: row.sessionId,
      title: row.title,
      creatorId: row.creatorId,
      creatorName: row.creatorName,
      lastActiveAt: row.lastActiveAt.toISOString(),
      runCount: Number(row.runCount),
      latestRun: row.latestRunId ? { id: row.latestRunId, status: row.latestRunStatus as RunState } : null,
      projectTaskId: row.projectTaskId,
      cursorTimestamp: row.cursorTimestamp,
    }))
    const last = items[items.length - 1]
    return {
      items: items.map(({ cursorTimestamp: _cursorTimestamp, ...item }) => item),
      nextCursor: hasMore && last ? encodeSessionCursor(last.cursorTimestamp, last.sessionId) : null,
    }
  }

  /** One owner-scoped query for the global history and stable Session detail.
   * Existing team/shared-session APIs remain separate consumers in this same
   * repository: global "my history" never widens to other members' Sessions. */
  async listSessionsForUser(input: UserSessionQuery): Promise<{ items: UserSessionSummary[]; nextCursor: string | null }> {
    return this.queryUserSessions(input)
  }

  async getSessionForUser(sessionId: string, actorUserId: string): Promise<UserSessionSummary> {
    const page = await this.queryUserSessions({ actorUserId, scope: 'all', limit: 1 }, sessionId)
    const row = page.items[0]
    if (!row) throw authorizationDenied('Session 不存在或不可访问')
    return row
  }

  private async queryUserSessions(input: UserSessionQuery, sessionId?: string) {
    const scope = input.scope ?? 'personal'
    if (!['personal', 'team', 'all'].includes(scope)) throw requestInvalid('scope 必须为 personal、team 或 all')
    const limit = input.limit ?? 20
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw requestInvalid('limit 必须为 1 到 100 之间的整数')
    if ((input.query?.length ?? 0) > 200) throw requestInvalid('搜索关键词不能超过 200 个字符')
    const cursor = input.cursor ? decodeSessionCursor(input.cursor) : null
    const pattern = input.query?.trim() ? `%${input.query.trim().replaceAll(/[\\%_]/g, value => `\\${value}`)}%` : null
    const rows = await this.database<Array<Omit<UserSessionSummary, 'lastActiveAt' | 'latestRun' | 'agent'> & {
      lastActiveAt: Date; cursorTimestamp: string; latestRunId: string | null; latestRunStatus: RunState | null
      agentId: string | null; agentName: string | null
    }>>`
      select s.id as "sessionId", s.title, s.created_by as "creatorId", u.display_name as "creatorName",
             s.last_active_at as "lastActiveAt",
             to_char(s.last_active_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "cursorTimestamp", w.id as "workspaceId", w.name as "workspaceName",
             w.workspace_type as "workspaceType", w.status as "workspaceStatus",
             (select count(*)::integer from runs r where r.tenant_id = s.tenant_id and r.session_id = s.id
                and r.removed_at is null and r.superseded_by_run_id is null) as "runCount",
             latest.id as "latestRunId", latest.status as "latestRunStatus",
             a.id as "agentId", coalesce(cur.agent_spec #>> '{metadata,name}', a.name) as "agentName",
             (w.status = 'active' and (w.workspace_type = 'personal' or exists (
                select 1 from workspace_members m where m.tenant_id = w.tenant_id and m.workspace_id = w.id
                  and m.user_id = ${input.actorUserId}))) as "canContinue",
             (w.status = 'active' and (w.workspace_type = 'personal' or exists (
                select 1 from workspace_members rm where rm.tenant_id = w.tenant_id and rm.workspace_id = w.id
                  and rm.user_id = ${input.actorUserId}))
              and not exists (select 1 from runs live where live.tenant_id = s.tenant_id
               and live.session_id = s.id and live.status in ('queued', 'running', 'waiting', 'cancel_requested'))) as "canRemove"
        from sessions s
        join users u on u.tenant_id = s.tenant_id and u.id = s.created_by
        join workspaces w on w.tenant_id = s.tenant_id and w.id = s.workspace_id
        left join agent_versions av on av.tenant_id = s.tenant_id and av.id = s.agent_version_id and w.workspace_type = 'personal'
        left join agents a on a.tenant_id = av.tenant_id and a.id = av.agent_id
        -- 与对话列表同名：当前启用版本的名称，没有时用 AI 同事的名称。
        left join agent_versions cur on cur.tenant_id = a.tenant_id and cur.id = a.active_version_id
        left join lateral (select r.id, r.status from runs r where r.tenant_id = s.tenant_id and r.session_id = s.id
          and r.removed_at is null order by r.created_at desc, r.id desc limit 1) latest on true
       where s.tenant_id = ${tenantId} and s.audience = 'workbench' and s.status = 'active'
         and s.created_by = ${input.actorUserId}
         and (${readableWorkspacePredicate(this.database, input.actorUserId)})
         and ${scope === 'all' ? this.database`true` : this.database`w.workspace_type = ${scope}`}
         and ${sessionId ? this.database`s.id = ${sessionId}` : this.database`true`}
         and ${pattern === null ? this.database`true` : this.database`s.title ilike ${pattern} escape '\\'`}
         and ${cursor === null ? this.database`true` : this.database`(s.last_active_at, s.id) < (${cursor.lastActiveAt}::text::timestamptz, ${cursor.id})`}
       order by s.last_active_at desc, s.id desc limit ${limit + 1}
    `
    const items: UserSessionSummary[] = rows.slice(0, limit).map(row => ({
      sessionId: row.sessionId, title: row.title, creatorId: row.creatorId, creatorName: row.creatorName,
      workspaceId: row.workspaceId, workspaceName: row.workspaceName, workspaceType: row.workspaceType,
      workspaceStatus: row.workspaceStatus, canContinue: row.canContinue, canRemove: row.canRemove,
      lastActiveAt: row.lastActiveAt.toISOString(), runCount: Number(row.runCount),
      latestRun: row.latestRunId ? { id: row.latestRunId, status: row.latestRunStatus! } : null,
      agent: row.agentId && row.agentName ? { id: row.agentId, name: row.agentName } : null,
    }))
    const last = items.at(-1)
    return { items, nextCursor: rows.length > limit && last ? encodeSessionCursor(rows[items.length - 1]!.cursorTimestamp, last.sessionId) : null }
  }

  /**
   * Execution-track guard for writes reached through a session row (3-T1): team
   * workspaces must still be active; personal workspaces keep the existing path.
   */
  private async requireWritableWorkspace(workspaceId: string, userId: string, sql: DatabaseTransaction) {
    // Keep all checks on the transaction connection. Borrowing the pool here
    // deadlocks a one-connection pool (or a saturated concurrent deletion burst).
    const [workspace] = await sql`
      select w.id from workspaces w
       where w.tenant_id = ${tenantId} and w.id = ${workspaceId} and w.status = 'active'
         and (${readableWorkspacePredicate(sql, userId)})
    `
    if (!workspace) throw authorizationDenied('工作空间不存在、已归档或当前用户无权访问')
  }

  async listTasks(userId: string): Promise<TaskRun[]> {
    const rows = await this.database<TaskRow[]>`
      select r.id, r.session_id as "sessionId", r.status,
             r.current_attempt_id as "currentAttemptId", r.created_at as "createdAt",
             r.updated_at as "updatedAt", s.title, s.workspace_id as "workspaceId",
             w.name as "workspaceName", w.workspace_type as "workspaceType",
             w.status as "workspaceStatus",
             av.version as "agentVersion", ag.name as "agentName",
             u.display_name as owner, r.requested_by as "requestedBy",
             (ra.manifest->>'knowledge_status' = 'unavailable') as "knowledgeUnavailable",
             ra.error_code as "errorCode", selected_skill.skill_id as "selectedSkillId",
             selected_skill.name as "selectedSkillName", selected_skill.version as "selectedSkillVersion",
             case when r.status = 'cancelled' then stopper.display_name end as "stoppedByName"
        from runs r
        join sessions s on s.tenant_id = r.tenant_id and s.id = r.session_id
        join users u on u.tenant_id = r.tenant_id and u.id = r.requested_by
        left join users stopper on stopper.tenant_id = r.tenant_id and stopper.id = r.cancel_requested_by
        left join run_attempts ra on ra.tenant_id = r.tenant_id and ra.id = r.current_attempt_id
        left join agent_versions av on av.tenant_id = s.tenant_id
          and av.id = coalesce(ra.manifest_agent_version_id, s.agent_version_id)
        left join agents ag on ag.tenant_id = av.tenant_id and ag.id = av.agent_id
        left join workspaces w on w.tenant_id = s.tenant_id and w.id = s.workspace_id
        left join skill_versions selected_skill
          on selected_skill.tenant_id = s.tenant_id and selected_skill.id = s.selected_skill_version_id
       where r.tenant_id = ${tenantId} and r.requested_by = ${userId}
         and s.status = 'active' and s.audience = 'workbench'
         and r.removed_at is null and r.superseded_by_run_id is null
       order by r.created_at desc
       limit 50
    `
    return this.mapTasks(rows)
  }

  /**
   * Run 行定位（发起人或空间现任成员），详情与独立结果读取共用；
   * 撤销/角色边界由路由层 authorizeTeamTaskRead 复核。
   */
  private async findTaskRow(runId: string, userId: string): Promise<TaskRow | null> {
    const [row] = await this.database<TaskRow[]>`
      select r.id, r.session_id as "sessionId", r.status,
             r.current_attempt_id as "currentAttemptId", r.created_at as "createdAt",
             r.updated_at as "updatedAt", s.title, s.workspace_id as "workspaceId",
             w.name as "workspaceName", w.workspace_type as "workspaceType",
             w.status as "workspaceStatus",
             av.version as "agentVersion", ag.name as "agentName",
             u.display_name as owner, r.requested_by as "requestedBy",
             (ra.manifest->>'knowledge_status' = 'unavailable') as "knowledgeUnavailable",
             ra.error_code as "errorCode", selected_skill.skill_id as "selectedSkillId",
             selected_skill.name as "selectedSkillName", selected_skill.version as "selectedSkillVersion",
             case when r.status = 'cancelled' then stopper.display_name end as "stoppedByName"
        from runs r
        join sessions s on s.tenant_id = r.tenant_id and s.id = r.session_id
        join users u on u.tenant_id = r.tenant_id and u.id = r.requested_by
        left join users stopper on stopper.tenant_id = r.tenant_id and stopper.id = r.cancel_requested_by
        left join run_attempts ra on ra.tenant_id = r.tenant_id and ra.id = r.current_attempt_id
        left join agent_versions av on av.tenant_id = s.tenant_id
          and av.id = coalesce(ra.manifest_agent_version_id, s.agent_version_id)
        left join agents ag on ag.tenant_id = av.tenant_id and ag.id = av.agent_id
        left join workspaces w on w.tenant_id = s.tenant_id and w.id = s.workspace_id
        left join skill_versions selected_skill
          on selected_skill.tenant_id = s.tenant_id and selected_skill.id = s.selected_skill_version_id
       where r.tenant_id = ${tenantId} and r.id = ${runId}
         -- TW-10：团队会话共享讨论——Run 详情对「发起人」或「空间现任成员」
         -- 放行（行定位），撤销/角色边界由路由层 authorizeTeamTaskRead 复核。
         -- 被移出成员的 workspace_members 行已删除，exists 不再命中。
         and (
           r.requested_by = ${userId}
           or exists (
             select 1 from workspace_members wm
             where wm.tenant_id = r.tenant_id
               and wm.workspace_id = s.workspace_id
               and wm.user_id = ${userId}
           )
         )
         and s.status = 'active' and s.audience = 'workbench'
    `
    return row ?? null
  }

  /**
   * `justAccepted`：发消息接口刚受理的 Run（审核报告 2.4.4）。它的当前 Attempt 还没有任何结果证据，
   * 跳过按 Attempt 查询的证据表；进度与结果随后由事件流从头补上。
   */
  async getTask(runId: string, userId: string, options: { justAccepted?: boolean } = {}): Promise<TaskRun | null> {
    const row = await this.findTaskRow(runId, userId)
    return row ? (await this.mapTasks([row], userId, { skipResultEvidence: options.justAccepted === true }))[0] ?? null : null
  }

  /** 管理员核对为已生效的平台写操作（`task_operations`）。 */
  private reconciledAsAppliedSql() {
    return this.database`(status = 'completed' and receipt->>${RECONCILED_RECEIPT_KEY} = 'true')`
  }

  /**
   * A retry must not repeat an external action that is unreconciled or reconciled as already applied.
   * 只在 Run 已失败或取消时调用：此时仍为 `accepted` 的写入可能还在落库，也可能随进程中断丢了结果，效果同样未知。
   */
  async hasUnresolvedExternalEffects(runId: string, attemptId: string): Promise<boolean> {
    const [row] = await this.database<{ pending: boolean }[]>`
      select (
        exists (
          select 1 from task_operations
           where tenant_id = ${tenantId} and run_id = ${runId}
             and attempt_id = ${attemptId}
             and (status in ('accepted', 'unknown') or ${this.reconciledAsAppliedSql()})
        ) or exists (
          select 1 from mcp_invocation_audits
           where tenant_id = ${tenantId} and run_id = ${runId}
             and attempt_id = ${attemptId} and result = 'unknown' and resolved_result is distinct from 'failed'
        )
      ) as pending
    `
    return row?.pending ?? false
  }

  async isMcpInvocationAuditFinalized(runId: string, attemptId: string): Promise<boolean> {
    const [row] = await this.database<{ finalized: boolean }[]>`
      select mcp_audit_finalized_at is not null as finalized
        from run_attempts
       where tenant_id = ${tenantId} and run_id = ${runId} and id = ${attemptId}
    `
    return row?.finalized ?? false
  }

  /**
   * I-06：独立结果读取入口（GET /runs/:id/result）。只装配核验证据，
   * 不加载消息正文；授权与详情同一口径（行定位 + 路由层读取门禁）。
   * 结果读取失败只影响本投影，不触发任何新的执行。
   */
  async getTaskResult(runId: string, userId: string): Promise<{ result: TaskResult; workspaceId: string } | null> {
    const row = await this.findTaskRow(runId, userId)
    if (!row) return null
    const [messageIds, evidenceByRun] = await Promise.all([
      this.database<{ id: string }[]>`
        select id from messages
         where tenant_id = ${tenantId} and run_id = ${row.id} and role = 'assistant'
           and removed_at is null
      `,
      this.loadTaskBundlesBatch({
        rows: [row],
        evidenceRunIds: row.currentAttemptId ? [row.id] : [],
        evidenceAttemptIds: row.currentAttemptId ? [row.currentAttemptId] : [],
        threadArtifactRunIds: [],
        attachmentRunIds: [],
        multiTurnSessionIds: [],
      }),
    ])
    const committed = new Set(messageIds.map(message => message.id))
    const evidence = buildTaskResultEvidence(row, committed, evidenceByRun)
    return { result: deriveTaskResult(evidence), workspaceId: row.workspaceId }
  }

  /**
   * I-06 批量 outcome 投影（自动任务执行列表等列表场景）：按 Run 分组
   * 装载当前 Attempt 的证据后逐条推导，避免逐行多次往返。sources 不影响
   * outcome，批量路径不加载来源明细。
   */
  async getTaskResultOutcomes(runIds: string[]): Promise<Map<string, TaskResultOutcome>> {
    const outcomes = new Map<string, TaskResultOutcome>()
    if (!runIds.length) return outcomes
    const rows = await this.database<Array<Pick<TaskRow, 'id' | 'status' | 'currentAttemptId' | 'updatedAt' | 'errorCode'>>>`
      select r.id, r.status, r.current_attempt_id as "currentAttemptId",
             r.updated_at as "updatedAt", ra.error_code as "errorCode"
        from runs r
        left join run_attempts ra on ra.tenant_id = r.tenant_id and ra.id = r.current_attempt_id
       where r.tenant_id = ${tenantId} and r.id = any(${runIds})
    `
    if (!rows.length) return outcomes
    const attemptIds = rows.map(row => row.currentAttemptId).filter((id): id is string => id !== null)
    type RawOutcomeBundle = {
      events: Array<Omit<EventRow, 'occurredAt'> & { occurredAt: string; attemptId: string }>
      messageIds: Array<{ id: string; runId: string }>
      artifacts: Array<Omit<ArtifactRow, 'createdAt'> & { createdAt: string; sourceRunId: string; sourceAttemptId: string | null }>
      toolAudits: Array<Omit<ToolAuditRow, 'occurredAt'> & { occurredAt: string; attemptId: string }>
      unknownOperations: Array<{ id: string; attemptId: string; runId: string; actionRef: string }>
    }
    const [bundle] = await this.database<RawOutcomeBundle[]>`
      select
        coalesce((
          select jsonb_agg(to_jsonb(ev)) from (
            select e.id, e.event_type as "eventType", e.display_message as "displayMessage",
                   e.safe_metadata as "safeMetadata", e.occurred_at as "occurredAt",
                   e.attempt_id as "attemptId"
              from run_events e
             where ${attemptIds.length > 0}
               and e.tenant_id = ${tenantId} and e.attempt_id = any(${attemptIds}::text[])
               and e.safe_metadata->>'late' is distinct from 'true'
             order by e.attempt_id asc, e.sequence asc
          ) ev
        ), '[]'::jsonb) as events,
        coalesce((
          select jsonb_agg(to_jsonb(msg)) from (
            select id, run_id as "runId" from messages
             where tenant_id = ${tenantId} and run_id = any(${runIds}::text[]) and role = 'assistant'
               and removed_at is null
          ) msg
        ), '[]'::jsonb) as "messageIds",
        coalesce((
          select jsonb_agg(to_jsonb(art)) from (
            select a.id, av.id as "artifactVersionId", a.name, a.artifact_type as "artifactType", av.version_no as version,
                   f.size_bytes as "sizeBytes", av.created_at as "createdAt", a.workspace_id as "workspaceId",
                   f.id as "fileId",
                   ${this.canReferenceSql()} as "canReference", ${artifactTextPreviewSelectSql(this.database)},
                   av.source_run_id as "sourceRunId", av.source_attempt_id as "sourceAttemptId"
              from artifact_versions av
              join artifacts a on a.tenant_id = av.tenant_id and a.id = av.artifact_id
              join file_objects f on f.tenant_id = av.tenant_id and f.id = av.file_object_id
              ${artifactTextPreviewJoinSql(this.database)}
             where av.tenant_id = ${tenantId} and av.source_run_id = any(${runIds}::text[])
             order by av.version_no desc
          ) art
        ), '[]'::jsonb) as artifacts,
        coalesce((
          select jsonb_agg(to_jsonb(tal)) from (
            select tal.id, tal.parameter_summary as "parameterSummary", tal.result,
                   tal.occurred_at as "occurredAt", tal.attempt_id as "attemptId"
              from tool_audit_logs tal
             where ${attemptIds.length > 0}
               and tal.tenant_id = ${tenantId} and tal.attempt_id = any(${attemptIds}::text[])
             order by tal.occurred_at asc
          ) tal
        ), '[]'::jsonb) as "toolAudits",
        coalesce((
          select jsonb_agg(to_jsonb(op)) from (
            select id, attempt_id as "attemptId", run_id as "runId", action_ref as "actionRef"
              from task_operations
             where ${attemptIds.length > 0}
               and tenant_id = ${tenantId} and attempt_id = any(${attemptIds}::text[]) and status = 'unknown'
            union all
            select id, attempt_id as "attemptId", run_id as "runId",
                   concat('MCP ', capability_name, ' (', connector_id, ')') as "actionRef"
              from mcp_invocation_audits
             where ${attemptIds.length > 0}
               and tenant_id = ${tenantId} and attempt_id = any(${attemptIds}::text[])
               and result = 'unknown' and resolved_result is null
          ) op
        ), '[]'::jsonb) as "unknownOperations"
    `
    const eventsByAttempt = groupByKey(
      (bundle?.events ?? []).map(event => ({ ...event, occurredAt: new Date(event.occurredAt) })),
      event => event.attemptId,
    )
    const committedByRun = new Map<string, Set<string>>()
    for (const message of bundle?.messageIds ?? []) {
      let set = committedByRun.get(message.runId)
      if (!set) {
        set = new Set()
        committedByRun.set(message.runId, set)
      }
      set.add(message.id)
    }
    const artifactsByRunAttempt = groupByKey(
      (bundle?.artifacts ?? []).map(artifact => ({ ...artifact, createdAt: new Date(artifact.createdAt) })),
      artifact => `${artifact.sourceRunId}\u0000${artifact.sourceAttemptId ?? ''}`,
    )
    const toolAuditsByAttempt = groupByKey(
      (bundle?.toolAudits ?? []).map(audit => ({ ...audit, occurredAt: new Date(audit.occurredAt) })),
      audit => audit.attemptId,
    )
    const unknownOpsByRunAttempt = groupByKey(
      bundle?.unknownOperations ?? [],
      op => `${op.runId}\u0000${op.attemptId}`,
    )
    for (const row of rows) {
      const attemptId = row.currentAttemptId
      const runAttemptKey = attemptId ? `${row.id}\u0000${attemptId}` : ''
      const evidence: TaskResultEvidence = {
        run: { id: row.id, status: row.status, updatedAt: row.updatedAt },
        attemptId,
        events: attemptId ? (eventsByAttempt.get(attemptId) ?? []) : [],
        committedMessageIds: committedByRun.get(row.id) ?? new Set(),
        artifacts: attemptId
          ? (artifactsByRunAttempt.get(runAttemptKey) ?? []).map(artifact => mapArtifactEvidenceRow(artifact, row.id))
          : [],
        unknownOperations: attemptId ? (unknownOpsByRunAttempt.get(runAttemptKey) ?? []) : [],
        sources: [],
        toolAudits: attemptId ? (toolAuditsByAttempt.get(attemptId) ?? []).map(mapToolAuditRow) : [],
        runError: row.status === 'failed' ? toRunError(row.id, row.errorCode) : null,
      }
      outcomes.set(row.id, deriveTaskResult(evidence).outcome)
    }
    return outcomes
  }

  /**
   * Shared message rows for a session (TW-10): user messages resolve their
   * author via sender_user_id; assistant messages resolve the triggering Run's
   * requester and the Agent recorded in the Run manifest (falling back to the
   * session-bound Agent for legacy rows).
   */
  private async loadSessionMessages(
    sessionId: string,
    options: { runId?: string; limit?: number; beforeMessageId?: string } = {},
  ): Promise<MessageRow[]> {
    // 查询边界（评审 M8）：调用方可用 runId 只取该 Run 的消息（Run 详情不再
    // 先拉全会话再内存过滤），或用 limit 只取最近 N 条（共享线程）。无界路径
    // 仅为历史调用方保留。
    // beforeMessageId：加载更早一页（评审中3）——游标就是当前最旧一条消息
    // 的 id。边界比较整体留在 SQL 子查询里（二审残留 1）：created_at 不能
    // 经 JS Date 往返——毫秒截断会把同毫秒不同微秒的消息错误排出上一页。
    let beforeValid = false
    if (options.beforeMessageId) {
      const [boundary] = await this.database<{ id: string }[]>`
        select id from messages
         where tenant_id = ${tenantId} and session_id = ${sessionId}
           and id = ${options.beforeMessageId}
      `
      if (!boundary) throw requestInvalid('无效的消息分页游标')
      beforeValid = true
    }
    const rows = await this.queryMessageRows(
      this.database`m.session_id = ${sessionId}
         and ${options.runId ? this.database`m.run_id = ${options.runId}` : this.database`true`}
         and ${beforeValid
           ? this.database`(m.created_at, m.id) < (
               select b.created_at, b.id from messages b
                where b.tenant_id = ${tenantId} and b.session_id = ${sessionId}
                  and b.id = ${options.beforeMessageId}
             )`
           : this.database`true`}`,
      this.database`order by m.created_at desc, m.id desc
       ${options.limit ? this.database`limit ${options.limit}` : this.database``}`,
    )
    return rows.reverse()
  }

  async predictionMessages(sessionId: string) {
    const recent = await this.loadSessionMessages(sessionId, { limit: 6 })
    return recent.map(({ role, content, runId, notSentToModel }) => ({
      role, runId, notSentToModel, content: role === 'assistant' ? stripCitationFooters(content) : content,
    }))
  }

  /**
   * 消息行的统一查询（作者、触发 Run 发起人与执行 Agent 归因），供单会话分页与
   * 任务列表批量装载共用；where 只追加过滤条件，租户与角色边界固定在这里。
   */
  private queryMessageRows(where: postgres.Fragment, tail: postgres.Fragment) {
    return this.database<Array<MessageRow & { sessionId: string }>>`
      select m.id, m.role, m.content, m.created_at as "createdAt", m.run_id as "runId",
             m.session_id as "sessionId",
             m.not_sent_to_model as "notSentToModel",
             coalesce(m.sender_user_id, r.requested_by) as "senderId",
             su.display_name as "senderName",
             r.requested_by as "runRequesterId", ru.display_name as "runRequesterName",
             ag.name as "agentName",
             array(select mm.mentioned_user_id from message_mentions mm
                    where mm.tenant_id = m.tenant_id and mm.message_id = m.id
                    order by mm.mentioned_user_id) as "mentionedUserIds"
        from messages m
        left join runs r on r.tenant_id = m.tenant_id and r.id = m.run_id
        left join users su on su.tenant_id = m.tenant_id
          and su.id = coalesce(m.sender_user_id, r.requested_by)
        left join users ru on ru.tenant_id = r.tenant_id and ru.id = r.requested_by
        left join run_attempts ra on ra.tenant_id = r.tenant_id and ra.id = r.current_attempt_id
        left join sessions ms on ms.tenant_id = m.tenant_id and ms.id = m.session_id
        left join agent_versions av on av.tenant_id = m.tenant_id
          and av.id = coalesce(ra.manifest_agent_version_id, ms.agent_version_id)
        left join agents ag on ag.tenant_id = av.tenant_id and ag.id = av.agent_id
       where m.tenant_id = ${tenantId}
         and m.role in ('user', 'assistant')
         and m.removed_at is null
         and ${where}
       ${tail}
    `
  }

  /**
   * 任务列表/详情的消息批量装载：个人 Run 取所属会话的完整多轮消息（AC-23），
   * 团队 Run 只取该 Run 的消息（评审 M8）。一次查询覆盖全部行，按 (created_at, id) 升序。
   */
  private async loadTaskMessages(rows: TaskRow[]): Promise<Map<string, MessageRow[]>> {
    const byRun = new Map<string, MessageRow[]>()
    if (!rows.length) return byRun
    const personalSessionIds = [...new Set(rows.filter(row => row.workspaceType !== 'team').map(row => row.sessionId))]
    // 群聊里并入这次执行的提问由它一起回答，一并显示。
    const teamRows = rows.filter(row => row.workspaceType === 'team').map(row => row.id)
    const merged = teamRows.length ? await this.database<{ id: string; into: string }[]>`
      with recursive superseded as (
        select id, superseded_by_run_id as into_id from runs where tenant_id = ${tenantId} and superseded_by_run_id = any(${teamRows})
        union
        select earlier.id, superseded.into_id from runs earlier
          join superseded on earlier.tenant_id = ${tenantId} and earlier.superseded_by_run_id = superseded.id
      )
      select id, into_id as "into" from superseded
    ` : []
    const mergedInto = new Map(merged.map(run => [run.id, run.into]))
    const teamRunIds = [...teamRows, ...mergedInto.keys()]
    const messages = await this.queryMessageRows(
      this.database`(${personalSessionIds.length ? this.database`m.session_id = any(${personalSessionIds})` : this.database`false`}
         or ${teamRunIds.length ? this.database`m.run_id = any(${teamRunIds})` : this.database`false`})`,
      this.database`order by m.created_at asc, m.id asc`,
    )
    const bySession = new Map<string, MessageRow[]>()
    const byTeamRun = new Map<string, MessageRow[]>()
    for (const message of messages) {
      let sessionList = bySession.get(message.sessionId)
      if (!sessionList) {
        sessionList = []
        bySession.set(message.sessionId, sessionList)
      }
      sessionList.push(message)
      if (message.runId) {
        const key = `${message.sessionId}\u0000${mergedInto.get(message.runId) ?? message.runId}`
        let runList = byTeamRun.get(key)
        if (!runList) {
          runList = []
          byTeamRun.set(key, runList)
        }
        runList.push(message)
      }
    }
    for (const row of rows) {
      byRun.set(row.id, row.workspaceType === 'team'
        ? (byTeamRun.get(`${row.sessionId}\u0000${row.id}`) ?? [])
        : (bySession.get(row.sessionId) ?? []))
    }
    return byRun
  }

  /**
   * Workspace session activity signal for the live-update SSE (TW-10). The
   * marker is the newest change a viewer can observe: message writes bump
   * `last_active_at`, Run lifecycle transitions surface through
   * `max(runs.updated_at)`. The stream endpoint polls and diffs this marker
   * so discussion messages, @-triggered Runs and status changes all become
   * push events without an extra event table. Callers authorize separately.
   */
  async listWorkspaceSessionActivity(workspaceId: string) {
    // 有界活跃集（评审 M8）+ 单 SQL 同时带回 workspaces.team_auth_revision（M-R4），
    // 消除原先额外查一次 workspaces 表的往返。
    const [row] = await this.database<{
      revision: number
      sessions: Array<{ sessionId: string; activityAt: string; activityEpoch: number }>
    }[]>`
      select
        coalesce((
          select team_auth_revision from workspaces
           where tenant_id = ${tenantId} and id = ${workspaceId}
        ), 0)::integer as revision,
        coalesce((
          select jsonb_agg(to_jsonb(sa)) from (
            select s.id as "sessionId",
                   activity.activity_at as "activityAt",
                   extract(epoch from activity.activity_at)::float8 as "activityEpoch"
              from sessions s
              cross join lateral (
                select greatest(
                         s.last_active_at,
                         coalesce(
                           (select max(r.updated_at) from runs r
                             where r.tenant_id = s.tenant_id and r.session_id = s.id),
                           s.last_active_at
                         )
                       ) as activity_at
              ) activity
             where s.tenant_id = ${tenantId} and s.workspace_id = ${workspaceId}
               and s.status = 'active' and s.audience = 'workbench'
             order by s.last_active_at desc, s.id desc
             limit ${workspaceSessionActivitySessionLimit}
          ) sa
        ), '[]'::jsonb) as sessions
    `
    return {
      sessions: (row?.sessions ?? []).map(item => ({
        sessionId: item.sessionId,
        activityAt: new Date(item.activityAt),
        activityEpoch: item.activityEpoch,
      })),
      revision: row?.revision ?? 0,
    }
  }

  /**
   * 归档增量跟踪（评审中4）：归档的唯一路径会把 last_active_at 推到 now()，
   * 因此「status=archived 且 last_active_at >= since」精确捕获 since 之后
   * 归档的会话——被挤出活动窗口后才归档的会话不再漏通知，而建流前的历史
   * 归档也不会每轮全量回扫（归档集与活跃窗口解耦，有界）。
   */
  async listRecentlyArchivedSessionIds(workspaceId: string, since: Date) {
    // LIMIT+1 探测截断（四审）：容量上限是对的，但「超限即丢失」必须伴随
    // 恢复信号——订阅方据此发 resync 要求客户端整体重取，而不是静默漏报。
    const rows = await this.database<{ sessionId: string }[]>`
      select s.id as "sessionId"
        from sessions s
       where s.tenant_id = ${tenantId} and s.workspace_id = ${workspaceId}
         and s.status = 'archived' and s.audience = 'workbench'
         and s.last_active_at >= ${since}
       order by s.last_active_at desc
       limit ${workspaceSessionArchivedIdsLimit + 1}
    `
    return {
      ids: rows.slice(0, workspaceSessionArchivedIdsLimit).map(row => row.sessionId),
      truncated: rows.length > workspaceSessionArchivedIdsLimit,
    }
  }

  /**
   * 直接复核指定会话的当前归档状态（M-R4）：曾活跃集合中消失的成员不看
   * 任何时间戳——归档事务开始早、提交晚导致 last_active_at 早于水位线时
   * 也能命中。ids 由调用方的有界跟踪集合提供。
   */
  async listArchivedSessionIdsAmong(workspaceId: string, sessionIds: string[]) {
    if (!sessionIds.length) return []
    const rows = await this.database<{ sessionId: string }[]>`
      select s.id as "sessionId"
        from sessions s
       where s.tenant_id = ${tenantId} and s.workspace_id = ${workspaceId}
         and s.status = 'archived' and s.audience = 'workbench'
         and s.id = any(${sessionIds})
    `
    return rows.map(row => row.sessionId)
  }

  /**
   * 修订号补扫（M-R4）：空间修订号变化（归档/成员变更已提交）时对归档集
   * 做一次无时间过滤的有界回扫，覆盖「从未进入活跃窗口、且归档时间戳
   * 早于客户端水位线」的残余缝隙。
   */
  async listArchivedSessionIds(workspaceId: string) {
    const rows = await this.database<{ sessionId: string }[]>`
      select s.id as "sessionId"
        from sessions s
       where s.tenant_id = ${tenantId} and s.workspace_id = ${workspaceId}
         and s.status = 'archived' and s.audience = 'workbench'
       order by s.last_active_at desc
       limit ${workspaceSessionArchivedIdsLimit + 1}
    `
    return {
      ids: rows.slice(0, workspaceSessionArchivedIdsLimit).map(row => row.sessionId),
      truncated: rows.length > workspaceSessionArchivedIdsLimit,
    }
  }

  /**
   * Shared team-discussion view (TW-10): session header plus every user/
   * assistant message with sender and Agent attribution, and the Run list so
   * the client can render execution status inline. Access is checked by the
   * caller (requireSessionAccess / authorizeTeamTaskRead); this method only
   * loads data for an active workbench session.
   */
  async getSessionThread(sessionId: string, options?: { before?: string }) {
    const [row] = await this.database<{
      id: string
      title: string
      workspaceId: string
      workspaceType: 'personal' | 'team'
      workspaceStatus: 'active' | 'archived'
      createdBy: string
      creatorName: string
      lastActiveAt: Date
      createdAt: Date
      isProjectTaskThread: boolean
    }[]>`
      select s.id, s.title, s.workspace_id as "workspaceId",
             w.workspace_type as "workspaceType", w.status as "workspaceStatus",
             s.created_by as "createdBy", u.display_name as "creatorName",
             s.last_active_at as "lastActiveAt", s.created_at as "createdAt",
             exists (
               select 1 from project_tasks t where t.tenant_id = s.tenant_id and t.session_id = s.id
             ) as "isProjectTaskThread"
        from sessions s
        join workspaces w on w.tenant_id = s.tenant_id and w.id = s.workspace_id
        join users u on u.tenant_id = s.tenant_id and u.id = s.created_by
       where s.tenant_id = ${tenantId} and s.id = ${sessionId}
         and s.status = 'active' and s.audience = 'workbench'
    `
    if (!row) return null
    // 只取最近 500 条（sessionThreadMessageLimit）：共享讨论可能有上千条历史，
    // 全量加载既慢又撑爆响应体。多取一条判断是否还有更早历史——截断必须
    // 显式告知客户端并给出翻页游标，不能静默丢消息（评审中3）。
    const loaded = await this.loadSessionMessages(sessionId, {
      limit: sessionThreadMessageLimit + 1,
      beforeMessageId: options?.before,
    })
    const hasMoreMessages = loaded.length > sessionThreadMessageLimit
    const messages = hasMoreMessages ? loaded.slice(1) : loaded
    const pageRunIds = [...new Set(messages.map(message => message.runId).filter((id): id is string => Boolean(id)))]
    const attachmentsByRun = await this.loadRunAttachments(pageRunIds)
    // 本页各 Run 当前 Attempt 登记的成果（带 runId），供任务对话把成果卡挂在对应回复下；
    // 与 Run 详情的成果同源，读取权限由调用方对会话的校验覆盖。只有任务对话展示，其余会话不查。
    const artifacts = row.isProjectTaskThread
      ? (await this.loadThreadArtifactsForRuns(pageRunIds)).map(artifact => mapArtifactRow(artifact, artifact.sourceRunId))
      : []
    const runs = await this.loadSessionRuns(sessionId)
    return {
      sessionId: row.id,
      title: row.title,
      workspaceId: row.workspaceId,
      workspaceType: row.workspaceType,
      workspaceStatus: row.workspaceStatus,
      createdBy: row.createdBy,
      creatorName: row.creatorName,
      createdAt: row.createdAt.toISOString(),
      lastActiveAt: row.lastActiveAt.toISOString(),
      messages: withRunAttachments(messages.map(message => ({
        ...mapMessage(message),
        // createdAt 是展示用的时分；sentAt 供前端把消息与执行记录、任务事件按时间合并排序。
        sentAt: message.createdAt.toISOString(),
        runId: message.runId,
        senderId: message.senderId,
        senderName: message.senderName,
        runRequesterId: message.runRequesterId,
        runRequesterName: message.runRequesterName,
        agentName: message.agentName,
      })), attachmentsByRun),
      runs: runs.map(run => ({
        runId: run.id,
        status: run.status,
        requestedBy: run.requestedBy,
        requesterName: run.requesterName,
        stoppedByName: run.stoppedByName,
        createdAt: run.createdAt.toISOString(),
      })),
      latestRun: runs.length > 0
        ? { id: runs[runs.length - 1]!.id, status: runs[runs.length - 1]!.status }
        : null,
      artifacts,
      // 「加载更早」契约（评审中3）：hasMoreMessages 为 true 时，用
      // messagesCursor（本页最旧一条消息的 id）作 before 参数再取上一页。
      hasMoreMessages,
      messagesCursor: hasMoreMessages && messages.length > 0 ? messages[0]!.id : null,
    }
  }

  /**
   * 将原先 9 条串行查询（run_events、artifact_versions、run_knowledge_citations、tool_audit_logs、
   * unknownOperations、appliedOperations、threadArtifacts、runAttachments、sessionRuns）合并为
   * 单条 PostgreSQL CTE 批量聚合查询，并在内存中按 Map 预分组（O(N + M)）。
   */
  private async loadTaskBundlesBatch(input: {
    rows: TaskRow[]
    evidenceRunIds: string[]
    evidenceAttemptIds: string[]
    threadArtifactRunIds: string[]
    attachmentRunIds: string[]
    multiTurnSessionIds: string[]
    viewerUserId?: string
  }): Promise<LoadedTaskBundles> {
    const {
      evidenceRunIds,
      evidenceAttemptIds,
      threadArtifactRunIds,
      attachmentRunIds,
      multiTurnSessionIds,
    } = input
    const allArtifactRunIds = [...new Set([...evidenceRunIds, ...threadArtifactRunIds])]
    if (
      evidenceAttemptIds.length === 0
      && allArtifactRunIds.length === 0
      && attachmentRunIds.length === 0
      && multiTurnSessionIds.length === 0
    ) {
      return emptyTaskBundles()
    }
    type RawBundleRow = {
      events: Array<Omit<EventRow, 'occurredAt'> & { occurredAt: string; attemptId: string }>
      artifacts: Array<Omit<ArtifactRow, 'createdAt'> & {
        createdAt: string
        sourceRunId: string
        sourceAttemptId: string | null
        isCurrentAttempt: boolean
      }>
      sources: Array<Omit<SourceRow, 'updatedAt'> & { updatedAt: string; runId: string; attemptId: string }>
      toolAudits: Array<Omit<ToolAuditRow, 'occurredAt'> & { occurredAt: string; attemptId: string }>
      operations: Array<{ kind: 'unknown' | 'applied'; id: string; actionRef: string; runId: string; attemptId: string }>
      attachments: AttachmentRow[]
      sessionRuns: Array<{
        id: string
        status: RunState
        requestedBy: string
        requesterName: string
        stoppedByName: string | null
        createdAt: string
        sessionId: string
      }>
    }
    const [raw] = await this.database<RawBundleRow[]>`
      select
        coalesce((
          select jsonb_agg(to_jsonb(ev)) from (
            select id, event_type as "eventType", display_message as "displayMessage",
                   safe_metadata as "safeMetadata", occurred_at as "occurredAt", attempt_id as "attemptId"
              from run_events
             where ${evidenceAttemptIds.length > 0}
               and tenant_id = ${tenantId} and attempt_id = any(${evidenceAttemptIds}::text[])
               and safe_metadata->>'late' is distinct from 'true'
             order by attempt_id asc, sequence asc
          ) ev
        ), '[]'::jsonb) as events,
        coalesce((
          select jsonb_agg(to_jsonb(art)) from (
            select a.id, av.id as "artifactVersionId", a.name, a.artifact_type as "artifactType", av.version_no as version,
                   f.size_bytes as "sizeBytes", av.created_at as "createdAt", a.workspace_id as "workspaceId",
                   f.id as "fileId",
                   ${this.canReferenceSql()} as "canReference", ${artifactTextPreviewSelectSql(this.database)},
                   av.source_run_id as "sourceRunId", av.source_attempt_id as "sourceAttemptId",
                   (av.source_attempt_id is not null and av.source_attempt_id = r.current_attempt_id) as "isCurrentAttempt"
              from artifact_versions av
              join artifacts a on a.tenant_id = av.tenant_id and a.id = av.artifact_id
              join file_objects f on f.tenant_id = av.tenant_id and f.id = av.file_object_id
              join runs r on r.tenant_id = av.tenant_id and r.id = av.source_run_id
              ${artifactTextPreviewJoinSql(this.database)}
             where ${allArtifactRunIds.length > 0}
               and av.tenant_id = ${tenantId}
               and av.source_run_id = any(${allArtifactRunIds}::text[])
               and av.source_attempt_id is not null
               and (
                 av.source_attempt_id = r.current_attempt_id
                 or av.source_attempt_id = any(${evidenceAttemptIds}::text[])
               )
             order by av.created_at asc, av.version_no asc
          ) art
        ), '[]'::jsonb) as artifacts,
        coalesce((
          select jsonb_agg(to_jsonb(src)) from (
            select id, title, file_name as "fileName", knowledge_base_name as "knowledgeBaseName",
                   document_updated_at as "updatedAt", excerpt, run_id as "runId", attempt_id as "attemptId"
              from run_knowledge_citations
             where ${evidenceRunIds.length > 0 && evidenceAttemptIds.length > 0}
               and tenant_id = ${tenantId} and run_id = any(${evidenceRunIds}::text[])
               and attempt_id = any(${evidenceAttemptIds}::text[])
               -- 群里的执行全体成员都能看，摘录只给现在仍能看那个知识库的人（GC-S4）；个人对话是本人的执行，照旧。
               and (run_id <> all(${input.rows.filter(row => row.workspaceType === 'team').map(row => row.id)}::text[])
                 or knowledge_base_id in (${visibleBaseIdsSql(this.database, input.viewerUserId ?? '')}))
             order by ordinal
          ) src
        ), '[]'::jsonb) as sources,
        coalesce((
          select jsonb_agg(to_jsonb(tal)) from (
            select id, parameter_summary as "parameterSummary", result, occurred_at as "occurredAt",
                   attempt_id as "attemptId"
              from tool_audit_logs
             where ${evidenceAttemptIds.length > 0}
               and tenant_id = ${tenantId} and attempt_id = any(${evidenceAttemptIds}::text[])
             order by occurred_at asc
          ) tal
        ), '[]'::jsonb) as "toolAudits",
        coalesce((
          select jsonb_agg(to_jsonb(op)) from (
            select case when status = 'completed' then 'applied'::text else 'unknown'::text end as kind,
                   id, action_ref as "actionRef", run_id as "runId", attempt_id as "attemptId"
              from task_operations
             where ${evidenceRunIds.length > 0 && evidenceAttemptIds.length > 0}
               and tenant_id = ${tenantId} and run_id = any(${evidenceRunIds}::text[])
               and attempt_id = any(${evidenceAttemptIds}::text[])
               and (status = 'unknown' or ${this.reconciledAsAppliedSql()}
                 -- 执行中的写入本来就是 accepted，只有 Run 已失败或取消时才算效果未知。
                 or (status = 'accepted' and exists (
                   select 1 from runs where runs.tenant_id = task_operations.tenant_id
                      and runs.id = task_operations.run_id and runs.status in ('failed', 'cancelled'))))
            union all
            select case when resolved_result is null then 'unknown'::text else 'applied'::text end as kind,
                   id, concat('MCP ', capability_name, ' (', connector_id, ')') as "actionRef",
                   run_id as "runId", attempt_id as "attemptId"
              from mcp_invocation_audits
             where ${evidenceRunIds.length > 0 && evidenceAttemptIds.length > 0}
               and tenant_id = ${tenantId} and run_id = any(${evidenceRunIds}::text[])
               and attempt_id = any(${evidenceAttemptIds}::text[])
               and result = 'unknown' and (resolved_result is null or resolved_result = 'success')
          ) op
        ), '[]'::jsonb) as operations,
        coalesce((
          select jsonb_agg(to_jsonb(att)) from (
            select rif.run_id as "runId", f.original_name as name
              from run_input_files rif
              join runs r on r.tenant_id = rif.tenant_id and r.id = rif.run_id
              join file_objects f on f.tenant_id = rif.tenant_id and f.id = rif.file_id
             where ${attachmentRunIds.length > 0}
               and rif.tenant_id = ${tenantId} and rif.run_id = any(${attachmentRunIds}::text[])
               and not exists (
                 select 1 from run_input_files earlier
                   join runs er on er.tenant_id = earlier.tenant_id and er.id = earlier.run_id
                  where earlier.tenant_id = rif.tenant_id and earlier.file_id = rif.file_id
                    and er.session_id = r.session_id and er.created_at < r.created_at
                    and er.removed_at is null
               )
             group by rif.run_id, rif.file_id, f.original_name
             order by min(rif.created_at), f.original_name
          ) att
        ), '[]'::jsonb) as attachments,
        coalesce((
          select jsonb_agg(to_jsonb(sr)) from (
            select r.id, r.status, r.requested_by as "requestedBy", r.session_id as "sessionId",
                   ru.display_name as "requesterName", r.created_at as "createdAt",
                   case when r.status = 'cancelled' then stopper.display_name end as "stoppedByName"
              from runs r
              join users ru on ru.tenant_id = r.tenant_id and ru.id = r.requested_by
              left join users stopper on stopper.tenant_id = r.tenant_id and stopper.id = r.cancel_requested_by
             where ${multiTurnSessionIds.length > 0}
               and r.tenant_id = ${tenantId} and r.session_id = any(${multiTurnSessionIds}::text[])
               and r.removed_at is null and r.superseded_by_run_id is null
             order by r.created_at asc
          ) sr
        ), '[]'::jsonb) as "sessionRuns"
    `
    if (!raw) return emptyTaskBundles()
    const eventsByAttempt = groupByKey(
      raw.events.map(({ attemptId, occurredAt, ...rest }) => ({ ...rest, attemptId, occurredAt: new Date(occurredAt) })),
      event => event.attemptId,
    )
    const parsedArtifacts = raw.artifacts.map(artifact => ({
      ...artifact,
      createdAt: new Date(artifact.createdAt),
    }))
    const evidenceArtifactsByRunAttempt = new Map<string, Array<ArtifactRow & { sourceRunId: string; sourceAttemptId: string }>>()
    const threadArtifactsByRun = new Map<string, Array<ArtifactRow & { sourceRunId: string }>>()
    for (const artifact of parsedArtifacts) {
      if (artifact.sourceAttemptId) {
        const key = `${artifact.sourceRunId}\u0000${artifact.sourceAttemptId}`
        let list = evidenceArtifactsByRunAttempt.get(key)
        if (!list) {
          list = []
          evidenceArtifactsByRunAttempt.set(key, list)
        }
        list.push({ ...artifact, sourceAttemptId: artifact.sourceAttemptId })
      }
      if (artifact.isCurrentAttempt) {
        let list = threadArtifactsByRun.get(artifact.sourceRunId)
        if (!list) {
          list = []
          threadArtifactsByRun.set(artifact.sourceRunId, list)
        }
        list.push(artifact)
      }
    }
    // evidence.artifacts 原 SQL 按 av.version_no desc 排序；threadArtifacts 按 created_at asc, version_no asc（已由 SQL 保证）。
    for (const list of evidenceArtifactsByRunAttempt.values()) {
      list.sort((left, right) => right.version - left.version)
    }
    const sourcesByRunAttempt = groupByKey(
      raw.sources.map(source => ({ ...source, updatedAt: new Date(source.updatedAt) })),
      source => `${source.runId}\u0000${source.attemptId}`,
    )
    const toolAuditsByAttempt = groupByKey(
      raw.toolAudits.map(audit => ({ ...audit, occurredAt: new Date(audit.occurredAt) })),
      audit => audit.attemptId,
    )
    const unknownOpsByRunAttempt = new Map<string, Array<{ id: string; actionRef: string }>>()
    const appliedOpsByRunAttempt = new Map<string, Array<{ id: string; actionRef: string }>>()
    for (const op of raw.operations) {
      const key = `${op.runId}\u0000${op.attemptId}`
      const target = op.kind === 'applied' ? appliedOpsByRunAttempt : unknownOpsByRunAttempt
      let list = target.get(key)
      if (!list) {
        list = []
        target.set(key, list)
      }
      list.push({ id: op.id, actionRef: op.actionRef })
    }
    const attachmentsByRun = new Map<string, string[]>()
    for (const row of raw.attachments) {
      let list = attachmentsByRun.get(row.runId)
      if (!list) {
        list = []
        attachmentsByRun.set(row.runId, list)
      }
      list.push(row.name)
    }
    const sessionRunsBySession = groupByKey(
      raw.sessionRuns.map(run => ({ ...run, createdAt: new Date(run.createdAt) })),
      run => run.sessionId,
    )
    return {
      eventsByAttempt,
      evidenceArtifactsByRunAttempt,
      threadArtifactsByRun,
      sourcesByRunAttempt,
      toolAuditsByAttempt,
      unknownOpsByRunAttempt,
      appliedOpsByRunAttempt,
      attachmentsByRun,
      sessionRunsBySession,
    }
  }


  /** 会话内各 Run 的状态与归因（按创建时间），共享线程的执行记录与个人多轮详情的历史轮次共用。 */
  private async loadSessionRuns(sessionId: string) {
    return this.loadRunsForSessions([sessionId])
  }

  private async loadRunsForSessions(sessionIds: string[]) {
    if (!sessionIds.length) return []
    return this.database<{
      id: string
      status: RunState
      requestedBy: string
      requesterName: string
      stoppedByName: string | null
      createdAt: Date
      sessionId: string
    }[]>`
      select r.id, r.status, r.requested_by as "requestedBy", r.session_id as "sessionId",
             ru.display_name as "requesterName", r.created_at as "createdAt",
             case when r.status = 'cancelled' then stopper.display_name end as "stoppedByName"
        from runs r
        join users ru on ru.tenant_id = r.tenant_id and ru.id = r.requested_by
        left join users stopper on stopper.tenant_id = r.tenant_id and stopper.id = r.cancel_requested_by
       where r.tenant_id = ${tenantId} and r.session_id = any(${sessionIds})
         and r.removed_at is null and r.superseded_by_run_id is null
       order by r.created_at asc
    `
  }

  /**
   * 个人会话详情展示整段多轮消息时，按消息所属 Run 装载各自当前 Attempt 的成果，
   * 让历史轮次的成果卡仍能挂在对应回复下（不只最新 Run 的 result.artifacts）。
   */
  private async loadThreadArtifactsForRuns(runIds: string[]): Promise<Array<ArtifactRow & { sourceRunId: string }>> {
    if (!runIds.length) return []
    return this.database<Array<ArtifactRow & { sourceRunId: string }>>`
      select a.id, av.id as "artifactVersionId", a.name, a.artifact_type as "artifactType", av.version_no as version,
             f.size_bytes as "sizeBytes", av.created_at as "createdAt", a.workspace_id as "workspaceId",
             f.id as "fileId",
             ${this.canReferenceSql()} as "canReference", ${artifactTextPreviewColumns(this.database)},
             av.source_run_id as "sourceRunId"
        from artifact_versions av
        join artifacts a on a.tenant_id = av.tenant_id and a.id = av.artifact_id
        join file_objects f on f.tenant_id = av.tenant_id and f.id = av.file_object_id
        join runs r on r.tenant_id = av.tenant_id and r.id = av.source_run_id
       where av.tenant_id = ${tenantId}
         and av.source_run_id = any(${runIds})
         and av.source_attempt_id is not null
         and av.source_attempt_id = r.current_attempt_id
       order by av.created_at asc, av.version_no asc
    `
  }

  /**
   * 各 Run 随消息发送的输入文件名（上传附件与引用文件），按 runId 分组。取该 Run 所有 Attempt
   * 的去重并集：审批恢复新建的 Attempt 不重新登记输入文件，只看当前 Attempt 会让已发送的文件
   * 从消息下消失。同一会话更早的 Run 已用过的文件是跨轮延续带入的，不算本轮发送。
   */
  private async loadRunAttachments(runIds: string[]): Promise<Map<string, string[]>> {
    const byRun = new Map<string, string[]>()
    if (!runIds.length) return byRun
    const rows = await this.database<AttachmentRow[]>`
      select rif.run_id as "runId", f.original_name as name
        from run_input_files rif
        join runs r on r.tenant_id = rif.tenant_id and r.id = rif.run_id
        join file_objects f on f.tenant_id = rif.tenant_id and f.id = rif.file_id
       where rif.tenant_id = ${tenantId} and rif.run_id = any(${runIds})
         and not exists (
           select 1 from run_input_files earlier
             join runs er on er.tenant_id = earlier.tenant_id and er.id = earlier.run_id
            where earlier.tenant_id = rif.tenant_id and earlier.file_id = rif.file_id
              and er.session_id = r.session_id and er.created_at < r.created_at
              and er.removed_at is null
         )
       group by rif.run_id, rif.file_id, f.original_name
       order by min(rif.created_at), f.original_name
    `
    for (const row of rows) byRun.set(row.runId, [...(byRun.get(row.runId) ?? []), row.name])
    return byRun
  }

  /**
   * 任务装配（列表与详情共用）：消息、证据、成果、附件、历史轮次状态全部按
   * 整批 Run 一次装载后在内存分组，SQL 条数不随 Run 数增长（GET /tasks N+1 治理）。
   */
  private async mapTasks(rows: TaskRow[], viewerUserId?: string, options: { skipResultEvidence?: boolean } = {}): Promise<TaskRun[]> {
    if (!rows.length) return []
    // 团队 Run 详情只取该 Run 的消息（评审 M8）：共享会话里全会话加载会把
    // 几百条无关讨论一并载入。个人 Run 详情保持 AC-23 原契约——返回会话的
    // 完整多轮消息历史，不按 Run 收窄（评审中3）。
    const messagesByRun = await this.loadTaskMessages(rows)
    const contexts = rows.map((row) => {
      const messages = messagesByRun.get(row.id) ?? []
      const runMessages = messages.filter((message) => message.runId === row.id)
      const threadRunIds = [...new Set(
        messages.map(message => message.runId).filter((id): id is string => Boolean(id)),
      )]
      const multiTurnPersonal = row.workspaceType === 'personal' && threadRunIds.length > 1
      return { row, messages, runMessages, threadRunIds, multiTurnPersonal }
    })
    const withAttempt = options.skipResultEvidence
      ? []
      : rows.filter((row): row is TaskRow & { currentAttemptId: string } => row.currentAttemptId !== null)
    const bundles = await this.loadTaskBundlesBatch({
      rows,
      evidenceRunIds: withAttempt.map(row => row.id),
      evidenceAttemptIds: withAttempt.map(row => row.currentAttemptId),
      threadArtifactRunIds: [...new Set(
        contexts.filter(context => context.multiTurnPersonal).flatMap(context => context.threadRunIds),
      )],
      attachmentRunIds: [...new Set(
        contexts.flatMap(context => [context.row.id, ...context.threadRunIds]),
      )],
      multiTurnSessionIds: [...new Set(
        contexts.filter(context => context.multiTurnPersonal).map(context => context.row.sessionId),
      )],
      viewerUserId,
    })
    return Promise.all(contexts.map((context) => {
      const committed = new Set(
        context.runMessages.filter(message => message.role === 'assistant').map(message => message.id),
      )
      const evidence = buildTaskResultEvidence(context.row, committed, bundles)
      return this.assembleTask(context, { evidence, bundles }, viewerUserId)
    }))
  }

  private async assembleTask(
    { row, messages, runMessages, threadRunIds, multiTurnPersonal }: {
      row: TaskRow
      messages: MessageRow[]
      runMessages: MessageRow[]
      threadRunIds: string[]
      multiTurnPersonal: boolean
    },
    loaded: {
      evidence: TaskResultEvidence
      bundles: LoadedTaskBundles
    },
    viewerUserId?: string,
  ): Promise<TaskRun> {
    const { evidence, bundles } = loaded
    const { attachmentsByRun } = bundles
    const threadArtifacts = multiTurnPersonal
      ? threadRunIds.flatMap(runId =>
          (bundles.threadArtifactsByRun.get(runId) ?? []).map(artifact => mapArtifactRow(artifact, artifact.sourceRunId)),
        )
      : evidence.artifacts.map(item => item.artifact)
    const threadRuns = multiTurnPersonal
      ? (bundles.sessionRunsBySession.get(row.sessionId) ?? [])
          .map(run => ({ runId: run.id, status: mapStatus(run.status), stoppedBy: run.stoppedByName }))
      : undefined
    // 推荐只在个人对话中装配；列表不装载，只有查看单个会话详情时按查看者当前可用同事计算。
    const runIds = [...new Set([row.id, ...threadRunIds])]
    const [recommendations, skillDrafts, userQuestions, plans, mcpSkips] = viewerUserId && row.workspaceType === 'personal'
      ? await Promise.all([
          this.recommendations ? this.recommendations.loadForRuns(runIds, viewerUserId) : Promise.resolve([]),
          this.skillDrafts ? this.skillDrafts.loadForRuns(runIds, viewerUserId) : Promise.resolve([]),
          this.userQuestions ? this.userQuestions.loadForRuns(runIds, viewerUserId) : Promise.resolve([]),
          this.plans ? this.plans.loadForRuns(runIds, viewerUserId) : Promise.resolve([]),
          this.mcpSkips ? this.mcpSkips.loadForRuns(runIds, viewerUserId) : Promise.resolve([]),
        ])
      : [[], [], [], [], []]
    const prompt = runMessages.find((message) => message.role === 'user')?.content ?? row.title
    return {
      id: row.id,
      attemptId: row.currentAttemptId,
      title: row.title,
      prompt,
      knowledgeUnavailable: row.knowledgeUnavailable === true,
      status: mapStatus(row.status),
      workspaceId: row.workspaceId,
      workspaceName: row.workspaceName,
      workspaceType: row.workspaceType,
      workspaceStatus: row.workspaceStatus,
      sessionId: row.sessionId,
      agentVersion: row.agentVersion ? `${row.agentName ?? 'dsh-work-assistant'}@${row.agentVersion}` : '',
      createdAt: formatDateTime(row.createdAt),
      updatedAt: formatDateTime(row.updatedAt),
      owner: row.owner,
      requestedBy: row.requestedBy,
      stoppedBy: row.stoppedByName,
      messages: withRunAttachments(messages.map(mapMessage), attachmentsByRun),
      steps: mapSteps(row.id, evidence.events, row.status),
      threadArtifacts,
      ...(threadRuns ? { threadRuns } : {}),
      ...(recommendations.length ? { recommendations } : {}),
      ...(skillDrafts.length ? { skillDrafts } : {}),
      ...(userQuestions.length ? { userQuestions } : {}),
      ...(plans.length ? { plans } : {}),
      ...(mcpSkips.length ? { mcpSkips } : {}),
      result: deriveTaskResult(evidence),
      attachments: attachmentsByRun.get(row.id) ?? [],
      skill: row.selectedSkillId && row.selectedSkillName && row.selectedSkillVersion
        ? { id: row.selectedSkillId, name: row.selectedSkillName, version: row.selectedSkillVersion }
        : undefined,
    }
  }
}

interface LoadedTaskBundles {
  eventsByAttempt: Map<string, Array<EventRow & { attemptId: string }>>
  evidenceArtifactsByRunAttempt: Map<string, Array<ArtifactRow & { sourceRunId: string; sourceAttemptId: string }>>
  threadArtifactsByRun: Map<string, Array<ArtifactRow & { sourceRunId: string }>>
  sourcesByRunAttempt: Map<string, Array<SourceRow & { runId: string; attemptId: string }>>
  toolAuditsByAttempt: Map<string, Array<ToolAuditRow & { attemptId: string }>>
  unknownOpsByRunAttempt: Map<string, Array<{ id: string; actionRef: string }>>
  appliedOpsByRunAttempt: Map<string, Array<{ id: string; actionRef: string }>>
  attachmentsByRun: Map<string, string[]>
  sessionRunsBySession: Map<string, Array<{
    id: string
    status: RunState
    requestedBy: string
    requesterName: string
    stoppedByName: string | null
    createdAt: Date
    sessionId: string
  }>>
}

function emptyTaskBundles(): LoadedTaskBundles {
  return {
    eventsByAttempt: new Map(),
    evidenceArtifactsByRunAttempt: new Map(),
    threadArtifactsByRun: new Map(),
    sourcesByRunAttempt: new Map(),
    toolAuditsByAttempt: new Map(),
    unknownOpsByRunAttempt: new Map(),
    appliedOpsByRunAttempt: new Map(),
    attachmentsByRun: new Map(),
    sessionRunsBySession: new Map(),
  }
}

function groupByKey<T>(items: readonly T[], keyOf: (item: T) => string): Map<string, T[]> {
  const map = new Map<string, T[]>()
  for (const item of items) {
    const key = keyOf(item)
    let list = map.get(key)
    if (!list) {
      list = []
      map.set(key, list)
    }
    list.push(item)
  }
  return map
}

function buildTaskResultEvidence(
  row: TaskRow,
  committedMessageIds: ReadonlySet<string>,
  bundles: LoadedTaskBundles,
): TaskResultEvidence {
  const attemptId = row.currentAttemptId
  const runAttemptKey = attemptId ? `${row.id}\u0000${attemptId}` : ''
  return {
    run: { id: row.id, status: row.status, updatedAt: row.updatedAt },
    attemptId,
    events: attemptId
      ? (bundles.eventsByAttempt.get(attemptId) ?? []).map(({ attemptId: _attemptId, ...event }) => event)
      : [],
    committedMessageIds,
    artifacts: attemptId
      ? (bundles.evidenceArtifactsByRunAttempt.get(runAttemptKey) ?? []).map(artifact => mapArtifactEvidenceRow(artifact, row.id))
      : [],
    unknownOperations: attemptId ? (bundles.unknownOpsByRunAttempt.get(runAttemptKey) ?? []) : [],
    appliedOperations: attemptId ? (bundles.appliedOpsByRunAttempt.get(runAttemptKey) ?? []) : [],
    sources: attemptId
      ? (bundles.sourcesByRunAttempt.get(runAttemptKey) ?? []).map(source => ({
          id: source.id,
          type: 'knowledge' as const,
          title: source.title,
          description: source.excerpt,
          // 引用快照（功能规则第 11 节）：WeKnora 文档没有版本号与数据范围。
          fileName: source.fileName || undefined,
          knowledgeBaseName: source.knowledgeBaseName,
          updatedAt: formatDate(source.updatedAt),
        }))
      : [],
    toolAudits: attemptId
      ? (bundles.toolAuditsByAttempt.get(attemptId) ?? []).map(mapToolAuditRow)
      : [],
    runError: row.status === 'failed' ? toRunError(row.id, row.errorCode) : null,
  }
}

function mapArtifactRow(artifact: ArtifactRow, runId: string) {
  return withTextPreview({
    id: artifact.id,
    name: artifact.name,
    type: artifact.artifactType,
    version: artifact.version,
    size: formatSize(Number(artifact.sizeBytes)),
    createdAt: formatDateTime(artifact.createdAt),
    runId,
    workspaceId: artifact.workspaceId,
    fileId: artifact.fileId,
    canReference: artifact.canReference,
    summary: '由 DSH Runtime 本轮回答发布，保留来源 Run 与不可覆盖版本。',
  }, artifact)
}

function mapArtifactEvidenceRow(artifact: ArtifactRow, runId: string) {
  return {
    artifact: mapArtifactRow(artifact, runId),
    artifactVersionId: artifact.artifactVersionId,
  }
}

function mapToolAuditRow(audit: ToolAuditRow) {
  return {
    id: audit.id,
    toolName: typeof audit.parameterSummary['tool_name'] === 'string' ? audit.parameterSummary['tool_name'] : null,
    decision: typeof audit.parameterSummary['decision'] === 'string' ? audit.parameterSummary['decision'] : null,
    result: audit.result,
    occurredAt: audit.occurredAt,
  }
}

/** 员工端看到的运行失败说明（错误码 → 提示、原因与建议）；管理端说明见 domain/error-explanations.ts。 */
export const EMPLOYEE_RUN_ERRORS: Record<string, Omit<TaskRunError, 'code' | 'object'>> = {
  RUN_TIMEOUT: {
    message: '本轮执行超时',
    reason: '执行时间超过当前 Agent 与运行时配置中的较短时限。',
    suggestion: '已生成的部分内容会保留并带入重新执行；可减少问题范围或文件数量后重试，若持续超时请联系管理员检查运行时容量。',
    retryable: true,
  },
  CONNECTOR_TIMEOUT: {
    message: '企业系统连接超时',
    reason: '连接器在规定时间内没有返回结果，本轮已安全停止。',
    suggestion: '稍后重新执行；若持续失败，请管理员在连接器页面执行健康检查。',
    retryable: true,
  },
  CONNECTOR_UNAVAILABLE: {
    message: '企业系统连接器不可用',
    reason: '本轮所需连接器离线、已停用或未通过健康检查。',
    suggestion: '请管理员恢复连接器后再重新执行，本轮不会绕过连接器直接访问企业系统。',
    retryable: true,
  },
  TOOL_PERMISSION_DENIED: {
    message: '工具权限请求被拒绝',
    reason: '当前角色、数据范围或审批策略不允许执行所请求的工具操作。',
    suggestion: '调整问题范围，或联系管理员核对 Agent、工具和工作空间授权。',
    retryable: false,
  },
  MODEL_INVOCATION_FAILED: {
    message: '模型调用失败',
    reason: '当前批准模型没有正常完成本轮生成。',
    suggestion: '稍后重新执行；若持续失败，请管理员检查模型服务商和密钥引用状态。',
    retryable: true,
  },
  // 模型路由方案 4.7：四类模型错误分开提示——限流与上游故障可稍后重试，凭据与额度需要管理员处理。
  MODEL_ROUTE_UNAVAILABLE: {
    message: '模型路由不可用',
    reason: '本轮请求的模型与平台为本次运行固定的模型路由不符，或本次运行创建于模型路由生效之前。',
    suggestion: '重新执行即可按当前模型设置运行；若持续失败，请管理员检查默认模型路由或该 Agent 指定的模型。',
    retryable: true,
  },
  MODEL_CREDENTIAL_INVALID: {
    message: '模型厂商密钥不可用',
    reason: '平台保存的模型厂商密钥缺失、无效或已被吊销。',
    suggestion: '请管理员在模型管理中重新录入该厂商的 API Key，修复后重新执行。',
    retryable: true,
  },
  MODEL_QUOTA_EXHAUSTED: {
    message: '模型厂商额度已用尽',
    reason: '模型厂商返回额度或余额不足。',
    suggestion: '请管理员充值或更换模型，处理后重新执行。',
    retryable: true,
  },
  MODEL_RATE_LIMITED: {
    message: '模型厂商限流',
    reason: '模型厂商限制了请求频率，自动重试后仍未成功。',
    suggestion: '稍后重新执行；若频繁出现，请管理员检查厂商配额。',
    retryable: true,
  },
  MODEL_UPSTREAM_UNAVAILABLE: {
    message: '模型服务暂时不可用',
    reason: '连接模型厂商失败、超时或厂商服务端出错。',
    suggestion: '稍后重新执行；若持续失败，请管理员检查模型厂商状态或更换模型。',
    retryable: true,
  },
  RUNTIME_UNAVAILABLE: {
    message: '执行服务暂时不可用',
    reason: '执行服务（DSH 或平台模型网关）暂时不可用，本轮没有完成。',
    suggestion: '稍后重新执行；若持续失败，请把运行编号交给管理员检查执行服务。',
    retryable: true,
  },
  TOOL_TIMEOUT: {
    message: '工具调用超时',
    reason: '调用工具时超过了允许时限，本轮已安全停止。',
    suggestion: '稍后重新执行；若持续失败，请管理员检查工具健康状态和超时配置。',
    retryable: true,
  },
  NETWORK_UNAVAILABLE: {
    message: '运行网络暂时不可用',
    reason: '执行过程中与模型或企业服务的连接中断。',
    suggestion: '网络恢复后重新执行；若持续失败，请管理员检查模型出口和代理配置。',
    retryable: true,
  },
  RUNTIME_WORKER_CRASH: {
    message: '执行进程异常退出',
    reason: '负责本轮的执行进程在完成前意外退出。',
    suggestion: '可以重新执行；若再次发生，请把运行编号交给管理员检查执行日志。',
    retryable: true,
  },
  SERVICE_SHUTDOWN: {
    message: '服务停止导致执行中断',
    reason: '平台服务在本轮执行期间停止。',
    suggestion: '服务恢复后重新执行，本轮不会被误标为员工主动取消。',
    retryable: true,
  },
  SERVICE_RESTARTED: {
    message: '服务重启后执行已安全终止',
    reason: '平台服务重启，本轮无法从中断处继续。',
    suggestion: '可以重新执行；原有对话和审计记录会保留。',
    retryable: true,
  },
  RUNTIME_EXECUTION_FAILED: {
    message: '本轮执行失败',
    reason: '执行服务没有正常完成本轮。',
    suggestion: '可以重新执行；若再次失败，请展开“技术详情”复制运行编号交给管理员排查。',
    retryable: true,
  },
}

export function toRunError(runId: string, errorCode: string | null | undefined): TaskRunError {
  const code = errorCode ?? 'RUNTIME_EXECUTION_FAILED'
  const detail = (Object.hasOwn(EMPLOYEE_RUN_ERRORS, code) ? EMPLOYEE_RUN_ERRORS[code] : undefined) ?? {
    message: '本轮执行失败',
    reason: `执行服务返回了未识别的错误（错误码 ${code}）。`,
    suggestion: '可重新执行；若再次失败，请将运行编号和错误码交给管理员排查。',
    retryable: true,
  }
  return { code, object: `运行 ${runId}`, ...detail }
}

/** 输入文件挂到各 Run 的第一条用户消息上，消息流里随发送的那句话一起展示。 */
function withRunAttachments<T extends Pick<ChatMessage, 'role' | 'runId'>>(
  messages: T[],
  attachmentsByRun: Map<string, string[]>,
): Array<T & { attachments?: string[] }> {
  const attached = new Set<string>()
  return messages.map((message) => {
    if (message.role !== 'user' || !message.runId || attached.has(message.runId)) return message
    attached.add(message.runId)
    const attachments = attachmentsByRun.get(message.runId)
    return attachments?.length ? { ...message, attachments } : message
  })
}

function mapMessage(row: MessageRow): ChatMessage {
  return {
    id: row.id,
    role: row.role,
    content: row.content,
    createdAt: formatHourMinuteZh(row.createdAt),
    runId: row.runId,
    senderId: row.senderId ?? undefined,
    senderName: row.senderName ?? undefined,
    runRequesterId: row.runRequesterId ?? undefined,
    runRequesterName: row.runRequesterName ?? undefined,
    agentName: row.agentName ?? undefined,
    ...(row.mentionedUserIds?.length ? { mentionedUserIds: row.mentionedUserIds } : {}),
    ...(row.notSentToModel ? { notSentToModel: true } : {}),
  }
}

function mapSteps(runId: string, events: EventRow[], status: RunState): RunStep[] {
  if (events.length === 0) {
    return [{ id: `${runId}-queued`, title: '等待执行调度', detail: '任务已进入执行队列。', status: 'pending' }]
  }
  // EX-01：同一调用的“正在调用”在其结果到达后由结果替代，执行步骤里每个调用只占一行。
  const completedCalls = new Set(events
    .filter(event => event.eventType === 'tool.completed' && typeof event.safeMetadata['call_id'] === 'string')
    .map(event => event.safeMetadata['call_id'] as string))
  // EX-PROGRESS-01：调用结果步骤带上同一调用的开始时间，员工端据此计算每步耗时。
  const callStartedAt = new Map(events
    .filter(event => event.eventType === 'tool.started' && typeof event.safeMetadata['call_id'] === 'string')
    .map(event => [event.safeMetadata['call_id'] as string, event.occurredAt.toISOString()]))
  return events
    .filter((event) => !['assistant.delta', 'assistant.completed'].includes(event.eventType))
    .filter(event => event.eventType !== 'tool.started' || !completedCalls.has(event.safeMetadata['call_id'] as string))
    .map((event, index, visibleEvents) => event.eventType === 'tool.started' ? toolStartedStep(event, status) : event.eventType === 'tool.completed' ? toolStep(event, callStartedAt) : ({
      id: event.id,
      title: eventTitle(event.eventType),
      detail: event.displayMessage ?? '执行状态已更新。',
      status: eventStepStatus(event.eventType, status, index === visibleEvents.length - 1),
      event: event.eventType,
      at: event.occurredAt.toISOString(),
    }))
}

/** EX-01：执行中正在进行的工具调用；本轮已结束仍无结果时显示为未收到结果。 */
function toolStartedStep(event: EventRow, status: RunState): RunStep {
  const toolName = typeof event.safeMetadata['tool_name'] === 'string' ? event.safeMetadata['tool_name'] : undefined
  const callId = typeof event.safeMetadata['call_id'] === 'string' ? event.safeMetadata['call_id'] : undefined
  const ended = ['succeeded', 'failed', 'cancelled'].includes(status)
  return {
    id: event.id,
    title: ended ? '工具结果未返回' : '正在调用工具',
    detail: ended ? `${toolName ?? '工具'}：未收到调用结果` : event.displayMessage ?? '工具调用进行中。',
    status: ended ? 'pending' : 'running',
    ...(toolName ? { tool: toolName } : {}),
    ...(callId ? { callId } : {}),
    event: event.eventType,
    at: event.occurredAt.toISOString(),
    startedAt: event.occurredAt.toISOString(),
  }
}

/** EX-01：一次工具调用的结果（成功、失败原因或未收到结果）。 */
function toolStep(event: EventRow, callStartedAt: Map<string, string>): RunStep {
  const toolName = typeof event.safeMetadata['tool_name'] === 'string' ? event.safeMetadata['tool_name'] : undefined
  const callId = typeof event.safeMetadata['call_id'] === 'string' ? event.safeMetadata['call_id'] : undefined
  const startedAt = callId ? callStartedAt.get(callId) : undefined
  const outcome = event.safeMetadata['status']
  return {
    id: event.id,
    title: outcome === 'failed' ? '工具调用失败' : outcome === 'unknown' ? '工具结果未返回' : '调用工具',
    detail: event.displayMessage ?? '工具调用已结束。',
    status: outcome === 'failed' ? 'failed' : outcome === 'unknown' ? 'pending' : 'succeeded',
    ...(toolName ? { tool: toolName } : {}),
    ...(callId ? { callId } : {}),
    event: event.eventType,
    at: event.occurredAt.toISOString(),
    ...(startedAt ? { startedAt } : {}),
  }
}

function eventTitle(eventType: string) {
  const titles: Record<string, string> = {
    'run.queued': '进入执行队列',
    'run.started': '执行服务开始运行',
    'approval.required': '等待权限确认',
    'approval.resolved': '权限确认完成',
    'run.waiting': '等待动作审批',
    'knowledge.scope.truncated': '知识库检索范围已截断',
    'run.cancel_requested': '正在取消',
    'run.cancelled': '执行已取消',
    'run.failed': '执行失败',
    'run.completed': '执行完成',
  }
  return titles[eventType] ?? '运行事件'
}

function eventStepStatus(eventType: string, status: RunState, isLast: boolean): RunStep['status'] {
  if (eventType === 'approval.required') return 'awaiting_approval'
  // D2：截断提示是已发生的事实，不是进行中的步骤，也不影响 Run 终态。
  if (eventType === 'knowledge.scope.truncated') return 'succeeded'
  if (eventType === 'run.failed' || eventType === 'run.cancelled') return 'failed'
  if (eventType === 'run.completed') return 'succeeded'
  if (isLast && ['queued', 'running', 'waiting', 'cancel_requested'].includes(status)) return status === 'waiting' ? 'awaiting_approval' : 'running'
  return 'succeeded'
}

function mapStatus(status: RunState): TaskRun['status'] {
  if (status === 'cancel_requested') return 'running'
  if (status === 'waiting') return 'awaiting_approval'
  return status
}

function truncateTitle(value: string) {
  const title = value.trim()
  return title.length > 40 ? `${title.slice(0, 40)}…` : title
}

function formatDateTime(value: Date) {
  return formatMonthDayTimeZh(value)
}

function formatDate(value: Date) {
  return value.toISOString().slice(0, 10)
}

function formatSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.ceil(bytes / 1024)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

/** Cursor for the (last_active_at, id) keyset; base64url keeps it URL-safe. */
function encodeSessionCursor(lastActiveAt: string, id: string) {
  return Buffer.from(JSON.stringify({ at: lastActiveAt, id })).toString('base64url')
}

function decodeSessionCursor(cursor: string): { lastActiveAt: string; id: string } {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { at?: unknown; id?: unknown }
    if (typeof parsed.at !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(parsed.at) || !Number.isFinite(Date.parse(parsed.at))
      || typeof parsed.id !== 'string' || !parsed.id || parsed.id.length > 160 || cursor.length > 1024) throw new Error('shape')
    return { lastActiveAt: parsed.at, id: parsed.id }
  } catch {
    throw requestInvalid('无效的分页游标')
  }
}
