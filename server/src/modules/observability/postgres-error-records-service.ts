import { tenantId } from '../../domain/tenant.ts'
import { randomUUID } from 'node:crypto'

import type { PendingQuery, Row } from 'postgres'

import type { DatabaseClient, DatabaseTransaction } from '../../infrastructure/postgres/database.ts'
import { defaultPlatformSettings, type PlatformSettingsReader } from '../../domain/platform-settings.ts'
import {
  DEDUPE_WINDOW_SECONDS,
  ERROR_RANGE_DAYS,
  NEW_GROUPS_PER_HOUR,
  OCCURRENCE_PAGE_SIZE,
  RUN_PROBLEM_PAGE_SIZE,
  type ApiFailureType,
  type ErrorKind,
  type ErrorLookupResult,
  type ErrorOccurrence,
  type ErrorOccurrenceDetail,
  type ErrorOccurrenceFilter,
  type ErrorOccurrencePage,
  type ErrorOccurrencePart,
  type ErrorRange,
  type ErrorRecordsQueryPort,
  type ErrorSample,
  type ErrorSource,
  type LookupRun,
  type OccurrenceSourceFilter,
  type RunDiagnostic,
  type RunProblem,
  type RunProblemDetail,
  type RunProblemFilter,
  type RunProblemPage,
  type RunProblemReason,
} from '../../domain/error-records.ts'
import { errorLabel, explainError } from '../../domain/error-explanations.ts'
import { buildContextReceipt, type ContextReceipt } from '../../domain/context-receipt.ts'
import type { UsageEntry } from '../../domain/usage-analytics.ts'
import { employeeRunCondition, employeeRunEntry, employeeRunJoins } from './employee-run-scope.ts'
import type { ErrorRecordInput, StoredRunDiagnostic } from './client-error-report.ts'
import { fingerprintOf } from './client-error-report.ts'
import { endpointName, endpointsNamed } from './endpoint-names.ts'
import { occurrenceExplanation } from './occurrence-explanation.ts'

const PURGE_BATCH = 5_000

/** 浏览器堆栈按版本还原（OB7）；未配置时详情显示原始帧位置。 */
export type StackResolver = (stack: string, release: string | null) => Promise<{ stack: string; resolved: boolean }>

interface SampleRow {
  occurredAt: Date; userId: string | null; userName: string | null; route: string | null; client: string | null
  release: string | null; traceId: string | null; runId: string | null; repeatCount: number; stack?: string | null
  groupId?: string; message?: string; source?: ErrorSource
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString()
}

function toSample(row: SampleRow): ErrorSample {
  return {
    occurredAt: iso(row.occurredAt), userId: row.userId, userName: row.userName, route: row.route, client: row.client,
    release: row.release, traceId: row.traceId, runId: row.runId, repeatCount: row.repeatCount,
  }
}

interface RunProblemRow {
  runId: string; sessionId: string; occurredAt: Date; updatedAt: Date; micros: string
  userId: string; userName: string | null; agentName: string | null; entry: UsageEntry
  reason: RunProblemReason; code: string; elapsedMs: string | number | null
  timeoutPhase: 'setup' | 'execution' | null; cancelCause: 'user' | 'system_revoke' | null
  toolName: string | null; toolStatus: 'running' | 'succeeded' | 'failed' | 'denied' | null
  rule: string | null
}

/** 运行失败记录上第一条命中的诊断规则（EL8）：只认有说明的规则名。 */
function ruleOf(name: string | null): RunProblem['rule'] {
  const explanation = name ? explainError(`rule:${name}`) : null
  return explanation ? { name: name!, label: explanation.name } : null
}

function toRunProblem(row: RunProblemRow): RunProblem {
  return {
    runId: row.runId, sessionId: row.sessionId, occurredAt: iso(row.occurredAt),
    userId: row.userId, userName: row.userName, agentName: row.agentName, entry: row.entry,
    reason: row.reason, code: row.code, label: errorLabel(row.code),
    elapsedMs: row.elapsedMs === null ? null : Math.max(0, Number(row.elapsedMs)),
    timeoutPhase: row.reason === 'timeout' ? row.timeoutPhase : null,
    cancelCause: row.reason === 'cancelled' ? row.cancelCause : null,
    lastTool: row.toolName && row.toolStatus ? { name: row.toolName.slice(0, 80), status: row.toolStatus } : null,
    rule: row.reason === 'failed' || row.reason === 'timeout' ? ruleOf(row.rule) : null,
    cursor: `${row.micros}:${row.runId}`,
  }
}

