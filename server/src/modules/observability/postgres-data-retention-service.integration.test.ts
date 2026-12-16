import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'

import { platformSettingsFromValues } from '../../domain/platform-settings.ts'
import type { DatabaseClient } from '../../infrastructure/postgres/database.ts'
import { createThrowawayDatabase, type ThrowawayDatabase } from '../../infrastructure/postgres/test-database.ts'
import { PostgresDataRetentionService } from './postgres-data-retention-service.ts'

/** 审核第 41 项：高频大表按运行参数的保留天数清理，只删到期行，审计只删运行期复权一类。 */
const tenantId = 'tenant-dsh-work'
const userId = 'user-retention'
let throwaway: ThrowawayDatabase
let database: DatabaseClient

before(async () => {
  throwaway = await createThrowawayDatabase({ namePrefix: 'dsh_work_data_retention', maxConnections: 4 })
  database = throwaway.client
  await database`
    insert into users (id, tenant_id, external_subject, display_name, status, identity_provider, business_user)
    values (${userId}, ${tenantId}, ${`directory:${userId}`}, '保留期', 'active', 'local', true)
  `
})

after(async () => {
  await throwaway.dispose()
})

async function session(hash: string, expiresDaysAgo: number, revokedDaysAgo: number | null) {
  await database`
    insert into authentication_sessions (
      session_hash, tenant_id, audience, user_id, authentication_provider, authorization_version,
      permissions_expires_at, expires_at, revoked_at
    ) values (
      ${hash}, ${tenantId}, 'workbench', ${userId}, 'local-password', 1,
      now() - make_interval(days => ${expiresDaysAgo}), now() - make_interval(days => ${expiresDaysAgo}),
      ${revokedDaysAgo === null ? null : database`now() - make_interval(days => ${revokedDaysAgo})`}
    )
  `
}

async function modelRequest(id: string, daysAgo: number) {
  await database`
    insert into model_gateway_requests (
      id, tenant_id, run_id, attempt_id, route_id, provider_key, model_key, endpoint, origin, outcome, started_at, finished_at
    ) values (
      ${id}, ${tenantId}, 'run-r', 'attempt-r', 'route-r', 'deepseek', 'deepseek-chat', 'chat', 'upstream', 'succeeded',
      now() - make_interval(days => ${daysAgo}), now() - make_interval(days => ${daysAgo})
    )
  `
}

async function protectionEvent(id: string, daysAgo: number) {
  await database`
    insert into data_protection_gateway_events (
      id, tenant_id, user_id, run_id, attempt_id, provider_key, model_key, endpoint, trust_level, action, created_at
    ) values (
      ${id}, ${tenantId}, ${userId}, 'run-r', 'attempt-r', 'deepseek', 'deepseek-chat', 'chat', 'external', 'passed',
      now() - make_interval(days => ${daysAgo})
    )
  `
}

async function audit(id: string, action: string, daysAgo: number) {
  await database`
    insert into audit_events (id, tenant_id, actor_type, actor_id, action, object_type, object_id, result, trace_id, safe_context, occurred_at)
    values (${id}, ${tenantId}, 'user', ${userId}, ${action}, 'authorization', 'obj', 'blocked', ${`trace-${id}`}, '{}'::jsonb,
            now() - make_interval(days => ${daysAgo}))
  `
}

async function speechSession(id: string, daysAgo: number) {
  await database`
    insert into speech_sessions (id, tenant_id, user_id, provider, model, audio_seconds, outcome, created_at)
    values (${id}, ${tenantId}, ${userId}, 'dashscope', 'paraformer-realtime-v2', 3.2, 'completed', now() - make_interval(days => ${daysAgo}))
  `
}

const ids = async (query: Promise<{ id: string }[]>) => (await query).map(row => row.id).sort()

test('default retention removes only rows past their period and never touches other audit actions', async () => {
  await session('s-active', -1, null) // 仍有效
  await session('s-expired-recent', 10, null)
  await session('s-expired-old', 40, null)
  await session('s-revoked-old', -1, 40) // 未到期但 40 天前已退出
  await session('s-expired-older', 60, null)
  await modelRequest('mr-new', 10)
  await modelRequest('mr-old', 200)
  await protectionEvent('dp-new', 10)
  await protectionEvent('dp-old', 200)
  await audit('a-runtime-new', 'authorization.runtime', 10)
  await audit('a-runtime-old', 'authorization.runtime', 200)
  await audit('a-upload-old', 'knowledge.document.upload', 400)
  await audit('a-workbench-old', 'authorization.workbench', 400)
  await speechSession('sp-new', 10)
  await speechSession('sp-old', 200)

  await database`
    insert into connectors (id, tenant_id, key, name, connector_type, status, created_by, system, protocol, auth_type)
    values ('connector-retention', ${tenantId}, 'connector-retention', 'Notion', 'mcp', 'healthy', ${userId}, 'MCP', 'mcp', 'user_oauth')
  `
  await database`
    insert into mcp_oauth_authorization_requests (id, tenant_id, connector_id, user_id, client_id, expires_at)
    values ('ar-recent', ${tenantId}, 'connector-retention', ${userId}, 'client', now() - interval '2 hours'),
           ('ar-old', ${tenantId}, 'connector-retention', ${userId}, 'client', now() - interval '25 hours')
  `

  const result = await new PostgresDataRetentionService(database).purgeExpired()
  assert.deepEqual(result, { loginSessions: 3, modelRequests: 1, dataProtectionEvents: 1, runtimeAudit: 1, mcpAuthorizationRequests: 1, speechSessions: 1 })
  assert.deepEqual(await ids(database`select id from speech_sessions`), ['sp-new'])
  assert.deepEqual(await ids(database`select id from mcp_oauth_authorization_requests`), ['ar-recent'])
  assert.deepEqual(await ids(database`select session_hash as id from authentication_sessions`), ['s-active', 's-expired-recent'])
  assert.deepEqual(await ids(database`select id from model_gateway_requests`), ['mr-new'])
  assert.deepEqual(await ids(database`select id from data_protection_gateway_events`), ['dp-new'])
  assert.deepEqual(await ids(database`select id from audit_events where id like 'a-%'`), ['a-runtime-new', 'a-upload-old', 'a-workbench-old'])
})

test('saved retention days take effect on the next sweep', async () => {
  await modelRequest('mr-60', 60)
  await audit('a-runtime-60', 'authorization.runtime', 60)
  await speechSession('sp-60', 60)
  const service = (days: number) => new PostgresDataRetentionService(database, {
    settings: platformSettingsFromValues(new Map([['model_requests.retention_days', days], ['runtime_audit.retention_days', days], ['speech_sessions.retention_days', days]])),
  })
  await service(90).purgeExpired()
  assert.ok((await ids(database`select id from model_gateway_requests`)).includes('mr-60'))
  await service(30).purgeExpired()
  assert.ok(!(await ids(database`select id from model_gateway_requests`)).includes('mr-60'))
  assert.ok(!(await ids(database`select id from audit_events`)).includes('a-runtime-60'))
  assert.ok(!(await ids(database`select id from speech_sessions`)).includes('sp-60'))
})
