-- 角色与组织架构权限模型收敛方案 RO6（RO-S3）：Agent 的能力由管理员直接批准，取代岗位角色。
--
-- 一行代表 Agent 的一项已批准能力，属于 Agent 而非版本：
--   skill:<skillId>      版本引用的 Skill（按 Skill 标识，换版本不需要重新批准）
--   mcp:<connectorId>    版本选定的 MCP Connector
--   switch:<key>         版本开启的能力开关（agent_spec.capabilities 中的键）
--   knowledge            平台默认的“检索企业知识库”
--
-- 换算：已有 Agent 当前版本与工作草稿声明的能力全部记为已批准（岗位角色此前不限制这些能力，行为不变）；
-- 岗位角色具备知识库查看级别的 Agent 记为已批准 knowledge。agent_principal_role_grants 之后不再读写，RO-S6 删除。

create table agent_capability_approvals (
  tenant_id text not null references tenants(id),
  agent_id text not null,
  capability_key text not null check (capability_key ~ '^(knowledge|skill:.+|mcp:.+|switch:[A-Za-z]+)$'),
  approved_by text,
  approved_at timestamptz not null default now(),
  primary key (tenant_id, agent_id, capability_key),
  foreign key (tenant_id, agent_id) references agents(tenant_id, id) on delete cascade
);

with versions as (
  select av.tenant_id, av.agent_id, av.agent_spec, av.mcp_scope
    from agent_versions av
    join agents a on a.tenant_id = av.tenant_id and a.id = av.agent_id
   where av.id = a.active_version_id or av.id = a.draft_version_id
),
declared as (
  select v.tenant_id, v.agent_id, 'skill:' || split_part(skill.value, '@', 1) as capability_key
    from versions v
    cross join lateral jsonb_array_elements_text(coalesce(v.agent_spec #> '{capabilities,skills}', '[]'::jsonb)) as skill(value)
  union
  select v.tenant_id, v.agent_id, 'mcp:' || connector.value
    from versions v
    cross join lateral jsonb_array_elements_text(
      case when v.mcp_scope ->> 'mode' = 'selected' then coalesce(v.mcp_scope -> 'connectorIds', '[]'::jsonb) else '[]'::jsonb end
    ) as connector(value)
  union
  select v.tenant_id, v.agent_id, 'switch:' || flag.key
    from versions v
    cross join lateral jsonb_each(coalesce(v.agent_spec -> 'capabilities', '{}'::jsonb)) as flag(key, value)
   where flag.key in ('webSearch', 'projectTasks', 'agentRecommendation', 'skillCreation', 'webFetch')
     and flag.value = 'true'::jsonb
  union
  select ep.tenant_id, ep.agent_id, 'knowledge'
    from execution_principals ep
    join agent_principal_role_grants g on g.tenant_id = ep.tenant_id and g.principal_id = ep.id
    join roles r on r.tenant_id = g.tenant_id and r.id = g.role_id and r.status = 'active'
   where ep.kind = 'agent' and ep.agent_id is not null
     and r.permissions ?| array['knowledge:view', 'knowledge:docs', 'knowledge:bases']
)
insert into agent_capability_approvals (tenant_id, agent_id, capability_key, approved_by)
select distinct tenant_id, agent_id, capability_key, null from declared
on conflict do nothing;