/** 存储的 DSH 失败信息转为接口形状：规则补上中文说明，未登记的规则不显示（EL8）。 */
function toRunDiagnostic(stored: StoredRunDiagnostic | null): RunDiagnostic | null {
  if (!stored || typeof stored !== 'object') return null
  const rules = Array.isArray(stored.rules) ? stored.rules : []
  return {
    rpcCode: typeof stored.rpcCode === 'number' ? stored.rpcCode : null,
    category: typeof stored.category === 'string' ? stored.category : null,
    exitCode: typeof stored.exitCode === 'number' ? stored.exitCode : null,
    exitSignal: typeof stored.exitSignal === 'string' ? stored.exitSignal : null,
    rules: rules.flatMap(item => {
      const label = explainError(`rule:${item.rule}`)?.name
      return label ? [{ rule: item.rule, label, value: typeof item.value === 'string' ? item.value : null }] : []
    }),
  }
}

/** 运行没有非空的助手回答（“成功但没有回答”）。 */
function noAnswer(sql: DatabaseClient) {
  return sql`not exists (
    select 1 from messages m where m.tenant_id = r.tenant_id and m.run_id = r.id
       and m.role = 'assistant' and btrim(m.content) <> '')`
}

interface MergedRow {
  id: string; occurredAt: Date; micros: string; anchorSource: ErrorSource; anchorKind: ErrorKind
  browserSource: ErrorSource | null; traceId: string | null; runId: string | null
  userId: string | null; userName: string | null; client: string | null; route: string | null; release: string | null
  failure: ApiFailureType | null; background: boolean; elapsedMs: number | null; repeatCount: number
  groupId: string; notice: boolean; noticeOnly: boolean; message: string; endpoint: string | null
}

function toOccurrence(row: MergedRow): ErrorOccurrence {
  const sources = new Set<OccurrenceSourceFilter>()
  for (const source of [row.browserSource, row.anchorSource]) {
    if (source === 'workbench' || source === 'admin') sources.add(source)
    else if (source === 'server' || source === 'process') sources.add('server')
  }
  return {
    id: row.id, occurredAt: iso(row.occurredAt), sources: [...sources], notice: row.notice, noticeOnly: row.noticeOnly,
    kind: row.anchorKind, message: row.message, endpoint: row.endpoint, endpointName: endpointName(row.endpoint),
    failure: row.failure, background: row.background, elapsedMs: row.elapsedMs,
    userId: row.userId, userName: row.userName, client: row.client, route: row.route, release: row.release,
    traceId: row.traceId, runId: row.runId, repeatCount: row.repeatCount, groupId: row.groupId,
    cursor: `${row.micros}:${row.id}`,
  }
}

/**
 * 错误记录（错误记录方案 6.1、6.5）：写入归并后的问题与样本、管理端查询、按天清理。
 * 写入只由上报接口与服务端失败钩子调用，调用方负责先脱敏（client-error-report.ts）。
 */
export class PostgresErrorRecordsService implements ErrorRecordsQueryPort {
  private readonly database: DatabaseClient
  private readonly resolveStack?: StackResolver
  private readonly settings: PlatformSettingsReader

  constructor(database: DatabaseClient, options: { resolveStack?: StackResolver; settings?: PlatformSettingsReader } = {}) {
    this.database = database
    this.resolveStack = options.resolveStack
    this.settings = options.settings ?? defaultPlatformSettings
  }

