-- Agent 向员工提问（功能规则 2.5）：ask_user 工具在 Attempt 内登记问题，卡片挂在该 Run 最后一条回复下。
-- 员工的回答作为同一会话的下一条消息发出，平台不挂起、不恢复原 Attempt，这里只保存问题本身。
-- 同一 Attempt 只保留最后一次提问；会话详情只展示各 Run 当前 Attempt 的记录。
create table agent_user_questions (
  id text primary key,
  tenant_id text not null references tenants(id),
  run_id text not null,
  attempt_id text not null,
  session_id text,
  asked_user_id text not null,
  source_agent_version_id text not null,
  questions jsonb not null check (jsonb_typeof(questions) = 'array' and jsonb_array_length(questions) between 1 and 3),
  created_at timestamptz not null default now(),
  unique (tenant_id, attempt_id),
  foreign key (tenant_id, run_id) references runs (tenant_id, id),
  foreign key (tenant_id, attempt_id) references run_attempts (tenant_id, id),
  foreign key (tenant_id, asked_user_id) references users (tenant_id, id)
);
create index agent_user_questions_run_idx on agent_user_questions (tenant_id, run_id);
