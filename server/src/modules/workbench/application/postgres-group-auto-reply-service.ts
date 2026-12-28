import { randomUUID } from 'node:crypto'

import {
  autoReplyDeadlineSeconds,
  autoReplyExpirySeconds,
  autoReplyFollowUpSeconds,
  autoReplyHelpingMinutes,
  autoReplyPauseSeconds,
  autoReplyPrompts,
  type ActiveAutoReplyMode,
  type AutoReplyDecision,
  type AutoReplyInputs,
  type AutoReplyMode,
  type AutoReplyPrompt,
} from '../../../domain/group-auto-reply.ts'
import { authorizationDenied } from '../../../domain/authorization-errors.ts'
import { notFound } from '../../../domain/request-errors.ts'
import { tenantId } from '../../../domain/tenant.ts'
import { notifyWorkspaceActivity } from '../../../infrastructure/events/workspace-activity-notifier.ts'
import type { DatabaseClient, DatabaseTransaction } from '../../../infrastructure/postgres/database.ts'
import { GROUP_ASSISTANT_AGENT_ID } from '../../agent/agent-workbench-directory.ts'
import { groupDiscussionPredicate } from '../../notification/group-discussion.ts'
import { recordUserNotification } from '../../notification/user-notification-writer.ts'
import { recordMentions } from './message-mentions.ts'
import { workspaceStateConflict } from './workspace-state-conflict-error.ts'

type Sql = DatabaseClient | DatabaseTransaction

/** 没有结果地结束：失败、过期会在“立即”档的提示行告诉提问者，取消不提示。 */
type AutoReplyEnd = 'failed' | 'expired' | 'cancelled'

/** 领取后交给执行的一条记录。 */
export interface ClaimedAutoReply {
  id: string
  workspaceId: string
  sessionId: string
  askerUserId: string
  messageIds: string[]
  /** 群助手成员固定的版本。 */
  agentVersionId: string
  inputs: AutoReplyInputs
}

interface RecordState {
  id: string
  workspaceId: string
  /** 复核（8.5）：档位没变、群未归档、提问者仍在职且是成员、群助手可用，也没有被后来的发言取消。 */
  valid: boolean
  /** 等名额超时。 */
  expired: boolean
  /** 执行中且过了截止时间。 */
  overdue: boolean
  status: 'waiting' | 'running'
  runStatus: string | null
}

/**
 * 群助手自动回复的待回复记录（群聊协作方案 8.3～8.6，GC-S5）。登记、取消、领取、复核和写入都先锁空间行，同一个群里依次
 * 进行；时间一律用数据库时间。执行由 run/orchestration 的 GroupAutoReplyEntry 发起，这里只管记录与群聊消息。
 */
export class PostgresGroupAutoReplyService {
  private readonly database: DatabaseClient
  private readonly idleWaitMinutes: () => number

  constructor(database: DatabaseClient, options: { idleWaitMinutes: () => number }) {
    this.database = database
    this.idleWaitMinutes = options.idleWaitMinutes
  }

