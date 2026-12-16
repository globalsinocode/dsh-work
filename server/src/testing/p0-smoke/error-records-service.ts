import { buildContextReceipt } from '../../domain/context-receipt.ts'
import { errorLabel, explainError } from '../../domain/error-explanations.ts'
import {
  ERROR_RANGE_DAYS,
  type ErrorLookupResult,
  type ErrorOccurrenceDetail,
  type ErrorOccurrenceFilter,
  type ErrorOccurrencePage,
  type ErrorRange,
  type ErrorRecordsQueryPort,
  type RunProblem,
  type RunProblemDetail,
  type RunProblemFilter,
  type RunProblemPage,
  type RunDiagnostic,
} from '../../domain/error-records.ts'
import { endpointName } from '../../modules/observability/endpoint-names.ts'
import { occurrenceExplanation } from '../../modules/observability/occurrence-explanation.ts'

/**
 * P0 冒烟的错误记录（EL-E2E-01、EL-E2E-02、EL-E2E-04）：确定性内存数据，已按合并后的
 * 逐条结果给出，不代表真实口径；合并、分页、去重与关联口径由 error-records.integration.test.ts 覆盖。
 */
export const SMOKE_TRACE_ID = 'trace-http-7c1e9d20-0f3b-4a8e-9b61-5d2c88e4b42a'
// 冒烟数据中真实存在的运行，Session 列表可按它定位（EL-E2E-02）。
export const SMOKE_RUN_ID = 'run-260828-002'

const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString()

type SmokeOccurrence = ErrorOccurrenceDetail & { hoursAgo: number }

const UA_MAC = 'Chrome 131 / macOS'
function occurrence(input: Partial<ErrorOccurrenceDetail> & Pick<ErrorOccurrenceDetail, 'id' | 'kind' | 'message' | 'groupId' | 'sources'> & { hoursAgo: number }): SmokeOccurrence {
  const occurredAt = hoursAgo(input.hoursAgo)
  return {
    notice: false, noticeOnly: false, endpoint: null, endpointName: null, failure: null, background: false, elapsedMs: null,
    userId: 'U00001', userName: '林岚', client: UA_MAC, route: 'conversation', release: '2026.12.03-01',
    traceId: null, runId: null, repeatCount: 1, parts: [], stack: null, stackResolved: false, sameGroupCount: 1,
    code: null, explanation: null,
    ...input,
    occurredAt,
    cursor: `${Date.parse(occurredAt) * 1000}:${input.id}`,
  }
}

const RUNS = 'POST /api/workbench/v1/sessions/:sessionId/runs'
const EVENTS = 'GET /api/workbench/v1/runs/:runId/events'
const UPLOAD = 'POST /api/workbench/v1/sessions/:sessionId/files'

