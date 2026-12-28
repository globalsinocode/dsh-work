import { tenantId } from '../../../domain/tenant.ts'
import type { DatabaseTransaction } from '../../../infrastructure/postgres/database.ts'
import { recordMentionNotifications } from '../../notification/user-notification-writer.ts'

/**
 * D38：为一条消息登记 @ 提醒。接收人只取消息所在团队空间的现任成员（账号有效），
 * 发送者本人与非成员被忽略；按“消息 + 接收人”去重，幂等重放不重复登记。
 */
export async function recordMentions(
  sql: DatabaseTransaction,
  messageId: string,
  sessionId: string,
  senderUserId: string,
  mentionedUserIds: string[],
) {
  const candidates = [...new Set(mentionedUserIds)].filter(userId => userId !== senderUserId)
  if (!candidates.length) return
  await sql`
    insert into message_mentions (tenant_id, message_id, mentioned_user_id, workspace_id, session_id, sender_user_id)
    select ${tenantId}, ${messageId}, wm.user_id, s.workspace_id, s.id, ${senderUserId}
      from sessions s
      join workspaces w on w.tenant_id = s.tenant_id and w.id = s.workspace_id and w.workspace_type = 'team'
      join workspace_members wm on wm.tenant_id = s.tenant_id and wm.workspace_id = s.workspace_id
      join users u on u.tenant_id = wm.tenant_id and u.id = wm.user_id and u.status = 'active'
     where s.tenant_id = ${tenantId} and s.id = ${sessionId}
       and wm.user_id in ${sql(candidates)}
    on conflict do nothing
  `
  await recordMentionNotifications(sql, messageId)
}
