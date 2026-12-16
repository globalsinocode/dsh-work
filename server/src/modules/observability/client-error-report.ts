import { createHash } from 'node:crypto'
import type { IncomingMessage } from 'node:http'

import {
  API_FAILURE_TYPES,
  CLIENT_ERROR_KINDS,
  UNREGISTERED_ENDPOINT,
  type ApiFailureType,
  type ClientErrorKind,
  type ErrorKind,
  type ErrorSource,
} from '../../domain/error-records.ts'
import {
  maskPersonalData,
  normalizeForFingerprint,
  parseStackFrames,
  sanitizeErrorMessage,
  sanitizeStack,
  stableFileName,
} from './error-sanitize.ts'

/**
 * 浏览器上报（`POST /auth/{workbench|admin}/client-errors`）的结构校验、脱敏与指纹（错误记录方案 6.2、6.3）。
 * 结构固定：多余字段、类型或长度不符即整批拒绝；所有文本在服务端脱敏，不信任客户端。
 */

export const MAX_BATCH_BYTES = 32 * 1024
export const MAX_BATCH_ITEMS = 20

export class ClientErrorReportInvalid extends Error {
  readonly status = 422
  readonly code = 'invalid_request'
}

/** 已校验、已脱敏，可直接入库的一条记录。 */
export interface ErrorRecordInput {
  source: ErrorSource
  kind: ErrorKind
  message: string
  stack: string | null
  route: string | null
  traceId: string | null
  runId: string | null
  release: string | null
  client: string | null
  userId: string | null
  /** 同一页面加载内同一问题的次数（客户端去重后计数）。 */
  count: number
  /** 接口模板（服务端路由表匹配出的模板，带前缀；匹配不到为“未登记接口”），原始路径不保存。 */
  endpoint: string | null
  failure: ApiFailureType | null
  /** 失败时页面在后台。 */
  background: boolean
  elapsedMs: number | null
  /** 浏览器记录的发生时间；入库时裁剪到收到前 10 分钟以内，超出用收到时刻。服务端记录为 null（取入库时刻）。 */
  occurredAt: Date | null
  fingerprint: string
  /** 运行失败的 DSH 失败信息（只由 `runtime` 来源写入，EL8）。 */
  diagnostic?: StoredRunDiagnostic | null
}

/** 存入 `error_occurrences.diagnostic` 的 DSH 失败信息（EL8）：结构化字段与命中规则，没有原文。 */
export interface StoredRunDiagnostic {
  rpcCode: number | null
  category: string | null
  exitCode: number | null
  exitSignal: string | null
  rules: Array<{ rule: string; value: string | null }>
}

export interface ClientErrorBatch {
  app: 'workbench' | 'admin'
  reports: Array<Omit<ErrorRecordInput, 'userId' | 'client' | 'source'>>
}

