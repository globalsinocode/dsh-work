-- 角色与组织架构权限模型收敛方案 RO5（RO-S2）：Agent、Skill、企业知识库统一按“可见范围”授予，
-- 取值为全体员工、部门（默认含下级）或指定人员，替代 agents.visible_role_ids、skills.visible_role_ids。
--
-- 旧字段与知识库的部门授权表保留：知识库的部门授权（含员工授予）仍写 external_knowledge_base_grants，
-- 本表只为知识库补充“全体员工”和“指定人员”。agents / skills 的 visible_role_ids 之后只读，RO-S6 删除。
--
-- 换算规则：可见角色含“员工”（role-employee）或 Skill 未设置可见角色 → 全体员工；授给部门的角色 →
-- 对应部门（沿用“包含下级”）；直接授予的角色 → 当前持有人（只计未过期的授予）。已停用的角色不换算。
-- 迁移前后逐名员工比较可用 Agent 与 Skill，不一致的写入 resource_visibility_migration_report。

create table resource_visibility_grants (
  id text primary key,
  tenant_id text not null references tenants(id),
  resource_type text not null check (resource_type in ('agent', 'skill', 'knowledge_base')),
  resource_id text not null,
  subject_type text not null check (subject_type in ('all', 'department', 'user')),
  subject_id text,
  include_descendants boolean not null default true,
  granted_by text,
  created_at timestamptz not null default now(),
  check ((subject_type = 'all') = (subject_id is null))
);

create unique index resource_visibility_grants_unique
  on resource_visibility_grants (tenant_id, resource_type, resource_id, subject_type, coalesce(subject_id, ''));
create index resource_visibility_grants_by_subject
  on resource_visibility_grants (tenant_id, resource_type, subject_type, subject_id);

create table resource_visibility_migration_report (
  tenant_id text not null references tenants(id),
  user_id text not null,
  resource_type text not null check (resource_type in ('agent', 'skill')),
  resource_id text not null,
  change text not null check (change in ('gained', 'lost')),
  created_at timestamptz not null default now(),
  primary key (tenant_id, user_id, resource_type, resource_id)
);

-- 迁移前：按旧规则每名在职员工可用的 Agent 与 Skill（与员工端目录同一口径：有效、未过期角色，启用的角色）。
create temporary table visibility_before on commit drop as
with held as (
  select ur.tenant_id, ur.user_id, ur.role_id
    from user_roles ur
    join users u on u.tenant_id = ur.tenant_id and u.id = ur.user_id and u.status = 'active'
    join roles r on r.tenant_id = ur.tenant_id and r.id = ur.role_id and r.status = 'active'
   where ur.valid_until is null or ur.valid_until > now()
)
select distinct h.tenant_id, h.user_id, 'agent'::text as resource_type, a.id as resource_id
  from held h join agents a on a.tenant_id = h.tenant_id and a.visible_role_ids ? h.role_id
union
select distinct u.tenant_id, u.id, 'skill', s.id
  from users u join skills s on s.tenant_id = u.tenant_id
 where u.status = 'active'
   and (s.visible_role_ids is null
        or exists (select 1 from held h where h.tenant_id = u.tenant_id and h.user_id = u.id
                    and s.visible_role_ids ? h.role_id));

-- 换算：每个资源的每个可见角色。
create temporary table visibility_roles on commit drop as
select a.tenant_id, 'agent'::text as resource_type, a.id as resource_id, role.value as role_id
  from agents a cross join lateral jsonb_array_elements_text(a.visible_role_ids) role(value)
union
select s.tenant_id, 'skill', s.id, role.value
  from skills s cross join lateral jsonb_array_elements_text(s.visible_role_ids) role(value)
 where s.visible_role_ids is not null;

