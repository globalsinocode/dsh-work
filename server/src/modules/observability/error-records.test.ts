import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'

import {
  ClientErrorReportInvalid,
  clientAddress,
  clientSummary,
  parseClientErrorBatch,
} from './client-error-report.ts'
import {
  maskPersonalData,
  maskQuotedText,
  normalizeForFingerprint,
  parseServerStackFrames,
  projectFrameKey,
  sanitizeErrorMessage,
  sanitizeServerStack,
  sanitizeStack,
} from './error-sanitize.ts'
import { FixedWindowLimiter } from './fixed-window-limiter.ts'
import { installProcessFailureHandlers, mcpOAuthFailureRecord, serverFailureRecord } from './server-failure-records.ts'
import { mkdtemp, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { ERROR_EXPLANATION_KEYS, explainError } from '../../domain/error-explanations.ts'
import { EMPLOYEE_RUN_ERRORS } from '../workbench/application/postgres-conversation-repository.ts'
import { occurrenceExplanation } from './occurrence-explanation.ts'
import { runtimeFailureRecord } from './runtime-failure-records.ts'
import { DIAGNOSTIC_RULE_NAMES } from '../runtime/dsh-diagnostic-rules.ts'
import { createSourceMapStackResolver, decodeSourceMap, originalPosition } from './source-map-resolver.ts'

const traceId = 'trace-http-7c1e9d20-0f3b-4a8e-9b61-5d2c88e4b42a'

test('message sanitizing keeps one line and masks secrets, personal data and URLs', () => {
  const message = sanitizeErrorMessage('请求失败 13800138000 token=abc123 https://example.com/a?q=客户名单\n第二行 secret')
  assert.ok(!message.includes('13800138000'))
  assert.ok(!message.includes('abc123'))
  assert.ok(!message.includes('example.com'))
  assert.ok(!message.includes('第二行'))
  assert.match(message, /\[个人信息\]/)
  assert.equal(sanitizeErrorMessage(''), '未提供错误消息')
  assert.equal(maskPersonalData('没有敏感值'), '没有敏感值')
})

test('stack sanitizing keeps only frame positions and drops everything else', () => {
  const stack = [
    'TypeError: Cannot read properties of undefined (reading \'phone 13800138000\')',
    '    at renderArtifacts (https://work.example.com/assets/ArtifactList-3f2a9c.js?v=1:1:4821)',
    '    at async https://work.example.com/assets/index-9a01bc.js:2:17',
    'some injected line with password=hunter2',
    'loadPage@https://work.example.com/assets/ProjectSpaceView-1d4b0e.js:1:99',
  ].join('\n')
  const result = sanitizeStack(stack)!
  assert.equal(result.split('\n').length, 3)
  assert.match(result, /at renderArtifacts \(ArtifactList-3f2a9c\.js:1:4821\)/)
  assert.match(result, /at loadPage \(ProjectSpaceView-1d4b0e\.js:1:99\)/)
  assert.ok(!result.includes('example.com'))
  assert.ok(!result.includes('13800138000'))
  assert.ok(!result.includes('hunter2'))
  assert.equal(sanitizeStack('no frames here'), null)
})

test('fingerprint normalization ignores ids, numbers and quoted values', () => {
  assert.equal(
    normalizeForFingerprint("Cannot load 'run-1' 42 7c1e9d20-0f3b-4a8e-9b61-5d2c88e4b42a"),
    normalizeForFingerprint("Cannot load 'run-2' 43 11111111-2222-3333-4444-555555555555"),
  )
})

test('client batches are strictly validated', () => {
  const ok = parseClientErrorBatch({ app: 'workbench', reports: [
    { kind: 'render', message: 'boom 13800138000', stack: '    at a (https://x/assets/a-123456.js:1:2)', route: 'conversation', release: '2026.11.26-01', count: 3 },
    { kind: 'api', message: '接口失败', code: 'operation_failed', traceId, route: 'conversation' },
    { kind: 'notice', code: 'forbidden', template: 'project.open', route: 'project-space' },
  ] })
  assert.equal(ok.reports.length, 3)
  assert.equal(ok.reports[0]!.count, 3)
  assert.ok(!ok.reports[0]!.message.includes('13800138000'))
  assert.equal(ok.reports[1]!.traceId, traceId)
  assert.equal(ok.reports[2]!.message, '失败提示 project.open（forbidden）')
  assert.equal(ok.reports[2]!.stack, null)

  const invalid = [
    null, [], { app: 'other', reports: [{ kind: 'render' }] },
    { app: 'workbench', reports: [] },
    { app: 'workbench', reports: [{ kind: 'render' }], extra: 1 },
    { app: 'workbench', reports: [{ kind: 'render', body: 'x' }] },
    { app: 'workbench', reports: [{ kind: 'http' }] },
    { app: 'workbench', reports: [{ kind: 'render', traceId: 'trace-http-not-a-uuid' }] },
    { app: 'workbench', reports: [{ kind: 'render', route: 'https://evil/?q=1' }] },
    { app: 'workbench', reports: [{ kind: 'render', count: 0 }] },
    { app: 'workbench', reports: [{ kind: 'notice', code: 'forbidden', message: '原文：张三的合同' }] },
    { app: 'workbench', reports: [{ kind: 'notice' }] },
    { app: 'workbench', reports: Array.from({ length: 21 }, () => ({ kind: 'render' })) },
  ]
  for (const body of invalid) assert.throws(() => parseClientErrorBatch(body), ClientErrorReportInvalid)
})

test('same problem on another build hash shares a fingerprint; different problems do not', () => {
  const a = parseClientErrorBatch({ app: 'workbench', reports: [{ kind: 'render', message: "Cannot read 'x'", stack: '    at f (https://h/assets/index-aaaaaaaa.js:1:5)' }] })
  const b = parseClientErrorBatch({ app: 'workbench', reports: [{ kind: 'render', message: "Cannot read 'y'", stack: '    at f (https://h/assets/index-bbbbbbbb.js:1:9)' }] })
  const c = parseClientErrorBatch({ app: 'admin', reports: [{ kind: 'render', message: "Cannot read 'x'", stack: '    at f (https://h/assets/index-aaaaaaaa.js:1:5)' }] })
  assert.equal(a.reports[0]!.fingerprint, b.reports[0]!.fingerprint)
  assert.notEqual(a.reports[0]!.fingerprint, c.reports[0]!.fingerprint)
})

test('client summary and address', () => {
  assert.equal(clientSummary('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) AppleWebKit DingTalk/7.5'), '钉钉 iOS')
  assert.equal(clientSummary('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0 Safari/537.36'), 'Chrome 131 / macOS')
  assert.equal(clientSummary(undefined), null)
  const request = (remote: string, realIp?: string) => ({
    socket: { remoteAddress: remote }, headers: realIp ? { 'x-real-ip': realIp, 'x-forwarded-for': '9.9.9.9' } : { 'x-forwarded-for': '9.9.9.9' },
  }) as never
  assert.equal(clientAddress(request('127.0.0.1', '10.1.2.3')), '10.1.2.3')
  assert.equal(clientAddress(request('10.0.0.8', '10.1.2.3')), '10.0.0.8')
  assert.equal(clientAddress(request('::1')), '::1')
})

test('fixed window limiter grants partial batches and resets', () => {
  let now = 0
  const limiter = new FixedWindowLimiter({ limit: 10, windowMs: 1_000, now: () => now })
  assert.equal(limiter.take('a', 6), 6)
  assert.equal(limiter.take('a', 6), 4)
  assert.equal(limiter.take('a', 1), 0)
  assert.equal(limiter.take('b', 1), 1)
  now = 1_000
  assert.equal(limiter.take('a', 3), 3)
  const small = new FixedWindowLimiter({ limit: 1, windowMs: 1_000, maxKeys: 1, now: () => now })
  assert.equal(small.take('x'), 1)
  assert.equal(small.take('y'), 0)
})

test('server failures group by route template and code, and carry the run id from route params', () => {
  const failure = { traceId, method: 'GET', routePath: '/api/workbench/v1/runs/:runId/events', status: 500, code: 'operation_failed',
    errorMessage: 'connect failed password=abc', params: { runId: 'run-123' }, userId: 'U00001' }
  const first = serverFailureRecord(failure, '2026.11.26-01')
  const second = serverFailureRecord({ ...failure, traceId: 'trace-http-other', params: { runId: 'run-456' }, errorMessage: 'other' }, null)
  assert.equal(first.fingerprint, second.fingerprint)
  assert.equal(first.runId, 'run-123')
  assert.equal(first.route, 'GET /api/workbench/v1/runs/:runId/events')
  assert.ok(!first.message.includes('abc'))
  assert.equal(serverFailureRecord({ ...failure, params: {} }, null).runId, null)
})

test('process failure handlers record once and then exit even when recording hangs', async () => {
  const target = new EventEmitter()
  const exits: number[] = []
  const recorded: string[] = []
  const errors = console.error
  console.error = () => undefined
  try {
    installProcessFailureHandlers({
      target, timeoutMs: 20, release: null, exit: code => { exits.push(code) },
      record: async input => { recorded.push(input.message); await new Promise(() => undefined) },
    })
    target.emit('uncaughtException', new Error('boom token=secret-value'))
    target.emit('unhandledRejection', new Error('second'))
    await new Promise(resolve => setTimeout(resolve, 60))
  } finally {
    console.error = errors
  }
  assert.deepEqual(exits, [1])
  assert.equal(recorded.length, 1)
  assert.ok(!recorded[0]!.includes('secret-value'))
})

test('source maps resolve minified positions', () => {
  // 生成 1:0 → src/a.ts 第 3 行第 5 列（名称 load）；生成 1:10 → src/b.ts 第 1 行第 1 列。
  const map = JSON.stringify({ version: 3, sources: ['../src/a.ts', '../src/b.ts'], names: ['load'], mappings: 'AAEIA,UCFJ' })
  const decoded = decodeSourceMap(map)
  assert.deepEqual(originalPosition(decoded, 1, 1), { source: 'src/a.ts', line: 3, column: 5, name: 'load' })
  assert.equal(originalPosition(decoded, 1, 12)?.source, 'src/b.ts')
  assert.equal(originalPosition(decoded, 2, 1), null)
  assert.throws(() => decodeSourceMap('{"version":2}'))
})

test('quoted business text is masked; plain identifiers are kept', () => {
  assert.equal(maskQuotedText('名称“张三的合同”已存在'), '名称“[内容]”已存在')
  assert.equal(maskQuotedText("Cannot read properties of undefined (reading 'artifacts')"), "Cannot read properties of undefined (reading 'artifacts')")
  assert.equal(maskQuotedText('文件 "季度 报表.xlsx" 解析失败'), '文件 "[内容]" 解析失败')
  assert.equal(sanitizeErrorMessage('项目「华东大客户」无权查看'), '项目「[内容]」无权查看')
})

test('source map lookups never leave the source map directory', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'dsh-maps-'))
  const outside = path.join(root, 'outside')
  await mkdir(path.join(root, 'maps', 'v1'), { recursive: true })
  await mkdir(outside, { recursive: true })
  const map = JSON.stringify({ version: 3, sources: ['../src/secret.ts'], names: [], mappings: 'AAAA' })
  await writeFile(path.join(outside, 'a.js.map'), map)
  await writeFile(path.join(root, 'maps', 'v1', 'a.js.map'), map)
  const resolve = createSourceMapStackResolver(path.join(root, 'maps'))
  const stack = '  at f (a.js:1:1)'
  assert.equal((await resolve(stack, '..')).resolved, false)
  assert.equal((await resolve(stack, '../outside')).resolved, false)
  assert.equal((await resolve(stack, 'v1..')).resolved, false)
  assert.equal((await resolve(stack, 'v1')).resolved, true)
})

