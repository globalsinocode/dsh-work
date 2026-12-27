import { tenantId } from '../../../domain/tenant.ts'
import type { DatabaseClient } from '../../../infrastructure/postgres/database.ts'
import { requestInvalid } from '../../../domain/authorization-errors.ts'
import { decodeTargetCursor, encodeTargetCursor, previewText } from './conversation-targets.ts'
import type { AutoReplyPrompt, AutoReplySource } from '../../../domain/group-auto-reply.ts'
import type { GroupQuestionView, GroupRecommendationView } from '../../../domain/types.ts'
import { helperUserIdSql } from './postgres-group-auto-reply-service.ts'
import type { PostgresWorkspaceService } from './postgres-workspace-service.ts'
import { activitySubjectNameSql } from './workspace-activity-subject.ts'

/** 时间线里的引用（GC-S2）：回复的消息，或 Agent 所答的问题。 */
export interface TimelineMessageQuote {
  messageId: string
  senderName: string
  /** 单行预览；原消息或它所在的讨论已删除时为 null。 */
  text: string | null
}

/** 时间线里的提问卡片（GC-S3），由提问服务提供。 */
export interface TimelineQuestionReader {
  loadForGroup(runIds: string[]): Promise<Array<{ view: GroupQuestionView; replyMessageId: string | null; agentMemberId: string | null }>>
}

/** 时间线里的推荐（GC-S4），由推荐服务按查看者提供。 */
export interface TimelineRecommendationReader {
  loadForGroup(runIds: string[], viewerUserId: string): Promise<Array<{ runId: string; replyMessageId: string | null; recommendations: GroupRecommendationView[] }>>
}

/** 提问者自己的自动回复提示（GC-S5）。 */
export interface TimelineAutoReplyReader {
  promptFor(workspaceId: string, userId: string): Promise<AutoReplyPrompt | null>
}

/**
 * 群聊时间线（员工端双模式 S5d，项目空间方案 12.6，D26～D28）：一个群组（项目空间）的讨论话题
 * 消息、执行记录、任务卡片与系统记录按时间合并。只读，读取轨（归档空间现任成员可读）。
 *
 * - 讨论：不属于任何任务的团队会话（任务对话不进群聊，D27）；只取 user / assistant 消息。
 * - 执行记录：讨论中 @Agent 触发的 Run，以及提问卡片上的回答发起的 Run；并入后一次提问的不显示。
 * - 提问卡片（GC-S3）与推荐按钮（GC-S4）：挂在那次执行最后一条回复上，没有回复时挂在执行记录上。卡片上的回答与
 *   “交给它”的问题不单独显示。
 * - 任务卡片：任务创建、Agent 任务每次执行结束（定时执行“无变化”标为 quiet）、任务标记完成，
 *   以及经 Agent 的编辑 / 改派 / 状态推进（S6）。卡片取自 project_tasks / runs /
 *   project_task_events，不写入消息表，不进 Agent 对话历史。
 * - 群助手自动回复（GC-S5）：执行没有会话，只显示它的回复，不出执行记录。
 * - 系统记录：群组创建，以及成员、Agent 成员、创建人、自动回复、归档与恢复相关的空间动态。
 */