  /**
   * 群里的一条讨论消息（没有 @Agent），与消息同一事务、已锁空间行：取消受它影响的记录，再按规则登记或并入。
   * 返回需要多久后处理；null 表示不用另外唤醒。
   */
  async noteDiscussionMessage(transaction: DatabaseTransaction, message: {
    id: string
    sessionId: string
    userId: string
    mentionedUserIds: readonly string[]
    replyToMessageId: string | null
  }): Promise<{ wakeInMs: number } | null> {
    const [group] = await transaction<Array<{
      workspaceId: string; mode: AutoReplyMode; discussion: boolean; helperUserId: string | null
      members: number; assistantAvailable: boolean; repliesToColleague: boolean
    }>>`
      select w.id as "workspaceId", w.auto_reply_mode as mode, ${groupDiscussionPredicate(transaction)} as discussion,
             ${helperUserIdSql(transaction)} as "helperUserId",
             (select count(*)::integer from workspace_members wm
                join users u on u.tenant_id = wm.tenant_id and u.id = wm.user_id and u.status = 'active'
               where wm.tenant_id = w.tenant_id and wm.workspace_id = w.id) as members,
             exists (${assistantSql(transaction)}) as "assistantAvailable",
             exists (
               select 1 from messages replied
                where replied.tenant_id = w.tenant_id and replied.id = ${message.replyToMessageId}
                  and replied.role = 'user' and replied.sender_user_id is distinct from ${message.userId}
             ) as "repliesToColleague"
        from sessions s join workspaces w on w.tenant_id = s.tenant_id and w.id = s.workspace_id
       where s.tenant_id = ${tenantId} and s.id = ${message.sessionId}
    `
    // 关闭时没有等待或执行中的记录：改档已经取消。
    if (!group || group.mode === 'off' || !group.discussion) return null
    const toColleague = group.repliesToColleague || message.mentionedUserIds.some(id => id !== message.userId)
    const cancelled = await cancelBySpeech(transaction, group.workspaceId, message.userId, toColleague ? 'colleague' : 'group')
    const wake = cancelled ? { wakeInMs: 0 } : null
    if (toColleague || group.members < 2 || !group.assistantAvailable) return wake
    if (group.mode === 'now' && group.helperUserId === message.userId) return wake

    const followUp = group.mode === 'idle' && await this.isFollowUp(transaction, group.workspaceId, message.userId)
    const pause = group.mode === 'now' || followUp ? autoReplyPauseSeconds : this.idleWaitMinutes() * 60
    const [registered] = await transaction<Array<{ waitSeconds: number }>>`
      insert into group_auto_replies (
        id, tenant_id, workspace_id, session_id, asker_user_id, mode, follow_up, message_ids, trigger_message_id, due_at
      ) values (
        ${`auto-reply-${randomUUID()}`}, ${tenantId}, ${group.workspaceId}, ${message.sessionId}, ${message.userId},
        ${group.mode}, ${followUp}, ${[message.id]}, ${message.id}, now() + make_interval(secs => ${pause})
      )
      on conflict (tenant_id, workspace_id, asker_user_id) where status = 'waiting' do update
         set session_id = excluded.session_id,
             message_ids = group_auto_replies.message_ids || excluded.message_ids,
             trigger_message_id = excluded.trigger_message_id,
             follow_up = group_auto_replies.follow_up or excluded.follow_up,
             due_at = case when group_auto_replies.follow_up then now() + make_interval(secs => ${autoReplyPauseSeconds}) else excluded.due_at end,
             updated_at = now()
      returning extract(epoch from due_at - now())::integer as "waitSeconds"
    `
    const waitSeconds = registered!.waitSeconds
    // 停顿 5 秒的另外唤醒；等几分钟的由定时扫描领取。
    if (waitSeconds > autoReplyPauseSeconds) return wake
    return { wakeInMs: wake ? 0 : waitSeconds * 1000 }
  }

  /**
   * 有人在群聊讨论里 @ 了 Agent：取消这个人自己的记录，以及“没人回应时”其他人的记录。返回是否有取消的。
   */
  async noteAgentMention(workspaceId: string, userId: string): Promise<boolean> {
    return this.database.begin(async transaction => {
      const mode = await lockGroup(transaction, workspaceId)
      return mode !== null && mode !== 'off' && await cancelBySpeech(transaction, workspaceId, userId, 'agent')
    })
  }

