-- 项目空间改进第 2 步：每个任务一行“当前进展”。
-- 员工任务由负责人（或任务创建人、负责人、协管人）更新；Agent 任务每次执行成功后取最终回复首句自动写入，
-- 成员可改写。progress_agent_member_id 非空表示这条进展由该 Agent 自动写入。
alter table project_tasks
  add column progress text check (progress is null or length(progress) between 1 and 200),
  add column progress_updated_at timestamptz,
  add column progress_updated_by text,
  add column progress_agent_member_id text;

-- 每次更新写入任务对话的系统记录。
alter table project_task_events drop constraint project_task_events_kind_check;
alter table project_task_events add constraint project_task_events_kind_check check (kind in (
  'status_changed', 'completed', 'reassigned', 'edited',
  'schedule_changed', 'schedule_paused', 'schedule_resumed', 'schedule_stopped',
  'scheduled_run', 'execution_skipped', 'execution_missed',
  'progress_updated'
));

-- 成员更新进展进入最近动态（同一任务同一成员 30 分钟内合并为一条）。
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
  'project_task_run_failed',
  'project_task_progress_updated'
));
