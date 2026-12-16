-- TK-S2（docs/design/project-task-optimization-plan.md 4.3、TK5、TK9、TK10）：任务“跟进人”。
-- 默认是创建人，任一成员可更改；接收任务完成与定时执行被暂停 / 停止的通知。
-- 外键指向空间成员：成员退出或被移除时只把 follow_user_id 置空（PostgreSQL 15+ 的列级 SET NULL），
-- 通知改发空间创建人。
alter table project_tasks add column follow_user_id text;

alter table project_tasks
  add constraint project_tasks_follow_member_fkey
  foreign key (tenant_id, workspace_id, follow_user_id)
  references workspace_members (tenant_id, workspace_id, user_id)
  on delete set null (follow_user_id);

-- 已有任务按创建人回填；创建人已不在空间的保持为空。
update project_tasks t
   set follow_user_id = t.created_by
  from workspace_members m
 where m.tenant_id = t.tenant_id and m.workspace_id = t.workspace_id and m.user_id = t.created_by
   and t.follow_user_id is null;

-- 更改跟进人写入任务对话的系统记录（不进动态与通知）。
alter table project_task_events drop constraint project_task_events_kind_check;
alter table project_task_events add constraint project_task_events_kind_check check (kind in (
  'status_changed', 'completed', 'reassigned', 'edited',
  'schedule_changed', 'schedule_paused', 'schedule_resumed', 'schedule_stopped',
  'scheduled_run', 'execution_skipped', 'execution_missed',
  'progress_updated', 'follower_changed'
));
