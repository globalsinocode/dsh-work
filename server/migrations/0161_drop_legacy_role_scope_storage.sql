-- 角色与组织架构权限模型收敛方案 RO-S6：删除此前各阶段已停止读写的旧表与旧列。
--
-- - data_scope_grants、agent_principal_scope_grants、agent_routines.approved_data_scopes、
--   authentication_sessions.data_scopes：数据范围（RO1，RO-S1 起读取恒为空、写入忽略）。
-- - agent_principal_role_grants、agent_routines.approved_role_ids：Agent 岗位角色（RO6，RO-S3 起不再读写）。
-- - org_department_grants：按部门授予角色（RO7，迁移 0159 换算后清空）。
-- - agents.visible_role_ids、skills.visible_role_ids：可见角色（RO5，RO-S2 起由 resource_visibility_grants 取代）。
-- - memory_candidates.allowed_role_ids、memory_versions.allowed_role_ids：受控记忆的角色限制（RO-S5c 起不再写入与判断）。
--
-- 已固定的 Runtime Manifest 中的 role_ids、data_scopes 字段属于历史快照，保持不变。

drop table data_scope_grants;
drop table agent_principal_scope_grants;
drop table agent_principal_role_grants;
drop table org_department_grants;

alter table agent_routines drop column approved_role_ids, drop column approved_data_scopes;
alter table authentication_sessions drop column data_scopes;
alter table agents drop column visible_role_ids;
alter table skills drop column visible_role_ids;
alter table memory_candidates drop column allowed_role_ids;
alter table memory_versions drop column allowed_role_ids;