// EL-E2E-03：接口失败上报的新字段、接口模板与服务端堆栈（错误记录定位优化 EL1、EL4）。
test('api failures carry the endpoint template, failure type, background and timing; raw paths are never kept', () => {
  const seen: string[] = []
  const resolveEndpoint = (method: string, pathname: string) => {
    seen.push(`${method} ${pathname}`)
    return pathname.startsWith('/api/workbench/v1/sessions/') ? '/api/workbench/v1/sessions/:sessionId/runs' : null
  }
  const batch = parseClientErrorBatch({ app: 'workbench', reports: [
    { kind: 'api', message: '网络请求失败', endpoint: { method: 'POST', path: '/sessions/session-9f3/runs' }, failure: 'network', background: true, elapsedMs: 30_000, occurredAt: 1_764_700_000_000 },
    { kind: 'api', message: '网络请求失败', endpoint: { method: 'POST', path: '/sessions/session-other/runs' }, failure: 'network' },
    { kind: 'api', message: '网络请求失败', endpoint: { method: 'POST', path: '/sessions/session-9f3/runs' }, failure: 'timeout' },
    { kind: 'api', message: '接口返回 503', endpoint: { method: 'GET', path: '/unknown/abc' }, failure: 'http', code: 'EXECUTION_CONTAINER_UNAVAILABLE' },
    { kind: 'stream', message: '运行进度实时流断开后未能重连', endpoint: { method: 'POST', path: '/sessions/s/runs' } },
  ] }, { resolveEndpoint })
  const [first, second, timeout, unknown, stream] = batch.reports
  assert.deepEqual(seen.slice(0, 2), ['POST /api/workbench/v1/sessions/session-9f3/runs', 'POST /api/workbench/v1/sessions/session-other/runs'])
  assert.equal(first!.endpoint, 'POST /api/workbench/v1/sessions/:sessionId/runs')
  assert.deepEqual([first!.failure, first!.background, first!.elapsedMs, first!.occurredAt?.getTime()], ['network', true, 30_000, 1_764_700_000_000])
  assert.ok(!JSON.stringify(batch).includes('session-9f3'))
  // 同类：端 + 接口模板 + 错误码（没有时为失败类型）。
  assert.equal(first!.fingerprint, second!.fingerprint)
  assert.notEqual(first!.fingerprint, timeout!.fingerprint)
  assert.equal(unknown!.endpoint, '未登记接口')
  assert.equal(stream!.endpoint, 'POST /api/workbench/v1/sessions/:sessionId/runs')
  assert.deepEqual([second!.background, second!.elapsedMs, second!.occurredAt], [false, null, null])

  const invalid = [
    { kind: 'api', endpoint: { method: 'POST', path: '/sessions/x?q=客户' } },
    { kind: 'api', endpoint: { method: 'TRACE', path: '/sessions' } },
    { kind: 'api', endpoint: { method: 'GET', path: '/sessions', body: 'x' } },
    { kind: 'render', endpoint: { method: 'GET', path: '/sessions' } },
    { kind: 'render', failure: 'network' },
    { kind: 'api', failure: 'lost' },
    { kind: 'api', background: 'yes' },
    { kind: 'api', elapsedMs: -1 },
    { kind: 'api', occurredAt: '2026-12-03' },
  ]
  for (const report of invalid) {
    assert.throws(() => parseClientErrorBatch({ app: 'workbench', reports: [report] }, { resolveEndpoint }), (error: Error) => {
      assert.ok(error instanceof ClientErrorReportInvalid)
      assert.ok(!error.message.includes('客户') && !error.message.includes('/sessions'))
      return true
    })
  }
})