const ITEM_FIELDS = new Set([
  'kind', 'message', 'stack', 'route', 'traceId', 'runId', 'code', 'template', 'release', 'count',
  'endpoint', 'failure', 'background', 'elapsedMs', 'occurredAt', 'errorName',
])
const ENDPOINT_FIELDS = new Set(['method', 'path'])
const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'])
// 不含查询参数与片段；只用于匹配路由模板，不入库、不写日志，校验失败的提示也不回显。
const REQUEST_PATH = /^\/[A-Za-z0-9_.~%:@!$&'()*+,;=/-]{0,511}$/
/** 各端接口前缀：浏览器上报的路径不含它（请求函数收到的路径）。 */
export const API_PREFIX = { workbench: '/api/workbench/v1', admin: '/api/admin/v1' } as const
/** 按方法与完整路径找注册的路由模板（`Router.matchTemplate`）。 */
export type EndpointResolver = (method: string, pathname: string) => string | null
const TRACE_ID = /^trace-http-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SAFE_ID = /^[A-Za-z0-9_.:-]{1,128}$/
const ROUTE_NAME = /^[A-Za-z0-9_.:/-]{1,120}$/
const CODE = /^[A-Za-z0-9_]{1,80}$/
// 失败提示的动作名是界面固定文案（如“发送消息”），允许中文；入库前仍按数据防护规则遮盖。
const TEMPLATE = /^[\p{Script=Han}A-Za-z0-9 _.:-]{1,40}$/u
const RELEASE = /^[A-Za-z0-9_.+-]{1,64}$|^开发构建$/
/** 失败提示的原因为脚本异常时的错误类型名（错误记录定位优化方案 6.3）。 */
const ERROR_NAME = /^[A-Za-z][A-Za-z0-9_]{0,40}$/
const NOTICE_FAILURE_LABELS: Partial<Record<ApiFailureType, string>> = { network: '网络失败', timeout: '请求超时', offline: '设备离线' }

function invalid(message: string): never {
  throw new ClientErrorReportInvalid(message)
}

function optionalString(item: Record<string, unknown>, key: string, max: number, pattern?: RegExp): string | null {
  const value = item[key]
  if (value === undefined || value === null) return null
  if (typeof value !== 'string' || value.length > max) invalid(`${key} 不符合要求`)
  if (pattern && !pattern.test(value)) invalid(`${key} 格式不符合要求`)
  return value
}

export function fingerprintOf(parts: readonly string[]): string {
  return createHash('sha256').update(parts.join('\u0000')).digest('hex').slice(0, 40)
}

/** 校验并脱敏一批浏览器上报；任何一条不合规则整批拒绝。 */
export function parseClientErrorBatch(body: unknown, options: { resolveEndpoint?: EndpointResolver } = {}): ClientErrorBatch {
  if (!body || typeof body !== 'object' || Array.isArray(body)) invalid('请求内容必须是对象')
  const record = body as Record<string, unknown>
  if (Object.keys(record).some(key => key !== 'app' && key !== 'reports')) invalid('请求包含未知字段')
  if (record.app !== 'workbench' && record.app !== 'admin') invalid('app 不符合要求')
  if (!Array.isArray(record.reports) || record.reports.length === 0 || record.reports.length > MAX_BATCH_ITEMS) {
    invalid(`reports 必须是 1～${MAX_BATCH_ITEMS} 条`)
  }
  const app = record.app
  const reports = record.reports.map((raw): ClientErrorBatch['reports'][number] => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalid('上报条目必须是对象')
    const item = raw as Record<string, unknown>
    if (Object.keys(item).some(key => !ITEM_FIELDS.has(key))) invalid('上报条目包含未知字段')
    const kind = item.kind
    if (typeof kind !== 'string' || !(CLIENT_ERROR_KINDS as readonly string[]).includes(kind)) invalid('kind 不符合要求')
    const count = item.count === undefined ? 1 : item.count
    if (typeof count !== 'number' || !Number.isInteger(count) || count < 1 || count > 1_000) invalid('count 不符合要求')
    const route = optionalString(item, 'route', 120, ROUTE_NAME)
    const traceId = optionalString(item, 'traceId', 64, TRACE_ID)
    const runId = optionalString(item, 'runId', 128, SAFE_ID)
    const release = optionalString(item, 'release', 64, RELEASE)
    const code = optionalString(item, 'code', 80, CODE)
    const template = optionalString(item, 'template', 40, TEMPLATE)
    const rawMessage = optionalString(item, 'message', 2_000)
    const rawStack = optionalString(item, 'stack', 16_000)
    const endpoint = parseEndpoint(item.endpoint, app, kind, options.resolveEndpoint)
    const failure = item.failure === undefined || item.failure === null ? null : item.failure
    // 失败提示只接受网络类失败（引发提示的是网络失败，EL6）；`http` 失败带错误码。
    if (failure !== null && !(kind === 'api' && (API_FAILURE_TYPES as readonly unknown[]).includes(failure))
      && !(kind === 'notice' && typeof failure === 'string' && Object.hasOwn(NOTICE_FAILURE_LABELS, failure))) invalid('failure 不符合要求')
    const errorName = optionalString(item, 'errorName', 41, ERROR_NAME)
    if (errorName !== null && kind !== 'notice') invalid('errorName 只用于失败提示')
    if (item.background !== undefined && typeof item.background !== 'boolean') invalid('background 不符合要求')
    const background = item.background === true
    const elapsedMs = item.elapsedMs === undefined || item.elapsedMs === null ? null : item.elapsedMs
    if (elapsedMs !== null && (typeof elapsedMs !== 'number' || !Number.isInteger(elapsedMs) || elapsedMs < 0 || elapsedMs > 86_400_000)) invalid('elapsedMs 不符合要求')
    const occurredAtValue = item.occurredAt === undefined || item.occurredAt === null ? null : item.occurredAt
    if (occurredAtValue !== null && (typeof occurredAtValue !== 'number' || !Number.isSafeInteger(occurredAtValue) || occurredAtValue < 0)) invalid('occurredAt 不符合要求')
    const extra = { endpoint, failure: failure as ApiFailureType | null, background, elapsedMs: elapsedMs as number | null, occurredAt: occurredAtValue === null ? null : new Date(occurredAtValue as number) }

    if (kind === 'notice') {
      // 失败提示只存错误码与提示模板编号，不收提示原文与堆栈（评审第 3 条）。引发提示的原错误（EL6）：
      // 接口业务失败为错误码；网络失败为失败类型（带接口）；脚本异常为错误类型名。同类按“页面 + 动作 + 错误码或原因类型”。
      if (rawMessage !== null || rawStack !== null) invalid('失败提示不能包含提示原文或堆栈')
      const noticeFailure = failure as ApiFailureType | null
      if ([code, noticeFailure, errorName].filter(value => value !== null).length !== 1) invalid('失败提示必须且只能带错误码、失败类型或错误类型名之一')
      const reason = code ?? (noticeFailure ? NOTICE_FAILURE_LABELS[noticeFailure]! : `脚本异常 ${errorName}`)
      const message = maskPersonalData(`失败提示 ${template ?? '未命名'}（${reason}）`)
      return {
        kind, message, stack: null, route, traceId, runId, release, count, ...extra,
        fingerprint: fingerprintOf([app, 'notice', route ?? '', template ?? '', code ?? noticeFailure ?? 'script']),
      }
    }
    if (template !== null) invalid('template 只用于失败提示')
    const message = sanitizeErrorMessage(code ? `${rawMessage ?? ''}${rawMessage ? ' ' : ''}(${code})` : rawMessage)
    const frames = parseStackFrames(rawStack)
    const top = frames[0]
    // 接口失败按“端 + 接口模板 + 错误码（没有时为失败类型）”归为同类（EL1）；没带接口的旧版上报沿用原规则。
    const fingerprint = kind === 'api' && endpoint
      ? fingerprintOf([app, 'api', endpoint, code ?? failure as string ?? ''])
      : kind === 'stream' && endpoint
        ? fingerprintOf([app, 'stream', endpoint, normalizeForFingerprint(message)])
        : fingerprintOf([
          app, kind, normalizeForFingerprint(message),
          top ? `${stableFileName(top.file)}:${top.fn}` : (kind === 'api' || kind === 'load' || kind === 'stream' ? route ?? '' : ''),
        ])
    return {
      kind: kind as ClientErrorKind,
      message,
      stack: sanitizeStack(rawStack),
      route, traceId, runId, release, count, ...extra,
      fingerprint,
    }
  })
  return { app, reports }
}