  async record(input: ErrorRecordInput, transaction?: DatabaseTransaction): Promise<void> {
    const write = async (sql: DatabaseTransaction) => {
      // 样本时间（EL1）：浏览器记录的发生时间裁剪到收到前 10 分钟以内，超出用收到时刻；服务端记录取入库时刻。
      const occurredAt = input.occurredAt
        ? sql`(case when ${input.occurredAt}::timestamptz between now() - interval '10 minutes' and now()
                    then ${input.occurredAt}::timestamptz else now() end)`
        : sql`now()`
      const existing = await sql<{ id: string }[]>`
        select id from error_groups where tenant_id = ${tenantId} and fingerprint = ${input.fingerprint} for update
      `
      let groupId = existing[0]?.id
      let fingerprint = input.fingerprint
      let kind: string = input.kind
      let message = input.message
      // 新增问题组上限只约束浏览器上报（可未登录、可被刷），按来源分别计数；服务端 5xx 与进程异常不受限，
      // 不会因浏览器端被刷而并入汇总组。计数与写入在同一事务内按“租户 + 来源”加锁，并发写入不会越过上限。
      if (!groupId && (input.source === 'workbench' || input.source === 'admin')) {
        await sql`select pg_advisory_xact_lock(hashtext(${`error-groups:${tenantId}:${input.source}`}))`
        const [{ recent }] = await sql<{ recent: number }[]>`
          select count(*)::integer as recent from error_groups
           where tenant_id = ${tenantId} and source = ${input.source}
             and first_seen_at > now() - interval '1 hour' and kind <> 'overflow'
        `
        if (recent >= NEW_GROUPS_PER_HOUR) {
          // 新增问题过多（PR #169 评审第 2 条）：新指纹并入该来源的汇总组，避免灌入大量假问题组。
          fingerprint = fingerprintOf(['overflow', input.source])
          kind = 'overflow'
          message = '新增问题过多，这段时间的新问题未单独归并'
        }
      }
      const [group] = await sql<{ id: string }[]>`
        insert into error_groups (id, tenant_id, fingerprint, source, kind, message, occurrence_count, last_release, endpoint)
        values (${groupId ?? `err-${randomUUID()}`}, ${tenantId}, ${fingerprint}, ${input.source}, ${kind}, ${message},
                ${input.count}, ${input.release}, ${kind === 'overflow' ? null : input.endpoint})
        on conflict (tenant_id, fingerprint) do update
          set last_seen_at = now(),
              occurrence_count = error_groups.occurrence_count + ${input.count},
              last_release = coalesce(excluded.last_release, error_groups.last_release),
              endpoint = coalesce(excluded.endpoint, error_groups.endpoint)
        returning id
      `
      groupId = group!.id
      // 同一员工同一问题 1 分钟内的重复只累加次数，不新增样本。窗口以本条的样本时间为中心（浏览器批量上报时
      // 发生时间可能早于收到时刻）；被折叠的重复只计次数，链路编号、耗时等只保留首条。
      // 运行失败（`runtime`，EL8）不去重：每次失败的运行一条样本，保证每个运行编号都能读到自己的失败信息。
      const updated = input.source === 'runtime' ? { count: 0 } : await sql`
        update error_occurrences set repeat_count = repeat_count + ${input.count}
         where id = (
           select id from error_occurrences
            where tenant_id = ${tenantId} and group_id = ${groupId}
              and user_id is not distinct from ${input.userId}
              and occurred_at > ${occurredAt} - make_interval(secs => ${DEDUPE_WINDOW_SECONDS})
              and occurred_at <= ${occurredAt} + make_interval(secs => ${DEDUPE_WINDOW_SECONDS})
            order by occurred_at desc limit 1
         )
      `
      if (updated.count > 0) return
      await sql`
        insert into error_occurrences (id, tenant_id, group_id, occurred_at, user_id, release, route, trace_id, run_id, client, stack,
                                       repeat_count, source, kind, failure, background, elapsed_ms, diagnostic)
        values (${`erro-${randomUUID()}`}, ${tenantId}, ${groupId}, ${occurredAt}, ${input.userId}, ${input.release}, ${input.route},
                ${input.traceId}, ${input.runId}, ${input.client}, ${input.stack}, ${input.count},
                ${input.source}, ${kind}, ${input.failure}, ${input.background}, ${input.elapsedMs},
                ${input.diagnostic ? sql.json(input.diagnostic as unknown as Parameters<typeof sql.json>[0]) : null})
      `
    }
    if (transaction) await write(transaction)
    else await this.database.begin(write)
  }

  /**
   * 逐条列表（错误记录定位优化 EL2）：链路编号相同的浏览器与服务端样本合并为一条。主行为服务端样本，或没有服务端对端的
   * 浏览器样本（每个链路编号一条，有接口失败时取接口失败，否则取失败提示），或没有链路编号的样本；合并行的时间、游标
   * 都取主行，因此排序与分页一致。筛选与被隐藏条数按合并后的行计算。
   */
  async listOccurrences(filter: ErrorOccurrenceFilter): Promise<ErrorOccurrencePage> {
    const sql = this.database
    const where = this.occurrenceConditions(filter)
    const visible = sql`
      ${filter.includeOffline ? sql`` : sql`and not m.offline`}
      ${filter.includeNotice ? sql`` : sql`and not m."noticeOnly"`}`
    let cursor = sql``
    if (filter.cursor) {
      const separator = filter.cursor.indexOf(':')
      cursor = sql`and (a.occurred_at, a.id) < ('epoch'::timestamptz + ${filter.cursor.slice(0, separator)}::bigint * interval '1 microsecond',
                                                ${filter.cursor.slice(separator + 1)})`
    }
    const [page, hidden] = await Promise.all([
      sql<MergedRow[]>`
        select m.* from (${this.mergedRows(filter.range, cursor)}) m
         where true ${where} ${visible}
         order by m."occurredAt" desc, m.id desc limit ${OCCURRENCE_PAGE_SIZE + 1}
      `,
      // 被隐藏条数只可能来自设备离线或失败提示的样本，先按类型缩小范围再合并。
      sql<{ offline: number; notice: number }[]>`
        select count(*) filter (where m.offline)::integer as offline,
               count(*) filter (where m."noticeOnly")::integer as notice
          from (${this.mergedRows(filter.range, sql`and (a.kind = 'notice' or a.failure = 'offline')`)}) m
         where true ${where}
      `,
    ])
    const items = page.slice(0, OCCURRENCE_PAGE_SIZE).map(toOccurrence)
    return {
      items,
      nextCursor: page.length > OCCURRENCE_PAGE_SIZE ? items.at(-1)!.cursor : null,
      hidden: { offline: filter.includeOffline ? 0 : hidden[0]?.offline ?? 0, notice: filter.includeNotice ? 0 : hidden[0]?.notice ?? 0 },
    }
  }

