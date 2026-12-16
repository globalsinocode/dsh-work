/**
 * 错误记录（OBS-S1；逐条展示 EL-S1，规则见功能规则“错误记录”）的领域类型与管理端查询端口。
 * 纯类型与常量，不访问数据库；PostgreSQL 实现在 modules/observability，P0 冒烟实现在 testing/p0-smoke。
 */

import type { ErrorExplanation, RuntimeHealthSummary } from './error-explanations.ts'
import type { ContextReceipt } from './context-receipt.ts'
import type { UsageEntry } from './usage-analytics.ts'

/** `runtime`：运行失败时 Runtime Adapter 写入的 DSH 失败信息（EL8），只在“运行问题”详情中按运行编号读取，不在“错误”标签出现。 */
export const ERROR_SOURCES = ['workbench', 'admin', 'server', 'process', 'runtime'] as const
export type ErrorSource = typeof ERROR_SOURCES[number]

/** 浏览器可上报的类型；`http`、`uncaught` 只由服务端写入，`run` 只由运行失败写入，`overflow` 是新增问题过多时的汇总组。 */
export const CLIENT_ERROR_KINDS = ['render', 'script', 'promise', 'api', 'notice', 'load', 'stream'] as const
export type ClientErrorKind = typeof CLIENT_ERROR_KINDS[number]
export type ErrorKind = ClientErrorKind | 'http' | 'uncaught' | 'overflow' | 'run'

export const ERROR_RANGE_DAYS = { '7d': 7, '30d': 30, '90d': 90 } as const
export type ErrorRange = keyof typeof ERROR_RANGE_DAYS

/** 每个租户每小时最多新增的问题组（评审第 2 条）；超出后新指纹并入汇总组。 */
export const NEW_GROUPS_PER_HOUR = 200
/** 同一员工同一问题在该窗口内的重复只累加次数，不新增样本。 */
export const DEDUPE_WINDOW_SECONDS = 60

/** 逐条列表的来源筛选（错误记录定位优化方案 6.4）：进程异常归入服务端。 */
export const OCCURRENCE_SOURCE_FILTERS = ['workbench', 'admin', 'server'] as const
export type OccurrenceSourceFilter = typeof OCCURRENCE_SOURCE_FILTERS[number]

/** 浏览器接口失败的类型（EL1）。 */
export const API_FAILURE_TYPES = ['http', 'network', 'timeout', 'offline'] as const
export type ApiFailureType = typeof API_FAILURE_TYPES[number]

/** 逐条列表每页条数。 */
export const OCCURRENCE_PAGE_SIZE = 50
/** 匹配不到服务端路由模板的接口。 */
export const UNREGISTERED_ENDPOINT = '未登记接口'

export interface ErrorOccurrenceFilter {
  range: ErrorRange
  source?: OccurrenceSourceFilter
  /** 是否显示“设备离线”；默认不显示。 */
  includeOffline: boolean
  /** 是否显示只有失败提示、没有接口失败的记录；默认不显示。 */
  includeNotice: boolean
  /** 链路编号、运行编号、`trace-<runId>` 精确匹配；员工姓名、接口模板与接口名按前缀匹配。 */
  q?: string
  /** 只看同类（同一问题组）。 */
  groupId?: string
  /** 上一页最后一条的游标 `<微秒时间>:<编号>`。 */
  cursor?: string
}

/** 逐条列表中的一条：一次失败；链路编号相同的浏览器与服务端样本合并为一条（EL2）。 */
export interface ErrorOccurrence {
  /** 主样本编号（有服务端样本时为服务端样本）。 */
  id: string
  /** 有服务端样本时取服务端时间，否则取浏览器记录的发生时间。 */
  occurredAt: string
  /** 来源标签：员工端、管理端、服务端（进程异常归入服务端）。 */
  sources: OccurrenceSourceFilter[]
  /** 是否带员工看到的失败提示。 */
  notice: boolean
  /** 只有失败提示、没有接口失败。 */
  noticeOnly: boolean
  kind: ErrorKind
  /** 主要说明：有服务端样本时取服务端消息，否则取浏览器消息。 */
  message: string
  /** 接口模板（带前缀，如 `POST /api/workbench/v1/sessions/:sessionId/runs`），没有时为 null。 */
  endpoint: string | null
  /** 接口中文名；未登记时为 null。 */
  endpointName: string | null
  failure: ApiFailureType | null
  background: boolean
  elapsedMs: number | null
  userId: string | null
  userName: string | null
  client: string | null
  /** 页面（前端路由名）；服务端样本为路由模板。 */
  route: string | null
  release: string | null
  traceId: string | null
  runId: string | null
  /** 1 分钟内重复次数（含本条）。 */
  repeatCount: number
  /** 同类判定所用的问题组（合并行按浏览器样本的组）。 */
  groupId: string
  /** 分页游标。 */
  cursor: string
}

