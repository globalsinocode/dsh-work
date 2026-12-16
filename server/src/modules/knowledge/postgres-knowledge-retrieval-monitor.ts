import type { DatabaseClient, DatabaseTransaction } from '../../infrastructure/postgres/database.ts'
import { fingerprintOf } from '../observability/client-error-report.ts'
import type { PostgresErrorRecordsService } from '../observability/postgres-error-records-service.ts'
import type { KnowledgeRetrievalObservation, KnowledgeRetrievalObserver } from './knowledge-retrieval-observation.ts'

const tenantId = 'tenant-dsh-work'
const collectionLock = 'knowledge-retrieval-monitor:' + tenantId
const reconcileIntervalMs = 60_000
const minimumDailySamples = 10
const consecutiveUnavailable = 3
const zeroHitDays = 7

type Rule = 'consecutive_unavailable' | 'daily_zero_hits' | 'base_no_hits'
const ruleLabels: Record<Rule, string> = {
  consecutive_unavailable: '连续 3 次检索不可用',
  daily_zero_hits: '单日零命中率超过 50%（至少 10 次）',
  base_no_hits: '知识库连续 7 天有检索但零命中',
}

interface BaseCounts {
  baseId: string
  attempts: number
  unavailable: number
  rawMatched: number
  injected: number
  unknown: number
}

/** Snapshots closed business days and mirrors incident transitions into the existing ops inbox. */
export class PostgresKnowledgeRetrievalMonitor implements KnowledgeRetrievalObserver {
  private readonly database: DatabaseClient
  private readonly errors: Pick<PostgresErrorRecordsService, 'record'>
  private readonly timezone: string
  private readonly releaseVersion: string | null
  private timer?: ReturnType<typeof setInterval>
  private pending?: Promise<unknown>

  constructor(
    database: DatabaseClient,
    errors: Pick<PostgresErrorRecordsService, 'record'>,
    timezone: string,
    releaseVersion: string | null,
  ) {
    this.database = database
    this.errors = errors
    this.timezone = timezone
    this.releaseVersion = releaseVersion
  }

  start(): void {
    if (this.timer) return
    const tick = () => {
      if (this.pending) return
      this.pending = this.reconcile()
        .catch(() => { console.warn('WeKnora retrieval daily aggregation failed; will retry') })
        .finally(() => { this.pending = undefined })
    }
    this.timer = setInterval(tick, reconcileIntervalMs)
    this.timer.unref()
    tick()
  }

  async close(): Promise<void> {
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
    await this.pending
  }

  async record(observation: KnowledgeRetrievalObservation): Promise<void> {
    await this.database.begin(async sql => {
      // Bound telemetry lock and statement time on the employee request path.
      await sql`set local lock_timeout = '200ms'`
      await sql`set local statement_timeout = '500ms'`
      await this.lockCollection(sql)
      const inserted = await sql`
        insert into knowledge_retrieval_observations (
          tenant_id, attempt_id, elapsed_ms, outcome, reason, raw_hits, top_score, injected_documents,
          searched_base_ids, matched_base_ids, injected_base_ids, unknown_base_attribution
        ) values (
          ${tenantId}, ${observation.attemptId}, ${observation.elapsedMs}, ${observation.outcome},
          ${observation.reason}, ${observation.rawHits}, round(${observation.topScore}::numeric, 2), ${observation.injectedDocuments},
          ${observation.searchedBaseIds}::text[], ${observation.matchedBaseIds}::text[], ${observation.injectedBaseIds}::text[],
          ${observation.unknownBaseAttribution}
        ) on conflict (tenant_id, attempt_id) do nothing
      `
      if (!inserted.count) return
      if (observation.outcome === 'ok') {
        await this.setAlert(sql, 'consecutive_unavailable', false)
        return
      }
      const recent = await sql<{ outcome: string }[]>`
        select outcome from knowledge_retrieval_observations where tenant_id = ${tenantId}
        order by sequence_no desc limit ${consecutiveUnavailable}
      `
      if (recent.length === consecutiveUnavailable && recent.every(row => row.outcome === 'unavailable')) {
        await this.setAlert(sql, 'consecutive_unavailable', true)
      }
    })
  }

  /** At most seven days per tick; each day advances the durable cursor in the same transaction. */
  async reconcile(): Promise<void> {
    for (let index = 0; index < 7; index++) {
      const processed = await this.database.begin(async sql => {
        await this.lockCollection(sql)
        const [next] = await sql<{ day: string; complete: boolean; closed: boolean }[]>`
          select pending.day::text as day, pending.day > pending.first_day as complete,
                 pending.day < (clock_timestamp() at time zone ${this.timezone})::date as closed
            from (
              select greatest(coalesce(last_processed_day + 1, (started_at at time zone ${this.timezone})::date),
                              (clock_timestamp() at time zone ${this.timezone})::date - 89) as day,
                     (started_at at time zone ${this.timezone})::date as first_day
                from knowledge_retrieval_collection where tenant_id = ${tenantId}
            ) pending
        `
        if (!next?.closed) return false
        await this.aggregateDay(sql, next.day, next.complete)
        await sql`
          update knowledge_retrieval_collection set last_processed_day = ${next.day}::date where tenant_id = ${tenantId}
        `
        await sql`
          delete from knowledge_retrieval_observations
           where tenant_id = ${tenantId} and observed_at < ((${next.day}::date - 89)::timestamp at time zone ${this.timezone})
        `
        await sql`
          delete from knowledge_retrieval_daily where tenant_id = ${tenantId} and report_day <= ${next.day}::date - 365
        `
        await sql`
          delete from knowledge_retrieval_alerts where tenant_id = ${tenantId} and resolved_at < now() - interval '365 days'
        `
        return true
      })
      if (!processed) return
    }
  }