test('server stacks use paths relative to the server root and group by the first project frame without line numbers', () => {
  const root = '/srv/app/server'
  const stack = [
    'TypeError: x is undefined',
    `    at saveFile (file://${root}/src/modules/workbench/files.ts:212:18)`,
    `    at query (${root}/node_modules/postgres/src/query.js:10:2)`,
    `    at scoped (/srv/app/node_modules/@scope/pkg/dist/index.js:1:1)`,
    '    at other (/home/someone/secret-project/tool.js:3:4)',
    '    at process.processTicksAndRejections (node:internal/process/task_queues:95:5)',
  ].join('\n')
  assert.equal(sanitizeServerStack(stack, root), [
    '  at saveFile (src/modules/workbench/files.ts:212:18)',
    '  at query (node_modules/postgres/query.js:10:2)',
    '  at scoped (node_modules/@scope/pkg/index.js:1:1)',
    '  at other (<外部>/tool.js:3:4)',
    '  at process.processTicksAndRejections (node:internal/process/task_queues:95:5)',
  ].join('\n'))
  assert.equal(projectFrameKey(parseServerStackFrames(stack, root)), 'src/modules/workbench/files.ts:saveFile')
  assert.equal(projectFrameKey(parseServerStackFrames(`    at query (${root}/node_modules/postgres/src/query.js:10:2)`, root)), 'node_modules/postgres/query.js:query')

  const failure = { traceId, method: 'POST', routePath: '/api/workbench/v1/sessions/:sessionId/files', status: 500, code: 'operation_failed',
    errorMessage: 'x is undefined', params: {}, userId: 'U00001', errorName: 'TypeError' }
  const real = (line: number) => `TypeError: x\n    at saveFile (${new URL('../../../', import.meta.url).pathname}src/modules/workbench/files.ts:${line}:1)`
  const a = serverFailureRecord({ ...failure, stack: real(10) }, null)
  const b = serverFailureRecord({ ...failure, stack: real(99) }, null)
  const typed = serverFailureRecord({ ...failure, code: 'EXECUTION_CONTAINER_UNAVAILABLE', status: 503, errorName: undefined }, null)
  assert.equal(a.fingerprint, b.fingerprint)
  assert.notEqual(a.fingerprint, serverFailureRecord({ ...failure }, null).fingerprint)
  assert.match(a.stack!, /^ {2}at saveFile \(src\/modules\/workbench\/files\.ts:10:1\)$/)
  assert.match(a.message, /^500 operation_failed：TypeError: x is undefined/)
  assert.equal(a.endpoint, 'POST /api/workbench/v1/sessions/:sessionId/files')
  assert.equal(typed.stack, null)
  assert.equal(serverFailureRecord({ ...failure, errorName: 'Bad name!' }, null).message.includes('Bad name'), false)
})

