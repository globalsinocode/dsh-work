-- MCP 员工个人授权方案 UA-S1（docs/design/mcp-user-authorization-plan.md 5.1、5.2、5.4）：员工个人 Token。
-- 只新增表与列，可随旧版本运行；旧版本不认识 user_token 的 Connector，降级前不应已登记这类 Connector。

-- UA10：管理员填写的“员工获取 Token 的方法”（纯文本，只对 user_token 有意义）。
alter table mcp_connector_profiles add column if not exists token_instructions text not null default '';

-- 5.2：每名员工对每个个人授权 Connector 至多一份授权。凭据沿用 credential_refs + credential_secrets 加密保存；
-- 删除凭据引用即删除授权（断开、删除 Connector、员工停用时按凭据引用删除）。
create table mcp_user_authorizations (
  tenant_id text not null references tenants(id),
  connector_id text not null,
  user_id text not null,
  status text not null check (status in ('active', 'needs_reauth')),
  credential_ref_id text not null,
  authorized_at timestamptz not null default now(),
  last_used_at timestamptz,
  updated_at timestamptz not null default now(),
  primary key (tenant_id, connector_id, user_id),
  unique (tenant_id, credential_ref_id),
  foreign key (tenant_id, connector_id) references connectors(tenant_id, id),
  foreign key (tenant_id, user_id) references users(tenant_id, id),
  foreign key (tenant_id, credential_ref_id) references credential_refs(tenant_id, id) on delete cascade
);

create index mcp_user_authorizations_by_user on mcp_user_authorizations (tenant_id, user_id);

-- 5.4：Attempt 固定了个人授权 Connector、但启动时没有加载的原因。回答下方与发布验证结果读它。
create table mcp_attempt_skips (
  tenant_id text not null references tenants(id),
  attempt_id text not null,
  connector_id text not null,
  reason text not null check (reason in ('not_authorized', 'needs_reauth', 'unavailable')),
  created_at timestamptz not null default now(),
  primary key (tenant_id, attempt_id, connector_id),
  foreign key (tenant_id, attempt_id) references run_attempts(tenant_id, id) on delete cascade,
  foreign key (tenant_id, connector_id) references connectors(tenant_id, id)
);

-- 5.4 审计：本次调用所用的认证方式；此前的记录为空。
alter table mcp_invocation_audits
  add column if not exists auth_type text check (auth_type in ('none', 'bearer', 'user_token'));
