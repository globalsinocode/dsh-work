-- 角色与组织架构权限模型收敛方案 RO-S5b（RO8）：知识库不再有单独的权限码。
--
-- 1. 查看只看知识库的可见范围（部门授权、全体员工、指定人员），员工端准入即可检索，不再需要 knowledge:view。
-- 2. 文档管理（上传、改标题、重新解析、删除文档）属于每个知识库指定的维护人（external_knowledge_base_maintainers），
--    不再看 knowledge:docs。迁移把此前能管理该知识库文档的员工设为维护人：持有 knowledge:docs 或 knowledge:bases
--    且直接属于知识库归属部门（与原规则相同）。维护人本人总能看到其维护的知识库。
-- 3. 新建、改名、调整可见范围、删除知识库属于知识库模块管理员（admin:knowledge:write），不再看 knowledge:bases。
--    原持有 knowledge:bases 但没有知识库模块修改权限的员工失去员工端的知识库管理，写入报告供管理员复核。
-- 4. 全部角色去掉 knowledge:* 权限码；去掉后为空的角色连同持有关系删除。
-- 5. 以上变化写入 knowledge_permission_report。

create table external_knowledge_base_maintainers (
  tenant_id text not null references tenants(id),
  knowledge_base_id text not null,
  user_id text not null,
  assigned_by text,
  assigned_at timestamptz not null default now(),
  primary key (tenant_id, knowledge_base_id, user_id),
  foreign key (tenant_id, knowledge_base_id) references external_knowledge_bases(tenant_id, id),
  foreign key (tenant_id, user_id) references users(tenant_id, id)
);

create index external_knowledge_base_maintainers_by_user on external_knowledge_base_maintainers (tenant_id, user_id);

create table knowledge_permission_report (
  id bigserial primary key,
  tenant_id text not null references tenants(id),
  kind text not null check (kind in ('maintainer_assigned', 'base_management_lost', 'role_trimmed', 'role_removed')),
  subject_id text not null,
  detail jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

-- 迁移前每名员工的有效权限码（有效、未过期的本地授予，启用的角色）。
create temporary table knowledge_permissions_before on commit drop as
select distinct u.tenant_id, u.id as user_id, permission.code
  from users u
  join user_roles ur on ur.tenant_id = u.tenant_id and ur.user_id = u.id
   and (ur.valid_until is null or ur.valid_until > now())
  join roles r on r.tenant_id = ur.tenant_id and r.id = ur.role_id and r.status = 'active'
  cross join lateral jsonb_array_elements_text(coalesce(r.permissions, '[]'::jsonb)) permission(code)
 where u.status = 'active';

-- 维护人：原来能管理该知识库文档的员工。
insert into external_knowledge_base_maintainers (tenant_id, knowledge_base_id, user_id, assigned_by)
select distinct kb.tenant_id, kb.id, p.user_id, null
  from external_knowledge_bases kb
  join org_departments d on d.tenant_id = kb.tenant_id and d.id = kb.owner_department_id and d.status = 'active'
  join org_department_members m on m.tenant_id = kb.tenant_id and m.department_id = kb.owner_department_id
  join knowledge_permissions_before p on p.tenant_id = m.tenant_id and p.user_id = m.user_id
   and p.code in ('knowledge:docs', 'knowledge:bases')
 where kb.status <> 'deleted'
on conflict do nothing;

insert into knowledge_permission_report (tenant_id, kind, subject_id, detail)
select tenant_id, 'maintainer_assigned', user_id, jsonb_build_object('knowledgeBaseId', knowledge_base_id)
  from external_knowledge_base_maintainers;

-- 原持有 knowledge:bases、但没有知识库模块修改权限的员工。
insert into knowledge_permission_report (tenant_id, kind, subject_id, detail)
select distinct p.tenant_id, 'base_management_lost', p.user_id, '{}'::jsonb
  from knowledge_permissions_before p
 where p.code = 'knowledge:bases'
   and not exists (
     select 1 from knowledge_permissions_before a
      where a.tenant_id = p.tenant_id and a.user_id = p.user_id
        and a.code in ('admin:*', 'admin:write', 'admin:knowledge:write')
   );

-- 全部角色去掉 knowledge:* 权限码。
create temporary table knowledge_role_changes on commit drop as
select r.tenant_id, r.id, r.name, r.permissions as before,
       coalesce((select jsonb_agg(permission.code order by permission.code)
                   from jsonb_array_elements_text(r.permissions) permission(code)
                  where permission.code not like 'knowledge:%'), '[]'::jsonb) as after
  from roles r
 where exists (select 1 from jsonb_array_elements_text(coalesce(r.permissions, '[]'::jsonb)) permission(code)
                where permission.code like 'knowledge:%');

insert into knowledge_permission_report (tenant_id, kind, subject_id, detail)
select c.tenant_id, case when jsonb_array_length(c.after) = 0 then 'role_removed' else 'role_trimmed' end, c.id,
       jsonb_build_object(
         'name', c.name, 'before', c.before, 'after', c.after,
         'holders', (select count(distinct ur.user_id) from user_roles ur where ur.tenant_id = c.tenant_id and ur.role_id = c.id)
       )
  from knowledge_role_changes c
 where c.id not in ('role-platform-admin', 'role-employee');

update roles r set permissions = c.after, updated_at = now()
  from knowledge_role_changes c
 where r.tenant_id = c.tenant_id and r.id = c.id
   and (jsonb_array_length(c.after) > 0 or r.id in ('role-platform-admin', 'role-employee'));

delete from user_roles ur using knowledge_role_changes c
 where ur.tenant_id = c.tenant_id and ur.role_id = c.id and jsonb_array_length(c.after) = 0
   and c.id not in ('role-platform-admin', 'role-employee');
delete from agent_principal_role_grants g using knowledge_role_changes c
 where g.tenant_id = c.tenant_id and g.role_id = c.id and jsonb_array_length(c.after) = 0
   and c.id not in ('role-platform-admin', 'role-employee');
delete from data_scope_grants g using knowledge_role_changes c
 where g.tenant_id = c.tenant_id and g.subject_type = 'role' and g.subject_id = c.id and jsonb_array_length(c.after) = 0
   and c.id not in ('role-platform-admin', 'role-employee');
delete from roles r using knowledge_role_changes c
 where r.tenant_id = c.tenant_id and r.id = c.id and jsonb_array_length(c.after) = 0
   and c.id not in ('role-platform-admin', 'role-employee');

update users set local_authorization_version = local_authorization_version + 1, updated_at = now()
 where status = 'active';