test('every endpoint with a display name is a registered route', async () => {
  const { Router } = await import('../../http/router.ts')
  const { registerConversationRoutes } = await import('../../http/workbench/conversation-routes.ts')
  const { registerContentRoutes } = await import('../../http/workbench/content-routes.ts')
  const { registerConversationDeletionRoutes } = await import('../../http/workbench/conversation-deletion-routes.ts')
  const { ENDPOINT_NAMES } = await import('./endpoint-names.ts')
  const router = new Router()
  const stub = {} as never
  registerConversationRoutes(router, stub, stub, stub, stub, stub)
  registerContentRoutes(router, stub, stub)
  registerConversationDeletionRoutes(router, stub)
  const registered = new Set(router.listRoutes().map(route => `${route.method} ${route.path}`))
  for (const endpoint of Object.keys(ENDPOINT_NAMES)) assert.ok(registered.has(endpoint), `${endpoint} 未注册`)
  const [method, template] = 'POST /api/workbench/v1/sessions/:sessionId/runs'.split(' ') as [string, string]
  assert.equal(router.matchTemplate(method, '/api/workbench/v1/sessions/session-1/runs'), template)
  assert.equal(router.matchTemplate('GET', '/api/workbench/v1/no-such-route'), null)
})

test('failure notices carry the original error: code with endpoint, network failure type, or script error name', () => {
  const resolveEndpoint = (_method: string, pathname: string) => pathname.startsWith('/api/workbench/v1/sessions/') ? '/api/workbench/v1/sessions/:sessionId/runs' : null
  const batch = parseClientErrorBatch({ app: 'workbench', reports: [
    { kind: 'notice', template: '发送消息', code: 'forbidden', traceId, endpoint: { method: 'POST', path: '/sessions/s-1/runs' }, route: 'conversation' },
    { kind: 'notice', template: '发送消息', failure: 'network', endpoint: { method: 'POST', path: '/sessions/s-2/runs' }, route: 'conversation' },
    { kind: 'notice', template: '发送消息', failure: 'network', endpoint: { method: 'POST', path: '/sessions/s-3/runs' }, route: 'conversation' },
    { kind: 'notice', template: '发送消息', errorName: 'TypeError', route: 'conversation' },
    { kind: 'notice', template: '发送消息', errorName: 'RangeError', route: 'conversation' },
    // 旧版本页面仍可能只报 client_failure。
    { kind: 'notice', template: '发送消息', code: 'client_failure', route: 'conversation' },
  ] }, { resolveEndpoint })
  const [api, network, network2, script, script2, legacy] = batch.reports
  assert.deepEqual([api!.message, api!.endpoint, api!.traceId], ['失败提示 发送消息（forbidden）', 'POST /api/workbench/v1/sessions/:sessionId/runs', traceId])
  assert.deepEqual([network!.message, network!.failure, network!.endpoint], ['失败提示 发送消息（网络失败）', 'network', 'POST /api/workbench/v1/sessions/:sessionId/runs'])
  assert.equal(script!.message, '失败提示 发送消息（脚本异常 TypeError）')
  assert.equal(legacy!.message, '失败提示 发送消息（client_failure）')
  // 同类：页面 + 动作 + 错误码或原因类型（脚本异常不区分类型名）。
  assert.equal(network!.fingerprint, network2!.fingerprint)
  assert.equal(script!.fingerprint, script2!.fingerprint)
  assert.notEqual(network!.fingerprint, script!.fingerprint)
  assert.ok(!JSON.stringify(batch).includes('s-2'))

  const invalid = [
    { kind: 'notice', template: '发送消息' },
    { kind: 'notice', template: '发送消息', code: 'forbidden', failure: 'network' },
    { kind: 'notice', template: '发送消息', failure: 'http' },
    { kind: 'notice', template: '发送消息', errorName: 'TypeError: 张三' },
    { kind: 'render', errorName: 'TypeError' },
    { kind: 'notice', template: '发送消息', failure: 'constructor' },
    { kind: 'notice', template: '发送消息', failure: 'toString' },
  ]
  for (const report of invalid) assert.throws(() => parseClientErrorBatch({ app: 'workbench', reports: [report] }), ClientErrorReportInvalid)
})

