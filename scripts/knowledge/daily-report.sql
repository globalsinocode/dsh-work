-- psql -XqAt [-v report_day=YYYY-MM-DD] -f daily-report.sql
-- Reads one persisted snapshot. Omit report_day to view the most recent closed day.
\set ON_ERROR_STOP on
\if :{?report_day}
\else
\set report_day ''
\endif
begin transaction isolation level repeatable read read only;

with requested as (
  select coalesce(nullif(:'report_day', '')::date,
    (select max(report_day) from knowledge_retrieval_daily where tenant_id = 'tenant-dsh-work')) as day
), snapshot as (
  select d.*, attempts - unavailable as successful
    from knowledge_retrieval_daily d, requested
   where d.tenant_id = 'tenant-dsh-work' and d.report_day = requested.day
), lines as (
  select 1 as rank, '' as sort_key, '# 企业知识库检索日报' || coalesce(' · ' || day::text, '') as line from requested
  union all select 2, '', E'\n暂无该日的持久化快照。' where not exists (select 1 from snapshot)
  union all
  select 3, '', format(E'\n业务时区 %s · %s\n', timezone, case when complete then '已结束的业务日' else '上线首日，仅覆盖部分时段' end)
    from snapshot
  union all select 4, '', format('- 检索样本 %s，成功 %s，不可用 %s（%s）',
    attempts, successful, unavailable, coalesce(round(100.0 * unavailable / nullif(attempts, 0), 2)::text || '%', '无样本')) from snapshot
  union all select 5, '', format('- 零命中 %s（%s），零注入 %s', zero_hits,
    coalesce(round(100.0 * zero_hits / nullif(successful, 0), 2)::text || '%', '无成功样本'), zero_injection) from snapshot
  union all select 6, '', format('- 平均最高分 %s，p95 %s', coalesce(mean_top_score::text, '无评分'),
    coalesce(p95_ms::text || ' ms', '无样本')) from snapshot
  union all select 7, '', E'\n## 原因分布\n' from snapshot
  union all select 8, key, format('- `%s` %s', key, value) from snapshot, lateral jsonb_each_text(reasons)
  union all select 8, '', '无。' from snapshot where reasons = '{}'::jsonb
  union all select 9, '', E'\n## 按库分布\n' from snapshot
  union all select 10, '', E'| 库 ID | 参与检索 | 不可用 | 有原始命中 | 有注入 | 归属不明 |\n| --- | ---: | ---: | ---: | ---: | ---: | ---: |' from snapshot
  union all select 11, base->>'baseId', format('| `%s` | %s | %s | %s | %s | %s |', base->>'baseId',
    base->>'attempts', base->>'unavailable', base->>'rawMatched', base->>'injected', base->>'unknown')
    from snapshot, lateral jsonb_array_elements(by_base) base
  union all select 11, '', '| 无库级样本 | — | — | — | — | — |' from snapshot where by_base = '[]'::jsonb
  union all select 12, '', E'\n## 当日告警变更\n' from snapshot
  union all
    select 13, a.rule || a.base_id || phase.name, format('- %s `%s`%s', phase.name, a.rule,
      case when a.base_id = '' then '' else ' · 库 ID `' || a.base_id || '`' end)
      from snapshot s join knowledge_retrieval_alerts a on a.tenant_id = s.tenant_id
      cross join lateral (values
        ('触发', coalesce(a.opened_day, (a.opened_at at time zone s.timezone)::date)),
        ('恢复', coalesce(a.resolved_day, (a.resolved_at at time zone s.timezone)::date))
      ) phase(name, day) where phase.day = s.report_day
  union all select 14, '', E'\n## 当前未恢复\n'
  union all select 15, rule || base_id, format('- `%s`%s · %s UTC', rule,
    case when base_id = '' then '' else ' · 库 ID `' || base_id || '`' end,
    to_char(opened_at at time zone 'UTC', 'YYYY-MM-DD HH24:MI:SS'))
      from knowledge_retrieval_alerts where tenant_id = 'tenant-dsh-work' and resolved_at is null
  union all select 16, '', '无。' where not exists (
    select 1 from knowledge_retrieval_alerts where tenant_id = 'tenant-dsh-work' and resolved_at is null
  )
)
select line from lines order by rank, sort_key;
commit;
