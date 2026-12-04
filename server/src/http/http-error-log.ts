import { diagnosticMessage } from '../security/safe-observability.ts'

/** 421 诊断白名单：与 request-security.ts 的 originDiagnostics 字段一一对应。 */
const identityDiagnosticKeys = [
  'reason', 'protocol', 'requestOrigin', 'host',
  'forwardedHostPresent', 'forwardedHostMultiple', 'forwardedProtoPresent',
  'originHeaderPresent', 'allowedOriginCount',
] as const
const originFailureReasons = new Set(['not_allowed', 'invalid_host', 'invalid_forwarded'])
const stringDiagnosticLimits: Record<string, number> = { protocol: 32, requestOrigin: 512, host: 255 }

/**
 * 仅对 421 IdentityAccessError 形态的错误逐键复制白名单诊断。
 * 不 spread 任意对象：即使调用方塞入 cookie/authorization/转发链，也不会进入日志。
 */
function identityDiagnostics(error: unknown): Record<string, string | number | boolean> {
  const diagnostics: Record<string, string | number | boolean> = {}
  if (typeof error !== 'object' || error === null || Array.isArray(error)) return diagnostics
  const candidate = error as { status?: unknown; diagnostics?: unknown }
  if (candidate.status !== 421) return diagnostics
  const source = candidate.diagnostics
  if (typeof source !== 'object' || source === null || Array.isArray(source)) return diagnostics
  const prototype = Object.getPrototypeOf(source)
  if (prototype !== Object.prototype && prototype !== null) return diagnostics
  const record = source as Record<string, unknown>
  const reason = record.reason
  if (typeof reason === 'string' && originFailureReasons.has(reason)) diagnostics.reason = reason
  for (const key of identityDiagnosticKeys) {
    if (key === 'reason') continue
    const value = record[key]
    if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) {
      diagnostics[key] = value
    } else if (typeof value === 'string') {
      const limit = stringDiagnosticLimits[key]
      diagnostics[key] = limit === undefined ? value : value.slice(0, limit)
    }
  }
  return diagnostics
}

/** Safe, bounded diagnostic projection. Never serialize the request, response or Error object. */
export function logHttpFailure(input: {
  traceId: string
  method: string
  /** Registered route template; raw URLs/parameters may themselves contain credentials. */
  path: string
  status: number
  code: string
  error?: unknown
  safeMessage: string
  responseStarted: boolean
}): void {
  try {
    // JSON.parse errors can quote the body in their message, even without accessing request.body.
    const original = input.error instanceof SyntaxError ? '请求内容不是有效 JSON'
      : input.error instanceof Error ? input.error.message
        : input.error === undefined ? input.safeMessage : '未知服务端错误'
    const line = JSON.stringify({
      event: 'http.request.failed', at: new Date().toISOString(), traceId: input.traceId,
      method: input.method.slice(0, 24), path: input.path.slice(0, 512),
      status: input.status, code: input.code,
      message: diagnosticMessage(typeof original === 'string' ? original : input.safeMessage),
      responseStarted: input.responseStarted,
      diagnostics: identityDiagnostics(input.error),
    })
    // 4xx 是可预期的客户端失败，5xx 才是服务端故障；保持单行纯 JSON，供 console-timestamps 原样保留。
    if (input.status >= 500) console.error(line)
    else console.warn(line)
  } catch {
    // Observability must not replace the actual HTTP failure or attempt a second response.
    // In particular do not log the original request/error to a fallback sink.
  }
}
