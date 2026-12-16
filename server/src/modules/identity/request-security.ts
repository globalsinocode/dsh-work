import type { IncomingMessage } from 'node:http'

import type { ApiAudience, LocalAudienceConfiguration } from './types.ts'
import { LOCAL_PERMISSIONS } from './types.ts'
import { hasAdminAudienceAccess, hasModuleAdministrationAccess } from '../../domain/admin-permissions.ts'

/** 421 诊断只允许上报白名单内的非敏感观察值，禁止透传 Cookie/Authorization/完整转发链/查询串。 */
type OriginDiagnosticValue = string | number | boolean
type OriginFailureReason = 'not_allowed' | 'invalid_host' | 'invalid_forwarded'

/** 独立账号与钉钉免登共用的请求校验、Cookie 与访问控制工具。 */
export class IdentityAccessError extends Error {
  readonly status: number
  readonly code: string
  readonly diagnostics?: Record<string, OriginDiagnosticValue>

  constructor(status: number, code: string, message: string, diagnostics?: Record<string, OriginDiagnosticValue>) {
    super(message)
    this.name = 'IdentityAccessError'
    this.status = status
    this.code = code
    if (diagnostics) this.diagnostics = diagnostics
  }
}

/**
 * 会话层只判断能否进入管理端：读请求需要任一管理端准入权限（模块管理、全模块或审计读取），
 * 写请求需要任一模块管理权限。具体模块与级别由路由对照表判定（功能规则第 13 节）。
 */
export function assertAudienceAccess(audience: ApiAudience, permissions: string[], unsafe: boolean) {
  const granted = new Set(permissions)
  if (audience === 'workbench') {
    if (!granted.has(LOCAL_PERMISSIONS.workbenchUse)) {
      throw new IdentityAccessError(403, 'permission_denied', '当前用户没有员工工作台访问权限')
    }
    return
  }
  if (unsafe) {
    if (!hasModuleAdministrationAccess(granted)) {
      throw new IdentityAccessError(403, 'permission_denied', '当前用户没有管理写权限')
    }
    return
  }
  if (!hasAdminAudienceAccess(granted)) {
    throw new IdentityAccessError(403, 'permission_denied', '当前用户没有管理后台访问权限')
  }
}

export function normalizeReturnTo(value: string | null, portalOrigin: string) {
  const portal = new URL(`${portalOrigin.replace(/\/$/, '')}/`)
  if (!value) return portal.toString()
  try {
    const candidate = new URL(value, portal)
    if (candidate.origin !== portal.origin) return portal.toString()
    return candidate.toString()
  } catch {
    return portal.toString()
  }
}

export function validateRequestOrigin(
  request: IncomingMessage,
  settings: Pick<LocalAudienceConfiguration, 'allowedOrigins'>,
) {
  if (!isUnsafeMethod(request.method)) return
  const origin = request.headers.origin
  const requestOrigin = resolveRequestOrigin(request, settings)
  if (!origin || normalizeHeaderOrigin(origin) !== requestOrigin) {
    throw new IdentityAccessError(403, 'csrf_check_failed', '请求来源校验失败')
  }
}

/**
 * WebSocket 握手（语音输入方案 3.2）：升级请求是 GET，不能沿用跳过 GET 的 `validateRequestOrigin`。
 * 入口不在允许列表时沿用 421；`Origin` 缺失、不合法或与请求入口不一致时 403。
 */
export function validateWebSocketOrigin(
  request: IncomingMessage,
  settings: Pick<LocalAudienceConfiguration, 'allowedOrigins'>,
) {
  const requestOrigin = resolveRequestOrigin(request, settings)
  const origin = request.headers.origin
  if (!origin || normalizeHeaderOrigin(origin) !== requestOrigin) {
    throw new IdentityAccessError(403, 'csrf_check_failed', '请求来源校验失败')
  }
}

export function resolveRequestOrigin(
  request: IncomingMessage,
  settings: Pick<LocalAudienceConfiguration, 'allowedOrigins'>,
) {
  const inspection = inspectRequestOrigin(request)
  const origin = requestOrigin(request, settings, inspection)
  if (!settings.allowedOrigins.includes(origin)) {
    throw new IdentityAccessError(421, 'unknown_request_origin', '请求入口不在允许列表中',
      originDiagnostics(request, settings, 'not_allowed', inspection, origin))
  }
  return origin
}