  /** GC25：群助手刚自动回复过这个人，期间没有其他同事说话，问题也没有交给其他 Agent。 */
  private async isFollowUp(transaction: DatabaseTransaction, workspaceId: string, askerUserId: string): Promise<boolean> {
    const [row] = await transaction<{ followUp: boolean }[]>`
      select exists (
        select 1 from group_auto_replies p
         where p.tenant_id = ${tenantId} and p.workspace_id = ${workspaceId} and p.asker_user_id = ${askerUserId}
           and p.reply_message_id is not null
           and p.finished_at > now() - make_interval(secs => ${autoReplyFollowUpSeconds})
           and not exists (
             select 1 from messages x join sessions s on s.tenant_id = x.tenant_id and s.id = x.session_id
              where s.tenant_id = p.tenant_id and s.workspace_id = p.workspace_id and s.last_active_at >= p.finished_at
                and ${groupDiscussionPredicate(transaction)}
                and x.role = 'user' and x.created_at > p.finished_at
                and (x.sender_user_id is distinct from p.asker_user_id or x.run_id is not null)
           )
      ) as "followUp"
    `
    return row!.followUp
  }

  /**
   * 收尾不再继续的记录：复核不通过、等名额超时、执行已中断或过了截止时间。返回需要刷新提示行的群，和记录已结束但仍在
   * 进行的执行（由调用方停止）。
   */
  async settle(): Promise<{ workspaceIds: string[]; runIds: string[] }> {
    const workspaceIds = new Set<string>()
    for (const record of await this.states(this.database)) {
      if (!endOf(record)) continue
      const settled = await this.database.begin(async transaction => {
        await lockGroup(transaction, record.workspaceId)
        const [current] = await this.states(transaction, record.id)
        const end = current && endOf(current)
        if (end) await endRecord(transaction, record.id, end)
        return Boolean(end)
      })
      if (settled) workspaceIds.add(record.workspaceId)
    }
    const runs = await this.database<{ runId: string }[]>`
      select r.run_id as "runId" from group_auto_replies r
        join runs run on run.tenant_id = r.tenant_id and run.id = r.run_id and run.status in ('queued', 'running')
       where r.tenant_id = ${tenantId} and r.run_id is not null
         and r.status in ('failed', 'cancelled') and r.finished_at > now() - interval '1 day'
    `
    return { workspaceIds: [...workspaceIds], runIds: runs.map(run => run.runId) }
  }

  private states(sql: Sql, id?: string) {
    return sql<RecordState[]>`
      select r.id, r.workspace_id as "workspaceId", r.status, run.status as "runStatus",
             ${validSql(sql)} as valid,
             (r.status = 'waiting' and not exists (
               select 1 from group_auto_replies p
                where p.tenant_id = r.tenant_id and p.workspace_id = r.workspace_id and p.status = 'running'
             ) and now() > greatest(r.due_at, (
               select max(p.finished_at) from group_auto_replies p
                where p.tenant_id = r.tenant_id and p.workspace_id = r.workspace_id and p.run_id is not null
             )) + make_interval(secs => case when r.mode = 'idle' and not r.follow_up
                  then ${autoReplyExpirySeconds.idle}::integer else ${autoReplyExpirySeconds.short}::integer end)) as expired,
             (r.status = 'running' and now() > r.deadline_at) as overdue
        from group_auto_replies r
        left join runs run on run.tenant_id = r.tenant_id and run.id = r.run_id
       where r.tenant_id = ${tenantId} and r.status in ('waiting', 'running')
         and (${id ?? null}::text is null or r.id = ${id ?? null})
       order by r.due_at, r.id
    `
  }

  /** “立即”档刚到点或还在等名额的群：提问者的提示行要显示“正在查找”。 */
  async searchingWorkspaces(): Promise<string[]> {
    const rows = await this.database<{ workspaceId: string }[]>`
      select distinct workspace_id as "workspaceId" from group_auto_replies
       where tenant_id = ${tenantId} and status = 'waiting' and mode = 'now' and due_at <= now()
    `
    return rows.map(row => row.workspaceId)
  }

  /** 下一条到点的记录；平台同时只执行一条自动回复，有执行中的时为 null。 */
  async nextDue(): Promise<{ id: string; sessionId: string; askerUserId: string; messageIds: string[] } | null> {
    const [next] = await this.database<Array<{ id: string; sessionId: string; askerUserId: string; messageIds: string[] }>>`
      select id, session_id as "sessionId", asker_user_id as "askerUserId", message_ids as "messageIds"
        from group_auto_replies
       where tenant_id = ${tenantId} and status = 'waiting' and due_at <= now()
         and not exists (select 1 from group_auto_replies where tenant_id = ${tenantId} and status = 'running')
       order by due_at, id limit 1
    `
    return next ?? null
  }

