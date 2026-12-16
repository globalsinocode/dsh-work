-- 角色与组织架构权限模型收敛方案 RO-S4（RO4、RO7、RO9）：角色只回答“是不是管理者、管哪些模块”。
--
-- 1. 内置角色只剩“平台管理员”（role-platform-admin）与“员工”（role-employee）。业务员工自动持有
--    “员工”（本迁移补齐存量，触发器覆盖之后新建或转为业务员工的账号），不再授予或撤销。
-- 2. 自定义角色去掉员工端权限（workbench:use、workbench:manage）与“员工”已包含的权限（如 knowledge:view）；
--    去掉后为空的角色（含“部门负责人”角色）连同持有关系删除。含管理类或其余知识库权限的角色保留，
--    知识库权限码在 RO-S5（RO8）再处理。
-- 3. 按部门授予角色（org_department_grants）删除：保留角色的部门来源改为直接授予，持有人有效权限不变；
--    授权记录清空，表在 RO-S6 删除。
-- 4. 部门负责人改为部门树上的属性（org_department_managers）：持有 workbench:manage 的员工成为其主部门
--    的负责人，没有主部门的写入报告。
-- 5. 迁移前后逐名业务员工比较有效权限，差异与被删角色、换算记录一起写入 role_consolidation_report。
--
-- 受控记忆的版本不可改写：引用了被删角色的可见角色由服务端按“员工”处理（RO-S5 重新设计）。

create table org_department_managers (
  tenant_id text not null references tenants(id),
  department_id text not null,
  user_id text not null,
  assigned_by text,
  assigned_at timestamptz not null default now(),
  primary key (tenant_id, department_id, user_id),
  foreign key (tenant_id, department_id) references org_departments(tenant_id, id),
  foreign key (tenant_id, user_id) references users(tenant_id, id)
);

create index org_department_managers_by_user on org_department_managers (tenant_id, user_id);

