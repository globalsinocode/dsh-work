import type { DatabaseClient } from '../../../infrastructure/postgres/database.ts'

/**
 * 空间动态的对象名称（docs/development/feature-rules.md 3.7，SM2）：别名为 `alias` 的 `workspace_activity_events`
 * 行所指向的成员或 Agent 的当前名称，供“管理员 添加了 张三”这类文案使用。
 *
 * - 成员添加 / 移除：`safe_metadata.userId`；创建人转交：`safe_metadata.toUserId`；
 * - Agent 成员添加 / 移除：先取该 Agent 成员所用版本的名称（与时间线其他位置一致），
 *   取不到再取 Agent 本身的名称（`safe_metadata.agentId`）。
 *
 * 其他种类、旧记录缺对象 id、用户或 Agent 已删除时为 null，前端按兜底文案显示。
 */
export function activitySubjectNameSql(sql: DatabaseClient, alias: string) {
  const e = sql(alias)
  return sql`case
    when ${e}.kind in ('member_added', 'member_removed') then (
      select su.display_name from users su
       where su.tenant_id = ${e}.tenant_id and su.id = ${e}.safe_metadata ->> 'userId')
    when ${e}.kind = 'owner_transferred' then (
      select su.display_name from users su
       where su.tenant_id = ${e}.tenant_id and su.id = ${e}.safe_metadata ->> 'toUserId')
    when ${e}.kind in ('agent_member_added', 'agent_member_removed') then coalesce(
      (select sv.agent_spec #>> '{metadata,name}' from workspace_agent_members sm
         join agent_versions sv on sv.tenant_id = sm.tenant_id and sv.id = sm.agent_version_id
        where sm.tenant_id = ${e}.tenant_id and sm.workspace_id = ${e}.workspace_id
          and sm.id = ${e}.safe_metadata ->> 'agentMemberId'),
      (select sa.name from agents sa
        where sa.tenant_id = ${e}.tenant_id and sa.id = ${e}.safe_metadata ->> 'agentId'))
  end`
}
