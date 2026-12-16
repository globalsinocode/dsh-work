import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, beforeEach, test } from 'node:test'

import { fingerprintOf, parseClientErrorBatch, type ErrorRecordInput } from '../../modules/observability/client-error-report.ts'
import { PostgresErrorRecordsService } from '../../modules/observability/postgres-error-records-service.ts'
import { serverFailureRecord } from '../../modules/observability/server-failure-records.ts'
import { runtimeFailureRecord } from '../../modules/observability/runtime-failure-records.ts'
import { NEW_GROUPS_PER_HOUR } from '../../domain/error-records.ts'
import { PostgresTaskRepository } from '../../modules/task/postgres-task-repository.ts'
import type { DatabaseClient } from './database.ts'
import { createThrowawayDatabase, type ThrowawayDatabase } from './test-database.ts'

/**
 * 错误记录（OBS-E2E-03、EL-E2E-01～03 的 PostgreSQL 部分）：去重、逐条列表与两端合并、游标分页、搜索与同类、
 * 链路编号与运行的关联、运行问题、新增问题组上限与清理。
 */
const tenantId = 'tenant-dsh-work'
let throwaway: ThrowawayDatabase
let database: DatabaseClient
let records: PostgresErrorRecordsService
const teamWorkspace = `ws-team-err-${randomUUID()}`

before(async () => {
  throwaway = await createThrowawayDatabase({ namePrefix: 'dsh_work_error_records', maxConnections: 4 })
  database = throwaway.client
  records = new PostgresErrorRecordsService(database, {
    resolveStack: async stack => ({ stack: stack.replace('index-aaaaaaaa.js:1:5', 'src/views/ConversationView.vue:312:9'), resolved: true }),
  })
  await database`
    insert into workspaces (id, tenant_id, name, workspace_type, created_by, status)
    values (${teamWorkspace}, ${tenantId}, '错误记录测试项目', 'team', 'U00001', 'active')
  `
})

after(async () => {
  await throwaway.dispose()
})

beforeEach(async () => {
  await database`delete from error_groups where tenant_id = ${tenantId}`
})

function clientRecord(overrides: Partial<ErrorRecordInput> = {}): ErrorRecordInput {
  const { reports: [report] } = parseClientErrorBatch({ app: 'workbench', reports: [{
    kind: 'render', message: overrides.message ?? "Cannot read properties of undefined (reading 'artifacts')",
    stack: overrides.stack === null ? undefined : overrides.stack ?? '    at render (https://w/assets/index-aaaaaaaa.js:1:5)', route: 'conversation', release: '2026.11.26-01',
  }] })
  return { ...report!, source: 'workbench', client: 'Chrome 131 / macOS', userId: 'U00001', ...overrides } as ErrorRecordInput
}

async function seedRun(input: {
  status: 'succeeded' | 'failed' | 'cancelled'; errorCode?: string; answer?: string; daysAgo?: number
  workspace?: string; automation?: boolean; trial?: boolean; adminSession?: boolean
  /** 固定开始时间（同一微秒多行的分页用例）。 */
  createdAt?: string
  durationSeconds?: number
  events?: Array<{ type: string; metadata: Record<string, unknown> }>
}) {
  const runId = `run-err-${randomUUID()}`
  const attemptId = `attempt-err-${randomUUID()}`
  const createdAt = input.createdAt ? database`${input.createdAt}::timestamptz` : database`now() - make_interval(days => ${input.daysAgo ?? 0})`
  let sessionId: string | null = null
  let taskId: string | null = null
  if (input.automation) {
    taskId = (await new PostgresTaskRepository(database).createTask({
      tenantId, requestedBy: 'U00001', sourceType: 'automation', correlationKey: `err-${randomUUID()}`,
    })).id
  } else {
    sessionId = `session-err-${randomUUID()}`
    await database`
      insert into sessions (id, tenant_id, workspace_id, created_by, agent_version_id, title, status, audience)
      values (${sessionId}, ${tenantId}, ${input.adminSession ? null : input.workspace ?? 'ws-personal-U00001'}, 'U00001',
              ${input.adminSession ? null : 'agent-version-dsh-work-assistant-1'}, '错误记录测试', 'active', ${input.adminSession ? 'admin' : 'workbench'})
    `
  }
  await database`
    insert into runs (id, tenant_id, task_id, session_id, requested_by, idempotency_key, status, created_at, updated_at)
    values (${runId}, ${tenantId}, ${taskId}, ${sessionId}, 'U00001', ${`idem-${runId}`}, ${input.status}, ${createdAt},
            ${createdAt} + make_interval(secs => ${input.durationSeconds ?? 0}))
  `
  await database`
    insert into run_attempts (id, tenant_id, run_id, attempt_no, manifest, manifest_sha256, model_route_snapshot, status, error_code)
    values (${attemptId}, ${tenantId}, ${runId}, 1,
            ${database.json({ agent_version_id: 'agent-version-dsh-work-assistant-1', ...(input.trial ? { purpose: 'agent-release-trial' } : {}) })},
            'sha256-test', ${database.json({ routeKey: 'default' })}, ${input.status}, ${input.errorCode ?? null})
  `
  await database`update runs set current_attempt_id = ${attemptId} where tenant_id = ${tenantId} and id = ${runId}`
  if (input.answer !== undefined) {
    await database`
      insert into messages (id, tenant_id, session_id, run_id, role, content)
      values (${`msg-${randomUUID()}`}, ${tenantId}, ${sessionId}, ${runId}, 'assistant', ${input.answer})
    `
  }
  for (const [index, event] of (input.events ?? []).entries()) {
    await database`
      insert into run_events (id, tenant_id, run_id, attempt_id, sequence, event_type, safe_metadata, trace_id, occurred_at)
      values (${`evt-${randomUUID()}`}, ${tenantId}, ${runId}, ${attemptId}, ${index + 1}, ${event.type},
              ${database.json(event.metadata as never)}, ${`trace-${runId}`}, now())
    `
  }
  return { runId, attemptId }
}