test('every run failure code the platform emits has an explanation', async () => {
  // 从实际产生失败的代码中收集错误码，而不是手写清单：运行时适配器、运行编排与模型网关。
  const sources = [
    'src/modules/runtime/dsh-acp-runtime-adapter.ts',
    'src/modules/runtime/attempt-execution-containers.ts',
    'src/modules/model-gateway/model-gateway-failure.ts',
    ...(await readdir(new URL('../run/', import.meta.url))).filter(name => name.endsWith('.ts') && !name.includes('.test.')).map(name => `src/modules/run/${name}`),
    ...(await readdir(new URL('../run/orchestration/', import.meta.url))).filter(name => name.endsWith('.ts') && !name.includes('.test.')).map(name => `src/modules/run/orchestration/${name}`),
  ]
  const codes = new Set<string>()
  for (const source of sources) {
    const text = await readFile(new URL(`../../../${source}`, import.meta.url), 'utf8')
    for (const match of text.matchAll(/'((?:RUN|RUNTIME|MODEL|TOOL|NETWORK|SERVICE|EXECUTION|AUTHORIZATION|BACKGROUND|AUTOMATION|CONNECTOR)_[A-Z0-9_]+)'/g)) {
      codes.add(match[1]!)
    }
  }
  assert.ok(codes.size >= 20, `只收集到 ${codes.size} 个错误码`)
  // 员工端失败提示登记过的错误码也都要有管理端说明。
  for (const code of Object.keys(EMPLOYEE_RUN_ERRORS)) codes.add(code)
  const missing = [...codes].filter(code => !explainError(code)).sort()
  assert.deepEqual(missing, [])
  for (const key of ['CANCELLED', 'EMPTY_ANSWER', 'UNKNOWN', 'failure:network', 'failure:timeout', 'failure:offline', 'kind:render', 'kind:uncaught']) {
    assert.ok(explainError(key), key)
  }
  assert.equal(explainError('NOT_A_CODE'), null)
  assert.equal(explainError('constructor'), null)
  assert.equal(explainError('EXECUTION_CONTAINER_UNAVAILABLE')!.health, true)
  assert.ok(explainError('MODEL_CREDENTIAL_INVALID')!.links.every(link => link.path.startsWith('/')))
})

