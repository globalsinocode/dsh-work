-- MCP 员工个人授权方案 UA-S2（docs/design/mcp-user-authorization-plan.md 5.2、5.3、5.5）：员工 OAuth。
-- 只新增表与列、放宽一处取值检查，可随旧版本运行；旧版本不认识 user_oauth 的 Connector，降级前不应已登记这类 Connector。

-- 5.3、5.5：每个 user_oauth Connector 一份 OAuth 客户端与登记时发现的授权服务器信息。
create table mcp_oauth_clients (
  tenant_id text not null references tenants(id),
  connector_id text not null,
  -- dynamic：平台自动注册（RFC 7591）；manual：管理员填写 Client ID 与 Client Secret（UA6）。
  registration text not null check (registration in ('dynamic', 'manual')),
  client_id text not null check (length(client_id) between 1 and 2048),
  -- Client Secret 加密保存在凭据引用下；公开客户端没有。
  client_secret_ref_id text,
  token_auth_method text not null check (token_auth_method in ('none', 'client_secret_basic', 'client_secret_post')),
  -- 登记客户端时所用的回调地址；平台默认入口改变后与它不一致时不发起授权。
  redirect_uri text not null,
  -- 受保护资源元数据中的 resource：发起、换取与刷新时的资源标识（RFC 8707）。
  resource text not null,
  issuer text not null,
  authorization_endpoint text not null,
  token_endpoint text not null,
  registration_endpoint text,
  revocation_endpoint text,
  -- 登记时按登记地址的解析结果确定，之后不再按域名重新判断：否则提供方改一下 DNS 就能让平台访问内网或本机。
  network_scope text not null check (network_scope in ('public', 'internal', 'loopback')),
  -- 元数据声明回调带 iss（RFC 9207）：声明了而回调中没有时拒绝。
  iss_parameter_supported boolean not null default false,
  -- UA15：向员工请求的权限，登记后不变；空数组表示服务没有列出、授权时不指定。offline_access 单独记，不在其中。
  scopes text[] not null default '{}',
  offline_access boolean not null default false,
  created_by text not null,
  updated_by text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (tenant_id, connector_id),
  unique (tenant_id, client_secret_ref_id),
  check ((token_auth_method = 'none') = (client_secret_ref_id is null)),
  foreign key (tenant_id, connector_id) references connectors(tenant_id, id),
  foreign key (tenant_id, client_secret_ref_id) references credential_refs(tenant_id, id),
  foreign key (tenant_id, created_by) references users(tenant_id, id),
  foreign key (tenant_id, updated_by) references users(tenant_id, id)
);

-- 5.3“发起”“回调”“原页面更新”：一次授权请求及其结果。原页面按 id 轮询；state 只存摘要、只能用一次。
create table mcp_oauth_authorization_requests (
  id text primary key,
  tenant_id text not null references tenants(id),
  connector_id text not null,
  user_id text not null,
  -- 发起时的客户端：期间重新注册的，回调不再用新客户端换取旧授权码。
  client_id text not null,
  -- 员工在发起地址核对通过后才生成；回调用掉 state 时清空 code_verifier。
  state_digest text check (state_digest ~ '^[a-f0-9]{64}$'),
  code_verifier text,
  started_at timestamptz,
  consumed_at timestamptz,
  expires_at timestamptz not null,
  -- 为空表示进行中；过了 expires_at 仍为空即超时。
  result text check (result in (
    'authorized', 'denied', 'wrong_account', 'rejected', 'insufficient_scope',
    'unreachable', 'client_rejected', 'token_too_large', 'connector_changed'
  )),
  finished_at timestamptz,
  created_at timestamptz not null default now(),
  unique (tenant_id, state_digest),
  check ((result is null) = (finished_at is null)),
  check (consumed_at is null or code_verifier is null),
  foreign key (tenant_id, connector_id) references connectors(tenant_id, id),
  foreign key (tenant_id, user_id) references users(tenant_id, id)
);

create index mcp_oauth_authorization_requests_by_connector
  on mcp_oauth_authorization_requests (tenant_id, connector_id, user_id);
create index mcp_oauth_authorization_requests_expiry on mcp_oauth_authorization_requests (expires_at);

-- 5.3“令牌保存”“刷新”：有效期（提供方没有给时为空）与限时的刷新占用，同一授权同时只由一次运行刷新。
alter table mcp_user_authorizations
  add column if not exists token_expires_at timestamptz,
  add column if not exists refresh_claim_id text,
  add column if not exists refresh_claim_until timestamptz;
alter table mcp_user_authorizations
  add constraint mcp_user_authorizations_refresh_claim_check check ((refresh_claim_id is null) = (refresh_claim_until is null));

-- 5.4 审计：认证方式增加员工 OAuth。
alter table mcp_invocation_audits drop constraint if exists mcp_invocation_audits_auth_type_check;
alter table mcp_invocation_audits
  add constraint mcp_invocation_audits_auth_type_check check (auth_type in ('none', 'bearer', 'user_token', 'user_oauth'));