export type WorkspaceTimelineItem =
  | {
      kind: 'message'
      id: string
      at: string
      sessionId: string
      sessionTitle: string
      role: 'user' | 'assistant'
      content: string
      senderId: string | null
      senderName: string | null
      agentName: string | null
      runId: string | null
      runRequesterName: string | null
      /** 用户发言触发 Run 时附带的输入文件名；无文件时为 null。 */
      attachments?: string[] | null
      /** GC-S2：用户发言回复的消息；没有回复时为 null。 */
      replyTo?: TimelineMessageQuote | null
      /** GC-S2：Agent 回复所答的问题。 */
      question?: TimelineMessageQuote | null
      /** GC-S2：Agent 回复对应的 Agent 成员；已移出时为 null。 */
      agentMemberId?: string | null
      /** GC-S2：Agent 回复那次执行用的附件，已移除的不返回；回复它时带上。 */
      files?: Array<{ id: string; name: string }> | null
      /** D38：该发言 @ 并登记了提醒的同事（用户 id）。 */
      mentionedUserIds: string[]
      /** GC-S3：这次执行向原提问者提出的问题，挂在最后一条回复上。 */
      userQuestion?: GroupQuestionView
      /** GC-S4：这次执行推荐的 AI 同事，挂在最后一条回复上。 */
      recommendations?: GroupRecommendationView[]
      /** GC-S5：群助手自动回复；其他回复为 null。 */
      autoReply?: TimelineAutoReply | null
    }
  | {
      kind: 'run'
      id: string
      at: string
      sessionId: string
      sessionTitle: string
      runId: string
      status: string
      requesterName: string
      agentName: string | null
      stoppedByName: string | null
      /** GC-S2：这次执行所答的问题。 */
      question?: TimelineMessageQuote | null
      /** GC-S3：提问后没有写回复的执行带提问卡片；`agentMemberId` 用来判断本人能不能回答。 */
      userQuestion?: GroupQuestionView
      agentMemberId?: string | null
      recommendations?: GroupRecommendationView[]
    }
  | {
      kind: 'task'
      id: string
      at: string
      event: 'created' | 'run_finished' | 'completed' | 'edited' | 'reassigned' | 'status_changed'
      actorName: string | null
      /** 经 Agent 写入时标注“经 某 Agent”（S6）。 */
      viaAgentName: string | null
      /** TK-S3：Agent 在执行中判断任务已完成（completed）。 */
      agentJudged?: boolean
      /** 经 Agent 新建任务的那次执行（2026-12 第 4 步）：同一执行新建的多个任务在群聊中合为一张汇总卡片。 */
      viaRunId?: string | null
      task: {
        id: string
        title: string
        status: 'todo' | 'in_progress' | 'done'
        assigneeType: 'employee' | 'agent'
        assigneeName: string
        schedule: Record<string, unknown> | null
        removed: boolean
      }
      run: { id: string; status: string; scheduled: boolean; quiet: boolean; summary: string | null } | null
      /** 完成说明（completed）。 */
      note: string | null
      /**
       * 经 Agent 的修改内容（S6，edited / reassigned / status_changed）：事件 metadata 去掉 via，
       * edited 含新值与 previous（原值），reassigned / status_changed 含 from / to。
       */
      changes?: Record<string, unknown> | null
    }
  | {
      kind: 'system'
      id: string
      at: string
      activityKind: string
      /** 操作人 id：前端按它合并连续的系统消息（SM8），重名的两个人不会被合并。 */
      actorId: string | null
      actorName: string
      /** 动态指向的成员或 Agent 的名称（SM2）；其他种类或取不到时为 null。 */
      subjectName: string | null
      safeMetadata: Record<string, unknown>
    }

/** 自动回复的来源与“请 X 协助”（GC-S5）。 */
export interface TimelineAutoReply {
  id: string
  /** 回答的依据：知识库文档或项目简报。 */
  sources: AutoReplySource[]
  /** 可以请来协助的同事，只有提问者能点；已经请过、问题已答上或查看者不是提问者时为 null。 */
  helper: { userId: string; name: string } | null
  /** 已经请过同事：全群可见。 */
  asked: { askerName: string; helperName: string } | null
}

export interface WorkspaceTimelinePage {
  workspaceId: string
  /** GC-S5：查看者自己的自动回复提示（输入区上方），没有时为 null。 */
  autoReplyPrompt: AutoReplyPrompt | null
  items: WorkspaceTimelineItem[]
  nextCursor: string | null
}

