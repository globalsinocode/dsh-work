import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, request as httpRequest, type IncomingMessage } from 'node:http'
import { test, type TestContext } from 'node:test'

import type { DatabaseClient } from '../infrastructure/postgres/database.ts'
import { IdentityAccessError, resolveRequestOrigin } from '../modules/identity/request-security.ts'
import { loadIdentityConfiguration } from '../modules/identity/config.ts'
import { LocalAuthService } from '../modules/identity/local-auth-service.ts'
import { registerLocalAuthRoutes } from './local-auth-routes.ts'
import { classifyHttpError, Router } from './router.ts'

/** 不经过真实 socket 的 421 诊断断言：只构造 resolveRequestOrigin 需要的 headers/socket。 */
function originFailure(headers: Record<string, string | string[] | undefined>, allowedOrigins = ['http://localhost:4174']) {
  const request = { headers, socket: { encrypted: false } } as unknown as IncomingMessage
  try {
    resolveRequestOrigin(request, { allowedOrigins })
    assert.fail('expected origin rejection')
  } catch (error) {
    assert.ok(error instanceof IdentityAccessError)
    assert.equal(error.status, 421)
    return error
  }
}

/** Real origin validation, no credentials, database or network stub for the decision. */
function originRouter() {
  const configuration = loadIdentityConfiguration({
    NODE_ENV: 'development',
    DSH_WORK_SESSION_SECRET: 'origin-test-only-session-key-with-32-characters', DSH_WORK_COOKIE_SECURE: 'false',
    DSH_WORK_WORKBENCH_ORIGINS: 'http://localhost:4174',
    DSH_WORK_ADMIN_ORIGINS: 'http://localhost:4180',
  })
  // Origin rejection must happen before any database call.
  const database = new Proxy(() => { throw new Error('unexpected database call') }, {
    get() { throw new Error('unexpected database access') },
  }) as unknown as DatabaseClient
  const router = new Router()
  registerLocalAuthRoutes(router, new LocalAuthService(configuration, database))
  return router
}

interface FailureLog {
  level: 'error' | 'warn'
  raw: string
  record: {
    event: string
    at: string
    status: number
    code: string
    diagnostics: Record<string, string | number | boolean>
  }
}

/** 421/4xx failures now use console.warn; capture both levels so a wrong level fails loudly. */
function captureFailureLogs(t: TestContext) {
  const lines: Array<{ level: 'error' | 'warn'; raw: string }> = []
  t.mock.method(console, 'error', (...args: unknown[]) => { lines.push({ level: 'error', raw: String(args[0]) }) })
  t.mock.method(console, 'warn', (...args: unknown[]) => { lines.push({ level: 'warn', raw: String(args[0]) }) })
  return (): FailureLog[] => lines.map(line => ({ ...line, record: JSON.parse(line.raw) as FailureLog['record'] }))
}

async function withOriginServer(run: (port: number) => Promise<void>) {
  const router = originRouter()
  const server = createServer((request, response) => void router.handle(request, response))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try { await run((server.address() as { port: number }).port) }
  finally {
    // One-shot clients below never reuse sockets, but close defensively so a failed assertion
    // can never strand server.close() on a keep-alive connection.
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
}

function rawGet(port: number, path: string, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }>((resolve, reject) => {
    const request = httpRequest({ host: '127.0.0.1', port, path, method: 'GET', headers, agent: false }, incoming => {
      let body = ''
      incoming.setEncoding('utf8')
      incoming.on('data', chunk => { body += chunk })
      incoming.on('error', reject)
      incoming.on('end', () => resolve({ status: incoming.statusCode!, headers: incoming.headers, body }))
    })
    request.on('error', reject)
    request.end()
  })
}

type Diagnostics = Record<string, string | number | boolean>
const notAllowedKeys = [
  'allowedOriginCount', 'forwardedHostMultiple', 'forwardedHostPresent', 'forwardedProtoPresent',
  'host', 'originHeaderPresent', 'protocol', 'reason', 'requestOrigin',
]