test('repeats within a minute only add to the count; each failure is its own entry with a same-type count', async () => {
  await records.record(clientRecord({ count: 2 }))
  await records.record(clientRecord({ message: "Cannot read properties of undefined (reading 'files')" }))
  await records.record(clientRecord({ userId: 'U00002' }))
  await records.record(clientRecord({ userId: null }))

  const samples = await database<{ repeatCount: number; source: string; kind: string }[]>`
    select repeat_count as "repeatCount", source, kind from error_occurrences where tenant_id = ${tenantId} order by repeat_count desc`
  assert.deepEqual(samples.map(row => row.repeatCount), [3, 1, 1])
  assert.ok(samples.every(row => row.source === 'workbench' && row.kind === 'render'))

  const list = await records.listOccurrences({ range: '7d', includeOffline: false, includeNotice: false })
  assert.equal(list.items.length, 3)
  assert.equal(list.nextCursor, null)
  const mine = list.items.find(item => item.userId === 'U00001')!
  assert.deepEqual(mine.sources, ['workbench'])
  assert.equal(mine.repeatCount, 3)
  assert.equal(mine.route, 'conversation')
  assert.ok(mine.userName)

  const detail = await records.getOccurrence(mine.id, '7d')
  assert.equal(detail!.stackResolved, true)
  assert.match(detail!.stack!, /ConversationView\.vue:312:9/)
  assert.equal(detail!.sameGroupCount, 3)
  assert.equal(await records.getOccurrence('erro-missing', '7d'), null)
  // 同类条数随时间范围变化；只看同类的筛选同样按范围。
  await database`update error_occurrences set occurred_at = now() - interval '10 days' where tenant_id = ${tenantId} and repeat_count = 3`
  const other = list.items.find(item => item.userId === 'U00002')!
  assert.equal((await records.getOccurrence(other.id, '7d'))!.sameGroupCount, 2)
  assert.equal((await records.getOccurrence(other.id, '30d'))!.sameGroupCount, 3)
  const sameType = await records.listOccurrences({ range: '30d', includeOffline: false, includeNotice: false, groupId: other.groupId })
  assert.equal(sameType.items.length, 3)
})

test('browser reports keep the occurred-at time within 10 minutes and dedupe around it', async () => {
  const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000)
  // 两批延迟到达的上报（发生在 3 分钟前、相隔 20 秒）：仍按 1 分钟内的重复折叠。
  await records.record(clientRecord({ occurredAt: minutesAgo(3) }))
  await records.record(clientRecord({ occurredAt: new Date(minutesAgo(3).getTime() + 20_000) }))
  const rows = await database<{ repeatCount: number; age: number }[]>`
    select repeat_count as "repeatCount", extract(epoch from now() - occurred_at)::integer as age
      from error_occurrences where tenant_id = ${tenantId}`
  assert.equal(rows.length, 1)
  assert.equal(rows[0]!.repeatCount, 2)
  assert.ok(rows[0]!.age >= 170 && rows[0]!.age <= 190)
  // 超出 10 分钟或在未来的发生时间改用收到时刻。
  await database`delete from error_groups where tenant_id = ${tenantId}`
  await records.record(clientRecord({ occurredAt: minutesAgo(30) }))
  await records.record(clientRecord({ occurredAt: minutesAgo(-30), userId: 'U00002' }))
  const clamped = await database<{ age: number }[]>`
    select abs(extract(epoch from now() - occurred_at))::integer as age from error_occurrences where tenant_id = ${tenantId}`
  assert.ok(clamped.every(row => row.age <= 5))
})

function apiReport(input: { traceId?: string; failure?: string; path?: string; method?: string; code?: string; background?: boolean; elapsedMs?: number }) {
  const { reports: [report] } = parseClientErrorBatch({ app: 'workbench', reports: [{
    kind: 'api', message: input.failure === 'http' ? '接口返回 503' : '网络请求失败', route: 'conversation', release: '2026.12.03-01',
    endpoint: { method: input.method ?? 'POST', path: input.path ?? '/sessions/session-abc/runs' },
    failure: input.failure ?? 'network',
    ...(input.traceId ? { traceId: input.traceId } : {}), ...(input.code ? { code: input.code } : {}),
    ...(input.background ? { background: true } : {}), elapsedMs: input.elapsedMs ?? 1200,
  }] }, { resolveEndpoint: (method, pathname) => method === 'POST' && /^\/api\/workbench\/v1\/sessions\/[^/]+\/runs$/.test(pathname)
    ? '/api/workbench/v1/sessions/:sessionId/runs' : null })
  return { ...report!, source: 'workbench' as const, client: 'Chrome 131 / macOS', userId: 'U00001' }
}