  /** 锁空间后复核并领取，`createRun` 在同一事务里建立执行；不再适用、已被并入新发言或别处领取时返回 null。 */
  async claim<Run extends { id: string }>(
    id: string,
    messageIds: readonly string[],
    createRun: (transaction: DatabaseTransaction, record: { workspaceId: string; askerUserId: string }) => Promise<Run>,
  ): Promise<Run | null> {
    return this.database.begin(async transaction => {
      const [found] = await transaction<{ workspaceId: string }[]>`
        select workspace_id as "workspaceId" from group_auto_replies where tenant_id = ${tenantId} and id = ${id}
      `
      if (!found) return null
      await lockGroup(transaction, found.workspaceId)
      const [record] = await transaction<Array<{ workspaceId: string; askerUserId: string; valid: boolean }>>`
        select r.workspace_id as "workspaceId", r.asker_user_id as "askerUserId", ${validSql(transaction)} as valid
          from group_auto_replies r
         where r.tenant_id = ${tenantId} and r.id = ${id} and r.status = 'waiting' and r.due_at <= now()
           and cardinality(r.message_ids) = ${messageIds.length}
           and not exists (select 1 from group_auto_replies p where p.tenant_id = r.tenant_id
             and p.workspace_id = r.workspace_id and p.status = 'running')
      `
      if (!record) return null
      if (!record.valid) {
        await endRecord(transaction, id, 'cancelled')
        return null
      }
      const run = await createRun(transaction, record)
      await transaction`
        update group_auto_replies
           set status = 'running', run_id = ${run.id}, answered_message_id = trigger_message_id,
               deadline_at = now() + make_interval(secs => ${autoReplyDeadlineSeconds}), updated_at = now()
         where tenant_id = ${tenantId} and id = ${id}
      `
      return run
    }) as Promise<Run | null>
  }

  /** 这次执行对应的、仍在执行中的记录。 */
  async runningByRun(runId: string): Promise<ClaimedAutoReply | null> {
    const [record] = await this.database<ClaimedAutoReply[]>`
      select r.id, r.workspace_id as "workspaceId", r.session_id as "sessionId", r.asker_user_id as "askerUserId",
             r.message_ids as "messageIds", r.inputs, wam.agent_version_id as "agentVersionId"
        from group_auto_replies r
        join workspace_agent_members wam on wam.tenant_id = r.tenant_id and wam.workspace_id = r.workspace_id
          and wam.agent_id = ${GROUP_ASSISTANT_AGENT_ID}
       where r.tenant_id = ${tenantId} and r.run_id = ${runId} and r.status = 'running'
    `
    return record ?? null
  }

  /** 记下这次交给模型的来源与 AI 同事，核对结果时用。 */
  async saveInputs(runId: string, inputs: AutoReplyInputs): Promise<void> {
    await this.database`
      update group_auto_replies set inputs = ${this.database.json(JSON.parse(JSON.stringify(inputs)))}, updated_at = now()
       where tenant_id = ${tenantId} and run_id = ${runId} and status = 'running'
    `
  }

  /** 启动前复核；不通过时把记录记为取消。 */
  async recheck(runId: string): Promise<boolean> {
    return this.withRunning(runId, async (transaction, record) => {
      if (record.valid && !record.overdue) return true
      await endRecord(transaction, record.id, record.valid ? 'failed' : 'cancelled')
      return false
    })
  }

  /** 领取前或执行没有结果时结束记录；已经结束的不动。 */
  async end(target: { id: string } | { runId: string }, end: AutoReplyEnd): Promise<void> {
    const sql = this.database
    const rows = await sql<{ workspaceId: string }[]>`
      update group_auto_replies set status = ${end}, finished_at = now(), updated_at = now()
       where tenant_id = ${tenantId} and status in ('waiting', 'running')
         and ${'id' in target ? sql`id = ${target.id}` : sql`run_id = ${target.runId}`}
      returning workspace_id as "workspaceId"
    `
    for (const row of rows) notifyWorkspaceActivity(row.workspaceId)
  }

