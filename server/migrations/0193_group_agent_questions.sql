-- 群聊中员工与 Agent 协作方案（docs/design/group-agent-collaboration-plan.md）GC-S3：群里提问与代答。
--
-- messages.merged：并入卡片的消息（在提问卡片上作答的内容）。它照常是那次执行的用户消息，供历史与重试使用，
-- 但群聊时间线不单独显示，不计未读、不进列表预览。sender_user_id 是作答的人，重试时沿用。
--
-- agent_user_questions 记下受理的回答：
--   answer               作答内容。卡片作答为 {"responses":[{"id","selected","note"}]}；原提问者直接“回复”为 {"text"}
--   answered_by_user_id  作答的人，可以不是被提问的员工（asked_user_id）
--   answer_run_id        由这份回答发起的执行。它没有 Attempt 就已失败或取消时，读取时按未受理处理，
--                        再次受理时四列一起换成新的回答
-- 只加列与约束，可与上一版本同时运行；历史提问没有回答记录。

alter table messages
  add column merged boolean not null default false;

alter table agent_user_questions
  add column answer jsonb check (answer is null or jsonb_typeof(answer) = 'object'),
  add column answered_by_user_id text,
  add column answered_at timestamptz,
  add column answer_run_id text,
  add constraint agent_user_questions_answered_by_fk
    foreign key (tenant_id, answered_by_user_id) references users (tenant_id, id),
  add constraint agent_user_questions_answer_run_fk
    foreign key (tenant_id, answer_run_id) references runs (tenant_id, id),
  add constraint agent_user_questions_answer_complete
    check (num_nonnulls(answer, answered_by_user_id, answered_at, answer_run_id) in (0, 4));
