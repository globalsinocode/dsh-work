-- 浏览器初始化首位管理员的一次性初始化码（引导式安装 GS3、GS7）：只存 SHA-256 哈希。
-- auth:setup-code 每次生成新码前作废其余未作废的码；创建管理员时在同一事务内作废所用的码。
-- 平台已初始化（local_identity_bootstrap 有记录或任一本地账号存在）后入口关闭，本表只作历史。
create table local_setup_codes (
  code_hash text primary key check (code_hash ~ '^[0-9a-f]{64}$'),
  tenant_id text not null references tenants(id),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  revoked_at timestamptz,
  check (expires_at > created_at)
);
create unique index local_setup_codes_one_active_idx on local_setup_codes (tenant_id) where revoked_at is null;