function serverFailure(traceId: string, overrides: Partial<Parameters<typeof serverFailureRecord>[0]> = {}) {
  return serverFailureRecord({ traceId, method: 'POST', routePath: '/api/workbench/v1/sessions/:sessionId/runs', status: 503,
    code: 'EXECUTION_CONTAINER_UNAVAILABLE', errorMessage: '执行容器不可用', params: {}, userId: 'U00001', ...overrides }, '2026.12.03-01')
}

test('browser and server samples of one trace merge into one entry; filters and hidden counts use the merged entries', async () => {
  const traceId = 'trace-http-aaaaaaaa-2222-3333-4444-555555555555'
  const { reports: [notice] } = parseClientErrorBatch({ app: 'workbench', reports: [{ kind: 'notice', code: 'EXECUTION_CONTAINER_UNAVAILABLE', template: '发送消息', traceId, route: 'conversation' }] })
  await records.record(serverFailure(traceId))
  await records.record(apiReport({ traceId, failure: 'http', code: 'EXECUTION_CONTAINER_UNAVAILABLE', background: true }))
  await records.record({ ...notice!, source: 'workbench', client: 'Chrome 131 / macOS', userId: 'U00001' })
  // 只有提示、没有接口失败；设备离线；只有浏览器一端的网络失败。
  const { reports: [lonelyNotice] } = parseClientErrorBatch({ app: 'workbench', reports: [{ kind: 'notice', code: 'forbidden', template: '打开项目', route: 'project-space' }] })
  await records.record({ ...lonelyNotice!, source: 'workbench', client: null, userId: 'U00002' })
  await records.record({ ...apiReport({ failure: 'offline' }), userId: 'U00003' })
  await records.record({ ...apiReport({ failure: 'network', path: '/not-a-route/x' }), userId: 'U00004' })

  const stored = await database<{ endpoint: string | null }[]>`select endpoint from error_groups where tenant_id = ${tenantId} and endpoint is not null`
  assert.ok(stored.every(row => !row.endpoint!.includes('session-abc') && !row.endpoint!.includes('not-a-route')))
  assert.ok(stored.some(row => row.endpoint === '未登记接口'))

  const defaults = await records.listOccurrences({ range: '7d', includeOffline: false, includeNotice: false })
  assert.deepEqual(defaults.hidden, { offline: 1, notice: 1 })
  assert.equal(defaults.items.length, 2)
  const merged = defaults.items.find(item => item.traceId === traceId)!
  assert.deepEqual(merged.sources.sort(), ['server', 'workbench'])
  assert.equal(merged.notice, true)
  assert.equal(merged.kind, 'http')
  assert.equal(merged.background, true)
  assert.equal(merged.endpoint, 'POST /api/workbench/v1/sessions/:sessionId/runs')
  assert.equal(merged.endpointName, '发起运行')
  assert.match(merged.message, /^503 EXECUTION_CONTAINER_UNAVAILABLE/)
  assert.equal(merged.client, 'Chrome 131 / macOS')
  assert.equal(merged.route, 'conversation')
  // 合并条目的同类按浏览器样本的组。
  const browserGroup = await database<{ groupId: string }[]>`
    select group_id as "groupId" from error_occurrences where tenant_id = ${tenantId} and trace_id = ${traceId} and kind = 'api'`
  assert.equal(merged.groupId, browserGroup[0]!.groupId)

  const detail = await records.getOccurrence(merged.id, '7d')
  assert.deepEqual(detail!.parts.map(part => [part.side, part.kind]), [['server', 'http'], ['browser', 'api'], ['browser', 'notice']])

  const all = await records.listOccurrences({ range: '7d', includeOffline: true, includeNotice: true })
  assert.equal(all.items.length, 4)
  assert.deepEqual(all.hidden, { offline: 0, notice: 0 })
  const serverOnly = await records.listOccurrences({ range: '7d', source: 'server', includeOffline: true, includeNotice: true })
  assert.deepEqual(serverOnly.items.map(item => item.traceId), [traceId])
  const admin = await records.listOccurrences({ range: '7d', source: 'admin', includeOffline: true, includeNotice: true })
  assert.equal(admin.items.length, 0)
})

