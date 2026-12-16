-- 错误记录定位优化 EL-S1（docs/design/error-records-locating-plan.md 6.1）：
-- 问题组记下接口模板（只存服务端路由表匹配出的模板，不存原始路径）；样本冗余来源与类型（供逐条列表筛选不联表），
-- 并记下接口失败类型、页面是否在后台与耗时。逐条列表按 (时间, 编号) 游标分页。

alter table error_groups add column if not exists endpoint text check (endpoint is null or char_length(endpoint) <= 256);

alter table error_occurrences add column if not exists source text;
alter table error_occurrences add column if not exists kind text;
alter table error_occurrences add column if not exists failure text check (failure is null or failure in ('http', 'network', 'timeout', 'offline'));
alter table error_occurrences add column if not exists background boolean not null default false;
alter table error_occurrences add column if not exists elapsed_ms integer check (elapsed_ms is null or elapsed_ms >= 0);

update error_occurrences o
   set source = g.source, kind = g.kind
  from error_groups g
 where g.tenant_id = o.tenant_id and g.id = o.group_id and (o.source is null or o.kind is null);

alter table error_occurrences alter column source set not null;
alter table error_occurrences alter column kind set not null;

create index if not exists error_occurrences_by_time_id on error_occurrences (tenant_id, occurred_at desc, id desc);
create index if not exists error_occurrences_by_source_kind on error_occurrences (tenant_id, source, kind, occurred_at desc);
