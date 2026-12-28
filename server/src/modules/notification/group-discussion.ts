import type { DatabaseClient, DatabaseTransaction } from '../../infrastructure/postgres/database.ts'

/**
 * 会话是群聊里的讨论：团队空间的员工会话，且不是任何项目任务（含改派前）的任务对话。与群聊时间线
 * 同一范围；不判断会话是否已删除，由调用方按需要加。`s` 是 sessions 的别名。
 */
export function groupDiscussionPredicate(sql: DatabaseClient | DatabaseTransaction) {
  return sql`(
    s.audience = 'workbench'
    and exists (
      select 1 from workspaces dw
       where dw.tenant_id = s.tenant_id and dw.id = s.workspace_id and dw.workspace_type = 'team'
    )
    and not exists (
      select 1 from project_tasks dt
       where dt.tenant_id = s.tenant_id and dt.workspace_id = s.workspace_id
         and (dt.session_id = s.id or exists (
           select 1 from project_task_events de
            where de.tenant_id = dt.tenant_id and de.task_id = dt.id and de.session_id = s.id
         ))
    )
  )`
}
