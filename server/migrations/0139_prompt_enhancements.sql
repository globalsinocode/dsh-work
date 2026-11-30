-- 功能规则第 2.5 节：提示词增强业务记录、在途槽位与配额事实。
--
-- 原文不写入本表；请求体差异只存 HMAC-SHA256（request_digest）。enhanced_text 为结果正文，
-- 终态满 7 天后由独立清理服务删除；Run/Attempt、审计、错误记录与用量保留策略不随本表删除。

create table if not exists prompt_enhancements (
  id text primary key,
  tenant_id text not null references tenants(id),
  user_id text not null,
  workspace_id text not null,
  request_id text not null,
  request_digest text not null check (request_digest ~ '^[0-9a-f]{64}$'),
  run_id text,
  agent_version_id text,
  agent_display_name text,
  skill_version_id text,
  skill_display_name text,
  draft_chars integer not null check (draft_chars between 1 and 20000),
  status text not null default 'pending' check (status in ('pending', 'running', 'succeeded', 'failed', 'cancelled')),
  enhanced_text text,
  enhanced_chars integer check (enhanced_chars is null or enhanced_chars between 1 and 20000),
  failure_code text,
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz,
  check ((status in ('succeeded', 'failed', 'cancelled')) = (finished_at is not null)),
  check ((status = 'succeeded') = (enhanced_text is not null)),
  check (status <> 'succeeded' or enhanced_chars is not null),
  unique (tenant_id, user_id, request_id),
  unique (tenant_id, run_id),
  unique (tenant_id, id),
  foreign key (tenant_id, user_id) references users(tenant_id, id),
  foreign key (tenant_id, workspace_id) references workspaces(tenant_id, id),
  foreign key (tenant_id, run_id) references runs(tenant_id, id),
  foreign key (tenant_id, agent_version_id) references agent_versions(tenant_id, id),
  foreign key (tenant_id, skill_version_id) references skill_versions(tenant_id, id)
);

create index if not exists prompt_enhancements_user_created_idx
  on prompt_enhancements (tenant_id, user_id, created_at desc);
create index if not exists prompt_enhancements_cleanup_idx
  on prompt_enhancements (finished_at)
  where finished_at is not null;

create table if not exists prompt_enhancement_slots (
  tenant_id text not null references tenants(id),
  user_id text not null,
  enhancement_id text not null,
  lease_expires_at timestamptz not null,
  updated_at timestamptz not null default now(),
  primary key (tenant_id, user_id),
  foreign key (tenant_id, user_id) references users(tenant_id, id),
  foreign key (tenant_id, enhancement_id) references prompt_enhancements(tenant_id, id) on delete cascade
);

comment on table prompt_enhancements is
  'Prompt enhancement business record. Draft text is not stored here; it exists only in the immutable Attempt manifest input.';