  /**
   * 写入结果（8.3）：锁定空间后做最后一次复核，与群聊消息、推荐和通知同一事务。截止后才返回的、复核不通过的都不写入；
   * 重复调用没有影响。`recordRecommendations` 把推荐记到这次执行上。
   */
  async finish(
    runId: string,
    decision: AutoReplyDecision,
    recordRecommendations: (transaction: DatabaseTransaction) => Promise<void>,
  ): Promise<void> {
    const workspaceId = await this.withRunning(runId, async (transaction, record) => {
      if (!record.valid || record.overdue) {
        await endRecord(transaction, record.id, record.valid ? 'failed' : 'cancelled')
        return record.workspaceId
      }
      const unanswered = decision.outcome === 'unanswered'
      const helping = unanswered && record.mode === 'now' && await this.colleagueHelping(transaction, record.id)
      const speaks = decision.outcome !== 'silent' && (!unanswered || (record.mode === 'now' && !helping))
      const messageId = speaks ? `message-${record.id}` : null
      if (messageId && decision.outcome !== 'silent') {
        await transaction`
          insert into messages (id, tenant_id, session_id, run_id, role, content, reply_to_message_id)
          values (${messageId}, ${tenantId}, ${record.sessionId}, ${runId}, 'assistant', ${decision.text}, ${record.answeredMessageId})
        `
        await transaction`
          update sessions set last_active_at = now() where tenant_id = ${tenantId} and id = ${record.sessionId}
        `
        if (decision.outcome === 'recommend') await recordRecommendations(transaction)
        await recordUserNotification(transaction, {
          recipientUserId: record.askerUserId, kind: 'agent_replied', workspaceId: record.workspaceId,
          objectType: 'run', objectId: runId, actorUserId: null, dedupeKey: `agent_replied:${runId}`,
          metadata: { sessionId: record.sessionId },
        })
      }
      await transaction`
        update group_auto_replies
           set status = 'done', outcome = ${decision.outcome}, reply_message_id = ${messageId},
               note = ${helping ? decision.text.replace(/。$/, '') : null},
               sources = ${transaction.json(decision.outcome === 'answer' ? decision.sources : [])},
               finished_at = now(), updated_at = now()
         where tenant_id = ${tenantId} and id = ${record.id}
      `
      return record.workspaceId
    })
    if (workspaceId) notifyWorkspaceActivity(workspaceId)
  }

  /** 锁住空间、会话与执行中的记录并复核；已经结束时返回 false。 */
  private async withRunning<T>(runId: string, body: (transaction: DatabaseTransaction, record: {
    id: string; workspaceId: string; sessionId: string; askerUserId: string; answeredMessageId: string
    mode: ActiveAutoReplyMode; valid: boolean; overdue: boolean
  }) => Promise<T>): Promise<T | false> {
    const [found] = await this.database<{ workspaceId: string; sessionId: string }[]>`
      select workspace_id as "workspaceId", session_id as "sessionId" from group_auto_replies
       where tenant_id = ${tenantId} and run_id = ${runId}
    `
    if (!found) return false
    return this.database.begin(async transaction => {
      await lockGroup(transaction, found.workspaceId)
      await transaction`select id from sessions where tenant_id = ${tenantId} and id = ${found.sessionId} for update`
      const [record] = await transaction<Array<Parameters<typeof body>[1]>>`
        select r.id, r.workspace_id as "workspaceId", r.session_id as "sessionId", r.asker_user_id as "askerUserId",
               r.answered_message_id as "answeredMessageId", r.mode, ${validSql(transaction)} as valid,
               now() > r.deadline_at as overdue
          from group_auto_replies r
         where r.tenant_id = ${tenantId} and r.run_id = ${runId} and r.status = 'running'
      `
      return record ? body(transaction, record) : false
    }) as Promise<T | false>
  }

