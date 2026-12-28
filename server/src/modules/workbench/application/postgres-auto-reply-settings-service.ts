import type { AutoReplyMode } from '../../../domain/group-auto-reply.ts'
import { authorizationDenied } from '../../../domain/authorization-errors.ts'
import { invalidRequest } from '../../../domain/request-errors.ts'
import { tenantId } from '../../../domain/tenant.ts'
import { notifyWorkspaceActivity } from '../../../infrastructure/events/workspace-activity-notifier.ts'
import type { DatabaseClient, DatabaseTransaction } from '../../../infrastructure/postgres/database.ts'
import { cancelGroupAutoReplies, helperUserIdSql } from './postgres-group-auto-reply-service.ts'
import { activityTransitionToken, recordWorkspaceActivity } from './workspace-activity-writer.ts'

export interface GroupAutoReplySettings {
  mode: AutoReplyMode
  /** “立即”档答不上时可请的同事；默认创建人。 */
  helper: { userId: string; name: string } | null
}

/** 群的“群助手自动回复”设置（GC2、GC12）：现任成员可读，只有创建人能改。 */
export class PostgresAutoReplySettingsService {
  private readonly database: DatabaseClient
  /** 改档后立即停止执行中的自动回复。 */
  private readonly onChanged: () => void

  constructor(database: DatabaseClient, onChanged: () => void) {
    this.database = database
    this.onChanged = onChanged
  }

  async get(workspaceId: string): Promise<GroupAutoReplySettings> {
    return this.read(this.database, workspaceId)
  }

  /** 改档马上生效：等待和执行中的一并取消，结果不写入；@ 触发的执行不受影响。 */
  async update(workspaceId: string, actorUserId: string, change: { mode?: AutoReplyMode; helperUserId?: string }): Promise<GroupAutoReplySettings> {
    let switched = false
    const settings = await this.database.begin(async transaction => {
      const [group] = await transaction<Array<{ mode: AutoReplyMode; status: string }>>`
        select auto_reply_mode as mode, status from workspaces
         where tenant_id = ${tenantId} and id = ${workspaceId} and workspace_type = 'team'
         for update
      `
      if (!group || group.status !== 'active') throw authorizationDenied('工作空间不存在、已归档或不可访问')
      // 创建人可能在等锁期间转交：拿到锁后另起一条语句读。放进上面那条的子查询里，读到的仍是等锁前的。
      const [owner] = await transaction<{ userId: string }[]>`
        select user_id as "userId" from workspace_members
         where tenant_id = ${tenantId} and workspace_id = ${workspaceId} and member_role = 'owner'
      `
      if (owner?.userId !== actorUserId) throw authorizationDenied('仅空间创建人可以修改自动回复')
      if (change.helperUserId !== undefined) {
        const [member] = await transaction`
          select 1 from workspace_members wm
            join users u on u.tenant_id = wm.tenant_id and u.id = wm.user_id and u.status = 'active'
           where wm.tenant_id = ${tenantId} and wm.workspace_id = ${workspaceId} and wm.user_id = ${change.helperUserId}
        `
        if (!member) throw invalidRequest('协助同事必须是群里的在职成员')
        // 选创建人即默认值：以后转交时跟着新的创建人。
        await transaction`
          update workspaces set auto_reply_helper_user_id = ${change.helperUserId === owner.userId ? null : change.helperUserId}
           where tenant_id = ${tenantId} and id = ${workspaceId}
        `
      }
      if (change.mode !== undefined && change.mode !== group.mode) {
        switched = true
        await transaction`update workspaces set auto_reply_mode = ${change.mode} where tenant_id = ${tenantId} and id = ${workspaceId}`
        await cancelGroupAutoReplies(transaction, workspaceId)
        await recordWorkspaceActivity(transaction, {
          workspaceId, kind: 'auto_reply_changed', actorUserId, objectType: 'workspace', objectId: workspaceId,
          dedupeKey: `auto_reply_changed:${await activityTransitionToken(transaction)}`,
          metadata: { mode: change.mode, previousMode: group.mode },
        })
      }
      return this.read(transaction, workspaceId)
    })
    notifyWorkspaceActivity(workspaceId)
    if (switched) this.onChanged()
    return settings
  }

  private async read(sql: DatabaseClient | DatabaseTransaction, workspaceId: string): Promise<GroupAutoReplySettings> {
    const [row] = await sql<Array<{ mode: AutoReplyMode; helperUserId: string | null; helperName: string | null }>>`
      select w.auto_reply_mode as mode, helper.id as "helperUserId", helper.display_name as "helperName"
        from workspaces w
        left join users helper on helper.tenant_id = w.tenant_id and helper.id = ${helperUserIdSql(sql)}
       where w.tenant_id = ${tenantId} and w.id = ${workspaceId}
    `
    if (!row) throw authorizationDenied('工作空间不存在或不可访问')
    return { mode: row.mode, helper: row.helperUserId ? { userId: row.helperUserId, name: row.helperName ?? '成员' } : null }
  }
}