interface ForwardedHeaderValue {
  present: boolean
  multiple: boolean
  invalid: boolean
  value?: string
}

interface RequestOriginInspection {
  protocol: string
  host?: string
  forwardedHostPresent: boolean
  forwardedHostMultiple: boolean
  forwardedProtoPresent: boolean
}

/** 非抛异常地采集 421 诊断：只登记可安全展示的观察值，不读取 Cookie/Authorization/查询串。 */
function inspectRequestOrigin(request: IncomingMessage): RequestOriginInspection {
  const forwardedProtocol = readForwardedHeader(request.headers['x-forwarded-proto'])
  const forwardedHost = readForwardedHeader(request.headers['x-forwarded-host'])
  const hostHeader = readForwardedHeader(request.headers.host)
  return {
    protocol: diagnosticProtocol(forwardedProtocol, request),
    // 只报告合法 host 形态；多值/畸形转发链不进入日志。
    host: forwardedHost.invalid ? undefined : legalHostForm(forwardedHost.value) ?? legalHostForm(hostHeader.value),
    forwardedHostPresent: forwardedHost.present,
    forwardedHostMultiple: forwardedHost.multiple,
    forwardedProtoPresent: forwardedProtocol.present,
  }
}

function diagnosticProtocol(forwardedProtocol: ForwardedHeaderValue, request: IncomingMessage) {
  const token = forwardedProtocol.value?.toLowerCase()
  return token && /^[a-z][a-z0-9+.-]{0,31}$/i.test(token) ? token : socketProtocol(request)
}

function socketProtocol(request: IncomingMessage) {
  return (request.socket as IncomingMessage['socket'] & { encrypted?: boolean }).encrypted ? 'https' : 'http'
}

function originDiagnostics(
  request: IncomingMessage,
  settings: Pick<LocalAudienceConfiguration, 'allowedOrigins'>,
  reason: OriginFailureReason,
  inspection: RequestOriginInspection,
  origin?: string,
): Record<string, OriginDiagnosticValue> {
  const diagnostics: Record<string, OriginDiagnosticValue> = {
    reason,
    protocol: inspection.protocol,
    // 无法确定时保留空串，调用方据此区分“未解析出入口”与白名单不匹配。
    requestOrigin: origin ?? '',
    forwardedHostPresent: inspection.forwardedHostPresent,
    forwardedHostMultiple: inspection.forwardedHostMultiple,
    forwardedProtoPresent: inspection.forwardedProtoPresent,
    originHeaderPresent: Boolean(request.headers.origin),
    allowedOriginCount: settings.allowedOrigins.length,
  }
  if (inspection.host !== undefined) diagnostics.host = inspection.host
  return diagnostics
}

function requestOrigin(
  request: IncomingMessage,
  settings: Pick<LocalAudienceConfiguration, 'allowedOrigins'>,
  inspection: RequestOriginInspection,
) {
  const forwardedProtocol = readForwardedHeader(request.headers['x-forwarded-proto'])
  const forwardedHost = readForwardedHeader(request.headers['x-forwarded-host'])
  const hostHeader = readForwardedHeader(request.headers.host)
  if (forwardedProtocol.invalid) {
    throw new IdentityAccessError(421, 'invalid_request_origin', '请求入口地址无效',
      originDiagnostics(request, settings, 'invalid_forwarded', inspection))
  }
  const protocol = forwardedProtocol.value ?? socketProtocol(request)
  if (!['http', 'https'].includes(protocol)) {
    throw new IdentityAccessError(421, 'invalid_request_origin', '请求入口地址无效',
      originDiagnostics(request, settings, 'invalid_forwarded', inspection))
  }
  if (forwardedHost.invalid) {
    throw new IdentityAccessError(421, 'invalid_request_origin', '请求入口地址无效',
      originDiagnostics(request, settings, 'invalid_forwarded', inspection))
  }
  let host: string | undefined
  let hostFromForwarded = false
  if (forwardedHost.value !== undefined) {
    host = forwardedHost.value
    hostFromForwarded = true
  } else {
    if (hostHeader.invalid) {
      throw new IdentityAccessError(421, 'invalid_request_origin', '请求入口地址无效',
        originDiagnostics(request, settings, 'invalid_host', inspection))
    }
    host = hostHeader.value
  }
  const invalidReason: OriginFailureReason = hostFromForwarded ? 'invalid_forwarded' : 'invalid_host'
  if (!host) {
    throw new IdentityAccessError(421, 'invalid_request_origin', '请求入口地址无效',
      originDiagnostics(request, settings, invalidReason, inspection))
  }
  let origin: string
  try {
    origin = new URL(`${protocol}://${host}`).origin
  } catch {
    throw new IdentityAccessError(421, 'invalid_request_origin', '请求入口地址无效',
      originDiagnostics(request, settings, invalidReason, inspection))
  }
  return origin
}

