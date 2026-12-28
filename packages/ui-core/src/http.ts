import { errorReporter, rememberFailedRequest } from './error-reporting.ts'

/**
 * 员工端与管理端共用的请求封装：统一信封解包、错误对象、网络失败上报与 401 跳登录。
 * 各端只提供基础地址、错误类与登录跳转；接口方法仍写在各自的 api/client.ts。
 */

/** 服务端错误体 `{ error: {...} }` 中的字段。 */
export interface ApiErrorPayload {
  code?: string
  message?: string
  object?: string
  suggestion?: string
  traceId?: string
}

/** 服务端信封 `{ data, meta }`。 */
export interface ApiEnvelope<T, Api extends string = string> {
  data: T
  meta: {
    api: Api
    adapter: 'prototype-memory' | 'postgres'
    timestamp: string
  }
}

export class ApiError extends Error {
  readonly code: string
  readonly object: string
  readonly suggestion: string
  readonly traceId: string
  readonly status: number
  /** 失败请求的方法与路径（不含基础地址与查询参数）；失败提示据此带上接口（EL6）。 */
  endpoint?: { method: string; path: string }

  constructor(payload: ApiErrorPayload, status: number, fallback: string, defaultSuggestion: string) {
    super(payload.message ?? fallback)
    this.name = 'ApiError'
    this.code = payload.code ?? 'request_failed'
    this.object = payload.object ?? '当前操作'
    this.suggestion = payload.suggestion ?? defaultSuggestion
    this.traceId = payload.traceId ?? '—'
    this.status = status
  }
}

export interface ApiClientOptions<E extends ApiError> {
  baseUrl: string
  /** 没有错误体时的提示，传入 HTTP 状态码。 */
  failureMessage: (status: number) => string
  createError: (payload: ApiErrorPayload, status: number, fallback: string) => E
  /** 非 2xx 响应的上报；缺省按接口失败上报。网络失败统一按接口失败上报。 */
  reportFailure?: (path: string, error: E, request: FailedRequest) => void
  /** 401 时调用（`/session` 探测除外），一般跳转登录页。 */
  onUnauthorized: () => void
}

/** 请求超过 `timeoutMs` 时的错误码；没有收到响应，`status` 为 0，服务端可能已经处理。 */
export const REQUEST_TIMEOUT_CODE = 'REQUEST_TIMEOUT'

export type ApiRequestInit = RequestInit & { timeoutMs?: number }

/** 上传时限：服务端排队、解析与识别最长约 4 分钟，留到 5 分钟，再按总带宽 100 KB/s 加上传输时间；`concurrent` 为同时上传的文件数。 */
export function uploadTimeoutMs(file: Blob, concurrent = 1): number {
  return 5 * 60_000 + Math.ceil(file.size * concurrent / 100)
}

/** 失败请求的方法、路径（不含基础地址与查询参数）与耗时，随接口失败上报（错误记录定位优化 EL1）。 */
export interface FailedRequest {
  method: string
  path: string
  elapsedMs: number
}

function isAbort(cause: unknown) {
  return cause instanceof DOMException && cause.name === 'AbortError'
}

function isTimeout(cause: unknown) {
  return cause instanceof DOMException && cause.name === 'TimeoutError'
}

function failedRequest(path: string, init: RequestInit | undefined, startedAt: number): FailedRequest {
  return {
    method: (init?.method ?? 'GET').toUpperCase(),
    path: path.split(/[?#]/, 1)[0]!,
    elapsedMs: Math.max(0, Math.round(Date.now() - startedAt)),
  }
}

export function createApiClient<E extends ApiError>(options: ApiClientOptions<E>) {
  const reportFailure = options.reportFailure ?? ((_path: string, error: E, failed: FailedRequest) => {
    errorReporter()?.reportApiFailure({ status: error.status, code: error.code, traceId: error.traceId, request: failed })
  })

  async function readError(response: Response, fallback: string) {
    const payload = await response.json().catch(() => undefined) as { error?: ApiErrorPayload } | undefined
    return options.createError(payload?.error ?? {}, response.status, fallback)
  }

  /**
   * JSON 请求：带 Cookie，返回信封中的 data。`timeoutMs` 从发出请求算到读完响应，不与 `signal` 同时使用；
   * 不用 AbortSignal.timeout：Chrome 103 以下没有。
   */
  async function request<T>(path: string, init?: ApiRequestInit): Promise<T> {
    if (!init?.timeoutMs) return send<T>(path, init)
    const { timeoutMs, ...rest } = init
    const startedAt = Date.now()
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      return await send<T>(path, { ...rest, signal: controller.signal })
    } catch (cause) {
      if (!isAbort(cause)) throw cause
      const failed = failedRequest(path, rest, startedAt)
      errorReporter()?.reportApiFailure({ networkError: true, timeout: true, request: failed })
      const error = options.createError({
        code: REQUEST_TIMEOUT_CODE,
        message: '请求超时',
        suggestion: '请检查网络，刷新页面确认没有成功后再重试。',
      }, 0, '请求超时')
      error.endpoint = { method: failed.method, path: failed.path }
      throw error
    } finally {
      clearTimeout(timer)
    }
  }

  async function send<T>(path: string, init?: RequestInit): Promise<T> {
    let response: Response
    const startedAt = Date.now()
    try {
      response = await fetch(`${options.baseUrl}${path}`, {
        ...init,
        credentials: 'include',
        headers: {
          Accept: 'application/json',
          ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
          ...init?.headers,
        },
      })
    } catch (cause) {
      if (!isAbort(cause)) {
        const failed = failedRequest(path, init, startedAt)
        rememberFailedRequest(cause, { method: failed.method, path: failed.path, timeout: isTimeout(cause) })
        errorReporter()?.reportApiFailure({ networkError: true, timeout: isTimeout(cause), request: failed })
      }
      throw cause
    }

    if (!response.ok) {
      const error = await readError(response, options.failureMessage(response.status))
      const failed = failedRequest(path, init, startedAt)
      error.endpoint = { method: failed.method, path: failed.path }
      reportFailure(path, error, failed)
      if (response.status === 401 && path !== '/session') options.onUnauthorized()
      throw error
    }

    const payload = (await response.json()) as ApiEnvelope<T>
    return payload.data
  }

  /** 文件下载：返回 Blob，不经信封。 */
  async function requestBlob(path: string, failureMessage: (status: number) => string): Promise<Blob> {
    const response = await fetch(`${options.baseUrl}${path}`, {
      credentials: 'include',
      headers: { Accept: 'application/octet-stream' },
    })
    if (!response.ok) {
      const error = await readError(response, failureMessage(response.status))
      if (response.status === 401) options.onUnauthorized()
      throw error
    }
    return response.blob()
  }

  return { request, requestBlob }
}

/** 跳到对应端的登录页，登录后回到当前地址。 */
export function redirectToLogin(audience: 'workbench' | 'admin') {
  if (typeof window === 'undefined') return
  const returnTo = `${window.location.pathname}${window.location.search}${window.location.hash}`
  window.location.assign(`/auth/${audience}/login?return_to=${encodeURIComponent(returnTo)}`)
}

/** 查询参数：跳过 undefined 与空字符串。 */
export function searchParams(query: object): URLSearchParams {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) if (value !== undefined && value !== '') params.set(key, String(value))
  return params
}
