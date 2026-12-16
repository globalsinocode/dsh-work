-- 错误记录定位优化 EL-S3（docs/design/error-records-locating-plan.md 6.2 EL8）：
-- 运行失败时由 Runtime Adapter 写入 `source = runtime`、`kind = run` 的样本，只含 DSH 的结构化失败信息
-- （JSON-RPC 错误码、错误分类、退出码与信号）与诊断输出命中的白名单规则，不保存诊断原文。
-- 问题组原有的来源、类型约束是行内匿名约束（默认名 error_groups_source_check / error_groups_kind_check），
-- 先删后建为具名约束；样本表冗余的来源与类型（0150）补上同样的约束。

alter table error_groups drop constraint if exists error_groups_source_check;
alter table error_groups drop constraint if exists error_groups_kind_check;
alter table error_groups drop constraint if exists error_groups_source_allowed;
alter table error_groups drop constraint if exists error_groups_kind_allowed;
alter table error_groups add constraint error_groups_source_allowed
  check (source in ('workbench', 'admin', 'server', 'process', 'runtime'));
alter table error_groups add constraint error_groups_kind_allowed
  check (kind in ('render', 'script', 'promise', 'api', 'notice', 'load', 'stream', 'http', 'uncaught', 'overflow', 'run'));

alter table error_occurrences drop constraint if exists error_occurrences_source_allowed;
alter table error_occurrences drop constraint if exists error_occurrences_kind_allowed;
alter table error_occurrences add constraint error_occurrences_source_allowed
  check (source in ('workbench', 'admin', 'server', 'process', 'runtime'));
alter table error_occurrences add constraint error_occurrences_kind_allowed
  check (kind in ('render', 'script', 'promise', 'api', 'notice', 'load', 'stream', 'http', 'uncaught', 'overflow', 'run'));

alter table error_occurrences add column if not exists diagnostic jsonb
  check (diagnostic is null or (jsonb_typeof(diagnostic) = 'object' and octet_length(diagnostic::text) <= 2048));
