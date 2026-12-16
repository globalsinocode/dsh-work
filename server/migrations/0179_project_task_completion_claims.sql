-- TK-S3（docs/design/project-task-optimization-plan.md 4.2、TK3、TK6、TK7）：Agent 自主完成。
-- 手动执行规则的 Agent 任务，在成员发起的执行中由 Agent 调用 project_task_mark_done 登记“本次执行认为任务已完成”；
-- 平台在该次执行成功收尾时才标记完成。登记按 Run 一条（同一次执行再次调用替换），记下登记时的 Attempt：
-- 只有 Run 最近一次 Attempt 的登记会在成功收尾时生效，失败后重试的新 Attempt 不会继承旧登记。
-- 外键全部 on delete cascade：登记是附属于执行与任务的临时记录，删除执行、Attempt、任务或 Agent 成员（含删除空间时
-- 的级联清理）时一并删除，不会挡住这些删除。
create table project_task_completion_claims (
  tenant_id text not null references tenants(id),
  run_id text not null references runs(id) on delete cascade,
  attempt_id text not null references run_attempts(id) on delete cascade,
  task_id text not null references project_tasks(id) on delete cascade,
  agent_member_id text not null references workspace_agent_members(id) on delete cascade,
  completion_note text not null check (length(completion_note) between 1 and 500),
  deliverable_file_ids text[] not null default '{}',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  -- 收尾结果：applied 已标记完成；discarded 已丢弃（discard_reason 说明原因）。未收尾时为空。
  outcome text check (outcome in ('applied', 'discarded')),
  discard_reason text,
  resolved_at timestamptz,
  primary key (tenant_id, run_id)
);

create index project_task_completion_claims_task_idx on project_task_completion_claims (tenant_id, task_id);

comment on table project_task_completion_claims is
  'TK-S3：Agent 在执行中声明任务已完成的登记；执行成功收尾时按条件标记完成或丢弃，不在调用时改任务状态。';