  /** 近 10 分钟有同事在帮这位提问者（8.3）：同事回复或 @ 过，提问者自己 @ 过或请过同事，或协助同事在群里说过话。 */
  private async colleagueHelping(transaction: DatabaseTransaction, id: string): Promise<boolean> {
    const [row] = await transaction<{ helping: boolean }[]>`
      select exists (
        select 1 from group_auto_replies r
          join workspaces w on w.tenant_id = r.tenant_id and w.id = r.workspace_id
          join sessions s on s.tenant_id = r.tenant_id and s.workspace_id = r.workspace_id
            and s.last_active_at > now() - make_interval(mins => ${autoReplyHelpingMinutes})
          join messages x on x.tenant_id = s.tenant_id and x.session_id = s.id and x.role = 'user'
            and x.created_at > now() - make_interval(mins => ${autoReplyHelpingMinutes})
          left join messages replied on replied.tenant_id = x.tenant_id and replied.id = x.reply_to_message_id and replied.role = 'user'
         where r.tenant_id = ${tenantId} and r.id = ${id} and ${groupDiscussionPredicate(transaction)}
           and case when x.sender_user_id = r.asker_user_id
                 then replied.sender_user_id <> r.asker_user_id
                   or exists (select 1 from message_mentions mm where mm.tenant_id = x.tenant_id and mm.message_id = x.id)
                 else replied.sender_user_id = r.asker_user_id
                   or (not x.merged and x.sender_user_id = ${helperUserIdSql(transaction)})
                   or exists (select 1 from message_mentions mm where mm.tenant_id = x.tenant_id and mm.message_id = x.id
                        and mm.mentioned_user_id = r.asker_user_id)
               end
      ) as helping
    `
    return row!.helping
  }

  /** 提问者输入区上方的提示行；没有时为 null。只在“立即”档出现，提问者下次发言时消失。 */
  async promptFor(workspaceId: string, userId: string): Promise<AutoReplyPrompt | null> {
    const rows = await this.database<Array<{ live: boolean; due: boolean; status: string; note: string | null; spoken: boolean }>>`
      select r.status in ('waiting', 'running') as live, r.due_at <= now() as due, r.status, r.note,
             exists (
               select 1 from messages x join sessions s on s.tenant_id = x.tenant_id and s.id = x.session_id
                where s.tenant_id = r.tenant_id and s.workspace_id = r.workspace_id and s.last_active_at >= r.finished_at
                  and ${groupDiscussionPredicate(this.database)}
                  and x.role = 'user' and x.sender_user_id = r.asker_user_id and x.created_at > r.finished_at
             ) as spoken
        from group_auto_replies r
        join workspaces w on w.tenant_id = r.tenant_id and w.id = r.workspace_id
          and w.status = 'active' and w.auto_reply_mode = r.mode
       where r.tenant_id = ${tenantId} and r.workspace_id = ${workspaceId} and r.asker_user_id = ${userId} and r.mode = 'now'
       order by r.created_at desc, r.id desc limit 2
    `
    // 最多两条：执行中的一条，和它之后新登记的一条。
    if (rows.some(row => row.live && (row.status === 'running' || row.due))) return autoReplyPrompts.searching
    const [latest] = rows
    if (!latest || latest.live || latest.spoken) return null
    if (latest.status === 'failed' || latest.status === 'expired') return autoReplyPrompts.failed
    return latest.note === null ? null : { text: latest.note, searching: false }
  }