  async getOccurrence(id: string, range: ErrorRange): Promise<ErrorOccurrenceDetail | null> {
    const sql = this.database
    const [row] = await sql<MergedRow[]>`select m.* from (${this.mergedRows(range, sql`and a.id = ${id}`)}) m`
    if (!row) return null
    const occurrence = toOccurrence(row)
    const parts = await sql<(Omit<ErrorOccurrencePart, 'occurredAt'> & { occurredAt: Date; stack: string | null; release: string | null })[]>`
      select o.id, case when o.source in ('server', 'process') then 'server' else 'browser' end as side, o.source, o.kind,
             o.occurred_at as "occurredAt", g.message, g.endpoint, o.failure, o.elapsed_ms as "elapsedMs", o.background,
             o.route, o.stack, o.release
        from error_occurrences o join error_groups g on g.tenant_id = o.tenant_id and g.id = o.group_id
       where o.tenant_id = ${tenantId}
         and ${row.traceId ? sql`o.trace_id = ${row.traceId} and o.source in ('workbench', 'admin', 'server', 'process')` : sql`o.id = ${id}`}
       order by (o.source in ('server', 'process')) desc, (o.kind = 'api') desc, o.occurred_at, o.id
       limit 10
    `
    const [{ count }] = await sql<{ count: number }[]>`
      select count(*)::integer as count from error_occurrences
       where tenant_id = ${tenantId} and group_id = ${row.groupId}
         and occurred_at > now() - make_interval(days => ${ERROR_RANGE_DAYS[range]})
    `
    // 服务端未预期异常的堆栈优先；否则取浏览器堆栈并按版本还原（OB7）。
    const withStack = parts.find(part => part.side === 'server' && part.stack) ?? parts.find(part => part.stack)
    let stack = withStack?.stack ?? null
    let stackResolved = false
    if (stack && withStack?.side === 'browser' && this.resolveStack) {
      try {
        const result = await this.resolveStack(stack, withStack.release)
        stack = result.stack
        stackResolved = result.resolved
      } catch {
        // 还原失败时显示原始帧位置。
      }
    }
    const publicParts = parts.map(({ stack: _stack, release: _release, ...part }) => ({ ...part, occurredAt: iso(part.occurredAt) }))
    const explained = occurrenceExplanation(occurrence, publicParts)
    return {
      ...occurrence,
      parts: publicParts,
      stack, stackResolved, sameGroupCount: count,
      code: explained.code, explanation: explainError(explained.key),
    }
  }

  /**
   * 时间范围内的合并行（每个主行一行）。主行与对端都按链路编号索引逐行查找，排序与游标取主行的
   * `(occurred_at, id)`，可沿 `error_occurrences_by_time_id` 索引取到第一页即停。`narrow` 为加在主行上的额外条件。
   */
  private mergedRows(range: ErrorRange, narrow = this.database``) {
    const sql = this.database
    const since = sql`now() - make_interval(days => ${ERROR_RANGE_DAYS[range]})`
    return sql`
      select a.id, (extract(epoch from a.occurred_at) * 1000000)::bigint as micros, a.occurred_at as "occurredAt",
             a.source as "anchorSource", a.kind as "anchorKind",
             case when a.source in ('workbench', 'admin') then a.source else b.source end as "browserSource",
             a.trace_id as "traceId", coalesce(a.run_id, b.run_id) as "runId",
             coalesce(b.user_id, a.user_id) as "userId", u.display_name as "userName",
             coalesce(b.client, a.client) as client, coalesce(b.route, a.route) as route,
             coalesce(b.release, a.release) as release,
             coalesce(b.failure, a.failure) as failure, coalesce(b.background, a.background) as background,
             coalesce(b.elapsed_ms, a.elapsed_ms) as "elapsedMs", a.repeat_count as "repeatCount",
             coalesce(b.group_id, a.group_id) as "groupId", a.group_id as "anchorGroupId",
             (a.kind = 'notice' or (a.trace_id is not null and exists (
               select 1 from error_occurrences n
                where n.tenant_id = a.tenant_id and n.trace_id = a.trace_id and n.kind = 'notice'
                  and n.source in ('workbench', 'admin') and n.occurred_at > ${since}))) as notice,
             (a.kind = 'notice') as "noticeOnly",
             -- 只有浏览器一端、且失败类型为设备离线；服务端收到过的请求不算离线。
             (a.failure is not distinct from 'offline') as offline,
             ga.message, coalesce(ga.endpoint, gb.endpoint) as endpoint
        from error_occurrences a
        left join lateral (
          select b.* from error_occurrences b
           where a.source in ('server', 'process') and a.trace_id is not null
             and b.tenant_id = a.tenant_id and b.trace_id = a.trace_id and b.source in ('workbench', 'admin')
             and b.occurred_at > ${since}
           order by (b.kind = 'api') desc, b.occurred_at, b.id limit 1
        ) b on true
        join error_groups ga on ga.tenant_id = a.tenant_id and ga.id = a.group_id
        left join error_groups gb on gb.tenant_id = a.tenant_id and gb.id = b.group_id
        left join users u on u.tenant_id = a.tenant_id and u.id = coalesce(b.user_id, a.user_id)
       where a.tenant_id = ${tenantId} and a.occurred_at > ${since}
         and a.source in ('workbench', 'admin', 'server', 'process')
         ${narrow}
         -- 主行：服务端样本；没有链路编号的浏览器样本；或链路编号上没有服务端样本、且是该编号最优先的浏览器样本
         -- （有接口失败时取接口失败，再按时间与编号）。
         and (a.source in ('server', 'process') or a.trace_id is null or (
           not exists (
             select 1 from error_occurrences s
              where s.tenant_id = a.tenant_id and s.trace_id = a.trace_id
                and s.source in ('server', 'process') and s.occurred_at > ${since})
           and not exists (
             select 1 from error_occurrences r
              where r.tenant_id = a.tenant_id and r.trace_id = a.trace_id and r.id <> a.id
                and r.source in ('workbench', 'admin') and r.occurred_at > ${since}
                and ((r.kind = 'api') > (a.kind = 'api')
                     or ((r.kind = 'api') = (a.kind = 'api') and (r.occurred_at, r.id) < (a.occurred_at, a.id))))))`
  }