const occurrences: SmokeOccurrence[] = [
  occurrence({
    id: 'erro-smoke-network', hoursAgo: 0.5, sources: ['workbench'], kind: 'api', message: '网络请求失败', groupId: 'err-smoke-network',
    endpoint: RUNS, endpointName: endpointName(RUNS), failure: 'network', background: true, elapsedMs: 30_412, repeatCount: 3,
  }),
  occurrence({
    id: 'erro-smoke-503', hoursAgo: 1, sources: ['workbench', 'server'], kind: 'http', notice: true, groupId: 'err-smoke-503',
    message: '503 EXECUTION_CONTAINER_UNAVAILABLE：执行容器不可用', endpoint: EVENTS, endpointName: endpointName(EVENTS),
    failure: 'http', elapsedMs: 412, traceId: SMOKE_TRACE_ID, runId: SMOKE_RUN_ID, sameGroupCount: 2,
    parts: [
      { id: 'erro-smoke-503', side: 'server', source: 'server', kind: 'http', occurredAt: hoursAgo(1), message: '503 EXECUTION_CONTAINER_UNAVAILABLE：执行容器不可用', endpoint: EVENTS, failure: null, elapsedMs: null, background: false, route: EVENTS },
      { id: 'erro-smoke-503-browser', side: 'browser', source: 'workbench', kind: 'api', occurredAt: hoursAgo(1), message: '接口返回 503', endpoint: EVENTS, failure: 'http', elapsedMs: 412, background: false, route: 'conversation' },
      { id: 'erro-smoke-503-notice', side: 'browser', source: 'workbench', kind: 'notice', occurredAt: hoursAgo(1), message: '失败提示 发送消息（EXECUTION_CONTAINER_UNAVAILABLE）', endpoint: null, failure: null, elapsedMs: null, background: false, route: 'conversation' },
    ],
  }),
  occurrence({
    id: 'erro-smoke-503-earlier', hoursAgo: 20, sources: ['server'], kind: 'http', groupId: 'err-smoke-503', userId: 'U00002', userName: '赵宁',
    message: '503 EXECUTION_CONTAINER_UNAVAILABLE：执行容器不可用', endpoint: EVENTS, endpointName: endpointName(EVENTS), client: null, route: EVENTS,
    traceId: 'trace-http-1b2c3d4e-0f3b-4a8e-9b61-5d2c88e4b42a', sameGroupCount: 2,
  }),
  occurrence({
    id: 'erro-smoke-unexpected', hoursAgo: 2, sources: ['server'], kind: 'http', groupId: 'err-smoke-unexpected', userId: 'U00003', userName: '周航',
    message: "500 operation_failed：TypeError: Cannot read properties of undefined (reading 'size')", endpoint: UPLOAD, endpointName: endpointName(UPLOAD),
    client: null, route: UPLOAD, traceId: 'trace-http-9a8b7c6d-0f3b-4a8e-9b61-5d2c88e4b42a',
    stack: '  at saveSessionFile (src/modules/workbench/files.ts:212:18)\n  at handler (src/http/workbench/content-routes.ts:296:5)\n  at Router.handle (src/http/router.ts:168:28)',
  }),
  occurrence({
    id: 'erro-smoke-admin', hoursAgo: 3, sources: ['admin'], kind: 'api', message: '网络请求失败', groupId: 'err-smoke-admin',
    userId: 'admin-001', userName: '平台管理员', route: 'skills', endpoint: 'GET /api/admin/v1/skills', failure: 'timeout', elapsedMs: 30_000,
  }),
  occurrence({
    id: 'erro-smoke-offline', hoursAgo: 4, sources: ['workbench'], kind: 'api', message: '网络请求失败', groupId: 'err-smoke-offline',
    userId: 'U00004', userName: '马骏', client: '钉钉 iOS', endpoint: RUNS, endpointName: endpointName(RUNS), failure: 'offline',
  }),
  occurrence({
    id: 'erro-smoke-notice', hoursAgo: 5, sources: ['workbench'], kind: 'notice', notice: true, noticeOnly: true, groupId: 'err-smoke-notice',
    userId: 'U00004', userName: '马骏', client: '钉钉 iOS', route: 'project-space', message: '失败提示 打开项目（forbidden）',
  }),
  occurrence({
    id: 'erro-smoke-render', hoursAgo: 6, sources: ['workbench'], kind: 'render', groupId: 'err-smoke-render', sameGroupCount: 2,
    message: "TypeError: Cannot read properties of undefined (reading 'artifacts')", repeatCount: 2,
    stack: '  at renderArtifacts (src/components/ArtifactList.vue:48:22)\n  at setup (src/views/ConversationView.vue:312:9)', stackResolved: true,
  }),
  occurrence({
    id: 'erro-smoke-render-2', hoursAgo: 30, sources: ['workbench'], kind: 'render', groupId: 'err-smoke-render', sameGroupCount: 2,
    userId: 'U00002', userName: '赵宁', client: '钉钉 iOS', message: "TypeError: Cannot read properties of undefined (reading 'artifacts')",
  }),
  occurrence({
    id: 'erro-smoke-dingtalk', hoursAgo: 8, sources: ['workbench'], kind: 'script', groupId: 'err-smoke-dingtalk',
    userId: null, userName: null, client: '钉钉 Android', route: 'dingtalk-login', message: 'Error: requestAuthCode fail (errorCode 7)',
  }),
]

function matches(item: SmokeOccurrence, filter: ErrorOccurrenceFilter) {
  if (item.hoursAgo > ERROR_RANGE_DAYS[filter.range] * 24) return false
  if (filter.source && !item.sources.includes(filter.source)) return false
  if (filter.groupId && item.groupId !== filter.groupId) return false
  const q = filter.q?.trim()
  if (q) {
    const runId = q.startsWith('trace-') && !q.startsWith('trace-http-') ? q.slice('trace-'.length) : q
    const path = item.endpoint?.split(' ')[1] ?? ''
    if (!(item.traceId === q || item.runId === q || item.runId === runId || (item.userName ?? '').startsWith(q)
      || (item.endpoint ?? '').startsWith(q) || path.startsWith(q) || (item.endpointName ?? '').startsWith(q))) return false
  }
  return true
}

type SmokeRunProblem = RunProblem & { hoursAgo: number }

