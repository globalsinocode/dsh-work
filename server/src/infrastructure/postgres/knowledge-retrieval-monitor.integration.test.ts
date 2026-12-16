import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'

import type { KnowledgeRetrievalObservation } from '../../modules/knowledge/knowledge-retrieval-observation.ts'
import { PostgresKnowledgeRetrievalMonitor } from '../../modules/knowledge/postgres-knowledge-retrieval-monitor.ts'
import { PostgresErrorRecordsService } from '../../modules/observability/postgres-error-records-service.ts'
import { createThrowawayDatabase, type ThrowawayDatabase } from './test-database.ts'

const tenantId = 'tenant-dsh-work'
const timezone = 'Asia/Shanghai'
let fixture: ThrowawayDatabase
let errors: PostgresErrorRecordsService
let monitor: PostgresKnowledgeRetrievalMonitor

function worker() {
  return new PostgresKnowledgeRetrievalMonitor(fixture.client, errors, timezone, 'r06-test')
}

before(async () => {
  fixture = await createThrowawayDatabase({ namePrefix: 'dsh_r06_observability' })
  errors = new PostgresErrorRecordsService(fixture.client)
  monitor = worker()
})
after(async () => { await fixture?.dispose() })

function sample(id: string, unavailable = false): KnowledgeRetrievalObservation {
  return {
    attemptId: id, elapsedMs: 23, outcome: unavailable ? 'unavailable' : 'ok',
    reason: unavailable ? 'server' : null, rawHits: unavailable ? null : 2,
    topScore: unavailable ? null : 0.748, injectedDocuments: unavailable ? 0 : 1,
    searchedBaseIds: ['book'], matchedBaseIds: unavailable ? [] : ['book'],
    injectedBaseIds: unavailable ? [] : ['book'], unknownBaseAttribution: false,
  }
}

test('连续不可用跨进程计数，最近一次成功恢复，告警与管理端记录一次提交', async () => {
  const sql = fixture.client
  const first = sample('bad-one', true)
  await Promise.all([monitor.record(first), worker().record(first)])
  await worker().record(sample('bad-two', true))
  assert.equal((await sql`select id from knowledge_retrieval_alerts`).length, 0)
  const flaky = new PostgresKnowledgeRetrievalMonitor(sql, {
    record: async () => { throw new Error('ops inbox cannot commit') },
  }, timezone, 'r06-test')
  await assert.rejects(flaky.record(sample('bad-three', true)), /ops inbox/)
  assert.equal((await sql`select id from knowledge_retrieval_alerts`).length, 0)
  await worker().record(sample('bad-three', true))
  await worker().record(sample('bad-four', true))
  const incident = await sql`select * from knowledge_retrieval_alerts`
  assert.equal(incident.length, 1)
  assert.equal(incident[0]?.resolved_at, null)
  await Promise.all([worker().record(sample('recovered')), monitor.record(sample('recovered'))])
  const result = await sql`
    select a.rule, a.resolved_at is not null as recovered,
           (select count(*)::int from knowledge_retrieval_observations) as events
      from knowledge_retrieval_alerts a
  `
  assert.deepEqual(result[0], { rule: 'consecutive_unavailable', recovered: true, events: 5 })
  const groups = await sql<{ message: string; count: number }[]>`
    select message, occurrence_count::int as count from error_groups where message like '[R06 %'
  `
  assert.equal(groups.filter(group => group.message.startsWith('[R06 告警]') && group.count === 1).length, 1)
  assert.equal(groups.filter(group => group.message.startsWith('[R06 恢复]') && group.count === 1).length, 1)
})