/** 合法 host 形态（主机名/IPv4/带端口或方括号 IPv6）：只用于诊断字段，不接受路径、用户信息或控制字符。 */
const legalHostPattern = /^(?:\[[0-9a-f:.]+\]|[a-z0-9](?:[a-z0-9._~-]*[a-z0-9])?)(?::(\d{1,5}))?$/i

function legalHostForm(host: string | undefined) {
  if (!host) return undefined
  const match = legalHostPattern.exec(host)
  if (!match) return undefined
  if (match[1] !== undefined) {
    const port = Number(match[1])
    if (port < 1 || port > 65535) return undefined
  }
  return host
}

function readForwardedHeader(value: string | string[] | undefined): ForwardedHeaderValue {
  if (value === undefined) return { present: false, multiple: false, invalid: false }
  if (Array.isArray(value)) {
    if (value.length !== 1) return { present: true, multiple: true, invalid: true }
    return { ...readForwardedHeader(value[0]), present: true }
  }
  const normalized = value.trim()
  if (!normalized) return { present: true, multiple: false, invalid: false }
  if (normalized.includes(',') || /[\r\n]/.test(normalized)) return { present: true, multiple: true, invalid: true }
  return { present: true, multiple: false, invalid: false, value: normalized }
}

function normalizeHeaderOrigin(value: string) {
  try {
    const parsed = new URL(value)
    if (parsed.pathname !== '/' || parsed.search || parsed.hash || parsed.username || parsed.password) {
      return null
    }
    return parsed.origin
  } catch {
    return null
  }
}

/**
 * A top-level GET navigation carries no Origin header, so it cannot be checked like a
 * POST. Browsers label it with Sec-Fetch-Site; reject navigations started by another
 * site. Same-origin links, typed URLs and non-browser clients are unaffected.
 */
export function rejectCrossSiteNavigation(request: IncomingMessage) {
  const site = request.headers['sec-fetch-site']
  if ((Array.isArray(site) ? site : [site]).some(value => value?.trim().toLowerCase() === 'cross-site')) {
    throw new IdentityAccessError(403, 'csrf_check_failed', '请求来源校验失败')
  }
}

function isUnsafeMethod(method: string | undefined) {
  return !['GET', 'HEAD', 'OPTIONS'].includes(method ?? 'GET')
}

export function parseCookies(header: string | undefined) {
  const cookies: Record<string, string> = {}
  for (const part of header?.split(';') ?? []) {
    const separator = part.indexOf('=')
    if (separator < 1) continue
    const name = part.slice(0, separator).trim()
    const value = part.slice(separator + 1).trim()
    if (!name || !value) continue
    try {
      cookies[name] = decodeURIComponent(value)
    } catch {
      continue
    }
  }
  return cookies
}

export function serializeCookie(name: string, value: string, maxAge: number, secure: boolean) {
  return [
    `${name}=${encodeURIComponent(value)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.max(0, Math.floor(maxAge))}`,
    ...(secure ? ['Secure'] : []),
  ].join('; ')
}

export function clearCookie(name: string, secure: boolean) {
  return serializeCookie(name, '', 0, secure)
}