insert into resource_visibility_grants (id, tenant_id, resource_type, resource_id, subject_type, subject_id, include_descendants)
select 'visibility-' || md5(tenant_id || ':' || resource_type || ':' || resource_id || ':all'),
       tenant_id, resource_type, resource_id, 'all', null, true
  from (
    select tenant_id, resource_type, resource_id from visibility_roles where role_id = 'role-employee'
    union
    select tenant_id, 'skill', id from skills where visible_role_ids is null
  ) everyone;

insert into resource_visibility_grants (id, tenant_id, resource_type, resource_id, subject_type, subject_id, include_descendants)
select 'visibility-' || md5(vr.tenant_id || ':' || vr.resource_type || ':' || vr.resource_id || ':department:' || g.department_id),
       vr.tenant_id, vr.resource_type, vr.resource_id, 'department', g.department_id, bool_or(g.include_descendants)
  from visibility_roles vr
  join roles r on r.tenant_id = vr.tenant_id and r.id = vr.role_id and r.status = 'active'
  join org_department_grants g on g.tenant_id = vr.tenant_id and g.role_id = vr.role_id and g.status = 'active'
 where vr.role_id <> 'role-employee'
   and not exists (select 1 from resource_visibility_grants e where e.tenant_id = vr.tenant_id
                    and e.resource_type = vr.resource_type and e.resource_id = vr.resource_id and e.subject_type = 'all')
 group by vr.tenant_id, vr.resource_type, vr.resource_id, g.department_id;

insert into resource_visibility_grants (id, tenant_id, resource_type, resource_id, subject_type, subject_id, include_descendants)
select distinct on (vr.tenant_id, vr.resource_type, vr.resource_id, ur.user_id)
       'visibility-' || md5(vr.tenant_id || ':' || vr.resource_type || ':' || vr.resource_id || ':user:' || ur.user_id),
       vr.tenant_id, vr.resource_type, vr.resource_id, 'user', ur.user_id, true
  from visibility_roles vr
  join roles r on r.tenant_id = vr.tenant_id and r.id = vr.role_id and r.status = 'active'
  join user_roles ur on ur.tenant_id = vr.tenant_id and ur.role_id = vr.role_id and ur.source_key = 'local'
   and (ur.valid_until is null or ur.valid_until > now())
  join users u on u.tenant_id = ur.tenant_id and u.id = ur.user_id and u.status = 'active'
 where vr.role_id <> 'role-employee'
   and not exists (select 1 from resource_visibility_grants e where e.tenant_id = vr.tenant_id
                    and e.resource_type = vr.resource_type and e.resource_id = vr.resource_id and e.subject_type = 'all');

-- 迁移后：按新规则每名在职员工可见的 Agent 与 Skill，与迁移前比较。
create temporary table visibility_after on commit drop as
select distinct u.tenant_id, u.id as user_id, g.resource_type, g.resource_id
  from users u
  join resource_visibility_grants g on g.tenant_id = u.tenant_id and g.resource_type in ('agent', 'skill')
 where u.status = 'active'
   and (g.subject_type = 'all'
        or (g.subject_type = 'user' and g.subject_id = u.id)
        or (g.subject_type = 'department' and exists (
              select 1 from org_department_members m
                join org_departments d on d.tenant_id = m.tenant_id and d.id = m.department_id and d.status = 'active'
                join org_departments gd on gd.tenant_id = g.tenant_id and gd.id = g.subject_id and gd.status = 'active'
               where m.tenant_id = u.tenant_id and m.user_id = u.id
                 and (gd.id = d.id or (g.include_descendants and left(d.path, length(gd.path)) = gd.path)))));

insert into resource_visibility_migration_report (tenant_id, user_id, resource_type, resource_id, change)
select tenant_id, user_id, resource_type, resource_id, 'gained' from (
  select tenant_id, user_id, resource_type, resource_id from visibility_after
  except
  select tenant_id, user_id, resource_type, resource_id from visibility_before
) gained
union all
select tenant_id, user_id, resource_type, resource_id, 'lost' from (
  select tenant_id, user_id, resource_type, resource_id from visibility_before
  except
  select tenant_id, user_id, resource_type, resource_id from visibility_after
) lost;
