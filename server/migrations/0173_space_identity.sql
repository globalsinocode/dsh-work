-- 项目空间改进第 6 步（设计方案 14.6）：空间身份只分成员与 Agent。
-- 负责人即创建人（member_role 'owner'，可转交），协管人与只读成员都转为成员；成员权限相同，
-- 只有归档、恢复空间与转交创建人仅限创建人。只读成员转为成员会放开写入口，
-- 故先为受影响的空间更新团队授权修订，让在途授权快照按新身份复核。
update workspaces w
   set team_auth_revision = w.team_auth_revision + 1
 where exists (
   select 1 from workspace_members m
    where m.tenant_id = w.tenant_id and m.workspace_id = w.id and m.member_role in ('admin', 'viewer')
 );

update workspace_members set member_role = 'member' where member_role in ('admin', 'viewer');

-- workspace_members 上有延迟到提交时执行的约束触发器（0022 team_workspace_single_owner），
-- 上面的 update 会留下待执行的触发事件，带着它们 alter table 会报 55006。先让它们立即执行。
set constraints team_workspace_single_owner immediate;

alter table workspace_members drop constraint workspace_members_member_role_check;
alter table workspace_members add constraint workspace_members_member_role_check
  check (member_role in ('owner', 'member'));