test('跨日追账、阈值边界、缺失归属、库级告警与恢复', async () => {
  const sql = fixture.client
  const [{ today }] = await sql<{ today: string }[]>`select (now() at time zone ${timezone})::date::text as today`
  await sql`
    update knowledge_retrieval_collection set started_at = ((${today}::date - 9)::timestamp at time zone ${timezone})
     where tenant_id = ${tenantId}
  `
  await sql`
    insert into knowledge_retrieval_observations (
      tenant_id, attempt_id, observed_at, elapsed_ms, outcome, reason, raw_hits, top_score, injected_documents,
      searched_base_ids, matched_base_ids, injected_base_ids, unknown_base_attribution
    )
    select ${tenantId}, 'prior-' || days_ago || '-' || n,
           ((${today}::date - days_ago)::timestamp at time zone ${timezone}) + interval '1 hour',
           n * 10, 'ok', case when n <= zero_hits then 'no_results' end,
           case when n <= zero_hits then 0 else 1 end,
           case when n > zero_hits then 0.55 end, case when n > zero_hits then 1 else 0 end,
           case when days_ago = 1 then array['book', 'target', 'unknown'] else array['book', 'unknown'] ||
             case when days_ago between 2 and 8 then array['target', 'ambiguous'] else '{}'::text[] end end,
           case when n <= zero_hits then '{}'::text[] when days_ago = 1 then array['target', 'book'] else array['book'] end,
           case when n <= zero_hits then '{}'::text[] else array['book'] end,
           days_ago = 5 and n = 1
      from (values (9, 10, 10), (2, 10, 6), (1, 10, 5)) inputs(days_ago, attempts, zero_hits)
      cross join lateral generate_series(1, attempts) n
  `
  // Separate clean and ambiguous observations so unknown attribution blocks only what it can affect.
  await sql`
    insert into knowledge_retrieval_observations (
      tenant_id, attempt_id, observed_at, elapsed_ms, outcome, reason, raw_hits, top_score, injected_documents,
      searched_base_ids, matched_base_ids, injected_base_ids, unknown_base_attribution
    )
    select ${tenantId}, 'library-' || days_ago,
           ((${today}::date - days_ago)::timestamp at time zone ${timezone}) + interval '23 hours',
           27, 'ok', 'no_results', 0, null, 0, array['target', 'ambiguous'], '{}', '{}', days_ago = 5
     from generate_series(3, 8) days_ago
  `
  // The ambiguous sample cannot say anything about target; a separate scope verifies its seven-day trigger.
  await sql`update knowledge_retrieval_observations set searched_base_ids = array['ambiguous'] where attempt_id = 'library-5'`
  await sql`
    insert into knowledge_retrieval_observations (
      tenant_id, attempt_id, observed_at, elapsed_ms, outcome, reason, raw_hits, injected_documents,
      searched_base_ids, matched_base_ids, injected_base_ids, unknown_base_attribution
    ) values (
      ${tenantId}, 'target-5', ((${today}::date - 5)::timestamp at time zone ${timezone}) + interval '23 hours',
      27, 'ok', 'no_results', 0, 0, array['target'], '{}', '{}', false
    )
  `
  await Promise.all([monitor.reconcile(), worker().reconcile()])
  await monitor.reconcile()
  const snapshots = await sql`
    select complete, attempts, zero_hits, mean_top_score, p95_ms
      from knowledge_retrieval_daily where tenant_id = ${tenantId} order by report_day
  `
  assert.equal(snapshots.length, 9, 'only closed days, including startup partial day')
  assert.equal(snapshots[0]?.complete, false)
  assert.equal(snapshots[7]?.zero_hits, 6)
  assert.deepEqual(snapshots[8], { complete: true, attempts: 10, zero_hits: 5, mean_top_score: '0.55', p95_ms: 100 })
  const alerts = await sql`
    select rule, base_id, resolved_day::text = (${today}::date - 1)::text as recovered_on_business_day
      from knowledge_retrieval_alerts where rule <> 'consecutive_unavailable' order by rule
  `
  assert.deepEqual([...alerts], [
    { rule: 'base_no_hits', base_id: 'target', recovered_on_business_day: true },
    { rule: 'daily_zero_hits', base_id: '', recovered_on_business_day: true },
  ])
  assert.equal((await sql`select last_processed_day::text as day from knowledge_retrieval_collection`)[0]?.day,
    (await sql`select (${today}::date - 1)::text as day`)[0]?.day)
})
