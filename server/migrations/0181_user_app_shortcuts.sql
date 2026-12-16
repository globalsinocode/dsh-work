-- 个人应用目录（App Shortcuts）：记录员工经应用开发专家发布的小应用快捷入口。
-- 仅发起员工本人可见可删，是平台自有快捷书签，不代表 Ferry 线上状态。
create table user_app_shortcuts (
  id text primary key,
  tenant_id text not null references tenants(id),
  owner_user_id text not null,
  app_key text not null check (char_length(app_key) between 1 and 128),
  name text not null check (char_length(name) between 1 and 120),
  url text not null check (char_length(url) between 1 and 2048),
  description text not null default '' check (char_length(description) <= 500),
  source_session_id text,
  source_run_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (tenant_id, owner_user_id, app_key),
  foreign key (tenant_id, owner_user_id) references users(tenant_id, id) on delete cascade,
  foreign key (tenant_id, source_session_id) references sessions(tenant_id, id) on delete set null (source_session_id),
  foreign key (tenant_id, source_run_id) references runs(tenant_id, id) on delete set null (source_run_id)
);

create index user_app_shortcuts_by_owner
  on user_app_shortcuts (tenant_id, owner_user_id, updated_at desc);