test('a server sample with a browser counterpart never shows on its own, even when the two land on different pages', async () => {
  const traceId = 'trace-http-bbbbbbbb-2222-3333-4444-555555555555'
  await records.record(serverFailure(traceId))
  await records.record(apiReport({ traceId, failure: 'http', code: 'EXECUTION_CONTAINER_UNAVAILABLE' }))
  // 服务端样本放到较早时刻，再插入 60 条更新的独立失败，使两端落在不同页。
  await database`update error_occurrences set occurred_at = now() - interval '2 hours' where tenant_id = ${tenantId} and source = 'server'`
  const [group] = await database<{ id: string }[]>`select id from error_groups where tenant_id = ${tenantId} and source = 'workbench'`
  await database`
    insert into error_occurrences (id, tenant_id, group_id, occurred_at, user_id, source, kind)
    select 'erro-filler-' || n, ${tenantId}, ${group!.id}, now() - make_interval(secs => n), 'U00001', 'workbench', 'api'
      from generate_series(1, 60) as n`
  const ids: string[] = []
  let cursor: string | undefined
  for (;;) {
    const page = await records.listOccurrences({ range: '7d', includeOffline: false, includeNotice: false, ...(cursor ? { cursor } : {}) })
    ids.push(...page.items.map(item => item.id))
    if (!page.nextCursor) break
    cursor = page.nextCursor
  }
  assert.equal(ids.length, 61)
  const traced = await records.listOccurrences({ range: '7d', includeOffline: false, includeNotice: false, q: traceId })
  assert.equal(traced.items.length, 1)
  assert.deepEqual(traced.items[0]!.sources.sort(), ['server', 'workbench'])
})

test('cursor pages never repeat or skip entries that share the same millisecond', async () => {
  await records.record(clientRecord())
  const [group] = await database<{ id: string }[]>`select id from error_groups where tenant_id = ${tenantId}`
  await database`delete from error_occurrences where tenant_id = ${tenantId}`
  // 同一毫秒内的 120 条（微秒不同或完全相同）。
  await database`
    insert into error_occurrences (id, tenant_id, group_id, occurred_at, user_id, source, kind)
    select 'erro-same-' || lpad(n::text, 3, '0'), ${tenantId}, ${group!.id},
           date_trunc('milliseconds', now()) - interval '1 minute' + make_interval(secs => (n % 3) * 0.0001),
           'U00001', 'workbench', 'render'
      from generate_series(1, 120) as n`
  const seen = new Set<string>()
  let cursor: string | undefined
  let pages = 0
  for (;;) {
    const page = await records.listOccurrences({ range: '7d', includeOffline: false, includeNotice: false, ...(cursor ? { cursor } : {}) })
    for (const item of page.items) {
      assert.ok(!seen.has(item.id), `重复 ${item.id}`)
      seen.add(item.id)
    }
    pages += 1
    if (!page.nextCursor) break
    cursor = page.nextCursor
  }
  assert.equal(seen.size, 120)
  assert.equal(pages, 3)
})

test('search matches trace, run id and trace-<runId> exactly, and employee name and endpoint by prefix', async () => {
  const { runId } = await seedRun({ status: 'failed', errorCode: 'RUN_TIMEOUT' })
  const traceId = 'trace-http-cccccccc-2222-3333-4444-555555555555'
  await records.record(serverFailure(traceId, { method: 'GET', routePath: '/api/workbench/v1/runs/:runId/events', params: { runId } }))
  await records.record(apiReport({ failure: 'timeout' }))
  const [{ name }] = await database<{ name: string }[]>`select display_name as name from users where tenant_id = ${tenantId} and id = 'U00001'`
  const search = (q: string) => records.listOccurrences({ range: '7d', includeOffline: true, includeNotice: true, q }).then(page => page.items.length)
  assert.equal(await search(traceId), 1)
  assert.equal(await search(runId), 1)
  assert.equal(await search(`trace-${runId}`), 1)
  assert.equal(await search(name.slice(0, 1)), 2)
  assert.equal(await search('GET /api/workbench/v1/runs'), 1)
  assert.equal(await search('/api/workbench/v1/sessions/'), 1)
  assert.equal(await search('发起'), 1)
  assert.equal(await search('trace-http-00000000-2222-3333-4444-555555555555'), 0)
})

test('unexpected server errors keep a relative stack and group without line numbers', async () => {
  const root = '/srv/dsh-work/server'
  const stackAt = (line: number) => `TypeError: x is undefined\n    at saveFile (${root}/src/modules/workbench/files.ts:${line}:18)\n    at Router.handle (${root}/src/http/router.ts:168:28)`
  // 真实根目录下的路径：用当前文件推出服务端根目录，确保相对路径与指纹在不同行号下一致。
  const here = new URL('../../', import.meta.url).pathname.replace(/\/$/, '')
  const failure = (line: number) => serverFailure(`trace-http-dddddddd-2222-3333-4444-${String(line).padStart(12, '0')}`, {
    status: 500, code: 'operation_failed', errorMessage: 'x is undefined', errorName: 'TypeError',
    stack: stackAt(line).replaceAll(root, here.replace(/\/src$/, '')),
  })
  await records.record(failure(212))
  await records.record({ ...failure(215), userId: 'U00002' })
  const groups = await database<{ id: string }[]>`select id from error_groups where tenant_id = ${tenantId}`
  assert.equal(groups.length, 1)
  const list = await records.listOccurrences({ range: '7d', includeOffline: false, includeNotice: false })
  const detail = await records.getOccurrence(list.items[0]!.id, '7d')
  assert.match(detail!.stack!, /at saveFile \(src\/modules\/workbench\/files\.ts:21[25]:18\)/)
  assert.ok(!detail!.stack!.includes('/srv/') && !detail!.stack!.includes(here))
  assert.match(detail!.message, /TypeError: x is undefined/)
  assert.equal(detail!.stackResolved, false)
})

