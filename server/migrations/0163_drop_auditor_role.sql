-- 删除“安全审计员”角色（role-auditor，权限 admin:read、audit:read）：角色只保留“平台管理员”与“员工”
-- （RO4）。RO-S4 的迁移只删除去掉员工端权限后为空的角色，它因持有管理类权限而被留下。
-- 需要只读管理或审计的人改由平台管理员授予模块管理员角色。
--
-- 删除前把持有人写入 role_consolidation_report（kind = 'role_removed'），便于逐人补授。

insert into role_consolidation_report (tenant_id, kind, subject_id, detail)
select r.tenant_id, 'role_removed', r.id,
       jsonb_build_object(
         'name', r.name, 'before', r.permissions, 'after', '[]'::jsonb,
         'holders', (select count(*) from user_roles ur where ur.tenant_id = r.tenant_id and ur.role_id = r.id),
         'holderUserIds', coalesce((select jsonb_agg(ur.user_id order by ur.user_id)
                                      from user_roles ur where ur.tenant_id = r.tenant_id and ur.role_id = r.id), '[]'::jsonb),
         'migration', '0163'
       )
  from roles r
 where r.id = 'role-auditor';

delete from user_roles where role_id = 'role-auditor';
delete from roles where id = 'role-auditor';