function parseEndpoint(value: unknown, app: 'workbench' | 'admin', kind: string, resolve: EndpointResolver | undefined): string | null {
  if (value === undefined || value === null) return null
  if (kind !== 'api' && kind !== 'stream' && kind !== 'notice') invalid('endpoint 只用于接口失败、实时流与失败提示')
  if (typeof value !== 'object' || Array.isArray(value)) invalid('endpoint 不符合要求')
  const record = value as Record<string, unknown>
  if (Object.keys(record).some(key => !ENDPOINT_FIELDS.has(key))) invalid('endpoint 包含未知字段')
  const method = record.method
  const path = record.path
  if (typeof method !== 'string' || !METHODS.has(method)) invalid('endpoint.method 不符合要求')
  if (typeof path !== 'string' || !REQUEST_PATH.test(path)) invalid('endpoint.path 格式不符合要求')
  const template = resolve?.(method, `${API_PREFIX[app]}${path}`) ?? null
  return template ? `${method} ${template}`.slice(0, 256) : UNREGISTERED_ENDPOINT
}

/** 浏览器与系统的简称（不存完整 User-Agent）。 */
export function clientSummary(userAgent: string | undefined): string | null {
  if (!userAgent) return null
  const ua = userAgent.slice(0, 512)
  const os = /iPhone|iPad|iPod/.test(ua) ? 'iOS'
    : /Android/.test(ua) ? 'Android'
      : /Mac OS X|Macintosh/.test(ua) ? 'macOS'
        : /Windows/.test(ua) ? 'Windows'
          : /Linux/.test(ua) ? 'Linux' : '其他系统'
  if (/DingTalk/i.test(ua)) return `钉钉 ${os}`
  const browsers: Array<[RegExp, string]> = [
    [/Edg\/(\d+)/, 'Edge'], [/Firefox\/(\d+)/, 'Firefox'], [/Chrome\/(\d+)/, 'Chrome'], [/Version\/(\d+).*Safari/, 'Safari'],
  ]
  for (const [pattern, name] of browsers) {
    const match = pattern.exec(ua)
    if (match) return `${name} ${match[1]} / ${os}`
  }
  return `其他浏览器 / ${os}`
}

/**
 * 上报来源 IP（评审第 2 条）：服务只监听本机、由 Nginx 反向代理。只有直连地址是回环地址
 * （即来自本机 Nginx）时才采用 `X-Real-IP`，否则用直连地址；不读取 `X-Forwarded-For`。
 */
export function clientAddress(request: IncomingMessage): string {
  const remote = request.socket.remoteAddress ?? 'unknown'
  const loopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1'
  if (loopback) {
    const header = request.headers['x-real-ip']
    const realIp = Array.isArray(header) ? undefined : header?.trim()
    if (realIp && /^[0-9a-fA-F:.]{2,45}$/.test(realIp)) return realIp
  }
  return remote
}