  private occurrenceConditions(filter: ErrorOccurrenceFilter) {
    const sql = this.database
    const source = filter.source === 'server'
      ? sql`and m."anchorSource" in ('server', 'process')`
      : filter.source
        ? sql`and (m."anchorSource" = ${filter.source} or m."browserSource" = ${filter.source})`
        : sql``
    const group = filter.groupId ? sql`and (m."groupId" = ${filter.groupId} or m."anchorGroupId" = ${filter.groupId})` : sql``
    let search = sql``
    const q = filter.q?.trim()
    if (q) {
      // 链路编号、运行编号与 `trace-<runId>` 精确匹配；员工姓名、接口模板（含不带方法的路径）与接口名按前缀匹配。
      const runId = q.startsWith('trace-') && !q.startsWith('trace-http-') ? q.slice('trace-'.length) : q
      const named = endpointsNamed(q)
      search = sql`and (m."traceId" = ${q} or m."runId" = ${q} or m."runId" = ${runId}
        or starts_with(coalesce(m."userName", ''), ${q})
        or starts_with(coalesce(m.endpoint, ''), ${q})
        or starts_with(coalesce(split_part(m.endpoint, ' ', 2), ''), ${q})
        ${named.length ? sql`or m.endpoint = any(${named})` : sql``})`
    }
    return sql`${source} ${group} ${search}`
  }

  async listRunProblems(filter: RunProblemFilter): Promise<RunProblemPage> {
    const sql = this.database
    const since = sql`now() - make_interval(days => ${ERROR_RANGE_DAYS[filter.range]})`
    const runIds = filter.q ? await this.runIdsFor(filter.q) : null
    let narrow = sql``
    if (filter.cursor) {
      const separator = filter.cursor.indexOf(':')
      narrow = sql`${narrow} and (r.created_at, r.id) < ('epoch'::timestamptz + ${filter.cursor.slice(0, separator)}::bigint * interval '1 microsecond',
                                                         ${filter.cursor.slice(separator + 1)})`
    }
    if (runIds) narrow = sql`${narrow} and r.id = any(${runIds})`
    if (filter.rule) narrow = sql`${narrow} ${this.ruleRuns(filter.rule, since)}`
    const [summaryRows, page] = await Promise.all([
      sql<{ total: number; failed: number; timedOut: number; cancelled: number; emptyAnswer: number }[]>`
        select count(*)::integer as total,
               count(*) filter (where r.status = 'failed' and ra.error_code is distinct from 'RUN_TIMEOUT')::integer as failed,
               count(*) filter (where r.status = 'failed' and ra.error_code = 'RUN_TIMEOUT')::integer as "timedOut",
               count(*) filter (where r.status = 'cancelled')::integer as cancelled,
               count(*) filter (where r.status = 'succeeded' and ${noAnswer(sql)})::integer as "emptyAnswer"
          from runs r
          ${employeeRunJoins(sql)}
         where r.tenant_id = ${tenantId} and r.created_at > ${since}
           and r.superseded_by_run_id is null
           ${employeeRunCondition(sql)}
      `,
      runIds && runIds.length === 0 ? Promise.resolve([] as RunProblemRow[]) : this.runProblemRows(sql`
        select * from (${this.problemRuns(since, narrow)}) p
         where true
           ${filter.reason ? sql`and p.reason = ${filter.reason}` : sql``}
           ${filter.code ? sql`and p.code = ${filter.code}` : sql``}
           ${filter.rule ? sql`and p.rule = ${filter.rule}` : sql``}
         order by p."occurredAt" desc, p."runId" desc
         limit ${RUN_PROBLEM_PAGE_SIZE + 1}`),
    ])
    const summary = summaryRows[0]
    const items = page.slice(0, RUN_PROBLEM_PAGE_SIZE).map(toRunProblem)
    return {
      summary: {
        totalRuns: summary?.total ?? 0, failed: summary?.failed ?? 0, timedOut: summary?.timedOut ?? 0,
        cancelled: summary?.cancelled ?? 0, emptyAnswer: summary?.emptyAnswer ?? 0,
      },
      items,
      nextCursor: page.length > RUN_PROBLEM_PAGE_SIZE ? items.at(-1)!.cursor : null,
    }
  }

