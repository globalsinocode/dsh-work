-- 定时任务自动暂停（docs/design/automation-auto-pause-plan.md）。0189 已留给全局规则方案（尚未合入）。
--
-- consecutive_denials：定时触发连续被确定拒绝（权限不足、账号不可用、输入含密钥）的次数；成功受理或状态变化时清零。
-- pause_reason：平台自动暂停的原因，所有者手动暂停时为空，只在 status = 'paused' 时有意义。
-- 只加列，不改已有任务的状态，可与上一版本同时运行（因此不约束 pause_reason 与 status 的组合）。

alter table agent_automations
  add column consecutive_denials integer not null default 0 check (consecutive_denials >= 0),
  add column pause_reason text
    check (pause_reason in ('authorization_denied', 'subject_invalid', 'data_policy_blocked'));
