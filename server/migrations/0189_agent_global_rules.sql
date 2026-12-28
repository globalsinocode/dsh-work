-- 全局规则（docs/design/global-rules-plan.md 4.2）：平台管理员写下、所有 AI 同事共同遵守的企业规则。
-- 编号在 0190～0197 之前预留，晚于它们合入；执行器按“未执行”补跑，本迁移不引用它们的对象。
create table agent_global_rules (
  tenant_id text not null references tenants (id),
  id text not null,
  name text not null check (char_length(name) between 1 and 40),
  content text not null check (char_length(content) between 1 and 2000),
  enabled boolean not null default true,
  position integer not null,
  created_by text not null,
  created_at timestamptz not null default now(),
  updated_by text not null,
  updated_at timestamptz not null default now(),
  primary key (tenant_id, id)
);

-- 每次增删改、启停、排序加一，随规则固定进 Manifest；修改时先锁这一行，条数与合计字数的上限才不会被并发修改突破。
create table agent_global_rules_revisions (
  tenant_id text primary key references tenants (id),
  revision integer not null check (revision > 0)
);