function runProblem(input: Omit<RunProblem, 'occurredAt' | 'cursor' | 'label' | 'timeoutPhase' | 'cancelCause' | 'lastTool' | 'sessionId' | 'rule'> & Partial<Pick<RunProblem, 'timeoutPhase' | 'cancelCause' | 'lastTool' | 'sessionId' | 'rule'>> & { hoursAgo: number }): SmokeRunProblem {
  const occurredAt = hoursAgo(input.hoursAgo)
  return {
    sessionId: 'session-smoke-run-problem', timeoutPhase: null, cancelCause: null, lastTool: null, rule: null,
    ...input, label: errorLabel(input.code), occurredAt, cursor: `${Date.parse(occurredAt) * 1000}:${input.runId}`,
  }
}

// 运行问题（EL-E2E-04）：四类原因与三种入口各有覆盖，SMOKE_RUN_ID 为一次执行中超时。
const runProblems: SmokeRunProblem[] = [
  runProblem({
    runId: SMOKE_RUN_ID, hoursAgo: 1, userId: 'U00001', userName: '林岚', agentName: '合同审阅助手', entry: 'personal',
    reason: 'timeout', code: 'RUN_TIMEOUT', elapsedMs: 301_500, timeoutPhase: 'execution', lastTool: { name: 'bash', status: 'running' },
  }),
  runProblem({
    runId: 'run-smoke-runtime-failed', hoursAgo: 5, userId: 'U00002', userName: '赵宁', agentName: '文件分析', entry: 'project',
    reason: 'failed', code: 'RUNTIME_EXECUTION_FAILED', elapsedMs: 1_375, rule: { name: 'fs_permission_denied', label: '文件无权限' },
  }),
  runProblem({
    runId: 'run-smoke-cancelled', hoursAgo: 8, userId: 'U00001', userName: '林岚', agentName: '数据分析', entry: 'personal',
    reason: 'cancelled', code: 'CANCELLED', elapsedMs: 130_000, cancelCause: 'user', lastTool: { name: 'bash', status: 'running' },
  }),
  runProblem({
    runId: 'run-smoke-empty', hoursAgo: 26, userId: 'U00002', userName: '赵宁', agentName: '文件分析', entry: 'automation',
    reason: 'empty', code: 'EMPTY_ANSWER', elapsedMs: 32_000, lastTool: { name: 'bash', status: 'denied' },
  }),
  runProblem({
    runId: 'run-smoke-model', hoursAgo: 30, userId: 'U00001', userName: '林岚', agentName: '通用助手', entry: 'routine',
    reason: 'failed', code: 'MODEL_INVOCATION_FAILED', elapsedMs: 6_200,
  }),
  runProblem({
    runId: 'run-smoke-setup-timeout', hoursAgo: 50, userId: 'U00002', userName: '赵宁', agentName: '数据分析', entry: 'personal',
    reason: 'timeout', code: 'RUN_TIMEOUT', elapsedMs: 120_000, timeoutPhase: 'setup',
  }),
]

// DSH 失败信息（EL8）：运行时执行失败的那次命中“文件无权限”规则。
const runDiagnostics: Record<string, RunDiagnostic> = {
  'run-smoke-runtime-failed': {
    rpcCode: -32603, category: 'internal', exitCode: null, exitSignal: null,
    rules: [{ rule: 'fs_permission_denied', label: '文件无权限', value: '报价单.xlsx' }],
  },
}

export class SmokeErrorRecordsService implements ErrorRecordsQueryPort {
  async listOccurrences(filter: ErrorOccurrenceFilter): Promise<ErrorOccurrencePage> {
    const matched = occurrences.filter(item => matches(item, filter)).sort((a, b) => a.hoursAgo - b.hoursAgo)
    const visible = matched
      .filter(item => filter.includeOffline || item.failure !== 'offline')
      .filter(item => filter.includeNotice || !item.noticeOnly)
    return {
      items: visible.map(({ hoursAgo: _hours, parts: _parts, stack: _stack, stackResolved: _resolved, sameGroupCount: _same, ...item }) => item),
      nextCursor: null,
      hidden: {
        offline: filter.includeOffline ? 0 : matched.filter(item => item.failure === 'offline').length,
        notice: filter.includeNotice ? 0 : matched.filter(item => item.noticeOnly).length,
      },
    }
  }

  async getOccurrence(id: string): Promise<ErrorOccurrenceDetail | null> {
    const item = occurrences.find(candidate => candidate.id === id)
    if (!item) return null
    const { hoursAgo: _hours, ...detail } = item
    const parts = detail.parts.length ? detail.parts : [{
      id: detail.id, side: detail.sources.includes('server') ? 'server' as const : 'browser' as const,
      source: detail.sources.includes('server') ? 'server' as const : detail.sources[0]!, kind: detail.kind, occurredAt: detail.occurredAt,
      message: detail.message, endpoint: detail.endpoint, failure: detail.failure, elapsedMs: detail.elapsedMs, background: detail.background, route: detail.route,
    }]
    const explained = occurrenceExplanation(detail, parts)
    return { ...detail, parts, code: explained.code, explanation: explainError(explained.key) }
  }

