import { createApp, defineComponent } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ApiError, createApiClient, ErrorReporter, setupErrorReporter } from '@dsh-work/ui-core'

import { notifyActionFailure } from './feedback'

// OBS-E2E-03：员工端异常与失败提示上报（上报器部分）。
const traceId = 'trace-http-7c1e9d20-0f3b-4a8e-9b61-5d2c88e4b42a'

function captured(transport: ReturnType<typeof vi.fn>) {
  return transport.mock.calls.map(([url, body]) => ({ url: url as string, ...(JSON.parse(body as string) as { app: string; reports: Array<Record<string, unknown>> }) }))
}

describe('ErrorReporter', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('dedupes the same problem within a page load and counts repeats', () => {
    const transport = vi.fn()
    const reporter = new ErrorReporter({ app: 'workbench', release: '2026.11.26-01', transport, routeName: () => 'conversation' })
    for (let index = 0; index < 3; index += 1) reporter.report({ kind: 'render', message: 'TypeError: boom', stack: 'TypeError\n    at a (x.js:1:2)' })
    reporter.report({ kind: 'promise', message: 'other' })
    vi.advanceTimersByTime(2_000)
    const [batch] = captured(transport)
    expect(batch!.url).toBe('/auth/workbench/client-errors')
    expect(batch!.reports).toEqual([
      { kind: 'render', count: 3, message: 'TypeError: boom', stack: 'TypeError\n    at a (x.js:1:2)', route: 'conversation', release: '2026.11.26-01', occurredAt: expect.any(Number) },
      { kind: 'promise', count: 1, message: 'other', route: 'conversation', release: '2026.11.26-01', occurredAt: expect.any(Number) },
    ])
    // 已发出后反复出现：不逐次发送，累计后最多每分钟补报一次。
    for (let index = 0; index < 50; index += 1) reporter.report({ kind: 'render', message: 'TypeError: boom', stack: 'TypeError\n    at a (x.js:1:2)' })
    vi.advanceTimersByTime(59_000)
    expect(transport).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(1_000)
    expect(transport).toHaveBeenCalledTimes(2)
    expect(captured(transport)[1]!.reports).toEqual([expect.objectContaining({ kind: 'render', count: 50 })])
    // 页面隐藏时补报剩余次数。
    reporter.report({ kind: 'render', message: 'TypeError: boom', stack: 'TypeError\n    at a (x.js:1:2)' })
    reporter.flush()
    expect(captured(transport)[2]!.reports).toEqual([expect.objectContaining({ kind: 'render', count: 1 })])
  })

  it('caps distinct problems per page load', () => {
    const transport = vi.fn()
    const reporter = new ErrorReporter({ app: 'admin', transport, maxProblems: 2 })
    for (let index = 0; index < 5; index += 1) reporter.report({ kind: 'script', message: `problem ${index}` })
    reporter.flush()
    expect(captured(transport)[0]!.reports).toHaveLength(2)
  })

  it('reports only 5xx and network failures for API calls, with the trace id', () => {
    const transport = vi.fn()
    const reporter = new ErrorReporter({ app: 'workbench', transport })
    reporter.reportApiFailure({ status: 404, code: 'not_found' })
    reporter.reportApiFailure({ status: 500, code: 'operation_failed', traceId })
    reporter.reportApiFailure({ networkError: true })
    reporter.flush()
    expect(captured(transport)[0]!.reports).toEqual([
      { kind: 'api', count: 1, message: '接口返回 500', traceId, code: 'operation_failed', failure: 'http', occurredAt: expect.any(Number) },
      { kind: 'api', count: 1, message: '网络请求失败', failure: 'network', occurredAt: expect.any(Number) },
    ])
  })

  // EL-E2E-03：接口失败带接口、失败类型、耗时、后台与发生时间；页面关闭后的中断不上报。
  it('api failures carry the endpoint, failure type, timing and background state', () => {
    const transport = vi.fn()
    const reporter = new ErrorReporter({ app: 'workbench', transport })
    const request = (path: string) => ({ method: 'POST', path, elapsedMs: 30_412 })
    reporter.reportApiFailure({ networkError: true, timeout: true, request: request('/sessions/session-1/runs') })
    // 同一接口不同编号的请求是同一问题，只累计次数。
    reporter.reportApiFailure({ networkError: true, timeout: true, request: request('/sessions/session-2/runs') })
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    reporter.reportApiFailure({ networkError: true, request: request('/sessions/session-1/runs') })
    online.mockRestore()
    const hidden = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    reporter.reportApiFailure({ status: 503, code: 'EXECUTION_CONTAINER_UNAVAILABLE', traceId, request: { method: 'GET', path: '/runs/run-1/events', elapsedMs: 12 } })
    hidden.mockRestore()
    reporter.report({ kind: 'stream', message: '运行进度实时流已断开且不再重连', runId: 'run-1', endpoint: { method: 'GET', path: '/runs/run-1/events' } })
    reporter.reportApiFailure({ networkError: true, request: { method: 'GET', path: '/sessions?q=客户', elapsedMs: 1 } })
    reporter.flush()
    const reports = captured(transport)[0]!.reports
    expect(reports[0]).toMatchObject({ kind: 'api', count: 2, failure: 'timeout', endpoint: { method: 'POST', path: '/sessions/session-1/runs' }, elapsedMs: 30_412 })
    expect(reports[0]!.background).toBeUndefined()
    expect(reports[1]).toMatchObject({ failure: 'offline' })
    expect(reports[2]).toMatchObject({ failure: 'http', background: true, code: 'EXECUTION_CONTAINER_UNAVAILABLE', endpoint: { method: 'GET', path: '/runs/run-1/events' } })
    expect(reports[3]).toMatchObject({ kind: 'stream', endpoint: { method: 'GET', path: '/runs/run-1/events' } })
    // 带查询参数的路径不合规，不带接口上报。
    expect(reports[4]!.endpoint).toBeUndefined()
    expect(JSON.stringify(reports)).not.toContain('客户')
  })

  it('network interruptions after the page is closed are not reported', () => {
    const transport = vi.fn()
    const reporter = new ErrorReporter({ app: 'workbench', transport })
    reporter.install(createApp(defineComponent({ render: () => null })))
    window.dispatchEvent(new Event('pagehide'))
    reporter.reportApiFailure({ networkError: true, request: { method: 'GET', path: '/sessions', elapsedMs: 5 } })
    reporter.flush()
    expect(transport).not.toHaveBeenCalled()
    window.dispatchEvent(new Event('pageshow'))
    reporter.reportApiFailure({ networkError: true, request: { method: 'GET', path: '/sessions', elapsedMs: 5 } })
    reporter.flush()
    expect(captured(transport)[0]!.reports).toHaveLength(1)
  })

  it('failure notices carry only the code, action and trace id — never the notice text', () => {
    const transport = vi.fn()
    setupErrorReporter({ app: 'workbench', transport, routeName: () => 'project-space' })
    const cause = Object.assign(new Error('张三的合同 13800138000 无权查看'), { code: 'forbidden', traceId, status: 403, object: '项目“机密”' })
    notifyActionFailure('打开项目', '项目“机密”', cause)
    notifyActionFailure('打开项目', '项目“机密”', Object.assign(new Error('x'), { status: 500, code: 'operation_failed' }))
    vi.advanceTimersByTime(2_000)
    const reports = captured(transport)[0]!.reports
    expect(reports).toEqual([{ kind: 'notice', count: 1, template: '打开项目', route: 'project-space', traceId, code: 'forbidden', occurredAt: expect.any(Number) }])
    expect(JSON.stringify(reports)).not.toContain('13800138000')
    expect(JSON.stringify(reports)).not.toContain('机密')
  })

  it('failure notices carry the original error: endpoint for API errors, failure type for network errors, type name for script errors', async () => {
    const transport = vi.fn()
    setupErrorReporter({ app: 'workbench', transport, routeName: () => 'conversation' })
    const client = createApiClient({
      baseUrl: '/api/workbench/v1',
      failureMessage: () => '请求失败',
      createError: (payload, status, fallback) => new ApiError(payload, status, fallback, '请稍后重试'),
      onUnauthorized: () => undefined,
    })
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: 'forbidden', traceId } }), { status: 403 }))
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
    vi.stubGlobal('fetch', fetchMock)
    try {
      const forbidden = await client.request('/sessions/session-9f3/runs?draft=1', { method: 'POST' }).catch((error: unknown) => error)
      const network = await client.request('/sessions/session-9f3/runs', { method: 'POST' }).catch((error: unknown) => error)
      expect(network).toBeInstanceOf(TypeError)
      notifyActionFailure('发送消息', '对话', forbidden)
      notifyActionFailure('发送消息', '对话', network)
      notifyActionFailure('发送消息', '对话', new RangeError('张三 13800138000'))
      notifyActionFailure('发送消息', '对话', '不是异常')
    } finally {
      vi.unstubAllGlobals()
    }
    vi.advanceTimersByTime(2_000)
    const notices = captured(transport).flatMap(batch => batch.reports).filter(report => report.kind === 'notice')
    const endpoint = { method: 'POST', path: '/sessions/session-9f3/runs' }
    expect(notices).toEqual([
      expect.objectContaining({ template: '发送消息', code: 'forbidden', traceId, endpoint }),
      expect.objectContaining({ template: '发送消息', failure: 'network', endpoint }),
      expect.objectContaining({ template: '发送消息', errorName: 'RangeError' }),
      expect.objectContaining({ template: '发送消息', code: 'client_failure' }),
    ])
    expect(notices[1]).not.toHaveProperty('code')
    expect(JSON.stringify(notices)).not.toContain('13800138000')
    expect(JSON.stringify(notices)).not.toContain('draft')
  })

  it('reports platform API errors thrown unhandled by code only, never their message', () => {
    const transport = vi.fn()
    const reporter = new ErrorReporter({ app: 'workbench', transport })
    const app = createApp(defineComponent({ render: () => null }))
    reporter.install(app)
    const apiError = Object.assign(new Error('名称“张三的合同”已存在'), { name: 'WorkbenchApiError', code: 'conflict', status: 409, traceId })
    window.dispatchEvent(Object.assign(new Event('unhandledrejection'), { reason: apiError }))
    reporter.flush()
    const reports = captured(transport)[0]!.reports
    expect(reports).toEqual([expect.objectContaining({ kind: 'promise', message: 'WorkbenchApiError (409)', code: 'conflict', traceId })])
    expect(JSON.stringify(reports)).not.toContain('张三')
  })

  it('records page views by route name once per 30 minutes, on their own endpoint', () => {
    const transport = vi.fn()
    const reporter = new ErrorReporter({ app: 'workbench', transport })
    let guard: ((to: { name?: unknown; meta?: Record<string, unknown> }) => unknown) | undefined
    reporter.trackRouter({ afterEach: callback => { guard = callback } })
    guard!({ name: 'workbench' })
    guard!({ name: 'workbench' })
    guard!({ name: 'knowledge' })
    guard!({ name: undefined })
    guard!({ name: 'local-login', meta: { public: true } })
    vi.advanceTimersByTime(2_000)
    expect(transport).toHaveBeenCalledTimes(1)
    expect(transport.mock.calls[0]![0]).toBe('/auth/workbench/page-views')
    expect(JSON.parse(transport.mock.calls[0]![1] as string)).toEqual({ app: 'workbench', views: [
      { page: 'workbench', inDingtalk: false }, { page: 'knowledge', inDingtalk: false },
    ] })
    vi.advanceTimersByTime(31 * 60_000)
    guard!({ name: 'workbench' })
    reporter.flush()
    expect(JSON.parse(transport.mock.calls[1]![1] as string).views).toEqual([{ page: 'workbench', inDingtalk: false }])
  })

  it('captures Vue render errors and never throws from reporting', () => {
    const transport = vi.fn<(url: string, body: string) => void>(() => { throw new Error('network down') })
    const reporter = new ErrorReporter({ app: 'workbench', transport })
    const app = createApp(defineComponent({
      render() {
        if (this) throw new Error('render failed')
        return null
      },
    }))
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    reporter.install(app)
    app.mount(document.createElement('div'))
    expect(() => reporter.flush()).not.toThrow()
    expect(transport).toHaveBeenCalledTimes(1)
    expect(JSON.parse(transport.mock.calls[0]![1]).reports[0]).toEqual(expect.objectContaining({ kind: 'render', message: 'Error: render failed' }))
    expect(errors).toHaveBeenCalled()
  })
})
