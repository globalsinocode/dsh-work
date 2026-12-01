-- 功能规则第 11 节：企业知识库归属可以是部门或员工本人（个人库）。
--
-- 个人库只对所有者本人可见，不写部门授权，也不参与部门授权的可见范围计算；
-- 部门库保持原有语义。两列恰好一列非空，存量部门库不需要回填。
-- 部门转个人不在平台提供；个人转部门由管理端显式确认后执行（见
-- docs/development/feature-rules.md 第 11 节）。

alter table external_knowledge_bases alter column owner_department_id drop not null;

alter table external_knowledge_bases add column owner_user_id text;

alter table external_knowledge_bases add constraint external_knowledge_bases_owner_check
  check (num_nonnulls(owner_department_id, owner_user_id) = 1);

alter table external_knowledge_bases add constraint external_knowledge_bases_owner_user_fk
  foreign key (tenant_id, owner_user_id) references users(tenant_id, id);

create index external_knowledge_bases_by_owner_user
  on external_knowledge_bases (tenant_id, owner_user_id)
  where owner_user_id is not null;
