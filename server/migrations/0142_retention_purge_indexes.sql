-- 大表保留期清理（审核第 41 项）：每天按批删除到期行，批内按时间取行。
-- 模型请求明细原先没有按时间的索引；审计只清运行期复权一类，用部分索引避免每次扫过不清理的旧审计。
create index if not exists model_gateway_requests_by_time on model_gateway_requests (tenant_id, started_at);
create index if not exists audit_runtime_authorization_by_time on audit_events (tenant_id, occurred_at)
  where action = 'authorization.runtime';