/** 在群聊中显示为系统记录的空间动态（文件、简报与任务另有页签或卡片）。 */
export const timelineSystemKinds = [
  'member_added', 'member_removed', 'member_exit', 'role_changed', 'owner_transferred',
  'agent_member_added', 'agent_member_removed', 'workspace_archived', 'workspace_restored', 'auto_reply_changed',
] as const

interface TimelineRow {
  kind: WorkspaceTimelineItem['kind']
  id: string
  at: Date
  cursorTimestamp: string
  payload: Record<string, unknown>
}

export class PostgresWorkspaceTimelineService {
  private readonly database: DatabaseClient
  private readonly workspaces: PostgresWorkspaceService
  private readonly questions?: TimelineQuestionReader
  private readonly recommendations?: TimelineRecommendationReader
  private readonly autoReplies?: TimelineAutoReplyReader

  constructor(
    database: DatabaseClient,
    workspaces: PostgresWorkspaceService,
    questions?: TimelineQuestionReader,
    recommendations?: TimelineRecommendationReader,
    autoReplies?: TimelineAutoReplyReader,
  ) {
    this.database = database
    this.workspaces = workspaces
    this.questions = questions
    this.recommendations = recommendations
    this.autoReplies = autoReplies
  }

  async getTimeline(input: { workspaceId: string; actorUserId: string; before?: string; limit?: number }): Promise<WorkspaceTimelinePage> {
    const workspaceId = input.workspaceId?.trim()
    // 与动态接口同一口径：空 ID 与 standalone 不得落到本人个人空间（GET 不产生写入）。
    if (!workspaceId || workspaceId === 'standalone') throw requestInvalid('仅支持团队工作空间查看群聊')
    const access = await this.workspaces.resolveReadableWorkspace(workspaceId, input.actorUserId)
    if (access.type === 'personal') throw requestInvalid('仅支持团队工作空间查看群聊')
    const limit = input.limit ?? 40
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw requestInvalid('limit 必须是 1 到 100 之间的整数')
    const cursor = input.before ? decodeTargetCursor(input.before) : null
    const sql = this.database
    // 两段式：先只按 (at, id) 排序取出本页的 limit + 1 条键，再只为这几十条组装正文。
    // 原先每个分支对空间内全部发言、执行记录先拼完整 jsonb（含正文、附件、提及、Agent 名）
    // 再在最外层排序截断，耗时随空间发言数线性增长（实测 1 万条发言约 280 ms/页）。
    const rows = await sql<TimelineRow[]>`
      with task_sessions as (
        select pt.session_id as session_id from project_tasks pt
         where pt.tenant_id = ${tenantId} and pt.workspace_id = ${workspaceId} and pt.session_id is not null
        union
        select e.session_id from project_task_events e
          join project_tasks pt on pt.tenant_id = e.tenant_id and pt.id = e.task_id
         where e.tenant_id = ${tenantId} and pt.workspace_id = ${workspaceId} and e.session_id is not null
      ),
      discussions as (
        select s.id, s.title from sessions s
         where s.tenant_id = ${tenantId} and s.workspace_id = ${workspaceId}
           and s.audience = 'workbench' and s.status = 'active'
           and s.id not in (select session_id from task_sessions)
      ),
      tasks as (
        select pt.*, coalesce(au.display_name, wav.agent_spec #>> '{metadata,name}', ag.name, 'Agent') as assignee_name
          from project_tasks pt
          left join users au on au.tenant_id = pt.tenant_id and au.id = pt.assignee_user_id
          left join workspace_agent_members wam on wam.tenant_id = pt.tenant_id and wam.id = pt.assignee_agent_member_id
          left join agent_versions wav on wav.tenant_id = wam.tenant_id and wav.id = wam.agent_version_id
          left join agents ag on ag.tenant_id = wam.tenant_id and ag.id = wam.agent_id
         where pt.tenant_id = ${tenantId} and pt.workspace_id = ${workspaceId}
      ),
      -- 第一段：各分支只出排序键与来源行 id（source 区分同一 kind 的不同分支）。
      keys as (
        select 'message'::text as kind, 'm'::text as source, 'm:' || m.id as id, m.created_at as at,
               m.id as ref_id, null::text as task_id
          from messages m
          join discussions d on d.id = m.session_id
         where m.tenant_id = ${tenantId} and m.role in ('user', 'assistant') and not m.merged
        union all
        -- Run 在触发它的那条发言之前几毫秒创建；执行记录按“不早于触发发言”排序，始终显示在发言之后。
        select 'run', 'r', 'r:' || r.id, greatest(r.created_at, coalesce(trigger_message.created_at, r.created_at)),
               r.id, null
          from runs r
          join discussions d on d.id = r.session_id
          join users ru on ru.tenant_id = r.tenant_id and ru.id = r.requested_by
          left join lateral (
            select min(tm.created_at) as created_at from messages tm
             where tm.tenant_id = r.tenant_id and tm.run_id = r.id and tm.role = 'user'
          ) trigger_message on true
         where r.tenant_id = ${tenantId} and r.superseded_by_run_id is null
        union all
        select 'task', 'tc', 'tc:' || t.id, t.created_at, t.id, t.id
          from tasks t
        union all
        select 'task', 'tr', 'tr:' || r.id, r.updated_at, r.id, t.id
          from runs r
          join tasks t on t.session_id = r.session_id and t.assignee_type = 'agent'
         where r.tenant_id = ${tenantId} and r.status in ('succeeded', 'failed', 'cancelled')
        union all
        select 'task', 'td', 'td:' || e.id, e.created_at, e.id, t.id
          from project_task_events e
          join tasks t on t.id = e.task_id
         where e.tenant_id = ${tenantId}
           -- 群聊只显示任务完成，以及经 Agent 的编辑 / 改派 / 状态推进（S6 结果卡片）；人直接的
           -- 编辑、改派与执行自动推进的状态只在任务对话中显示。
           and (e.kind = 'completed'
             or (e.kind in ('edited', 'reassigned', 'status_changed') and e.metadata ? 'via'))
        union all
        -- 写明自动回复的“群助手 加入了群组”单独一行（GC11），排在同一批加入的成员之后，不把它们拆成两段。
        select 'system', 'a', 'a:' || ae.id,
               ae.occurred_at + case when ae.safe_metadata ? 'autoReplyMode' then interval '1 microsecond' else interval '0' end,
               ae.id, null
          from workspace_activity_events ae
         where ae.tenant_id = ${tenantId} and ae.workspace_id = ${workspaceId}
           and ae.kind in ${sql([...timelineSystemKinds])}
        union all
        -- 建群与添加成员在同一事务内写入、时间相同：“创建了群组”提前 1 微秒，排在同一时间的动态之前（SM3）。
        select 'system', 'w', 'w:' || w.id, w.created_at - interval '1 microsecond', w.id, null
          from workspaces w
         where w.tenant_id = ${tenantId} and w.id = ${workspaceId}
      ),
      page as (
        select * from keys
         where ${cursor === null ? sql`true` : sql`(at, id) < (${cursor.lastActiveAt}::text::timestamptz, ${cursor.id})`}
         order by at desc, id desc
         limit ${limit + 1}
      ),
      -- 第二段：只为本页的键组装正文，口径与各分支原样一致。
      items as (
        select p.kind, p.id, p.at,
               jsonb_build_object(
                 'sessionId', d.id, 'sessionTitle', d.title, 'role', m.role, 'content', m.content,
                 'senderId', coalesce(m.sender_user_id, r.requested_by), 'senderName', su.display_name,
                 'agentName', case when m.role = 'assistant' then mag.name end,
                 'runId', m.run_id, 'runRequesterName', ru.display_name,
                 'mentionedUserIds', array(select mm.mentioned_user_id from message_mentions mm
                    where mm.tenant_id = m.tenant_id and mm.message_id = m.id order by mm.mentioned_user_id),
                 -- 输入文件取该 Run 所有 Attempt 的去重并集（审批恢复的 Attempt 不重新登记输入文件）；
                 -- 同一会话更早的 Run 已用过的文件是跨轮延续带入的，不算本条发言发送。带引用的发言不延续
                 -- 附件，输入文件都是发送者确认过的，全部显示（GC-S2）。记着自己选了哪些附件的提问以它为准：输入文件里
                 -- 可能有并入的提问的附件，并入的执行则可能没有输入文件。
                 'attachments', case when m.role = 'user' and r.question_agent_member_id is not null then (
                   select jsonb_agg(f.original_name order by chosen.position)
                     from unnest(r.question_file_ids) with ordinality chosen(id, position)
                     join file_objects f on f.tenant_id = r.tenant_id and f.id = chosen.id
                 ) when m.role = 'user' then (
                   select jsonb_agg(input.name order by input.at, input.name)
                     from (
                       select f.original_name as name, min(rif.created_at) as at
                         from run_input_files rif
                         join file_objects f on f.tenant_id = rif.tenant_id and f.id = rif.file_id
                        where rif.tenant_id = r.tenant_id and rif.run_id = r.id
                          and (m.reply_to_message_id is not null or not exists (
                            select 1 from run_input_files earlier
                              join runs er on er.tenant_id = earlier.tenant_id and er.id = earlier.run_id
                             where earlier.tenant_id = rif.tenant_id and earlier.file_id = rif.file_id
                               and er.session_id = r.session_id and er.created_at < r.created_at
                          ))
                        group by rif.file_id, f.original_name
                     ) input
                 ) end,
                 'replyTo', case when m.role = 'user' then (${messageQuoteSql(sql, sql`q.id = m.reply_to_message_id`)}) end,
                 -- 自动回复自己记着答的是哪条发言，其他回复按执行取。
                 'question', case when m.role = 'assistant' then (${messageQuoteSql(sql, sql`q.id = coalesce(m.reply_to_message_id, ${answeredMessageIdSql(sql)})`)}) end,
                 'autoReply', case when m.role = 'assistant' and m.run_id is not null and r.session_id is null
                   then (${autoReplySql(sql, input.actorUserId)}) end,
                 'agentMemberId', case when m.role = 'assistant' then (
                   select wam.id from workspace_agent_members wam
                    where wam.tenant_id = m.tenant_id and wam.workspace_id = ${workspaceId} and wam.agent_id = mag.id
                      and wam.status <> 'removed'
                 ) end,
                 'files', case when m.role = 'assistant' then (
                   select jsonb_agg(jsonb_build_object('id', input.id, 'name', input.name) order by input.at, input.name)
                     from (
                       select f.id, f.original_name as name, min(rif.created_at) as at
                         from run_input_files rif
                         join file_objects f on f.tenant_id = rif.tenant_id and f.id = rif.file_id
                        where rif.tenant_id = r.tenant_id and rif.run_id = r.id and f.removed_at is null
                        group by f.id, f.original_name
                     ) input
                 ) end) as payload
          from page p
          join messages m on m.tenant_id = ${tenantId} and m.id = p.ref_id
          join discussions d on d.id = m.session_id
          left join runs r on r.tenant_id = m.tenant_id and r.id = m.run_id
          left join run_attempts ra on ra.tenant_id = r.tenant_id and ra.id = r.current_attempt_id
          left join agent_versions mav on mav.tenant_id = m.tenant_id and mav.id = ra.manifest_agent_version_id
          left join agents mag on mag.tenant_id = mav.tenant_id and mag.id = mav.agent_id
          left join users su on su.tenant_id = m.tenant_id and su.id = coalesce(m.sender_user_id, r.requested_by)
          left join users ru on ru.tenant_id = r.tenant_id and ru.id = r.requested_by
         where p.source = 'm'
        union all
        select p.kind, p.id, p.at,
               jsonb_build_object(
                 'sessionId', d.id, 'sessionTitle', d.title, 'runId', r.id, 'status', r.status,
                 'requesterName', ru.display_name, 'agentName', coalesce(rag.name, qag.name),
                 'stoppedByName', case when r.status = 'cancelled' then stopper.display_name end,
                 'question', (${messageQuoteSql(sql, sql`q.id = ${answeredMessageIdSql(sql)}`)}))
          from page p
          join runs r on r.tenant_id = ${tenantId} and r.id = p.ref_id
          join discussions d on d.id = r.session_id
          join users ru on ru.tenant_id = r.tenant_id and ru.id = r.requested_by
          left join users stopper on stopper.tenant_id = r.tenant_id and stopper.id = r.cancel_requested_by
          left join run_attempts ra on ra.tenant_id = r.tenant_id and ra.id = r.current_attempt_id
          left join agent_versions rav on rav.tenant_id = r.tenant_id and rav.id = ra.manifest_agent_version_id
          left join agents rag on rag.tenant_id = rav.tenant_id and rag.id = rav.agent_id
          left join workspace_agent_members qwam on qwam.tenant_id = r.tenant_id and qwam.id = r.question_agent_member_id
          left join agents qag on qag.tenant_id = qwam.tenant_id and qag.id = qwam.agent_id
         where p.source = 'r'
        union all
        select p.kind, p.id, p.at,
               jsonb_build_object('event', 'created', 'actorName', cu.display_name,
                 'viaAgentName', t.created_via ->> 'agentName', 'viaRunId', t.created_via ->> 'runId',
                 'task', ${taskJson(sql)}, 'run', null, 'note', null)
          from page p
          join tasks t on t.id = p.task_id
          left join users cu on cu.tenant_id = t.tenant_id and cu.id = t.created_by
         where p.source = 'tc'
        union all
        select p.kind, p.id, p.at,
               jsonb_build_object('event', 'run_finished', 'actorName', ru.display_name,
                 'viaAgentName', null, 'task', ${taskJson(sql)},
                 'run', jsonb_build_object('id', r.id, 'status', r.status,
                   'scheduled', scheduled.id is not null,
                   'quiet', scheduled.id is not null and coalesce(btrim(reply.content), '') like '无变化%',
                   'summary', reply.content),
                 'note', null)
          from page p
          join runs r on r.tenant_id = ${tenantId} and r.id = p.ref_id
          join tasks t on t.id = p.task_id
          left join users ru on ru.tenant_id = r.tenant_id and ru.id = r.requested_by
          left join lateral (
            select e.id from project_task_events e
             where e.tenant_id = r.tenant_id and e.task_id = t.id and e.kind = 'scheduled_run'
               and e.metadata ->> 'runId' = r.id
             limit 1
          ) scheduled on true
          left join lateral (
            select rm.content from messages rm
             where rm.tenant_id = r.tenant_id and rm.run_id = r.id and rm.role = 'assistant'
             order by rm.created_at desc, rm.id desc
             limit 1
          ) reply on true
         where p.source = 'tr'
        union all
        select p.kind, p.id, p.at,
               jsonb_build_object('event', e.kind, 'actorName', eu.display_name,
                 'viaAgentName', e.metadata #>> '{via,agentName}',
                 'agentJudged', coalesce((e.metadata ->> 'agentJudged')::boolean, false),
                 'task', ${taskJson(sql)}, 'run', null,
                 'note', case when e.kind = 'completed' then e.metadata ->> 'note' end,
                 'changes', case when e.kind = 'completed' then null else e.metadata - 'via' end)
          from page p
          join project_task_events e on e.tenant_id = ${tenantId} and e.id = p.ref_id
          join tasks t on t.id = p.task_id
          left join users eu on eu.tenant_id = e.tenant_id and eu.id = e.actor_user_id
         where p.source = 'td'
        union all
        select p.kind, p.id, p.at,
               jsonb_build_object('activityKind', ae.kind, 'actorId', ae.actor_user_id,
                 'actorName', coalesce(au.display_name, '成员'),
                 'subjectName', ${activitySubjectNameSql(sql, 'ae')},
                 'safeMetadata', ae.safe_metadata)
          from page p
          join workspace_activity_events ae on ae.tenant_id = ${tenantId} and ae.id = p.ref_id
          left join users au on au.tenant_id = ae.tenant_id and au.id = ae.actor_user_id
         where p.source = 'a'
        union all
        select p.kind, p.id, p.at,
               jsonb_build_object('activityKind', 'workspace_created', 'actorId', w.created_by,
                 'actorName', coalesce(wu.display_name, '成员'), 'subjectName', null,
                 'safeMetadata', '{}'::jsonb)
          from page p
          join workspaces w on w.tenant_id = ${tenantId} and w.id = p.ref_id
          left join users wu on wu.tenant_id = w.tenant_id and wu.id = w.created_by
         where p.source = 'w'
      )
      select kind, id, at, payload,
             to_char(at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "cursorTimestamp"
        from items
       order by at desc, id desc
    `
    const page = rows.slice(0, limit)
    const last = page.at(-1)
    const [items, autoReplyPrompt] = await Promise.all([
      this.withRunCards(page.map(toItem), input.actorUserId),
      this.autoReplies?.promptFor(workspaceId, input.actorUserId) ?? null,
    ])
    return {
      workspaceId,
      autoReplyPrompt,
      items,
      nextCursor: rows.length > limit && last ? encodeTargetCursor(last.cursorTimestamp, last.kind, last.id) : null,
    }
  }

