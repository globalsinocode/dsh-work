-- 项目空间 403 只读诊断（scripts/ops/workspace-access-diagnose.sql）
--
-- 用途：核对某员工对某项目空间的访问为什么被拒（非成员 / 已归档 / 不存在 / 他人个人空间）。
-- 安全边界：只读，只包含 SELECT；不写库、不改成员、不启停服务。不回显 Cookie/Token/Key。
-- 用法：
--   psql "$DSH_WORK_DATABASE_URL" \
--     -v user_id="'usr-...'" -v workspace_id="'ws-...'" \
--     -f scripts/ops/workspace-access-diagnose.sql
-- 注意：本脚本只解释“当前用户为何被拒”，不提供修复；修复必须走空间负责人/管理员的成员管理，
-- 或在受控审批后于同一事务更新 team_auth_revision。

\set ON_ERROR_STOP on

select
  'workspace' as section,
  w.id,
  w.name,
  w.workspace_type,
  w.status,
  w.created_by,
  w.archived_at
from workspaces w
where w.tenant_id = 'tenant-dsh-work'
  and w.id = :workspace_id;

select
  'membership' as section,
  wm.workspace_id,
  wm.user_id,
  wm.member_role,
  wm.added_by,
  wm.created_at
from workspace_members wm
where wm.tenant_id = 'tenant-dsh-work'
  and wm.workspace_id = :workspace_id
  and wm.user_id = :user_id;

select
  'user_roles' as section,
  r.id as role_id,
  r.name as role_name,
  r.permissions
from user_roles ur
join roles r on r.tenant_id = ur.tenant_id and r.id = ur.role_id
where ur.tenant_id = 'tenant-dsh-work'
  and ur.user_id = :user_id
order by r.id;

-- readableWorkspacePredicate 的等价拆解：个人空间看 created_by，团队空间看成员关系 + 状态。
select
  'readable_predicate' as section,
  w.id,
  w.workspace_type,
  w.status,
  (w.workspace_type = 'personal' and w.created_by = :user_id) as personal_owner,
  exists (
    select 1 from workspace_members wm
     where wm.tenant_id = w.tenant_id
       and wm.workspace_id = w.id
       and wm.user_id = :user_id
  ) as team_member,
  (w.status = 'active') as is_active,
  (
    w.status = 'active'
    and (
      (w.workspace_type = 'personal' and w.created_by = :user_id)
      or (w.workspace_type = 'team' and exists (
        select 1 from workspace_members wm
         where wm.tenant_id = w.tenant_id
           and wm.workspace_id = w.id
           and wm.user_id = :user_id
      ))
    )
  ) as execution_access_ok
from workspaces w
where w.tenant_id = 'tenant-dsh-work'
  and w.id = :workspace_id;

select
  'user_status' as section,
  u.id,
  u.status,
  u.identity_provider
from users u
where u.tenant_id = 'tenant-dsh-work'
  and u.id = :user_id;
