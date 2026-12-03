import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import test from 'node:test'

// Static guard for the runtime authorization wiring that was silently lost once (#? hotfix
// 9e794eb8 -> d6ea8c1e). Behaviour is covered by runtime-adapter.test.ts, authorization-check.test.ts,
// dsh-work-tool-policy.test.js and execution-container-startup.integration.test.ts; this file exists so
// a refactor that removes the wiring fails fast in `pnpm test:scripts` even without a real DSH.

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const read = path => readFileSync(join(root, path), 'utf8')
const source = {
  main: read('server/src/main.ts'),
  adapter: read('server/src/modules/runtime/dsh-acp-runtime-adapter.ts'),
  authorization: read('server/src/modules/runtime/authorization-check.ts'),
  toolPolicy: read('server/config/dsh/dsh-work-tool-policy.js'),
  installation: read('server/src/modules/runtime/dsh-runtime-installation.ts'),
  containerStartup: read('server/src/modules/runtime/execution-container-startup.ts'),
}

test('main.ts resolves and passes the authorization timeout and probe budget', () => {
  assert.match(source.main, /resolveAuthorizationCheckTimeoutMs\(\s*process\.env\.DSH_WORK_AUTHORIZATION_CHECK_TIMEOUT_MS,?\s*\)/)
  assert.match(source.main, /authorizationCheckTimeoutMs,\s*\n\s*authorizationToolProbeTimeoutMs: authorizationToolProbeTimeoutMs\(authorizationCheckTimeoutMs\),/)
})

test('main.ts resolves the DSH preflight budget and passes it to both probes', () => {
  assert.match(source.main, /resolveDshPreflightTimeoutMs\(process\.env\.DSH_WORK_DSH_PREFLIGHT_TIMEOUT_MS\)/)
  assert.match(source.main, /preflightDshRuntime\(installation, dshPreflightTimeoutMs\)/)
  assert.match(source.main, /preflightTimeoutMs: dshPreflightTimeoutMs/)
  assert.match(source.containerStartup, /preflightDshRuntime\(installation, options\.preflightTimeoutMs\)/)
  assert.match(source.installation, /export function resolveDshPreflightTimeoutMs/)
})

test('the adapter reads the configured timeout and writes the authorization log', () => {
  assert.doesNotMatch(source.adapter, /authorizationCheckTimeoutMs \?\? 5000/)
  assert.match(source.adapter, /AUTHORIZATION_CHECK_TIMEOUT_MS/)
  assert.match(source.adapter, /authorizationCheckSlowMs \?\? AUTHORIZATION_CHECK_SLOW_MS/)
  assert.match(source.adapter, /authorizationLog \?\? writeAuthorizationCheckLog/)
  assert.match(source.adapter, /authorization_phase: phase/)
  assert.match(source.adapter, /authorization_outcome: outcome/)
})

test('the verify method no longer hardcodes the 5 second deadline', () => {
  const start = source.adapter.indexOf('private async verifyExecutionAuthorization(')
  assert.ok(start > 0, 'verifyExecutionAuthorization is present')
  const end = source.adapter.indexOf('private async settleExecutionContainer(', start)
  assert.ok(end > start, 'verify method boundary found')
  const body = source.adapter.slice(start, end)
  assert.doesNotMatch(body, /\b5000\b/, 'no hardcoded 5000 in the verify method')
  assert.match(body, /authorizationTimedOut: true/)
  assert.match(body, /late_success/)
  assert.match(body, /late_error/)
  assert.match(body, /recovered/)
})

test('the periodic authorization check starts after run.started, not before initialize', () => {
  const initialize = source.adapter.indexOf('await client.initialize()')
  const started = source.adapter.indexOf("this.emit(record, 'run.started'")
  const scheduled = source.adapter.indexOf('this.scheduleAuthorizationCheck(record)')
  assert.ok(initialize > 0 && started > initialize && scheduled > started,
    'periodic check must start after run.started')
  assert.doesNotMatch(source.adapter.slice(source.adapter.indexOf('const spawnMono'), initialize), /scheduleAuthorizationCheck/)
  assert.match(source.adapter, /verifyExecutionAuthorization\(record, true, 'scheduled'\)/)
  assert.match(source.adapter, /verifyExecutionAuthorization\(record, true, 'pre_start'\)/)
  assert.match(source.adapter, /verifyExecutionAuthorization\(record, true, 'post_collect'\)/)
  assert.match(source.adapter, /verifyExecutionAuthorization\(record, false, 'permission'\)/)
})

test('the Worker env receives the probe budget generated from configuration', () => {
  assert.match(source.adapter, /DSH_AUTHORIZATION_PROBE_TIMEOUT_MS: String\(/)
  assert.match(source.adapter, /authorizationToolProbeTimeoutMs\(\s*this\.configuration\.authorizationCheckTimeoutMs \?\? AUTHORIZATION_CHECK_TIMEOUT_MS,?\s*\)/)
  assert.match(source.toolPolicy, /parseAuthorizationProbeTimeoutMs\(process\.env\.DSH_AUTHORIZATION_PROBE_TIMEOUT_MS\)/)
  assert.match(source.toolPolicy, /authorizeCurrentExecution\(authorizationSocket, execution\.signal, execution\.name, authorizationProbeTimeoutMs\)/)
  assert.match(source.toolPolicy, /globalThis\.AbortSignal\.timeout\(timeoutMs\)/)
  assert.doesNotMatch(source.toolPolicy, /globalThis\.AbortSignal\.timeout\(6000\)/)
})

test('authorization-check keeps the documented defaults', () => {
  assert.match(source.authorization, /AUTHORIZATION_CHECK_TIMEOUT_MS = 10_000/)
  assert.match(source.authorization, /AUTHORIZATION_CHECK_SLOW_MS = 5_000/)
})
