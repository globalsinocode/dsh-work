-- 群聊连续提问合并（docs/development/feature-rules.md 第 3 节“群聊中的执行”）：同一个人在同一段讨论里连续 @ 同一个 Agent 时，
-- 还没调用过工具的前一次执行并入后一次，已经调用过的先执行完。
--
-- runs.question_agent_member_id  群聊讨论里直接 @ Agent 发起的执行交给哪个 Agent 成员；其他执行为空，不参与合并与排队
-- runs.question_file_ids         这条提问自己选的附件（不含沿用的）。执行可能还没有 Attempt 就被合并，输入文件无处可查
-- runs.superseded_by_run_id      并入了哪次执行。并入的执行不在时间线显示、不能重试，提问由那次执行一起回答
-- 只加可空列与索引，可与上一版本同时运行；已有的执行均为空，照旧显示。
alter table runs
  add column question_agent_member_id text references workspace_agent_members (id),
  add column question_file_ids text[] not null default '{}',
  add column superseded_by_run_id text,
  add constraint runs_superseded_by_fk
    foreign key (tenant_id, superseded_by_run_id) references runs (tenant_id, id),
  add constraint runs_not_superseded_by_itself check (superseded_by_run_id <> id);

create index runs_superseded_by on runs (tenant_id, superseded_by_run_id) where superseded_by_run_id is not null;
create index runs_active_questions on runs (tenant_id, session_id, requested_by, question_agent_member_id)
  where question_agent_member_id is not null and status in ('queued', 'running', 'waiting', 'cancel_requested');