test('trace and run lookup link server failures, browser reports and the run only through the sample run id', async () => {
  const { runId } = await seedRun({ status: 'failed', errorCode: 'RUN_TIMEOUT' })
  const traceId = 'trace-http-7c1e9d20-0f3b-4a8e-9b61-5d2c88e4b42a'
  await records.record(serverFailureRecord({ traceId, method: 'GET', routePath: '/api/workbench/v1/runs/:runId/events',
    status: 500, code: 'operation_failed', errorMessage: 'boom', params: { runId }, userId: 'U00001' }, '2026.11.26-01'))
  await records.record(clientRecord({ kind: 'api', traceId, stack: null, fingerprint: fingerprintOf(['api-test']) }))

  const byTrace = await records.lookup(traceId)
  assert.equal(byTrace.kind, 'trace')
  assert.equal(byTrace.serverFailures.length, 1)
  assert.equal(byTrace.clientReports.length, 1)
  assert.deepEqual(byTrace.runs.map(run => [run.runId, run.status, run.errorCode]), [[runId, 'failed', 'RUN_TIMEOUT']])

  for (const query of [runId, `trace-${runId}`]) {
    const byRun = await records.lookup(query)
    assert.equal(byRun.kind, 'run')
    assert.equal(byRun.runs[0]!.runId, runId)
    assert.equal(byRun.serverFailures.length, 1)
  }

  // 没有运行编号的接口失败只显示接口与浏览器两侧。
  const unlinked = 'trace-http-99999999-2222-3333-4444-555555555555'
  await records.record(serverFailureRecord({ traceId: unlinked, method: 'GET', routePath: '/api/workbench/v1/sessions',
    status: 500, code: 'operation_failed', errorMessage: 'x', params: {}, userId: null }, null))
  assert.deepEqual((await records.lookup(unlinked)).runs, [])
  assert.equal((await records.lookup('run-does-not-exist')).kind, 'unknown')
  assert.equal((await records.lookup("x'; drop table runs; --")).kind, 'unknown')
})