  /** 提问卡片与推荐按钮：挂在那次执行最后一条回复上，没有回复时挂在执行记录上。 */
  private async withRunCards(items: WorkspaceTimelineItem[], viewerUserId: string): Promise<WorkspaceTimelineItem[]> {
    const runIds = [...new Set(items.flatMap(item => (item.kind === 'message' || item.kind === 'run') && item.runId ? [item.runId] : []))]
    const [questions, recommendations] = await Promise.all([
      this.questions?.loadForGroup(runIds) ?? [],
      this.recommendations?.loadForGroup(runIds, viewerUserId) ?? [],
    ])
    if (!questions.length && !recommendations.length) return items
    const questionOf = new Map(questions.map(question => [question.view.runId, question]))
    const recommendationsOf = new Map(recommendations.map(item => [item.runId, item]))
    return items.map((item) => {
      if ((item.kind !== 'message' && item.kind !== 'run') || !item.runId) return item
      const question = questionOf.get(item.runId)
      const recommended = recommendationsOf.get(item.runId)
      const attached = (replyMessageId: string | null) => item.kind === 'message' ? item.id === `m:${replyMessageId}` : !replyMessageId
      return {
        ...item,
        ...(question && attached(question.replyMessageId) ? {
          userQuestion: question.view, ...(item.kind === 'run' ? { agentMemberId: question.agentMemberId } : {}),
        } : {}),
        ...(recommended && attached(recommended.replyMessageId) ? { recommendations: recommended.recommendations } : {}),
      }
    })
  }
}