export interface ErrorOccurrencePage {
  items: ErrorOccurrence[]
  nextCursor: string | null
  /** 当前筛选下被开关隐藏的条数。 */
  hidden: { offline: number; notice: number }
}

/** 合并条目中的一端（详情“同一次失败的两端”）。 */
export interface ErrorOccurrencePart {
  id: string
  side: 'browser' | 'server'
  source: ErrorSource
  kind: ErrorKind
  occurredAt: string
  message: string
  endpoint: string | null
  failure: ApiFailureType | null
  elapsedMs: number | null
  background: boolean
  route: string | null
}

export interface ErrorOccurrenceDetail extends ErrorOccurrence {
  parts: ErrorOccurrencePart[]
  /** 服务端未预期异常的堆栈（相对路径），或浏览器堆栈（按源码映射还原，还原不了时为原始帧位置）。 */
  stack: string | null
  stackResolved: boolean
  /** 同一问题组在当前时间范围内的样本行数（不含 1 分钟内重复）。 */
  sameGroupCount: number
  /** 可能原因与处理（EL7）；未登记的错误码为 null。 */
  explanation: ErrorExplanation | null
  /** 错误码（服务端或浏览器样本带的），没有时为 null。 */
  code: string | null
  /** 执行与运行时类错误时的当前系统健康（由接口层补上）。 */
  health?: RuntimeHealthSummary
}

export interface ErrorSample {
  occurredAt: string
  userId: string | null
  userName: string | null
  route: string | null
  client: string | null
  release: string | null
  traceId: string | null
  runId: string | null
  repeatCount: number
}

/** 运行问题的四类原因（EL5），互斥：超时为 `RUN_TIMEOUT`，失败为其余失败，取消，成功但没有回答。 */
export const RUN_PROBLEM_REASONS = ['failed', 'timeout', 'cancelled', 'empty'] as const
export type RunProblemReason = typeof RUN_PROBLEM_REASONS[number]
/** 运行问题每页条数。 */
export const RUN_PROBLEM_PAGE_SIZE = 50

export interface RunProblemFilter {
  range: ErrorRange
  reason?: RunProblemReason
  /** 只看同类（同一错误码；取消为 `CANCELLED`，没有回答为 `EMPTY_ANSWER`）。 */
  code?: string
  /** 只看同类（命中同一条 DSH 诊断规则，EL8）。 */
  rule?: string
  /** 运行编号、`trace-<runId>` 或接口链路编号精确匹配；其他内容不匹配任何运行。 */
  q?: string
  cursor?: string
}

/** 运行问题中的一条：一次失败、超时、取消或没有回答的员工运行（EL5）。 */
export interface RunProblem {
  runId: string
  sessionId: string
  /** 运行开始时间（时间范围与排序按它）。 */
  occurredAt: string
  userId: string
  userName: string | null
  agentName: string | null
  entry: UsageEntry
  reason: RunProblemReason
  /** 错误码；取消为 `CANCELLED`，没有回答为 `EMPTY_ANSWER`，失败但没记错误码为 `UNKNOWN`。 */
  code: string
  /** 错误码中文名（错误码说明，未登记时为错误码本身）。 */
  label: string
  /** 耗时：取失败事件记录的耗时，没有时按运行的开始与最后更新时间。 */
  elapsedMs: number | null
  /** 超时阶段：Worker 启动（setup）或执行中（execution）。 */
  timeoutPhase: 'setup' | 'execution' | null
  /** 取消方：员工（user）、授权撤销（system_revoke）；未记录时为 null。 */
  cancelCause: 'user' | 'system_revoke' | null
  /** 最后一次工具调用；被拒绝为 `denied`，未结束为 `running`。 */
  lastTool: { name: string; status: 'running' | 'succeeded' | 'failed' | 'denied' } | null
  /** DSH 诊断输出命中的第一条规则（EL8，取该运行最近一次失败的记录）；没有时为 null。 */
  rule: { name: string; label: string } | null
  cursor: string
}

/** DSH 失败信息（EL8）：只有结构化字段与白名单规则命中，没有诊断原文。 */
export interface RunDiagnostic {
  rpcCode: number | null
  category: string | null
  exitCode: number | null
  exitSignal: string | null
  /** 命中的规则（按出现先后），值为规则允许提取的文件名、端口号或模块名。 */
  rules: Array<{ rule: string; label: string; value: string | null }>
}