test('run problems list each employee run once, in four exclusive classes, with entry and where it stopped', async () => {
  // 其他用例也会写入运行：汇总按差值断言，条目按运行编号查找。
  const before = (await records.listRunProblems({ range: '7d' })).summary
  const before90 = (await records.listRunProblems({ range: '90d' })).summary
  const timeout = await seedRun({ status: 'failed', errorCode: 'RUN_TIMEOUT', durationSeconds: 400, events: [
    { type: 'tool.started', metadata: { tool_name: 'web_search', status: 'running' } },
    { type: 'tool.completed', metadata: { tool_name: 'web_search', status: 'succeeded', error_code: null } },
    { type: 'tool.started', metadata: { tool_name: 'bash', status: 'running' } },
    { type: 'run.failed', metadata: { error_code: 'RUN_TIMEOUT', elapsed_ms: 301_500, timeout_phase: 'execution' } },
  ] })
  const failed = await seedRun({ status: 'failed', errorCode: 'RUNTIME_EXECUTION_FAILED', durationSeconds: 2 })
  const cancelled = await seedRun({ status: 'cancelled', durationSeconds: 130, events: [
    { type: 'run.cancel_requested', metadata: { requested_by: 'U00001', cause: 'user' } },
    { type: 'run.cancelled', metadata: { cause: 'user' } },
  ] })
  const empty = await seedRun({ status: 'succeeded', answer: '   ', events: [
    { type: 'tool.completed', metadata: { tool_name: 'bash', status: 'failed', error_code: 'TOOL_PERMISSION_DENIED' } },
  ] })
  await seedRun({ status: 'succeeded', answer: '正常回答' })
  const scheduled = await seedRun({ status: 'failed', errorCode: 'MODEL_INVOCATION_FAILED', automation: true })
  const project = await seedRun({ status: 'failed', errorCode: 'RUNTIME_EXECUTION_FAILED', workspace: teamWorkspace })
  // 发布试运行与管理端助手不是员工运行。
  const trial = await seedRun({ status: 'failed', errorCode: 'RUN_TIMEOUT', trial: true })
  const assistant = await seedRun({ status: 'failed', errorCode: 'RUN_TIMEOUT', adminSession: true })
  const old = await seedRun({ status: 'failed', errorCode: 'RUN_TIMEOUT', daysAgo: 40 })

  const page = await records.listRunProblems({ range: '7d' })
  assert.deepEqual(
    Object.fromEntries(Object.entries(page.summary).map(([key, value]) => [key, value - before[key as keyof typeof before]])),
    { totalRuns: 7, failed: 3, timedOut: 1, cancelled: 1, emptyAnswer: 1 },
  )
  const find = (runId: string) => page.items.find(item => item.runId === runId)
  assert.equal(find(trial.runId), undefined)
  assert.equal(find(assistant.runId), undefined)
  assert.equal(find(old.runId), undefined)
  assert.deepEqual(
    [find(timeout.runId)!.reason, find(timeout.runId)!.code, find(timeout.runId)!.label, find(timeout.runId)!.elapsedMs,
      find(timeout.runId)!.timeoutPhase, find(timeout.runId)!.lastTool, find(timeout.runId)!.entry],
    ['timeout', 'RUN_TIMEOUT', '运行超时', 301_500, 'execution', { name: 'bash', status: 'running' }, 'personal'],
  )
  // 没有失败事件时按运行的开始与最后更新时间算耗时。
  assert.deepEqual([find(failed.runId)!.reason, find(failed.runId)!.elapsedMs, find(failed.runId)!.lastTool], ['failed', 2_000, null])
  assert.deepEqual([find(cancelled.runId)!.reason, find(cancelled.runId)!.code, find(cancelled.runId)!.cancelCause], ['cancelled', 'CANCELLED', 'user'])
  assert.deepEqual([find(empty.runId)!.reason, find(empty.runId)!.code, find(empty.runId)!.lastTool], ['empty', 'EMPTY_ANSWER', { name: 'bash', status: 'denied' }])
  assert.deepEqual([find(scheduled.runId)!.entry, find(project.runId)!.entry], ['automation', 'project'])
  assert.equal(find(scheduled.runId)!.agentName, 'dsh-work 助手')
  assert.equal(find(project.runId)!.userName, '林岚')
  assert.equal((await records.listRunProblems({ range: '90d' })).summary.timedOut - before90.timedOut, 2)

  // 按原因与错误码（同类）筛选。
  const timeouts = await records.listRunProblems({ range: '7d', reason: 'timeout' })
  assert.ok(timeouts.items.every(item => item.reason === 'timeout'))
  assert.ok(timeouts.items.some(item => item.runId === timeout.runId))
  const sameCode = await records.listRunProblems({ range: '7d', code: 'RUNTIME_EXECUTION_FAILED' })
  assert.ok(sameCode.items.every(item => item.code === 'RUNTIME_EXECUTION_FAILED'))
  assert.ok([failed.runId, project.runId].every(id => sameCode.items.some(item => item.runId === id)))

  // 搜索：运行编号、trace-<runId>、样本上带此运行编号的接口链路编号；其他内容不匹配。
  for (const q of [timeout.runId, `trace-${timeout.runId}`]) {
    assert.deepEqual((await records.listRunProblems({ range: '7d', q })).items.map(item => item.runId), [timeout.runId])
  }
  const traceId = 'trace-http-7c1e9d20-0f3b-4a8e-9b61-aaaaaaaaaaaa'
  await records.record(serverFailureRecord({ traceId, method: 'GET', routePath: '/api/workbench/v1/runs/:runId/events',
    status: 503, code: 'EXECUTION_CONTAINER_UNAVAILABLE', errorMessage: '执行容器不可用', params: { runId: failed.runId }, userId: 'U00001' }, null))
  assert.deepEqual((await records.listRunProblems({ range: '7d', q: traceId })).items.map(item => item.runId), [failed.runId])
  const nothing = await records.listRunProblems({ range: '7d', q: '测试员工' })
  assert.deepEqual([nothing.items.length, nothing.summary.totalRuns >= 7], [0, true])

  // 详情：可能原因与处理、同类条数、该运行的错误记录条数；不是问题的运行没有详情。
  const detail = await records.getRunProblem(failed.runId, '7d')
  assert.equal(detail!.explanation!.name, '运行时执行失败')
  assert.equal(detail!.explanation!.health, true)
  assert.equal(detail!.sameCodeCount, sameCode.items.length)
  assert.equal(detail!.errorCount, 1)
  // 上下文回执：从当前 Attempt 的 Manifest 投影；Skill 是否激活看本 Attempt 的激活记录。
  await database`update run_attempts set manifest = ${database.json({
    agent_version_id: 'agent-version-dsh-work-assistant-1',
    agent_configuration: { system_prompt: '提示', skill_instructions: [
      { id: 'skill-x', name: '报价', version: '1.0.0' }, { id: 'skill-y', name: '翻译', version: '2.0.0' }] },
    input: { message: '员工问题正文' },
  })} where tenant_id = ${tenantId} and id = ${failed.attemptId}`
  await database`insert into skill_runtime_activations (id, tenant_id, run_id, attempt_id, skill_id, skill_version, content_sha256)
    values (${`act-${randomUUID()}`}, ${tenantId}, ${failed.runId}, ${failed.attemptId}, 'skill-x', '1.0.0', ${'a'.repeat(64)})`
  const receipt = (await records.getRunProblem(failed.runId, '7d'))!.contextReceipt!
  assert.equal(receipt.attemptId, failed.attemptId)
  assert.deepEqual(receipt.items.map(item => [item.kind, item.label, item.loaded]),
    [['system_prompt', null, null], ['message', null, null], ['skill', '报价', true], ['skill', '翻译', false]])
  assert.ok(!JSON.stringify(receipt).includes('员工问题正文'))
  assert.equal((await records.getRunProblem(cancelled.runId, '7d'))!.explanation!.name, '已取消')
  assert.equal(await records.getRunProblem('run-does-not-exist', '7d'), null)
})

