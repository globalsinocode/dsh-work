-- 项目空间改进第一步：任务变化写进最近动态。
-- 新增任务改派、Agent 任务执行成功、执行失败三类动态（任务标记完成已有 project_task_completed）。
alter table workspace_activity_events drop constraint workspace_activity_events_kind_check;
alter table workspace_activity_events add constraint workspace_activity_events_kind_check check (kind in (
  'member_added',
  'member_removed',
  'member_exit',
  'role_changed',
  'owner_transferred',
  'agent_member_added',
  'agent_member_removed',
  'file_uploaded',
  'file_removed',
  'file_version_added',
  'workspace_archived',
  'workspace_restored',
  'brief_updated',
  'project_task_created',
  'project_task_completed',
  'project_task_reassigned',
  'project_task_run_succeeded',
  'project_task_run_failed'
));