for (const audience of ['admin', 'workbench']) {
  test(`P2-1: direct backend origin returns 421/unknown_request_origin (${audience})`, async t => {
    const logs = captureFailureLogs(t)
    await withOriginServer(async port => {
      const response = await rawGet(port, `/auth/${audience}/login`, { origin: 'https://unapproved.example' })
      const body = JSON.parse(response.body) as { error: { code: string; message: string; suggestion: string; traceId: string } }
      assert.equal(response.status, 421)
      assert.equal(body.error.code, 'unknown_request_origin')
      assert.match(body.error.suggestion, /入口|代理/)
      assert.match(body.error.traceId, /^trace-http-/)
      assert.equal(response.headers.location, undefined, 'no redirect to an unapproved origin')

      assert.equal(logs().length, 1)
      const [log] = logs()
      assert.equal(log!.level, 'warn')
      assert.equal(log!.record.status, 421)
      assert.equal(log!.record.code, 'unknown_request_origin')
      assert.equal(new Date(log!.record.at).toISOString(), log!.record.at)
      assert.deepEqual(Object.keys(log!.record.diagnostics).sort(), notAllowedKeys)
      assert.deepEqual(log!.record.diagnostics, {
        reason: 'not_allowed',
        protocol: 'http',
        requestOrigin: `http://127.0.0.1:${port}`,
        host: `127.0.0.1:${port}`,
        forwardedHostPresent: false,
        forwardedHostMultiple: false,
        forwardedProtoPresent: false,
        originHeaderPresent: true,
        allowedOriginCount: 1,
      } satisfies Diagnostics)
    })
  })
}

test('P2-1: invalid forwarded protocol preserves invalid_request_origin and only whitelisted diagnostics', () => {
  const error = originFailure({ 'x-forwarded-proto': 'ftp', host: '127.0.0.1:4190' })
  assert.equal(error.code, 'invalid_request_origin')
  assert.deepEqual(error.diagnostics, {
    reason: 'invalid_forwarded',
    protocol: 'ftp',
    requestOrigin: '',
    host: '127.0.0.1:4190',
    forwardedHostPresent: false,
    forwardedHostMultiple: false,
    forwardedProtoPresent: true,
    originHeaderPresent: false,
    allowedOriginCount: 1,
  } satisfies Diagnostics)
})

test('P2-1: multiple forwarded hosts are flagged without logging the raw chain', async t => {
  const logs = captureFailureLogs(t)
  await withOriginServer(async port => {
    const response = await rawGet(port, '/auth/workbench/login', {
      'x-forwarded-proto': 'https',
      'x-forwarded-host': 'first.example, second.example',
    })
    assert.equal(response.status, 421)
    assert.equal((JSON.parse(response.body) as { error: { code: string } }).error.code, 'invalid_request_origin')

    assert.equal(logs().length, 1)
    const [log] = logs()
    assert.equal(log!.level, 'warn')
    assert.deepEqual(log!.record.diagnostics, {
      reason: 'invalid_forwarded',
      protocol: 'https',
      requestOrigin: '',
      forwardedHostPresent: true,
      forwardedHostMultiple: true,
      forwardedProtoPresent: true,
      originHeaderPresent: false,
      allowedOriginCount: 1,
    } satisfies Diagnostics)
    assert.doesNotMatch(log!.raw, /first\.example|second\.example/)
  })
})

test('P2-1: malformed host is invalid_host and never logs an illegal host form', () => {
  const error = originFailure({ host: 'bad host' })
  assert.equal(error.code, 'invalid_request_origin')
  assert.deepEqual(error.diagnostics, {
    reason: 'invalid_host',
    protocol: 'http',
    requestOrigin: '',
    forwardedHostPresent: false,
    forwardedHostMultiple: false,
    forwardedProtoPresent: false,
    originHeaderPresent: false,
    allowedOriginCount: 1,
  } satisfies Diagnostics)
  assert.doesNotMatch(JSON.stringify(error.diagnostics), /bad host/)
})

for (const [audience, allowedOrigin] of [['workbench', 'http://localhost:4174'], ['admin', 'http://localhost:4180']] as const) {
  test(`P2-1: allowed forwarded origin still passes the origin check (${audience})`, async t => {
    const logs = captureFailureLogs(t)
    await withOriginServer(async port => {
      const response = await rawGet(port, `/auth/${audience}/login`, {
        'x-forwarded-proto': 'http',
        'x-forwarded-host': allowedOrigin.replace('http://', ''),
      })
      assert.equal(response.status, 302)
      assert.ok(String(response.headers.location).startsWith(`${allowedOrigin}/login`), 'redirect stays on the allowed origin')
      assert.equal(logs().length, 0, 'allowed origins are not logged as failures')
    })
  })
}

test('P2-1: CSRF stays 403; adding 421 does not weaken origin/authentication decisions', () => {
  const failure = classifyHttpError(new IdentityAccessError(403, 'csrf_check_failed', '请求来源校验失败'), '/api/admin/v1/skills')
  assert.equal(failure.status, 403)
  assert.equal(failure.error.code, 'csrf_check_failed')
})