test('run problems page by cursor without repeats when many runs start in the same microsecond', async () => {
  const createdAt = new Date(Date.now() - 3_600_000).toISOString()
  const seeded = new Set<string>()
  for (let index = 0; index < 120; index += 1) {
    seeded.add((await seedRun({ status: 'failed', errorCode: 'PAGE_TEST_CODE', createdAt })).runId)
  }
  const seen: string[] = []
  let cursor: string | undefined
  for (let pageNo = 0; pageNo < 5; pageNo += 1) {
    const page = await records.listRunProblems({ range: '7d', code: 'PAGE_TEST_CODE', ...(cursor ? { cursor } : {}) })
    seen.push(...page.items.map(item => item.runId))
    if (!page.nextCursor) break
    cursor = page.nextCursor
  }
  assert.equal(seen.length, 120)
  assert.deepEqual(new Set(seen), seeded)
})

test('run failures are written as runtime samples: one per failure, only in run problem details, never in the errors tab (EL8)', async () => {
  // 迁移 0151：来源与类型约束改为具名约束，原匿名约束不再存在。
  const constraints = await database<{ table: string; name: string }[]>`
    select c.conrelid::regclass::text as table, c.conname as name from pg_constraint c
     where c.conrelid in ('error_groups'::regclass, 'error_occurrences'::regclass) and c.contype = 'c'
       and (pg_get_constraintdef(c.oid) like '%source%' or pg_get_constraintdef(c.oid) like '%kind%')
     order by 1, 2`
  assert.deepEqual(constraints.map(row => row.name), [
    'error_groups_kind_allowed', 'error_groups_source_allowed', 'error_occurrences_kind_allowed', 'error_occurrences_source_allowed',
  ])

  const denied = await seedRun({ status: 'failed', errorCode: 'RUNTIME_EXECUTION_FAILED', events: [{ type: 'run.failed', metadata: { error_code: 'RUNTIME_EXECUTION_FAILED', elapsed_ms: 900 } }] })
  const deniedAgain = await seedRun({ status: 'failed', errorCode: 'RUNTIME_WORKER_CRASH' })
  const plain = await seedRun({ status: 'failed', errorCode: 'RUNTIME_EXECUTION_FAILED' })
  const failure = (runId: string, errorCode: string, rules: Array<{ rule: string; value: string | null }>) => runtimeFailureRecord({
    runId, userId: 'U00001', errorCode, rpcCode: -32603, category: 'internal', exitCode: null, exitSignal: null, rules,
  }, '2026.12.03-01')!
  // 同一运行 1 分钟内两次失败各一条（不去重），详情取最近一次。
  await records.record(failure(denied.runId, 'RUNTIME_EXECUTION_FAILED', [{ rule: 'connection_refused', value: '5432' }]))
  await new Promise(resolve => setTimeout(resolve, 5))
  await records.record(failure(denied.runId, 'RUNTIME_EXECUTION_FAILED', [{ rule: 'fs_permission_denied', value: '报价单.xlsx' }]))
  await records.record(failure(deniedAgain.runId, 'RUNTIME_WORKER_CRASH', [{ rule: 'fs_permission_denied', value: 'a.txt' }]))
  await records.record(failure(plain.runId, 'RUNTIME_EXECUTION_FAILED', []))
  const [{ count }] = await database<{ count: number }[]>`
    select count(*)::integer as count from error_occurrences where tenant_id = ${tenantId} and run_id = ${denied.runId} and source = 'runtime'`
  assert.equal(count, 2)
  // 只写错误记录：运行状态不变。
  const [run] = await database<{ status: string }[]>`select status from runs where tenant_id = ${tenantId} and id = ${denied.runId}`
  assert.equal(run!.status, 'failed')

  // “错误”标签与编号查询不含运行失败记录。
  const errorsTab = await records.listOccurrences({ range: '7d', includeOffline: true, includeNotice: true })
  assert.equal(errorsTab.items.some(item => [denied.runId, deniedAgain.runId, plain.runId].includes(item.runId ?? '')), false)
  const looked = await records.lookup(denied.runId)
  assert.equal(looked.serverFailures.length + looked.clientReports.length, 0)

  // 运行问题：列表带第一条规则，按规则筛选（跨错误码），详情给出 DSH 失败信息与规则说明。
  const row = (await records.listRunProblems({ range: '7d', q: denied.runId })).items[0]!
  assert.deepEqual(row.rule, { name: 'fs_permission_denied', label: '文件无权限' })
  assert.equal((await records.listRunProblems({ range: '7d', q: plain.runId })).items[0]!.rule, null)
  const sameRule = await records.listRunProblems({ range: '7d', rule: 'fs_permission_denied' })
  assert.deepEqual(sameRule.items.map(item => item.runId).sort(), [denied.runId, deniedAgain.runId].sort())
  const detail = (await records.getRunProblem(denied.runId, '7d'))!
  assert.deepEqual(detail.diagnostic, {
    rpcCode: -32603, category: 'internal', exitCode: null, exitSignal: null,
    rules: [{ rule: 'fs_permission_denied', label: '文件无权限', value: '报价单.xlsx' }],
  })
  assert.equal(detail.ruleExplanation?.name, '文件无权限')
  assert.equal(detail.sameCodeCount, 2)
  assert.equal(detail.errorCount, 0)
  const plainDetail = (await records.getRunProblem(plain.runId, '7d'))!
  assert.deepEqual(plainDetail.diagnostic?.rules, [])
  assert.equal(plainDetail.ruleExplanation, null)
  // 没有运行失败记录的运行（如服务重启）不显示 DSH 失败信息。
  const restarted = await seedRun({ status: 'failed', errorCode: 'SERVICE_RESTARTED' })
  assert.equal((await records.getRunProblem(restarted.runId, '7d'))!.diagnostic, null)
})

