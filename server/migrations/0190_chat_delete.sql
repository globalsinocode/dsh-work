-- 对话删除（docs/design/chat-delete-plan.md）CD-S1。0189 已留给全局规则方案（尚未合入），本迁移用 0190。
--
-- 按轮删除：一轮 = 一个 Run 的提问与回答（数据防护拦下、没有 Run 的提问自成一轮）。只做逻辑删除：
-- messages.removed_at 与 runs.removed_at 标记，发给模型与员工端显示的读取排除它们，管理端排障与审计照旧。
-- sessions.history_revision 在删除轮次时加一；摘要记下生成时读到的修订号，只在与会话当前修订号一致时可用，
-- 因此删除后已并入摘要的内容不再交给模型。
-- 群组从本人对话列表移除：conversation_read_states.hidden_at，群里有晚于它的消息时回到列表。
-- 只加列、约束与部分索引，可与上一版本同时运行。

alter table messages
  add column removed_at timestamptz,
  add column removed_by text,
  add constraint messages_removed_pair check ((removed_at is null) = (removed_by is null));

alter table runs
  add column removed_at timestamptz;

alter table sessions
  add column history_revision integer not null default 0 check (history_revision >= 0);

alter table session_summaries
  add column history_revision integer not null default 0 check (history_revision >= 0);

alter table conversation_read_states
  add column hidden_at timestamptz,
  add constraint conversation_read_states_hidden_group check (hidden_at is null or target_type = 'group');

create index messages_visible_by_session
  on messages (tenant_id, session_id, created_at, id) where removed_at is null;
