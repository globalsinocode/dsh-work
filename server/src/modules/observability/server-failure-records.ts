import type { ServerFailure } from '../../domain/error-records.ts'
import { fingerprintOf, type ErrorRecordInput } from './client-error-report.ts'
import { formatStackFrames, parseServerStackFrames, projectFrameKey, sanitizeErrorMessage } from './error-sanitize.ts'

const RUN_ID = /^[A-Za-z0-9_.:-]{1,128}$/
const ERROR_NAME = /^[A-Za-z][A-Za-z0-9_]{0,40}$/

/**
 * 服务端 5xx 的错误记录（错误记录方案 6.2）：按路由模板 + 错误码归并；路由参数中的运行编号
 * 写入样本，接口链路编号只经此关联到运行（评审第 4 条）。
 */
export function serverFailureRecord(failure: ServerFailure, release: string | null): ErrorRecordInput {
  const route = `${failure.method} ${failure.routePath}`.slice(0, 512)
  const runId = failure.params['runId']
  // 未预期异常（EL4）：堆栈改为相对服务端根目录的路径，同类判定加上第一个项目源码帧（不含行列号）。
  const frames = failure.stack ? parseServerStackFrames(failure.stack) : []
  const errorName = failure.errorName && ERROR_NAME.test(failure.errorName) && failure.errorName !== 'Error' ? failure.errorName : null
  const detail = errorName && !failure.errorMessage.startsWith(errorName) ? `${errorName}: ${failure.errorMessage}` : failure.errorMessage
  return {
    source: 'server',
    kind: 'http',
    message: sanitizeErrorMessage(`${failure.status} ${failure.code}：${detail}`),
    stack: frames.length ? formatStackFrames(frames) : null,
    route,
    traceId: failure.traceId,
    runId: runId && RUN_ID.test(runId) ? runId : null,
    release,
    client: null,
    userId: failure.userId,
    count: 1,
    endpoint: route.slice(0, 256),
    failure: null,
    background: false,
    elapsedMs: null,
    occurredAt: null,
    fingerprint: fingerprintOf(['server', 'http', route, failure.code, ...(frames.length ? [projectFrameKey(frames)] : [])]),
  }
}

/**
 * 运行启动前 MCP 员工 OAuth 的失败（MCP 员工个人授权方案 5.3、5.4）：运行照常，只是没有加载该服务，
 * 因此不在接口 5xx 与运行失败里出现，单独记入，由管理员处理。
 */
export function mcpOAuthFailureRecord(
  failure: { code: string; message: string; userId: string; runId: string }, release: string | null,
): ErrorRecordInput {
  const message = sanitizeErrorMessage(`502 ${failure.code}：${failure.message}`)
  return {
    source: 'server', kind: 'http', message, stack: null, route: null, traceId: null,
    runId: RUN_ID.test(failure.runId) ? failure.runId : null, release, client: null, userId: failure.userId, count: 1,
    endpoint: null, failure: null, background: true, elapsedMs: null, occurredAt: null,
    fingerprint: fingerprintOf(['server', 'mcp-oauth', message]),
  }
}

/**
 * 员工端语音输入的上游失败（语音输入方案 3.3）：建连、鉴权或中途断开。只记错误码与上游说明，
 * 不含音频、识别文字或 API Key；同一错误码与说明归为一类。
 */
export function speechFailureRecord(
  failure: { code: string; detail: string; userId: string }, release: string | null,
): ErrorRecordInput {
  const message = sanitizeErrorMessage(`502 ${failure.code}：${failure.detail}`)
  return {
    source: 'server', kind: 'http', message, stack: null, route: 'WS /api/workbench/v1/speech/stream', traceId: null,
    runId: null, release, client: null, userId: failure.userId, count: 1,
    endpoint: 'WS /api/workbench/v1/speech/stream', failure: null, background: false, elapsedMs: null, occurredAt: null,
    fingerprint: fingerprintOf(['server', 'speech', failure.code, failure.detail.replace(/\d+/g, '<n>').slice(0, 200)]),
  }
}

export function processFailureRecord(kind: 'uncaughtException' | 'unhandledRejection', error: unknown, release: string | null): ErrorRecordInput {
  const message = sanitizeErrorMessage(error instanceof Error ? `${error.name}: ${error.message}` : String(error))
  const frames = error instanceof Error ? parseServerStackFrames(error.stack) : []
  const stack = frames.length ? formatStackFrames(frames) : null
  return {
    source: 'process', kind: 'uncaught', message, stack, route: kind, traceId: null, runId: null, release,
    client: null, userId: null, count: 1, endpoint: null, failure: null, background: false, elapsedMs: null, occurredAt: null,
    fingerprint: fingerprintOf(['process', kind, message.replace(/\d+/g, '<n>').slice(0, 200), projectFrameKey(frames)]),
  }
}

/**
 * 进程级异常（评审第 1 条）：注册监听器后 Node 不再自动退出，因此同步写 stderr、尽力在
 * 2 秒内入库，然后显式 `process.exit(1)`，由部署的守护进程拉起。重复触发只处理第一次。
 */
export function installProcessFailureHandlers(options: {
  record: (input: ErrorRecordInput) => Promise<void>
  release: string | null
  timeoutMs?: number
  exit?: (code: number) => void
  target?: NodeJS.EventEmitter
}) {
  const target = options.target ?? process
  const exit = options.exit ?? ((code: number) => process.exit(code))
  let handling = false
  const handle = (kind: 'uncaughtException' | 'unhandledRejection') => (error: unknown) => {
    if (handling) return
    handling = true
    const input = processFailureRecord(kind, error, options.release)
    try {
      console.error(JSON.stringify({ event: 'process.failed', kind, message: input.message }))
    } catch {
      // 继续退出。
    }
    const timeout = new Promise<void>(resolve => setTimeout(resolve, options.timeoutMs ?? 2_000).unref?.())
    void Promise.race([options.record(input).catch(() => undefined), timeout]).finally(() => exit(1))
  }
  target.on('uncaughtException', handle('uncaughtException'))
  target.on('unhandledRejection', handle('unhandledRejection'))
}
