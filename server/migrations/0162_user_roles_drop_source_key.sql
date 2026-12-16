-- 角色与组织架构权限模型收敛方案 RO-S7：删除 user_roles.source_key。
--
-- 按部门授予角色在 RO-S4（迁移 0159）删除后，来源只剩 'local'（约束 user_roles_source_check）。
-- 主键改为 (tenant_id, user_id, role_id)；自动授予“员工”的触发器函数同步去掉该列。

create or replace function grant_employee_role() returns trigger as $$
begin
  if new.business_user then
    insert into user_roles (tenant_id, user_id, role_id, granted_by)
    select new.tenant_id, new.id, r.id, null
      from roles r where r.tenant_id = new.tenant_id and r.id = 'role-employee'
    on conflict do nothing;
  end if;
  return new;
end;
$$ language plpgsql;

drop index user_roles_by_source;
alter table user_roles drop constraint user_roles_source_check;
alter table user_roles drop constraint user_roles_pkey;
alter table user_roles drop column source_key;
alter table user_roles add primary key (tenant_id, user_id, role_id);
