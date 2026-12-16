-- Agent 先出计划（功能规则 2.6）：propose_plan 工具在 Attempt 内登记计划，卡片挂在该 Run 最后一条回复下。
-- 员工确认或提出修改意见后作为同一会话的下一条消息发出，平台不挂起、不恢复原 Attempt，这里只保存计划本身。
-- 同一 Attempt 只保留最后一次计划；会话详情只展示各 Run 当前 Attempt 的记录。
create table agent_plans (
  id text primary key,
  tenant_id text not null references tenants(id),
  run_id text not null,
  attempt_id text not null,
  session_id text,
  proposed_to_user_id text not null,
  source_agent_version_id text not null,
  summary text not null check (char_length(summary) between 1 and 200),
  steps jsonb not null check (jsonb_typeof(steps) = 'array' and jsonb_array_length(steps) between 2 and 10),
  created_at timestamptz not null default now(),
  unique (tenant_id, attempt_id),
  foreign key (tenant_id, run_id) references runs (tenant_id, id),
  foreign key (tenant_id, attempt_id) references run_attempts (tenant_id, id),
  foreign key (tenant_id, proposed_to_user_id) references users (tenant_id, id)
);
create index agent_plans_run_idx on agent_plans (tenant_id, run_id);
