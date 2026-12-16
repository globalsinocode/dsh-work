-- 开启即批准补齐旧数据（续 0168）：开启即批准上线之前选中的 Skill 与 MCP 一直挂着“待批准”。
-- 批准上限：MCP 任何编辑人都能批准；Skill 须编辑人自己可见。迁移没有编辑人，只补对全部员工可见的 Skill，
-- 只对部分员工可见的 Skill 仍由平台管理员在能力页批准。
-- 不处理管理员撤销过批准的能力（agent.access.update 审计的 capabilities.removed）。写 agent.access.auto_approve 系统审计。

with versions as (
  select av.tenant_id, av.agent_id, av.agent_spec, av.mcp_scope
    from agent_versions av
    join agents a on a.tenant_id = av.tenant_id and a.id = av.agent_id
   where av.id = a.active_version_id or av.id = a.draft_version_id
),
declared as (
  select v.tenant_id, v.agent_id, 'skill:' || split_part(skill.value, '@', 1) as capability_key
    from versions v
    cross join lateral jsonb_array_elements_text(
      case when jsonb_typeof(v.agent_spec #> '{capabilities,skills}') = 'array' then v.agent_spec #> '{capabilities,skills}' else '[]'::jsonb end
    ) as skill(value)
   where exists (
     select 1 from resource_visibility_grants g
      where g.tenant_id = v.tenant_id and g.resource_type = 'skill'
        and g.resource_id = split_part(skill.value, '@', 1) and g.subject_type = 'all'
   )
  union
  select v.tenant_id, v.agent_id, 'mcp:' || connector.value
    from versions v
    cross join lateral jsonb_array_elements_text(
      case when v.mcp_scope ->> 'mode' = 'selected' and jsonb_typeof(v.mcp_scope -> 'connectorIds') = 'array'
           then v.mcp_scope -> 'connectorIds' else '[]'::jsonb end
    ) as connector(value)
),
revoked as (
  select distinct e.tenant_id, e.object_id as agent_id, removed.key as capability_key
    from audit_events e
    cross join lateral jsonb_array_elements_text(
      case when jsonb_typeof(e.safe_context #> '{capabilities,removed}') = 'array'
           then e.safe_context #> '{capabilities,removed}' else '[]'::jsonb end
    ) as removed(key)
   where e.action = 'agent.access.update' and e.object_type = 'agent'
),
inserted as (
  insert into agent_capability_approvals (tenant_id, agent_id, capability_key, approved_by)
  select d.tenant_id, d.agent_id, d.capability_key, null
    from declared d
   where not exists (
     select 1 from revoked r
      where r.tenant_id = d.tenant_id and r.agent_id = d.agent_id and r.capability_key = d.capability_key
   )
  on conflict do nothing
  returning tenant_id, agent_id, capability_key
),
changed as (
  select tenant_id, agent_id, jsonb_agg(capability_key order by capability_key) as added
    from inserted
   group by tenant_id, agent_id
),
bumped as (
  update agents a
     set access_revision = a.access_revision + 1, updated_at = now()
    from changed c
   where a.tenant_id = c.tenant_id and a.id = c.agent_id
  returning a.id
)
insert into audit_events (id, tenant_id, actor_type, actor_id, action, object_type, object_id, result, trace_id, safe_context)
select 'audit-0169-' || c.agent_id, c.tenant_id, 'system', 'system', 'agent.access.auto_approve', 'agent', c.agent_id, 'success',
       'trace-0169-' || c.agent_id, jsonb_build_object('detail', '开启即批准（迁移 0169 补齐）', 'added', c.added)
  from changed c;