/**
 * 执行 `r` 所答的消息：触发它的发言。提问卡片上的回答不单独显示，改为引用 Agent 的那条提问（GC-S3）。
 */
function answeredMessageIdSql(sql: DatabaseClient): ReturnType<DatabaseClient> {
  return sql`(
    select case when tm.merged then tm.reply_to_message_id else tm.id end from messages tm
     where tm.tenant_id = r.tenant_id and tm.run_id = r.id and tm.role = 'user'
     order by tm.created_at, tm.id limit 1
  )`
}

/** 自动回复的消息 `m`（GC-S5）：来源，以及提问者能不能请同事协助。 */
function autoReplySql(sql: DatabaseClient, viewerUserId: string) {
  return sql`
    select jsonb_build_object('id', ar.id, 'sources', ar.sources,
             'helper', case when helper.id is not null then jsonb_build_object('userId', helper.id, 'name', helper.display_name) end,
             'asked', case when helped.id is not null then jsonb_build_object('askerName', asker.display_name, 'helperName', helped.display_name) end)
      from group_auto_replies ar
      join workspaces w on w.tenant_id = ar.tenant_id and w.id = ar.workspace_id
      join users asker on asker.tenant_id = ar.tenant_id and asker.id = ar.asker_user_id
      left join users helped on helped.tenant_id = ar.tenant_id and helped.id = ar.help_user_id
      left join users helper on helper.tenant_id = ar.tenant_id and helper.id = ${helperUserIdSql(sql)}
        and ar.outcome = 'unanswered' and ar.help_message_id is null and ar.asker_user_id = ${viewerUserId}
        and helper.id <> ar.asker_user_id and w.status = 'active'
     where ar.tenant_id = m.tenant_id and ar.run_id = m.run_id
  `
}