export interface RunProblemPage {
  /** 所选时间范围内的员工运行数与四类问题各自的次数（互斥）。 */
  summary: { totalRuns: number; failed: number; timedOut: number; cancelled: number; emptyAnswer: number }
  items: RunProblem[]
  nextCursor: string | null
}

export interface RunProblemDetail extends RunProblem {
  explanation: ErrorExplanation | null
  /** 同类（命中诊断规则时为同一规则，否则为同一错误码）在当前时间范围内的运行问题条数。 */
  sameCodeCount: number
  /** DSH 失败信息（EL8）；没有记录时（如服务重启、EL-S3 之前的运行）为 null。 */
  diagnostic: RunDiagnostic | null
  /** 第一条命中规则的说明。 */
  ruleExplanation: ErrorExplanation | null
  /** 带此运行编号的错误记录条数（近 90 天）。 */
  errorCount: number
  /** 执行与运行时类错误时的当前系统健康（由接口层补上）。 */
  health?: RuntimeHealthSummary
  /** 上下文回执：当前 Attempt 交给 Agent 的上下文来源（只有元数据）；还没有 Attempt 时为 null。 */
  contextReceipt: ContextReceipt | null
}

export interface LookupRun {
  runId: string
  status: string
  errorCode: string | null
  agentName: string | null
  requestedBy: string | null
  createdAt: string
}

export interface ErrorLookupResult {
  query: string
  kind: 'trace' | 'run' | 'unknown'
  serverFailures: Array<ErrorSample & { groupId: string; message: string }>
  clientReports: Array<ErrorSample & { groupId: string; message: string; source: ErrorSource }>
  runs: LookupRun[]
}

export interface ErrorRecordsQueryPort {
  listOccurrences(filter: ErrorOccurrenceFilter): Promise<ErrorOccurrencePage>
  getOccurrence(id: string, range: ErrorRange): Promise<ErrorOccurrenceDetail | null>
  listRunProblems(filter: RunProblemFilter): Promise<RunProblemPage>
  getRunProblem(runId: string, range: ErrorRange): Promise<RunProblemDetail | null>
  lookup(query: string): Promise<ErrorLookupResult>
}

const CURSOR = /^\d{1,20}:[A-Za-z0-9_.:-]{1,128}$/

export function parseErrorOccurrenceFilter(params: URLSearchParams): ErrorOccurrenceFilter {
  const source = params.get('source')
  const q = params.get('q')?.trim()
  const groupId = params.get('group')?.trim()
  const cursor = params.get('cursor')?.trim()
  return {
    range: parseErrorRange(params.get('range')),
    ...(source && (OCCURRENCE_SOURCE_FILTERS as readonly string[]).includes(source) ? { source: source as OccurrenceSourceFilter } : {}),
    includeOffline: params.get('include_offline') === 'true',
    includeNotice: params.get('include_notice') === 'true',
    ...(q ? { q: q.slice(0, 128) } : {}),
    ...(groupId && /^[A-Za-z0-9_.:-]{1,128}$/.test(groupId) ? { groupId } : {}),
    ...(cursor && CURSOR.test(cursor) ? { cursor } : {}),
  }
}

export function parseRunProblemFilter(params: URLSearchParams): RunProblemFilter {
  const reason = params.get('reason')
  const code = params.get('code')?.trim()
  const rule = params.get('rule')?.trim()
  const q = params.get('q')?.trim()
  const cursor = params.get('cursor')?.trim()
  return {
    range: parseErrorRange(params.get('range')),
    ...(reason && (RUN_PROBLEM_REASONS as readonly string[]).includes(reason) ? { reason: reason as RunProblemReason } : {}),
    ...(code && /^[A-Za-z0-9_]{1,80}$/.test(code) ? { code } : {}),
    ...(rule && /^[a-z_]{1,40}$/.test(rule) ? { rule } : {}),
    ...(q ? { q: q.slice(0, 128) } : {}),
    ...(cursor && CURSOR.test(cursor) ? { cursor } : {}),
  }
}

export function parseErrorRange(value: string | null): ErrorRange {
  return value && value in ERROR_RANGE_DAYS ? value as ErrorRange : '7d'
}

/** 服务端 5xx 的安全摘要，交给错误记录（错误记录方案 6.2）；不含请求体与原始错误对象。 */
export interface ServerFailure {
  traceId: string
  method: string
  /** 注册的路由模板，不含实际参数值。 */
  routePath: string
  status: number
  code: string
  /** 原始错误消息（调用方负责脱敏后再保存）。 */
  errorMessage: string
  params: Record<string, string>
  userId: string | null
  /** 未预期异常（`operation_failed`）的原始堆栈与错误类型名（调用方负责脱敏）；类型化错误不带。 */
  stack?: string
  errorName?: string
}
