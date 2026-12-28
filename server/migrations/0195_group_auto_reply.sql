-- 群聊中员工与 Agent 协作方案（docs/design/group-agent-collaboration-plan.md）GC-S5：群助手自动回复。
--
-- workspaces：
--   auto_reply_mode            off 关闭 / idle 没人回应时 / now 立即。列默认 off，已有的群不变；新建的群写入 idle
--   auto_reply_helper_user_id  “立即”档答不上时可请的同事；空表示创建人，成员离开时清空
--
-- group_auto_replies：一条待回复记录，在发言写入的同一事务里登记；不保存正文。
--   message_ids / trigger_message_id   合并的几条发言，以及其中最后一条
--   follow_up                          自动回复后 2 分钟内的追问，停顿 5 秒就判断
--   status     waiting 等待 → running 执行中 → done 有结果 / failed 没有结果 / expired 过期 / cancelled 取消
--   outcome    done 的结果：answer / recommend / unanswered / silent；note 是没有发到群里、只告诉提问者的话
--   inputs     这次交给模型的来源与 AI 同事（只有编号、ID 与名称），核对结果时用，重启后仍可核对
--   sources    回复所依据的来源；due_at、deadline_at 是到点与截止时间
--   help_message_id / help_user_id     提问者点“请协助”后并入的消息，以及请的是谁
-- 同一群最多一条执行中，同一位提问者在一个群里最多一条等待中，由唯一索引保证。
-- 只加列、加表并放宽动态类型，可与上一版本同时运行。

alter table workspaces
  add column auto_reply_mode text not null default 'off'
    check (auto_reply_mode in ('off', 'idle', 'now')),
  add column auto_reply_helper_user_id text,
  add constraint workspaces_auto_reply_helper_fk
    foreign key (tenant_id, auto_reply_helper_user_id) references users (tenant_id, id);

create table group_auto_replies (
  id text primary key,
  tenant_id text not null references tenants(id),
  workspace_id text not null,
  session_id text not null,
  asker_user_id text not null,
  mode text not null check (mode in ('idle', 'now')),
  follow_up boolean not null default false,
  message_ids text[] not null check (cardinality(message_ids) > 0),
  trigger_message_id text not null,
  due_at timestamptz not null,
  status text not null default 'waiting'
    check (status in ('waiting', 'running', 'done', 'failed', 'expired', 'cancelled')),
  outcome text check (outcome in ('answer', 'recommend', 'unanswered', 'silent')),
  note text,
  run_id text,
  deadline_at timestamptz,
  inputs jsonb not null default '{}'::jsonb check (jsonb_typeof(inputs) = 'object'),
  sources jsonb not null default '[]'::jsonb check (jsonb_typeof(sources) = 'array'),
  answered_message_id text,
  reply_message_id text,
  help_message_id text,
  help_user_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  finished_at timestamptz,
  unique (tenant_id, run_id),
  check ((status = 'done') = (outcome is not null)),
  check (status <> 'running' or (run_id is not null and deadline_at is not null)),
  check ((status in ('waiting', 'running')) = (finished_at is null)),
  check (num_nonnulls(help_message_id, help_user_id) in (0, 2)),
  foreign key (tenant_id, workspace_id) references workspaces (tenant_id, id),
  foreign key (tenant_id, session_id) references sessions (tenant_id, id),
  foreign key (tenant_id, asker_user_id) references users (tenant_id, id),
  foreign key (tenant_id, help_user_id) references users (tenant_id, id),
  foreign key (tenant_id, run_id) references runs (tenant_id, id)
);

create unique index group_auto_replies_running_idx
  on group_auto_replies (tenant_id, workspace_id) where status = 'running';
create unique index group_auto_replies_waiting_idx
  on group_auto_replies (tenant_id, workspace_id, asker_user_id) where status = 'waiting';
create index group_auto_replies_due_idx
  on group_auto_replies (tenant_id, due_at) where status in ('waiting', 'running');
create index group_auto_replies_asker_idx
  on group_auto_replies (tenant_id, workspace_id, asker_user_id, created_at desc);
create index group_auto_replies_finished_idx
  on group_auto_replies (tenant_id, finished_at desc) where run_id is not null;

alter table workspace_activity_events drop constraint workspace_activity_events_kind_check;
alter table workspace_activity_events add constraint workspace_activity_events_kind_check check (kind in (
  'member_added',
  'member_removed',
  'member_exit',
  'role_changed',
  'owner_transferred',
  'agent_member_added',
  'agent_member_removed',
  'file_uploaded',
  'file_removed',
  'file_version_added',
  'workspace_archived',
  'workspace_restored',
  'brief_updated',
  'project_task_created',
  'project_task_completed',
  'project_task_reassigned',
  'project_task_run_succeeded',
  'project_task_run_failed',
  'project_task_progress_updated',
  'auto_reply_changed'
));