  async getRunProblem(runId: string, range: ErrorRange): Promise<RunProblemDetail | null> {
    const sql = this.database
    const [row] = await this.runProblemRows(sql`select * from (${this.problemRuns(null, sql`and r.id = ${runId}`)}) p`)
    if (!row) return null
    const problem = toRunProblem(row)
    const since = sql`now() - make_interval(days => ${ERROR_RANGE_DAYS[range]})`
    // 同类：命中诊断规则时为同一规则，否则为同一错误码（方案 6.4）。
    const sameCondition = problem.rule ? sql`p.rule = ${problem.rule.name}` : sql`p.code = ${problem.code}`
    const sameNarrow = problem.rule ? this.ruleRuns(problem.rule.name, since) : sql``
    const [[same], [errors], [runtime]] = await Promise.all([
      sql<{ count: number }[]>`select count(*)::integer as count from (${this.problemRuns(since, sameNarrow)}) p where ${sameCondition}`,
      // 与“错误”标签同一口径：不含运行失败记录（它只在本详情中显示）。
      sql<{ count: number }[]>`
        select count(*)::integer as count from error_occurrences
         where tenant_id = ${tenantId} and run_id = ${runId} and source <> 'runtime'
           and occurred_at > now() - interval '90 days'`,
      problem.reason === 'failed' || problem.reason === 'timeout'
        ? sql<{ diagnostic: StoredRunDiagnostic | null }[]>`
            select diagnostic from error_occurrences
             where tenant_id = ${tenantId} and run_id = ${runId} and source = 'runtime'
             order by occurred_at desc limit 1`
        : Promise.resolve([] as { diagnostic: StoredRunDiagnostic | null }[]),
    ])
    const diagnostic = toRunDiagnostic(runtime?.diagnostic ?? null)
    return {
      ...problem, explanation: explainError(problem.code), sameCodeCount: same?.count ?? 0, errorCount: errors?.count ?? 0,
      diagnostic, ruleExplanation: problem.rule ? explainError(`rule:${problem.rule.name}`) : null,
      contextReceipt: await this.contextReceipt(runId),
    }
  }

  /** 上下文回执：当前 Attempt 的 Manifest 投影，加上本 Attempt 已激活的 Skill。 */
  private async contextReceipt(runId: string): Promise<ContextReceipt | null> {
    const [attempt] = await this.database<{ id: string; manifest: unknown; manifestSha256: string | null; activated: string[]; egress: Array<{ host: string; ports: number[] }> | null; mcpSkips: Record<string, string> }[]>`
      select a.id, a.manifest, a.manifest_sha256 as "manifestSha256",
             coalesce(array(select s.skill_id || '@' || s.skill_version from skill_runtime_activations s
                             where s.tenant_id = a.tenant_id and s.attempt_id = a.id), '{}') as activated,
             (select e.allowlist from attempt_egress_sessions e where e.tenant_id = a.tenant_id and e.attempt_id = a.id) as egress,
             coalesce((select jsonb_object_agg(k.connector_id, k.reason) from mcp_attempt_skips k
                        where k.tenant_id = a.tenant_id and k.attempt_id = a.id), '{}'::jsonb) as "mcpSkips"
        from runs r
        join run_attempts a on a.tenant_id = r.tenant_id and a.id = r.current_attempt_id
       where r.tenant_id = ${tenantId} and r.id = ${runId}`
    if (!attempt) return null
    return buildContextReceipt({
      attemptId: attempt.id, manifest: attempt.manifest, manifestSha256: attempt.manifestSha256,
      activatedSkills: new Set(attempt.activated),
      ...(attempt.egress ? { egressAllowlist: attempt.egress } : {}),
      skippedMcpConnectors: new Map(Object.entries(attempt.mcpSkips)),
    })
  }

