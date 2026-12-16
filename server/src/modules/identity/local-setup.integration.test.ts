import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { after, before, beforeEach, test } from 'node:test'

import { createThrowawayDatabase, type ThrowawayDatabase } from '../../infrastructure/postgres/test-database.ts'
import { registerLocalSetupRoutes, type SetupEnvironment } from '../../http/local-setup-routes.ts'
import { envelope, requireRequestIdentity, Router } from '../../http/router.ts'
import { loadIdentityConfiguration } from './config.ts'
import { LocalAuthService } from './local-auth-service.ts'

const password = 'Initial12345'
const environment: SetupEnvironment = {
  database: { status: 'available', version: '17.6' },
  dsh: { status: 'available', version: '0.1.2-rc.1', commit: '76fda729799fe9b3848dbe2c211d4b231032b81e' },
  executionContainer: { status: 'available' },
  disk: { status: 'available', freeBytes: 50 * 1024 ** 3 },
  credentialKey: { status: 'configured' },
}
let database: ThrowawayDatabase
let auth: LocalAuthService
let server: Server
let origin: string

before(async () => {
  database = await createThrowawayDatabase({ namePrefix: 'dsh_local_setup_test', maxConnections: 4 })
  const router = new Router({ authenticateApi: (request, audience) => auth.authenticateApi(request, audience) })
  server = createServer((request, response) => void router.handle(request, response))
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const endpoint = server.address()
  assert.ok(endpoint && typeof endpoint !== 'string')
  origin = `http://localhost:${endpoint.port}`
  const config = loadIdentityConfiguration({ DSH_WORK_SESSION_SECRET: 'local-setup-integration-secret-32-characters', DSH_WORK_WORKBENCH_ORIGINS: origin, DSH_WORK_ADMIN_ORIGINS: origin })
  auth = new LocalAuthService(config, database.client)
  registerLocalSetupRoutes(router, auth, async () => environment)
  router.get('/api/admin/v1/session', (_request, context) => envelope('admin', requireRequestIdentity(context, 'admin'), 'postgres'))
})

beforeEach(async () => {
  await database.client`delete from local_auth_rate_limits`
})

after(async () => {
  if (server) await new Promise<void>(resolve => server.close(() => resolve()))
  if (database) await database.dispose()
})

