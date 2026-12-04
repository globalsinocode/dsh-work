-- 平台级企业知识库父子树与受控删除占位（计划 v11，工作流 D1）。
--
-- 背景：WeKnora 侧知识库仍是并列的独立对象；平台只维护 parent_id 树、可见性与删除占位。
-- 本迁移不修改 WeKnora，也不触碰上游 0149_usage_terminals 新增的 product_events/runs 列。
--
-- 生产前置（2026-12-02 已只读核实，D1 前需按计划 §9.5 E-2 复核）：
--   * external_knowledge_bases_status_check 真实名称/定义 active/deleted/unavailable；
--   * external_knowledge_bases (tenant_id, id) 唯一约束存在，可被自引用 FK 使用；
--   * external_knowledge_connections 无 configuration_revision；
--   * credential_refs (tenant_id, id) 唯一约束在 0001 已存在，复合 FK 目标可用。

alter table external_knowledge_connections
  add column configuration_revision bigint not null default 1
    check (configuration_revision > 0);

alter table external_knowledge_bases
  add column parent_id text,
  -- 删除占位只允许从 active 进入；deleting 期间固定当时的连接/凭据快照。
  add column deleting_previous_status text,
  add column deleting_connection_revision bigint,
  add column deleting_connection_base_url text,
  add column deleting_connection_fingerprint text,
  add column deleting_credential_ref text,
  add column deleting_credential_version bigint,
  add constraint external_knowledge_bases_deleting_previous_status_check
    check (deleting_previous_status is null or deleting_previous_status = 'active'),
  add constraint external_knowledge_bases_deleting_snapshot_check
    check (
      (status = 'deleting'
        and deleting_previous_status is not null
        and deleting_connection_revision is not null
        and deleting_connection_base_url is not null
        and deleting_connection_fingerprint is not null
        and deleting_credential_ref is not null
        and deleting_credential_version is not null)
      or
      (status <> 'deleting'
        and deleting_previous_status is null
        and deleting_connection_revision is null
        and deleting_connection_base_url is null
        and deleting_connection_fingerprint is null
        and deleting_credential_ref is null
        and deleting_credential_version is null)
    ),
  add constraint external_knowledge_bases_deleting_credential_version_check
    check (deleting_credential_version is null or deleting_credential_version > 0),
  add constraint external_knowledge_bases_deleting_revision_check
    check (deleting_connection_revision is null or deleting_connection_revision > 0),
  add constraint external_knowledge_bases_deleting_fingerprint_check
    check (deleting_connection_fingerprint is null or deleting_connection_fingerprint ~ '^[0-9a-f]{64}$'),
  add constraint external_knowledge_bases_deleting_credential_ref_fk
    foreign key (tenant_id, deleting_credential_ref)
    references credential_refs (tenant_id, id),
  add constraint external_knowledge_bases_parent_not_self
    check (parent_id is null or parent_id <> id),
  add constraint external_knowledge_bases_parent_fk
    foreign key (tenant_id, parent_id)
    references external_knowledge_bases (tenant_id, id);

create index external_knowledge_bases_parent_idx
  on external_knowledge_bases (tenant_id, parent_id)
  where status <> 'deleted';

alter table external_knowledge_bases
  drop constraint external_knowledge_bases_status_check,
  add constraint external_knowledge_bases_status_check
    check (status in ('active', 'deleted', 'unavailable', 'deleting'));

-- 无旧数据回填：迁移前所有知识库都是根库（parent_id = null），状态均为 active/deleted/unavailable。
-- 回滚：迁移执行器只前向；验证方式为一次性库“备份 → 执行 0150 → 旧代码读写回归 → 恢复备份”。
-- 生产回滚前须执行限写门禁 SQL：parent_id 非空行数 = 0 且 status='deleting' 行数 = 0。