test('server failures are never folded by the browser new-group cap, and each browser source has its own cap', async () => {
  await database`
    insert into error_groups (id, tenant_id, fingerprint, source, kind, message)
    select 'err-wb-' || n, ${tenantId}, 'wb-' || n, 'workbench', 'script', 'bulk'
      from generate_series(1, ${NEW_GROUPS_PER_HOUR}) as n
  `
  await records.record(serverFailureRecord({ traceId: 'trace-http-11111111-2222-3333-4444-666666666666', method: 'POST',
    routePath: '/api/workbench/v1/sessions', status: 500, code: 'operation_failed', errorMessage: 'x', params: {}, userId: null }, null))
  await records.record({ ...clientRecord({ fingerprint: 'admin-new', message: 'admin' }), source: 'admin' })
  const rows = await database<{ source: string; kind: string }[]>`
    select source, kind from error_groups where tenant_id = ${tenantId} and source in ('server', 'admin') order by source`
  assert.deepEqual([...rows], [{ source: 'admin', kind: 'render' }, { source: 'server', kind: 'http' }])
})

test('concurrent new browser problems do not exceed the per-hour cap', async () => {
  await database`
    insert into error_groups (id, tenant_id, fingerprint, source, kind, message)
    select 'err-near-' || n, ${tenantId}, 'near-' || n, 'workbench', 'script', 'bulk'
      from generate_series(1, ${NEW_GROUPS_PER_HOUR - 2}) as n
  `
  await Promise.all(Array.from({ length: 6 }, (_, index) => records.record(clientRecord({ fingerprint: `race-${index}`, message: `race ${index}` }))))
  const [{ created }] = await database<{ created: number }[]>`
    select count(*)::integer as created from error_groups where tenant_id = ${tenantId} and source = 'workbench' and kind <> 'overflow'`
  assert.equal(created, NEW_GROUPS_PER_HOUR)
})

test('too many new problems per hour fold into one overflow group', async () => {
  await database`
    insert into error_groups (id, tenant_id, fingerprint, source, kind, message)
    select 'err-bulk-' || n, ${tenantId}, 'bulk-' || n, 'workbench', 'script', 'bulk'
      from generate_series(1, ${NEW_GROUPS_PER_HOUR}) as n
  `
  await records.record(clientRecord({ fingerprint: 'new-a', message: 'a' }))
  await records.record(clientRecord({ fingerprint: 'new-b', message: 'b', userId: 'U00002' }))
  const overflow = await database<{ kind: string; occurrenceCount: number }[]>`
    select kind, occurrence_count as "occurrenceCount" from error_groups
     where tenant_id = ${tenantId} and fingerprint in ('new-a', 'new-b', ${fingerprintOf(['overflow', 'workbench'])})`
  assert.deepEqual([...overflow], [{ kind: 'overflow', occurrenceCount: 2 }])
  // 已有问题不受上限影响。
  await records.record(clientRecord({ fingerprint: 'bulk-1' }))
  const [bulk] = await database<{ occurrenceCount: number }[]>`
    select occurrence_count as "occurrenceCount" from error_groups where tenant_id = ${tenantId} and fingerprint = 'bulk-1'`
  assert.equal(bulk!.occurrenceCount, 1)
})

test('retention removes samples older than 90 days and then their empty groups', async () => {
  await records.record(clientRecord())
  await records.record(clientRecord({ fingerprint: 'old-problem', message: 'old' }))
  await database`
    update error_occurrences set occurred_at = now() - interval '91 days'
     where tenant_id = ${tenantId} and group_id = (select id from error_groups where tenant_id = ${tenantId} and fingerprint = 'old-problem')`
  await database`update error_groups set last_seen_at = now() - interval '91 days' where tenant_id = ${tenantId} and fingerprint = 'old-problem'`
  const result = await records.purgeExpired()
  assert.equal(result.removed, 1)
  const remaining = await database<{ fingerprint: string }[]>`select fingerprint from error_groups where tenant_id = ${tenantId}`
  assert.equal(remaining.length, 1)
  assert.notEqual(remaining[0]!.fingerprint, 'old-problem')
})