test('every 5xx API error code the server throws has an explanation', async () => {
  // 5xx 接口错误会进错误记录：扫描服务端源码中所有 `RequestError(5xx, 'CODE'`，避免新增错误码只显示“暂无说明”。
  const root = new URL('../../', import.meta.url)
  const files = (await readdir(root, { recursive: true }))
    .filter(name => name.endsWith('.ts') && !name.includes('.test.') && !name.startsWith('testing'))
  const codes = new Set<string>()
  for (const name of files) {
    const text = await readFile(new URL(name, root), 'utf8')
    for (const match of text.matchAll(/RequestError\(\s*5\d\d\s*,\s*'([A-Za-z0-9_]+)'/g)) codes.add(match[1]!)
  }
  assert.ok(codes.size >= 5, `只收集到 ${codes.size} 个错误码`)
  assert.deepEqual([...codes].filter(code => !explainError(code)).sort(), [])
})

test('a run failure record keeps only structured DSH fields and whitelisted rule matches (EL8)', () => {
  const record = runtimeFailureRecord({
    runId: 'run-el8', userId: 'U00001', errorCode: 'RUNTIME_EXECUTION_FAILED', rpcCode: -32603, category: 'internal',
    exitCode: null, exitSignal: null,
    rules: [
      { rule: 'fs_permission_denied', value: '报价单.xlsx' },
      { rule: 'connection_refused', value: '5432' },
      { rule: 'free_text', value: 'should not pass' },
      { rule: 'fs_not_found', value: '/etc/passwd' },
      { rule: 'module_not_found', value: '13800138000.js' },
    ],
  }, '2026.12.03-01')!
  assert.equal(record.source, 'runtime')
  assert.equal(record.kind, 'run')
  assert.equal(record.message, '运行时执行失败 · 文件无权限')
  assert.equal(record.traceId, null)
  assert.equal(record.runId, 'run-el8')
  assert.deepEqual(record.diagnostic, {
    rpcCode: -32603, category: 'internal', exitCode: null, exitSignal: null,
    rules: [
      { rule: 'fs_permission_denied', value: '报价单.xlsx' },
      { rule: 'connection_refused', value: '5432' },
      { rule: 'fs_not_found', value: null },
      { rule: 'module_not_found', value: '[个人信息].js' },
    ],
  })
  assert.ok(Buffer.byteLength(JSON.stringify(record.diagnostic)) <= 2048)
  // 指纹：错误码 + 第一条规则；没有规则时取 DSH 错误分类，再没有时取 JSON-RPC 错误码。
  const base = { runId: 'run-el8', userId: null, errorCode: 'RUNTIME_EXECUTION_FAILED', rpcCode: -32603, exitCode: null, exitSignal: null }
  const byRule = runtimeFailureRecord({ ...base, category: 'internal', rules: [{ rule: 'fs_permission_denied', value: 'a.txt' }] }, null)!
  const byRuleOther = runtimeFailureRecord({ ...base, category: 'other', rules: [{ rule: 'fs_permission_denied', value: 'b.txt' }] }, null)!
  const byCategory = runtimeFailureRecord({ ...base, category: 'internal', rules: [] }, null)!
  const byRpc = runtimeFailureRecord({ ...base, category: null, rules: [] }, null)!
  assert.equal(byRule.fingerprint, byRuleOther.fingerprint)
  assert.equal(new Set([byRule.fingerprint, byCategory.fingerprint, byRpc.fingerprint]).size, 3)
  // 非法值不入库。
  const odd = runtimeFailureRecord({ ...base, errorCode: 'bad code!', category: 'Bad Category', rpcCode: 1.5, exitCode: 999, exitSignal: 'kill', rules: [] }, null)!
  assert.deepEqual(odd.diagnostic, { rpcCode: null, category: null, exitCode: null, exitSignal: null, rules: [] })
  assert.equal(odd.message, '未记录原因')
  assert.equal(runtimeFailureRecord({ ...base, runId: 'bad id', category: null, rules: [] }, null), null)
})

test('every DSH diagnostic rule has an explanation (EL8)', () => {
  for (const name of DIAGNOSTIC_RULE_NAMES) {
    const explanation = explainError(`rule:${name}`)
    assert.ok(explanation, name)
    assert.ok(explanation.name && explanation.cause && explanation.advice, name)
  }
})

test('an error record is explained by the server code first, then the browser code, failure type or kind', () => {
  const server = { side: 'server' as const, kind: 'http' as const, message: '503 EXECUTION_CONTAINER_UNAVAILABLE：执行容器不可用', failure: null }
  const api = { side: 'browser' as const, kind: 'api' as const, message: '接口返回 503 (EXECUTION_CONTAINER_UNAVAILABLE)', failure: 'http' as const }
  const network = { side: 'browser' as const, kind: 'api' as const, message: '网络请求失败', failure: 'network' as const }
  const notice = { side: 'browser' as const, kind: 'notice' as const, message: '失败提示 打开项目（forbidden）', failure: null }
  const scriptNotice = { side: 'browser' as const, kind: 'notice' as const, message: '失败提示 发送消息（脚本异常 TypeError）', failure: null }
  assert.deepEqual(occurrenceExplanation({ kind: 'http', failure: 'http' }, [server, api]), { key: 'EXECUTION_CONTAINER_UNAVAILABLE', code: 'EXECUTION_CONTAINER_UNAVAILABLE' })
  assert.deepEqual(occurrenceExplanation({ kind: 'api', failure: 'http' }, [api]), { key: 'EXECUTION_CONTAINER_UNAVAILABLE', code: 'EXECUTION_CONTAINER_UNAVAILABLE' })
  assert.deepEqual(occurrenceExplanation({ kind: 'api', failure: 'network' }, [network]), { key: 'failure:network', code: null })
  assert.deepEqual(occurrenceExplanation({ kind: 'notice', failure: null }, [notice]), { key: 'forbidden', code: 'forbidden' })
  assert.deepEqual(occurrenceExplanation({ kind: 'notice', failure: null }, [scriptNotice]), { key: 'kind:script', code: null })
  assert.deepEqual(occurrenceExplanation({ kind: 'render', failure: null }, []), { key: 'kind:render', code: null })
})

test('失败分层：平台、模型或工具、权限审批三层，只有服务停止或重启中断标明会自动重试', () => {
  assert.equal(explainError('SERVICE_RESTARTED')?.layer, 'platform')
  const interrupted = ['SERVICE_RESTARTED', 'SERVICE_SHUTDOWN']
  for (const key of interrupted) assert.match(explainError(key)?.autoRetry ?? '', /自动重试一次/, key)
  assert.equal(explainError('RUNTIME_WORKER_CRASH')?.layer, 'platform')
  assert.equal(explainError('MODEL_QUOTA_EXHAUSTED')?.layer, 'model_tool')
  assert.equal(explainError('TOOL_TIMEOUT')?.layer, 'model_tool')
  assert.equal(explainError('APPROVAL_REJECTED')?.layer, 'policy')
  // 原因不确定、接口与浏览器类不分层。
  for (const key of ['RUN_TIMEOUT', 'EMPTY_ANSWER', 'UNKNOWN', 'internal_error', 'failure:network']) {
    assert.equal(explainError(key)?.layer, null, key)
  }
  for (const key of ERROR_EXPLANATION_KEYS.filter(item => !interrupted.includes(item))) {
    assert.equal(explainError(key)?.autoRetry, null, key)
  }
})

test('MCP 员工 OAuth 的启动前失败：关联运行，能按错误码查到说明，不同员工归为同类', () => {
  const failure = { code: 'MCP_OAUTH_CLIENT_REJECTED', message: 'Notion 的授权服务器拒绝了平台的 OAuth 客户端（invalid_client）', userId: 'user-1', runId: 'run-1' }
  const record = mcpOAuthFailureRecord(failure, null)
  assert.deepEqual([record.source, record.runId, record.userId], ['server', 'run-1', 'user-1'])
  assert.equal(occurrenceExplanation({ kind: 'http', failure: null }, [{ side: 'server', kind: record.kind, message: record.message, failure: null }]).code, 'MCP_OAUTH_CLIENT_REJECTED')
  assert.equal(mcpOAuthFailureRecord({ ...failure, userId: 'user-2', runId: 'run-2' }, null).fingerprint, record.fingerprint)
})