create table role_consolidation_report (
  id bigserial primary key,
  tenant_id text not null references tenants(id),
  kind text not null check (kind in (
    'role_removed', 'role_trimmed', 'department_grant_converted',
    'department_manager_assigned', 'department_manager_unassigned',
    'permission_gained', 'permission_lost'
  )),
  subject_id text not null,
  detail jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

-- 迁移前每名业务员工的有效权限（有效、未过期的授予，启用的角色）。
create temporary table permissions_before on commit drop as
select distinct u.tenant_id, u.id as user_id, permission.code
  from users u
  join user_roles ur on ur.tenant_id = u.tenant_id and ur.user_id = u.id
   and (ur.valid_until is null or ur.valid_until > now())
  join roles r on r.tenant_id = ur.tenant_id and r.id = ur.role_id and r.status = 'active'
  cross join lateral jsonb_array_elements_text(coalesce(r.permissions, '[]'::jsonb)) permission(code)
 where u.business_user;

-- 部门负责人：持有 workbench:manage 的员工 → 主部门负责人。
insert into org_department_managers (tenant_id, department_id, user_id, assigned_by)
select distinct p.tenant_id, m.department_id, p.user_id, null
  from permissions_before p
  join org_department_members m on m.tenant_id = p.tenant_id and m.user_id = p.user_id and m.is_primary
  join org_departments d on d.tenant_id = m.tenant_id and d.id = m.department_id and d.status = 'active'
 where p.code = 'workbench:manage'
on conflict do nothing;

insert into role_consolidation_report (tenant_id, kind, subject_id, detail)
select tenant_id, 'department_manager_assigned', user_id, jsonb_build_object('departmentId', department_id)
  from org_department_managers;

insert into role_consolidation_report (tenant_id, kind, subject_id, detail)
select distinct p.tenant_id, 'department_manager_unassigned', p.user_id, jsonb_build_object('reason', 'no_primary_department')
  from permissions_before p
 where p.code = 'workbench:manage'
   and not exists (select 1 from org_department_managers dm where dm.tenant_id = p.tenant_id and dm.user_id = p.user_id);

-- “员工”内置角色：去掉 workbench:manage，保证有 workbench:use；原有的知识库查看（迁移 0115 加入）保留。
update roles r
   set permissions = (
         select jsonb_agg(codes.value order by codes.value)
           from (select jsonb_array_elements_text(r.permissions) as value union select 'workbench:use') codes
          where codes.value <> 'workbench:manage'
       ),
       status = 'active', name = '员工', updated_at = now()
 where r.id = 'role-employee';

-- 自定义角色去掉员工端权限，以及“员工”已经包含的权限。
create temporary table role_changes on commit drop as
select r.tenant_id, r.id, r.name, r.permissions as before,
       coalesce((select jsonb_agg(permission.code order by permission.code)
                   from jsonb_array_elements_text(r.permissions) permission(code)
                  where permission.code not in ('workbench:use', 'workbench:manage')
                    and not exists (select 1 from roles e where e.tenant_id = r.tenant_id and e.id = 'role-employee'
                                     and e.permissions ? permission.code)), '[]'::jsonb) as after
  from roles r
 where r.id not in ('role-platform-admin', 'role-employee');

insert into role_consolidation_report (tenant_id, kind, subject_id, detail)
select c.tenant_id, case when jsonb_array_length(c.after) = 0 then 'role_removed' else 'role_trimmed' end, c.id,
       jsonb_build_object(
         'name', c.name, 'before', c.before, 'after', c.after,
         'holders', (select count(distinct ur.user_id) from user_roles ur where ur.tenant_id = c.tenant_id and ur.role_id = c.id)
       )
  from role_changes c
 where c.before is distinct from c.after;

update roles r set permissions = c.after, updated_at = now()
  from role_changes c
 where r.tenant_id = c.tenant_id and r.id = c.id and jsonb_array_length(c.after) > 0 and r.permissions is distinct from c.after;

-- 保留角色的部门来源改为直接授予（不覆盖已有的直接授予）。
insert into role_consolidation_report (tenant_id, kind, subject_id, detail)
select g.tenant_id, 'department_grant_converted', g.id,
       jsonb_build_object('departmentId', g.department_id, 'roleId', g.role_id, 'status', g.status,
                          'holders', (select count(*) from user_roles ur where ur.tenant_id = g.tenant_id and ur.source_key = 'department:' || g.id))
  from org_department_grants g
  join role_changes c on c.tenant_id = g.tenant_id and c.id = g.role_id and jsonb_array_length(c.after) > 0;

insert into user_roles (tenant_id, user_id, role_id, source_key, valid_until, granted_by, granted_at)
select ur.tenant_id, ur.user_id, ur.role_id, 'local', null, ur.granted_by, ur.granted_at
  from user_roles ur
  join role_changes c on c.tenant_id = ur.tenant_id and c.id = ur.role_id and jsonb_array_length(c.after) > 0
 where ur.source_key like 'department:%'
on conflict do nothing;

delete from user_roles where source_key <> 'local';
delete from org_department_grants;

alter table user_roles drop constraint if exists user_roles_source_check;
alter table user_roles add constraint user_roles_source_check check (source_key = 'local');

-- 删除只含员工端权限的角色（含“部门负责人”）。
delete from user_roles ur using role_changes c
 where ur.tenant_id = c.tenant_id and ur.role_id = c.id and jsonb_array_length(c.after) = 0;
delete from agent_principal_role_grants g using role_changes c
 where g.tenant_id = c.tenant_id and g.role_id = c.id and jsonb_array_length(c.after) = 0;
delete from data_scope_grants g using role_changes c
 where g.tenant_id = c.tenant_id and g.subject_type = 'role' and g.subject_id = c.id and jsonb_array_length(c.after) = 0;
delete from roles r using role_changes c
 where r.tenant_id = c.tenant_id and r.id = c.id and jsonb_array_length(c.after) = 0;

-- 业务员工全部持有“员工”。
insert into user_roles (tenant_id, user_id, role_id, source_key, granted_by)
select u.tenant_id, u.id, r.id, 'local', null
  from users u
  join roles r on r.tenant_id = u.tenant_id and r.id = 'role-employee'
 where u.business_user
on conflict do nothing;

update user_roles set valid_until = null where role_id = 'role-employee' and valid_until is not null;

create function grant_employee_role() returns trigger as $$
begin
  if new.business_user then
    insert into user_roles (tenant_id, user_id, role_id, source_key, granted_by)
    select new.tenant_id, new.id, r.id, 'local', null
      from roles r where r.tenant_id = new.tenant_id and r.id = 'role-employee'
    on conflict do nothing;
  end if;
  return new;
end;
$$ language plpgsql;

create trigger users_grant_employee_role
after insert or update of business_user on users
for each row execute function grant_employee_role();

-- 迁移后逐名比较。
create temporary table permissions_after on commit drop as
select distinct u.tenant_id, u.id as user_id, permission.code
  from users u
  join user_roles ur on ur.tenant_id = u.tenant_id and ur.user_id = u.id
   and (ur.valid_until is null or ur.valid_until > now())
  join roles r on r.tenant_id = ur.tenant_id and r.id = ur.role_id and r.status = 'active'
  cross join lateral jsonb_array_elements_text(coalesce(r.permissions, '[]'::jsonb)) permission(code)
 where u.business_user;

insert into role_consolidation_report (tenant_id, kind, subject_id, detail)
select tenant_id, 'permission_gained', user_id, jsonb_build_object('permission', code)
  from (select tenant_id, user_id, code from permissions_after except select tenant_id, user_id, code from permissions_before) gained
union all
select tenant_id, 'permission_lost', user_id, jsonb_build_object('permission', code)
  from (select tenant_id, user_id, code from permissions_before except select tenant_id, user_id, code from permissions_after) lost;

update users set local_authorization_version = local_authorization_version + 1, updated_at = now()
 where business_user;
