-- 群聊中员工与 Agent 协作方案（docs/design/group-agent-collaboration-plan.md）GC-S2：回复引用与执行结果通知。
--
-- messages.reply_to_message_id：这条发言回复的消息；只存引用，原文在显示与执行时读取。
-- runs.original_asker_id：原提问者。为空表示就是发起人；他人重试等由别人代为发起的执行从来源带过来。
-- 只用于通知接收人与发问人名称，不参与授权。
--
-- 新增三类站内通知，对象类型 run（object_id 为 Run ID）。Agent 名称在读取时解析，不写入通知：
--   agent_replied     Agent 已回复（接收人：原提问者与发起人）
--   agent_waiting     工具审批等待确认（接收人：发起人）
--   agent_run_failed  执行失败（接收人：原提问者与发起人）
-- 只加列、约束与类型，可与上一版本同时运行；不回填历史。

alter table messages
  add column reply_to_message_id text references messages(id);

alter table runs
  add column original_asker_id text,
  add constraint runs_original_asker_fk
    foreign key (tenant_id, original_asker_id) references users(tenant_id, id);

alter table user_notifications drop constraint user_notifications_kind_check;
alter table user_notifications add constraint user_notifications_kind_check check (kind in (
  'mention',
  'task_assigned',
  'task_completed',
  'workspace_member_added',
  'task_schedule_stopped',
  'automation_failed',
  'skill_review_result',
  'dingtalk_bound_by_admin',
  'dingtalk_binding_revoked',
  'dingtalk_bind_reminder',
  'agent_replied',
  'agent_waiting',
  'agent_run_failed'
));

alter table user_notifications drop constraint user_notifications_object_type_check;
alter table user_notifications add constraint user_notifications_object_type_check check (
  object_type in ('message', 'project_task', 'workspace', 'automation', 'skill_submission', 'dingtalk_binding', 'run')
);

-- 打开群组时按群把这三类通知标为已读，并在对话列表判断有没有未读。
create index user_notifications_agent_unread
  on user_notifications (tenant_id, recipient_user_id, workspace_id)
  where read_at is null and kind in ('agent_replied', 'agent_waiting', 'agent_run_failed');
