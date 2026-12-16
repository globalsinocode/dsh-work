-- 执行容器出站白名单（docs/design/execution-egress-allowlist-plan.md 5.5）。
-- 全平台一份白名单：一个主机一个条目（规范化后唯一），端口列表至少一个；只有平台管理员能修改（服务层复核）。
create table if not exists egress_allowlist (
  tenant_id text not null references tenants(id),
  id text not null,
  host text not null check (length(host) between 1 and 253),
  ports integer[] not null check (cardinality(ports) between 1 and 32 and 0 < all(ports) and 65536 > all(ports)),
  note text not null default '' check (length(note) <= 200),
  created_by text not null,
  created_at timestamptz not null default now(),
  updated_by text not null,
  updated_at timestamptz not null default now(),
  primary key (tenant_id, id),
  unique (tenant_id, host)
);

-- 有出站网络的 Attempt：启动时固定的白名单快照与上行上限（EG6、EG7），供运行详情与上下文回执展示。
create table if not exists attempt_egress_sessions (
  tenant_id text not null references tenants(id),
  attempt_id text not null,
  run_id text not null,
  allowlist jsonb not null,
  upload_limit_bytes bigint not null check (upload_limit_bytes > 0),
  created_at timestamptz not null default now(),
  primary key (tenant_id, attempt_id),
  foreign key (tenant_id, attempt_id) references run_attempts(tenant_id, id) on delete cascade
);

-- 代理记录的每个连接（EG4）：不含内容。record_id 由代理逐行生成，重复导入或导入后补写的行按它去重。
create table if not exists attempt_egress_connections (
  tenant_id text not null references tenants(id),
  attempt_id text not null,
  record_id text not null check (record_id ~ '^[0-9a-f]{32}$'),
  host text,
  port integer,
  ip text,
  bytes_up bigint not null default 0 check (bytes_up >= 0),
  bytes_down bigint not null default 0 check (bytes_down >= 0),
  result text not null check (result in ('allowed', 'denied', 'closed')),
  reason text,
  started_at timestamptz not null,
  ended_at timestamptz not null,
  primary key (tenant_id, attempt_id, record_id),
  foreign key (tenant_id, attempt_id) references attempt_egress_sessions(tenant_id, attempt_id) on delete cascade
);