/** 引用的原文只取开头一段，足够生成单行预览；`q` 是被引用的消息。 */
const quoteSourceLength = 2_000

/**
 * 一条被引用的消息（GC-S2）：发送者与正文开头；原消息或它所在的讨论已删除时不返回正文。
 * 多条符合时取最早一条。
 */
function messageQuoteSql(sql: DatabaseClient, condition: ReturnType<DatabaseClient>) {
  return sql`
    select jsonb_build_object('messageId', q.id,
             'senderName', case when q.role = 'assistant' then coalesce(qag.name, 'Agent') else coalesce(qu.display_name, '成员') end,
             'text', case when q.removed_at is null and not q.not_sent_to_model and qs.status = 'active'
               then left(q.content, ${quoteSourceLength}) end)
      from messages q
      join sessions qs on qs.tenant_id = q.tenant_id and qs.id = q.session_id
      left join runs qr on qr.tenant_id = q.tenant_id and qr.id = q.run_id
      left join users qu on qu.tenant_id = q.tenant_id and qu.id = coalesce(q.sender_user_id, qr.requested_by)
      left join run_attempts qa on qa.tenant_id = qr.tenant_id and qa.id = qr.current_attempt_id
      left join agent_versions qav on qav.tenant_id = qr.tenant_id and qav.id = qa.manifest_agent_version_id
      left join agents qag on qag.tenant_id = qav.tenant_id and qag.id = qav.agent_id
     where q.tenant_id = ${tenantId} and ${condition}
     order by q.created_at, q.id
     limit 1
  `
}