  /** 搜索内容对应的运行：运行编号、`trace-<runId>` 精确匹配；接口链路编号取其样本上的运行编号。 */
  private async runIdsFor(q: string): Promise<string[]> {
    const value = q.trim()
    if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(value)) return []
    if (value.startsWith('trace-http-')) {
      const rows = await this.database<{ runId: string }[]>`
        select distinct run_id as "runId" from error_occurrences
         where tenant_id = ${tenantId} and trace_id = ${value} and run_id is not null limit 20`
      return rows.map(row => row.runId)
    }
    return [value.startsWith('trace-') ? value.slice('trace-'.length) : value]
  }

  /**
   * 有问题的员工运行（EL5）：失败、取消，以及成功但没有非空助手回答的运行；四类互斥。群聊里并入后一次提问的不算取消。
   * `since` 为空时不限时间（详情）；`narrow` 为加在运行上的额外条件。
   */
  private problemRuns(since: PendingQuery<Row[]> | null, narrow: PendingQuery<Row[]>) {
    const sql = this.database
    return sql`
      select r.id as "runId", r.session_id as "sessionId", r.created_at as "occurredAt", r.updated_at as "updatedAt",
             (extract(epoch from r.created_at) * 1000000)::bigint as micros,
             r.requested_by as "userId", u.display_name as "userName", ag.name as "agentName",
             ${employeeRunEntry(sql)} as entry,
             case when r.status = 'cancelled' then 'cancelled'
                  when r.status = 'succeeded' then 'empty'
                  when ra.error_code = 'RUN_TIMEOUT' then 'timeout'
                  else 'failed' end as reason,
             case when r.status = 'cancelled' then 'CANCELLED'
                  when r.status = 'succeeded' then 'EMPTY_ANSWER'
                  else coalesce(ra.error_code, 'UNKNOWN') end as code,
             -- DSH 诊断命中的第一条规则（EL8）：该运行最近一次失败的运行失败记录，按运行编号索引取一条。
             case when r.status = 'failed' then (
               select o.diagnostic->'rules'->0->>'rule' from error_occurrences o
                where o.tenant_id = r.tenant_id and o.run_id = r.id and o.source = 'runtime'
                order by o.occurred_at desc limit 1) end as rule
        from runs r
        ${employeeRunJoins(sql)}
        left join users u on u.tenant_id = r.tenant_id and u.id = r.requested_by
       where r.tenant_id = ${tenantId}
         ${since ? sql`and r.created_at > ${since}` : sql``}
         and r.superseded_by_run_id is null
         ${employeeRunCondition(sql)}
         and (r.status in ('failed', 'cancelled') or (r.status = 'succeeded' and ${noAnswer(sql)}))
         ${narrow}`
  }

  /**
   * 按诊断规则筛选时先缩小到有该规则运行失败记录的运行（沿 `(tenant, source, kind, occurred_at)` 索引）；是否为该运行最近一次
   * 失败的第一条规则仍由 `p.rule` 判定。运行失败记录写在运行开始之后，按同一起点取不会漏。
   */
  private ruleRuns(rule: string, since: PendingQuery<Row[]>) {
    const sql = this.database
    // 先取出运行编号数组（只算一次），再按数组过滤运行；写成 `in (子查询)` 时规划器会把半连接排在所有关联之后。
    return sql`and r.id = any(array(
      select o.run_id from error_occurrences o
       where o.tenant_id = ${tenantId} and o.source = 'runtime' and o.kind = 'run' and o.occurred_at > ${since}
         and o.run_id is not null and o.diagnostic->'rules'->0->>'rule' = ${rule}))`
  }

  /** 给运行问题补上失败事件（耗时、超时阶段）、取消方与最后一次工具调用；只对已取出的行逐个按运行查事件。 */
  private runProblemRows(base: PendingQuery<Row[]>) {
    const sql = this.database
    return sql<RunProblemRow[]>`
      select p.*,
             case when fe.safe_metadata->>'elapsed_ms' ~ '^[0-9]{1,12}$' then (fe.safe_metadata->>'elapsed_ms')::bigint
                  else (extract(epoch from (p."updatedAt" - p."occurredAt")) * 1000)::bigint end as "elapsedMs",
             case when fe.safe_metadata->>'timeout_phase' in ('setup', 'execution') then fe.safe_metadata->>'timeout_phase' end as "timeoutPhase",
             case when ce.safe_metadata->>'cause' in ('user', 'system_revoke') then ce.safe_metadata->>'cause' end as "cancelCause",
             lt.safe_metadata->>'tool_name' as "toolName",
             case when lt.event_type = 'tool.started' then 'running'
                  when lt.safe_metadata->>'error_code' = 'TOOL_PERMISSION_DENIED' then 'denied'
                  when lt.safe_metadata->>'status' = 'failed' then 'failed'
                  when lt.event_type is not null then 'succeeded' end as "toolStatus"
        from (${base}) p
        left join lateral (
          select e.safe_metadata from run_events e
           where e.tenant_id = ${tenantId} and e.run_id = p."runId" and e.event_type = 'run.failed'
           order by e.stream_position desc limit 1
        ) fe on true
        left join lateral (
          select e.safe_metadata from run_events e
           where e.tenant_id = ${tenantId} and e.run_id = p."runId" and e.event_type in ('run.cancelled', 'run.cancel_requested')
             and e.safe_metadata->>'cause' in ('user', 'system_revoke')
           order by e.stream_position desc limit 1
        ) ce on p.reason = 'cancelled'
        left join lateral (
          select e.event_type, e.safe_metadata from run_events e
           where e.tenant_id = ${tenantId} and e.run_id = p."runId" and e.event_type in ('tool.started', 'tool.completed')
           order by e.stream_position desc limit 1
        ) lt on true
       order by p."occurredAt" desc, p."runId" desc`
  }

  async lookup(query: string): Promise<ErrorLookupResult> {
    const sql = this.database
    const value = query.trim().slice(0, 128)
    const empty: ErrorLookupResult = { query: value, kind: 'unknown', serverFailures: [], clientReports: [], runs: [] }
    if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(value)) return empty
    const sampleColumns = sql`
      o.group_id as "groupId", g.message, g.source, o.occurred_at as "occurredAt", o.user_id as "userId",
      u.display_name as "userName", o.route, o.client, o.release, o.trace_id as "traceId", o.run_id as "runId",
      o.repeat_count as "repeatCount"`
    let samples: SampleRow[] = []
    let runIds: string[] = []
    let kind: ErrorLookupResult['kind'] = 'unknown'
    if (value.startsWith('trace-http-')) {
      kind = 'trace'
      samples = await sql<SampleRow[]>`
        select ${sampleColumns}
          from error_occurrences o join error_groups g on g.tenant_id = o.tenant_id and g.id = o.group_id
          left join users u on u.tenant_id = o.tenant_id and u.id = o.user_id
         where o.tenant_id = ${tenantId} and o.trace_id = ${value} and o.source <> 'runtime'
         order by o.occurred_at asc limit 50
      `
      runIds = [...new Set(samples.map(sample => sample.runId).filter((id): id is string => Boolean(id)))]
    } else {
      // 运行编号，或运行侧链路编号 `trace-<runId>`（run_events.trace_id）。
      const runId = value.startsWith('trace-') ? value.slice('trace-'.length) : value
      const [run] = await sql<{ id: string }[]>`select id from runs where tenant_id = ${tenantId} and id = ${runId}`
      if (!run) return empty
      kind = 'run'
      runIds = [run.id]
      samples = await sql<SampleRow[]>`
        select ${sampleColumns}
          from error_occurrences o join error_groups g on g.tenant_id = o.tenant_id and g.id = o.group_id
          left join users u on u.tenant_id = o.tenant_id and u.id = o.user_id
         where o.tenant_id = ${tenantId} and o.run_id = ${run.id} and o.source <> 'runtime'
         order by o.occurred_at asc limit 50
      `
    }
    const runs = runIds.length ? await sql<(Omit<LookupRun, 'createdAt'> & { createdAt: Date })[]>`
      select r.id as "runId", r.status, ra.error_code as "errorCode", ag.name as "agentName",
             coalesce(u.display_name, r.requested_by) as "requestedBy", r.created_at as "createdAt"
        from runs r
        left join run_attempts ra on ra.tenant_id = r.tenant_id and ra.id = r.current_attempt_id
        left join sessions s on s.tenant_id = r.tenant_id and s.id = r.session_id
        left join agent_versions av on av.tenant_id = r.tenant_id
               and av.id = coalesce(ra.manifest_agent_version_id, s.agent_version_id)
        left join agents ag on ag.tenant_id = av.tenant_id and ag.id = av.agent_id
        left join users u on u.tenant_id = r.tenant_id and u.id = r.requested_by
       where r.tenant_id = ${tenantId} and r.id = any(${runIds})
    ` : []
    const withMeta = (row: SampleRow) => ({ ...toSample(row), groupId: row.groupId!, message: row.message! })
    return {
      query: value,
      kind,
      serverFailures: samples.filter(row => row.source === 'server' || row.source === 'process').map(withMeta),
      clientReports: samples.filter(row => row.source === 'workbench' || row.source === 'admin')
        .map(row => ({ ...withMeta(row), source: row.source! })),
      runs: runs.map(row => ({ ...row, createdAt: iso(row.createdAt) })),
    }
  }

  /** 删除保留期（运行参数 `error_records.retention_days`，默认 90 天）之前的样本（每批最多 5,000 行），再删除没有样本的问题组。 */
  async purgeExpired(): Promise<{ removed: number }> {
    const retentionDays = this.settings.get('error_records.retention_days')
    let removed = 0
    for (;;) {
      const result = await this.database`
        delete from error_occurrences where id in (
          select id from error_occurrences
           where tenant_id = ${tenantId} and occurred_at < now() - make_interval(days => ${retentionDays})
           limit ${PURGE_BATCH}
        )
      `
      removed += result.count
      if (result.count < PURGE_BATCH) break
      await new Promise(resolve => setImmediate(resolve))
    }
    await this.database`
      delete from error_groups g
       where g.tenant_id = ${tenantId}
         and not exists (select 1 from error_occurrences o where o.tenant_id = g.tenant_id and o.group_id = g.id)
         and g.last_seen_at < now() - make_interval(days => ${retentionDays})
    `
    return { removed }
  }
}