async function call(path: string, body: unknown, options: { origin?: string; cookie?: string } = {}) {
  const response = await fetch(`${origin}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Origin: options.origin ?? origin, ...(options.cookie ? { Cookie: options.cookie } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return { status: response.status, cookie: response.headers.get('set-cookie')?.split(';')[0], body: await response.json() as Record<string, any> }
}

const admin = (code: string, username = 'setup.admin@example.invalid') => call('/auth/setup/admin', { code, username, name: '初始管理员', password })

/** 每个测试从未初始化的平台开始。 */
async function resetIdentity() {
  await database.client.begin(async transaction => {
    await transaction`delete from authentication_sessions`
    await transaction`delete from local_identity_bootstrap`
    await transaction`delete from local_user_credentials`
    await transaction`delete from local_setup_codes`
  })
}

test('a setup code verifies without being consumed, creates the first admin once and signs them in', async () => {
  await resetIdentity()
  const { code } = await auth.issueSetupCode()
  assert.match(code, /^[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}$/)

  assert.deepEqual((await call('/auth/setup/verify', { code })).body, { valid: true })
  const env = await call('/auth/setup/environment', { code: code.toLowerCase().replaceAll('-', ' ') })
  assert.equal(env.status, 200)
  assert.deepEqual(env.body, environment)

  const created = await admin(code)
  assert.equal(created.status, 200)
  assert.equal(created.body.location, `${origin}/model-governance`)
  assert.match(created.cookie!, /^dsh_work_local_admin_session=/)
  const session = await call('/api/admin/v1/session', undefined, { cookie: created.cookie })
  assert.equal(session.status, 200)
  assert.equal(session.body.data.userId, created.body.location && (await database.client<{ userId: string }[]>`select user_id as "userId" from local_identity_bootstrap`)[0]!.userId)

  const [row] = await database.client<{ revoked: boolean }[]>`select revoked_at is not null as revoked from local_setup_codes`
  assert.equal(row!.revoked, true)
  for (const path of ['/auth/setup/verify', '/auth/setup/environment']) {
    const closed = await call(path, { code })
    assert.equal(closed.status, 409)
    assert.equal(closed.body.error.code, 'setup_closed')
  }
  assert.equal((await admin(code, 'second.admin@example.invalid')).status, 409)
  await assert.rejects(auth.issueSetupCode(), /已完成初始化/)
  await assert.rejects(auth.bootstrap({ username: 'cli.admin@example.invalid', name: 'cli', password }), /不能重复初始化/)
})

test('wrong, revoked and expired codes are refused and nothing is created', async () => {
  await resetIdentity()
  const first = await auth.issueSetupCode()
  const second = await auth.issueSetupCode()
  assert.equal((await call('/auth/setup/verify', { code: first.code })).status, 401)
  assert.equal((await call('/auth/setup/verify', { code: 'not-a-code' })).status, 401)
  assert.equal((await call('/auth/setup/environment', { code: 'ZZZZ-ZZZZ-ZZZZ' })).status, 401)
  assert.equal((await admin(first.code)).status, 401)

  await database.client`update local_setup_codes set created_at = now() - interval '2 hours', expires_at = now() - interval '1 minute' where revoked_at is null`
  const expired = await admin(second.code)
  assert.equal(expired.status, 401)
  assert.equal(expired.body.error.code, 'setup_code_invalid')
  const [count] = await database.client<{ n: number }[]>`select count(*)::int as n from local_user_credentials`
  assert.equal(count!.n, 0)
})

test('any existing local account closes setup, not only an admin', async () => {
  await resetIdentity()
  const { code } = await auth.issueSetupCode()
  const userId = `user-setup-existing`
  await database.client`
    insert into users (id, tenant_id, external_subject, display_name, status, identity_provider, business_user)
    values (${userId}, 'tenant-dsh-work', 'local:setup-existing', '已有员工', 'active', 'local', true)
    on conflict do nothing
  `
  await database.client`
    insert into local_user_credentials (tenant_id, user_id, username, password_hash, must_change_password)
    values ('tenant-dsh-work', ${userId}, 'existing@example.invalid', 'x', false)
  `
  const closed = await call('/auth/setup/verify', { code })
  assert.equal(closed.status, 409)
  assert.equal((await admin(code)).status, 409)
  assert.equal((await call('/auth/setup/verify', { code: code.slice(0, 9) })).status, 409)
})

test('two concurrent creations with the same code produce exactly one admin', async () => {
  await resetIdentity()
  const { code } = await auth.issueSetupCode()
  const results = await Promise.all([admin(code, 'race.one@example.invalid'), admin(code, 'race.two@example.invalid')])
  assert.deepEqual(results.map(result => result.status).sort(), [200, 409])
  const [count] = await database.client<{ n: number }[]>`select count(*)::int as n from local_user_credentials`
  assert.equal(count!.n, 1)
})

test('setup requests need the admin origin and are rate limited across codes', async () => {
  await resetIdentity()
  const { code } = await auth.issueSetupCode()
  const foreign = await call('/auth/setup/verify', { code }, { origin: 'https://attacker.example' })
  assert.equal(foreign.status, 403)
  for (let attempt = 0; attempt < 10; attempt += 1) {
    assert.equal((await call('/auth/setup/verify', { code: 'AAAA-AAAA-AAAA' })).status, 401)
  }
  const limited = await call('/auth/setup/verify', { code })
  assert.equal(limited.status, 429)
})

test('form mistakes with a valid code do not count towards the setup rate limit', async () => {
  await resetIdentity()
  const { code } = await auth.issueSetupCode()
  for (let attempt = 0; attempt < 12; attempt += 1) {
    assert.equal((await admin(code, 'admin')).status, 422)
  }
  assert.equal((await call('/auth/setup/verify', { code })).status, 200)
  assert.equal((await admin(code)).status, 200)
})
