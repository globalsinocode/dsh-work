-- 知识库删除占位（deleting）与存量“原连接已更换”（unavailable）只读诊断（计划 §6.3、§6.5，工作流 D1）。
--
-- 用途：进程在“写 deleting 占位”与“外部删除收敛”之间崩溃后，供平台管理员判断应如何调用
--   POST /api/admin/v1/knowledge/bases/:id/reconcile。
-- 只读：本脚本只包含 SELECT；建议用 `BEGIN READ ONLY; <脚本> COMMIT;` 执行。
-- 不输出：端点地址、部署/管理等任何 Key、删除占位端点密文、凭据密文。地址只保留 SHA-256 摘要，
--   旧端点只能由受控服务解密读取。
--
-- 判读：
--   * connection_revision_matches = true 且 credential_ref_matches_current = true 且
--     credential_version_present = true：可用固定旧实例重试删除（reconcile outcome=retry）。
--   * connection_revision_matches = false：连接已换址/换凭据。不得用当前连接重试；只有管理员在旧实例
--     独立核实已清理后，才能用 outcome=verified_deleted + evidence + confirmed 收敛为 deleted。
--   * credential_version_present = false：固定的受管凭据版本已不可读（被轮换/吊销或主密钥变更），
--     保留占位并人工核查，不得用当前凭据重试。

-- 一、删除占位（含个人库占位）：固定快照 / 当前连接 / 凭据版本匹配与建议动作。
select kb.id as knowledge_base_id,
       kb.name,
       case when kb.owner_user_id is not null then 'personal' else 'department' end as scope,
       kb.owner_department_id as owner_department_id,
       d.name as owner_department_name,
       kb.owner_user_id as owner_user_id,
       u.display_name as owner_name,
       kb.parent_id as parent_id,
       parent.name as parent_name,
       (select count(*)::int from external_knowledge_bases child
         where child.tenant_id = kb.tenant_id and child.parent_id = kb.id and child.status <> 'deleted'
       ) as child_count,
       kb.deleting_previous_status as previous_status,
       kb.deleting_connection_revision as pinned_connection_revision,
       conn.configuration_revision as current_connection_revision,
       (conn.configuration_revision = kb.deleting_connection_revision) as connection_revision_matches,
       (conn.credential_ref is not distinct from kb.deleting_credential_ref) as credential_ref_matches_current,
       kb.deleting_credential_ref as pinned_credential_ref,
       kb.deleting_credential_version as pinned_credential_version,
       exists (
         select 1 from credential_secrets cs
          where cs.tenant_id = kb.tenant_id
            and cs.credential_ref_id = kb.deleting_credential_ref
            and cs.version = kb.deleting_credential_version
       ) as credential_version_present,
       kb.deleting_connection_fingerprint as pinned_address_fingerprint,
       kb.updated_at as placeholder_since,
       last_audit.action as last_audit_action,
       last_audit.occurred_at as last_audit_at,
       case
         when conn.configuration_revision is distinct from kb.deleting_connection_revision
           or conn.credential_ref is distinct from kb.deleting_credential_ref
           then '连接配置已变化：不得用当前连接重试；独立核实旧实例已清理后按 verified_deleted 提交证据'
         when not exists (
           select 1 from credential_secrets cs
            where cs.tenant_id = kb.tenant_id
              and cs.credential_ref_id = kb.deleting_credential_ref
              and cs.version = kb.deleting_credential_version
         )
           then '固定凭据版本不可读：保留占位并人工核查，不得轮换/吊销该引用或用当前凭据重试'
         else '连接与凭据快照未变：可用固定旧实例重试删除（reconcile outcome=retry）'
       end as suggested_action
  from external_knowledge_bases kb
  left join org_departments d on d.tenant_id = kb.tenant_id and d.id = kb.owner_department_id
  left join users u on u.tenant_id = kb.tenant_id and u.id = kb.owner_user_id
  left join external_knowledge_bases parent on parent.tenant_id = kb.tenant_id and parent.id = kb.parent_id
  left join external_knowledge_connections conn
         on conn.tenant_id = kb.tenant_id and conn.id = kb.connection_id
  left join lateral (
    select ae.action, ae.occurred_at
      from audit_events ae
     where ae.tenant_id = kb.tenant_id and ae.object_id = kb.id
       and ae.action like 'knowledge.base.%'
     order by ae.occurred_at desc
     limit 1
  ) last_audit on true
 where kb.tenant_id = 'tenant-dsh-work'
   and kb.status = 'deleting'
 order by kb.updated_at, kb.id;

-- 二、存量“原连接已更换”（unavailable）待人工核实：不进入删除占位，也不得调用当前连接删除/恢复。
select kb.id as knowledge_base_id,
       kb.name,
       case when kb.owner_user_id is not null then 'personal' else 'department' end as scope,
       kb.owner_department_id as owner_department_id,
       d.name as owner_department_name,
       kb.owner_user_id as owner_user_id,
       u.display_name as owner_name,
       kb.parent_id as parent_id,
       parent.name as parent_name,
       (select count(*)::int from external_knowledge_bases child
         where child.tenant_id = kb.tenant_id and child.parent_id = kb.id and child.status <> 'deleted'
       ) as child_count,
       kb.updated_at as status_changed_at,
       last_audit.action as last_audit_action,
       last_audit.occurred_at as last_audit_at,
       '存量原连接已更换：仅平台管理员独立核实旧实例已清理后，用 reconcile outcome=verified_deleted + evidence + confirmed 收敛；不得调用当前连接删除或恢复' as suggested_action
  from external_knowledge_bases kb
  left join org_departments d on d.tenant_id = kb.tenant_id and d.id = kb.owner_department_id
  left join users u on u.tenant_id = kb.tenant_id and u.id = kb.owner_user_id
  left join external_knowledge_bases parent on parent.tenant_id = kb.tenant_id and parent.id = kb.parent_id
  left join lateral (
    select ae.action, ae.occurred_at
      from audit_events ae
     where ae.tenant_id = kb.tenant_id and ae.object_id = kb.id
       and ae.action like 'knowledge.base.%'
     order by ae.occurred_at desc
     limit 1
  ) last_audit on true
 where kb.tenant_id = 'tenant-dsh-work'
   and kb.status = 'unavailable'
 order by kb.updated_at, kb.id;