  /**
   * “请 X 协助”（GC9）：只限提问者，只受理一次。以提问者的身份 @ 协助同事，存为并入的消息，群聊里不单独显示。
   */
  async askHelper(workspaceId: string, autoReplyId: string, userId: string): Promise<void> {
    await this.database.begin(async transaction => {
      const mode = await lockGroup(transaction, workspaceId)
      const [record] = await transaction<Array<{
        sessionId: string; answeredMessageId: string; helpMessageId: string | null; helperUserId: string | null; helperName: string | null
      }>>`
        select r.session_id as "sessionId", r.answered_message_id as "answeredMessageId", r.help_message_id as "helpMessageId",
               helper.id as "helperUserId", helper.display_name as "helperName"
          from group_auto_replies r
          join workspaces w on w.tenant_id = r.tenant_id and w.id = r.workspace_id
          join sessions s on s.tenant_id = r.tenant_id and s.id = r.session_id and s.status = 'active'
          join messages reply on reply.tenant_id = r.tenant_id and reply.id = r.reply_message_id and reply.removed_at is null
          left join users helper on helper.tenant_id = r.tenant_id and helper.id = ${helperUserIdSql(transaction)}
         where r.tenant_id = ${tenantId} and r.id = ${autoReplyId} and r.workspace_id = ${workspaceId}
           and r.asker_user_id = ${userId} and r.outcome = 'unanswered'
      `
      if (!record) throw notFound('这个问题不存在或已不可用')
      if (record.helpMessageId) return
      if (mode === null) throw authorizationDenied('工作空间已归档，不能发言')
      if (!record.helperUserId || record.helperUserId === userId) throw workspaceStateConflict('现在没有可以协助的同事')
      const messageId = `message-help-${autoReplyId}`
      await transaction`
        insert into messages (id, tenant_id, session_id, run_id, role, content, sender_user_id, reply_to_message_id, merged)
        values (${messageId}, ${tenantId}, ${record.sessionId}, null, 'user', ${`@${record.helperName} 请协助解答这个问题`},
                ${userId}, ${record.answeredMessageId}, true)
      `
      await transaction`
        update sessions set last_active_at = now() where tenant_id = ${tenantId} and id = ${record.sessionId}
      `
      await recordMentions(transaction, messageId, record.sessionId, userId, [record.helperUserId])
      await transaction`
        update group_auto_replies set help_message_id = ${messageId}, help_user_id = ${record.helperUserId}, updated_at = now()
         where tenant_id = ${tenantId} and id = ${autoReplyId}
      `
    })
    notifyWorkspaceActivity(workspaceId)
  }
}

/** 协助同事：设置的那位仍是在职成员时用设置的，否则是创建人；都不在职时为 null。`w` 是 workspaces 的别名。 */
export function helperUserIdSql(sql: Sql) {
  return sql`(
    select hm.user_id from workspace_members hm
      join users hu on hu.tenant_id = hm.tenant_id and hu.id = hm.user_id and hu.status = 'active'
     where hm.tenant_id = w.tenant_id and hm.workspace_id = w.id
       and (hm.user_id = w.auto_reply_helper_user_id or hm.member_role = 'owner')
     order by (hm.user_id = w.auto_reply_helper_user_id) desc nulls last limit 1
  )`
}

/** 改档或关闭时取消群里所有等待和执行中的记录；与设置同一事务。 */
export async function cancelGroupAutoReplies(transaction: DatabaseTransaction, workspaceId: string): Promise<void> {
  await transaction`
    update group_auto_replies set status = 'cancelled', finished_at = now(), updated_at = now()
     where tenant_id = ${tenantId} and workspace_id = ${workspaceId} and status in ('waiting', 'running')
  `
}

/** 锁空间行；返回档位，已归档时为 null。 */
async function lockGroup(transaction: DatabaseTransaction, workspaceId: string): Promise<AutoReplyMode | null> {
  const [row] = await transaction<{ mode: AutoReplyMode; status: string }[]>`
    select auto_reply_mode as mode, status from workspaces where tenant_id = ${tenantId} and id = ${workspaceId} for update
  `
  return row?.status === 'active' ? row.mode : null
}