function toQuote(value: unknown): TimelineMessageQuote | null {
  const quote = value as TimelineMessageQuote | null | undefined
  return quote ? { ...quote, text: quote.text === null ? null : previewText(quote.text) } : null
}

function taskJson(sql: DatabaseClient) {
  return sql`jsonb_build_object('id', t.id, 'title', t.title, 'status', t.status,
    'assigneeType', t.assignee_type, 'assigneeName', t.assignee_name, 'schedule', t.schedule,
    'removed', t.removed_at is not null)`
}

function toItem(row: TimelineRow): WorkspaceTimelineItem {
  const at = row.at.toISOString()
  const payload = row.payload
  if (row.kind === 'task') {
    const run = payload['run'] as { summary?: string | null } | null
    return {
      kind: 'task',
      id: row.id,
      at,
      ...payload,
      run: run ? { ...run, summary: run.summary ? previewText(run.summary) : null } : null,
    } as WorkspaceTimelineItem
  }
  if (row.kind === 'message' || row.kind === 'run') {
    return {
      kind: row.kind, id: row.id, at, ...payload,
      ...('replyTo' in payload ? { replyTo: toQuote(payload['replyTo']) } : {}),
      question: toQuote(payload['question']),
    } as WorkspaceTimelineItem
  }
  return { kind: row.kind, id: row.id, at, ...payload } as WorkspaceTimelineItem
}