  async listRunProblems(filter: RunProblemFilter): Promise<RunProblemPage> {
    const inRange = runProblems.filter(item => item.hoursAgo <= ERROR_RANGE_DAYS[filter.range] * 24)
    const runId = filter.q === SMOKE_TRACE_ID ? SMOKE_RUN_ID : filter.q?.startsWith('trace-') ? filter.q.slice('trace-'.length) : filter.q
    const items = inRange
      .filter(item => (!filter.reason || item.reason === filter.reason) && (!filter.code || item.code === filter.code)
        && (!filter.rule || item.rule?.name === filter.rule) && (!runId || item.runId === runId))
      .map(({ hoursAgo: _hours, ...item }) => item)
    const count = (reason: RunProblem['reason']) => inRange.filter(item => item.reason === reason).length
    return {
      summary: { totalRuns: 240, failed: count('failed'), timedOut: count('timeout'), cancelled: count('cancelled'), emptyAnswer: count('empty') },
      items,
      nextCursor: null,
    }
  }

  async getRunProblem(runId: string, range: ErrorRange): Promise<RunProblemDetail | null> {
    const item = runProblems.find(candidate => candidate.runId === runId)
    if (!item) return null
    const { hoursAgo: _hours, ...problem } = item
    const sameCodeCount = runProblems.filter(candidate => (item.rule ? candidate.rule?.name === item.rule.name : candidate.code === item.code)
      && candidate.hoursAgo <= ERROR_RANGE_DAYS[range] * 24).length
    return {
      ...problem, explanation: explainError(problem.code), sameCodeCount, errorCount: runId === SMOKE_RUN_ID ? 1 : 0,
      diagnostic: runDiagnostics[runId] ?? null, ruleExplanation: problem.rule ? explainError(`rule:${problem.rule.name}`) : null,
      contextReceipt: runId === SMOKE_RUN_ID ? smokeContextReceipt : null,
    }
  }

  async lookup(query: string): Promise<ErrorLookupResult> {
    const value = query.trim()
    const run = { runId: SMOKE_RUN_ID, status: 'failed', errorCode: 'RUN_TIMEOUT', agentName: '合同审阅助手', requestedBy: '林岚', createdAt: hoursAgo(1) }
    const merged = occurrences[1]!
    const sample = {
      occurredAt: merged.occurredAt, userId: merged.userId, userName: merged.userName, route: merged.route, client: merged.client,
      release: merged.release, traceId: merged.traceId, runId: merged.runId, repeatCount: 1, groupId: merged.groupId, message: merged.message,
    }
    if (value === SMOKE_TRACE_ID) {
      return { query: value, kind: 'trace', serverFailures: [sample], clientReports: [{ ...sample, source: 'workbench' }], runs: [run] }
    }
    if (value === SMOKE_RUN_ID || value === `trace-${SMOKE_RUN_ID}`) {
      return { query: value, kind: 'run', serverFailures: [sample], clientReports: [], runs: [run] }
    }
    return { query: value, kind: 'unknown', serverFailures: [], clientReports: [], runs: [] }
  }
}

/** 冒烟数据的上下文回执：经 `buildContextReceipt` 生成，与真实投影同一口径。 */
const smokeContextReceipt = buildContextReceipt({
  attemptId: `attempt-${SMOKE_RUN_ID}`,
  manifestSha256: 'a'.repeat(64),
  activatedSkills: new Set(['skill-contract-review@1.2.0']),
  manifest: {
    agent_configuration: {
      system_prompt: '你是合同审阅助手。',
      skill_instructions: [
        { id: 'skill-contract-review', name: '合同审阅', version: '1.2.0', instructions: '审阅要点', instructions_sha256: 'b'.repeat(64) },
        { id: 'skill-pdf', name: 'PDF 处理', version: '0.3.0', instructions: '处理 PDF', instructions_sha256: 'c'.repeat(64) },
      ],
    },
    input: {
      message: '帮我看看这份合同的付款条款',
      conversation_history: [{ role: 'user', content: '你好' }, { role: 'assistant', content: '你好，有什么可以帮你？' }],
      file_mounts: [{ media_type: 'application/pdf', content: '合同正文', content_sha256: 'd'.repeat(64) }],
    },
    knowledge_context: [{ title: '采购付款制度', version: '2026 版', excerpt: '付款节点', contentChecksum: 'e'.repeat(64) }],
    memory_context: [{ title: '合同审阅经验', kind: 'experience', visibility: 'organization', version: 3, excerpt: '先看违约条款', contentDigest: 'f'.repeat(64) }],
  },
})