  private async lockCollection(sql: DatabaseTransaction): Promise<void> {
    await sql`select pg_advisory_xact_lock(hashtext(${collectionLock}))`
    await sql`
      insert into knowledge_retrieval_collection (tenant_id) values (${tenantId})
      on conflict (tenant_id) do nothing
    `
  }

  private async aggregateDay(sql: DatabaseTransaction, day: string, complete: boolean): Promise<void> {
    const [daily] = await sql<{ attempts: number; unavailable: number; zeroHits: number; byBase: BaseCounts[] }[]>`
      with samples as materialized (
        select outcome, reason, raw_hits, top_score, injected_documents, elapsed_ms, searched_base_ids,
               matched_base_ids, injected_base_ids, unknown_base_attribution
          from knowledge_retrieval_observations
         where tenant_id = ${tenantId}
           and observed_at >= (${day}::date::timestamp at time zone ${this.timezone})
           and observed_at < ((${day}::date + 1)::timestamp at time zone ${this.timezone})
      ), base_counts as (
        select base_id as "baseId", count(*)::int as attempts,
               count(*) filter (where outcome = 'unavailable')::int as unavailable,
               count(*) filter (where base_id = any(matched_base_ids))::int as "rawMatched",
               count(*) filter (where base_id = any(injected_base_ids))::int as injected,
               count(*) filter (where unknown_base_attribution and not base_id = any(matched_base_ids))::int as unknown
          from samples cross join lateral unnest(searched_base_ids) as scope(base_id)
         group by base_id
      ), reason_counts as (
        select reason, count(*)::int as occurrences from samples where reason is not null group by reason
      )
      insert into knowledge_retrieval_daily (
        tenant_id, report_day, timezone, complete, attempts, unavailable, zero_hits,
        zero_injection, mean_top_score, p95_ms, reasons, by_base
      )
      select ${tenantId}, ${day}::date, ${this.timezone}, ${complete}, count(*)::int,
             count(*) filter (where outcome = 'unavailable')::int,
             count(*) filter (where raw_hits = 0)::int,
             count(*) filter (where outcome = 'ok' and injected_documents = 0)::int,
             round(avg(top_score), 2),
             percentile_disc(0.95) within group (order by elapsed_ms),
             coalesce((select jsonb_object_agg(reason, occurrences) from reason_counts), '{}'::jsonb),
             coalesce((select jsonb_agg(to_jsonb(base_counts) order by "baseId") from base_counts), '[]'::jsonb)
        from samples
      returning attempts, unavailable, zero_hits as "zeroHits", by_base as "byBase"
    `
    if (!daily || !complete) return
    const successful = daily.attempts - daily.unavailable
    if (successful >= minimumDailySamples) {
      await this.setAlert(sql, 'daily_zero_hits', daily.zeroHits * 2 > successful, day)
    }

    // One confirmed hit is sufficient to recover; gaps and unknown attribution cannot establish a zero-hit day.
    for (const base of daily.byBase) {
      if (base.rawMatched) await this.setAlert(sql, 'base_no_hits', false, day, base.baseId)
    }
    const ready = await sql<{ baseId: string }[]>`
      select base->>'baseId' as "baseId"
        from knowledge_retrieval_daily daily cross join lateral jsonb_array_elements(daily.by_base) as bases(base)
       where tenant_id = ${tenantId} and complete and timezone = ${this.timezone}
         and report_day between ${day}::date - (${zeroHitDays} - 1) and ${day}::date
         and (base->>'attempts')::int > (base->>'unavailable')::int
         and (base->>'rawMatched')::int = 0 and (base->>'unknown')::int = 0
       group by base->>'baseId' having count(*) = ${zeroHitDays}
    `
    for (const base of ready) await this.setAlert(sql, 'base_no_hits', true, day, base.baseId)
  }

  private async setAlert(sql: DatabaseTransaction, rule: Rule, active: boolean, day: string | null = null, baseId = ''): Promise<void> {
    const changed = active
      ? await sql`
        insert into knowledge_retrieval_alerts (tenant_id, rule, base_id, opened_day)
        values (${tenantId}, ${rule}, ${baseId}, ${day}::date)
        on conflict (tenant_id, rule, base_id) where resolved_at is null do nothing
      `
      : await sql`
        update knowledge_retrieval_alerts set resolved_at = clock_timestamp(), resolved_day = ${day}::date
         where tenant_id = ${tenantId} and rule = ${rule} and base_id = ${baseId} and resolved_at is null
      `
    if (!changed.count) return
    await this.errors.record({
      source: 'server', kind: 'api', message: `[R06 ${active ? '告警' : '恢复'}] ${ruleLabels[rule]}${baseId ? `（库 ID ${baseId}）` : ''}`,
      fingerprint: fingerprintOf(['knowledge-retrieval', rule, active ? 'opened' : 'resolved', baseId]),
      count: 1, release: this.releaseVersion, route: null,
      client: null, traceId: null, runId: null, userId: null, stack: null,
      endpoint: null, failure: null, background: false, elapsedMs: null, occurredAt: null,
    }, sql)
  }
}