/** 群助手在群里且可用。`w` 是 workspaces 的别名。 */
function assistantSql(sql: Sql) {
  return sql`
    select 1 from workspace_agent_members wam
      join agents a on a.tenant_id = wam.tenant_id and a.id = wam.agent_id and a.status = 'published'
      join agent_versions av on av.tenant_id = wam.tenant_id and av.id = wam.agent_version_id and av.status = 'published'
     where wam.tenant_id = w.tenant_id and wam.workspace_id = w.id and wam.agent_id = ${GROUP_ASSISTANT_AGENT_ID}
       and wam.status = 'available'
  `
}

/**
 * 发言取消记录（8.4）。`to`：对大家说、对某位同事说（@ 或回复），或 @ 了 Agent。
 * “立即”档已显示“正在查找”的，提问者再 @ 同事不取消（GC26）。
 */
async function cancelBySpeech(
  transaction: DatabaseTransaction,
  workspaceId: string,
  userId: string,
  to: 'group' | 'colleague' | 'agent',
): Promise<boolean> {
  const cancelled = await transaction`
    update group_auto_replies r set status = 'cancelled', finished_at = now(), updated_at = now()
     where r.tenant_id = ${tenantId} and r.workspace_id = ${workspaceId} and r.status in ('waiting', 'running')
       and case when r.asker_user_id <> ${userId} then r.mode = 'idle'
                else ${to === 'agent'} or (${to === 'colleague'} and (r.mode = 'idle' or r.due_at > now())) end
  `
  return cancelled.count > 0
}

/**
 * 复核（8.5），`r` 是记录的别名。后一半与 `cancelBySpeech` 同一规则，从已写入的消息再判断一次：@Agent 的消息
 * 不与取消同一事务，写入前可能还没取消。
 */
function validSql(sql: Sql) {
  return sql`(exists (
    select 1 from workspaces w
      join sessions s on s.tenant_id = w.tenant_id and s.id = r.session_id and s.status = 'active'
      join messages t on t.tenant_id = w.tenant_id and t.id = r.trigger_message_id and t.removed_at is null
      join workspace_members wm on wm.tenant_id = w.tenant_id and wm.workspace_id = w.id and wm.user_id = r.asker_user_id
      join users u on u.tenant_id = wm.tenant_id and u.id = wm.user_id and u.status = 'active'
     where w.tenant_id = r.tenant_id and w.id = r.workspace_id and w.status = 'active' and w.auto_reply_mode = r.mode
       and exists (${assistantSql(sql)})
       and not exists (
         select 1 from sessions s
           join messages x on x.tenant_id = s.tenant_id and x.session_id = s.id and x.role = 'user' and not x.merged
             and x.created_at > t.created_at
          where s.tenant_id = r.tenant_id and s.workspace_id = r.workspace_id and s.last_active_at >= t.created_at
            and ${groupDiscussionPredicate(sql)}
            and case when x.sender_user_id is distinct from r.asker_user_id then r.mode = 'idle'
                     else x.run_id is not null or ((r.mode = 'idle' or x.created_at < r.due_at) and (
                       exists (select 1 from message_mentions mm where mm.tenant_id = x.tenant_id and mm.message_id = x.id)
                       or exists (select 1 from messages replied where replied.tenant_id = x.tenant_id
                            and replied.id = x.reply_to_message_id and replied.role = 'user'
                            and replied.sender_user_id is distinct from r.asker_user_id)
                     )) end
       )
  ))`
}

/** 记录现在该怎样结束；仍可继续时为 null。 */
function endOf(record: RecordState): AutoReplyEnd | null {
  if (!record.valid || record.runStatus === 'cancelled') return 'cancelled'
  if (record.expired) return 'expired'
  // 执行已失败或中断，或过了截止时间也没有结果。
  return record.overdue || record.runStatus === 'failed' ? 'failed' : null
}

async function endRecord(transaction: DatabaseTransaction, id: string, end: AutoReplyEnd): Promise<void> {
  await transaction`
    update group_auto_replies set status = ${end}, finished_at = now(), updated_at = now()
     where tenant_id = ${tenantId} and id = ${id} and status in ('waiting', 'running')
  `
}
