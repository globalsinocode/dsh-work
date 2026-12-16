-- 开启即批准（RO6，2026-12-08 修订）补齐旧数据：能力开关任何编辑人都能批准，开启即批准。
-- 0158 之后、开启即批准上线之前开启的开关（以及 0158 之后新增的开关）一直挂着“待批准”；
-- 本迁移把所有 Agent 当前版本与工作草稿中已开启的能力开关记为已批准，写 agent.access.auto_approve 系统审计。
-- 不处理：管理员撤销过批准的开关（agent.access.update 审计的 capabilities.removed）；
-- Skill 与 MCP（受编辑人自身权限约束，迁移没有编辑人）；预置 Skill 创建专家的“创建 Skill”（按设计由平台管理员批准）。
-- 开关键与 server/src/domain/agent-capabilities.ts 的 AGENT_CAPABILITIES 一致（集成测试校验）。

with versions as (
  select av.tenant_id, av.agent_id, av.agent_spec
    from agent_versions av
    join agents a on a.tenant_id = av.tenant_id and a.id = av.agent_id
   where av.id = a.active_version_id or av.id = a.draft_version_id
),
declared as (
  select distinct v.tenant_id, v.agent_id, 'switch:' || flag.key as capability_key
    from versions v
    cross join lateral jsonb_each(coalesce(v.agent_spec -> 'capabilities', '{}'::jsonb)) as flag(key, value)
   where flag.key in ('webSearch', 'projectTasks', 'agentRecommendation', 'skillCreation', 'webFetch', 'planning', 'subagents', 'askUser')
     and flag.value = 'true'::jsonb
     and not (v.agent_id = 'agent-skill-creator' and flag.key = 'skillCreation')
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
select 'audit-0168-' || c.agent_id, c.tenant_id, 'system', 'system', 'agent.access.auto_approve', 'agent', c.agent_id, 'success',
       'trace-0168-' || c.agent_id, jsonb_build_object('detail', '开启即批准（迁移 0168 补齐）', 'added', c.added)
  from changed c;
