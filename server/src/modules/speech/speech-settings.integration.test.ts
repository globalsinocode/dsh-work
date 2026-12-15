import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { after, before, test } from 'node:test'

import type { AuditTrail } from '../../domain/audit-trail.ts'
import type { DatabaseClient } from '../../infrastructure/postgres/database.ts'
import { createThrowawayDatabase, type ThrowawayDatabase } from '../../infrastructure/postgres/test-database.ts'
import { PostgresPlatformSettingsService } from '../platform-settings/postgres-platform-settings-service.ts'
import { PostgresEncryptedCredentialStore } from '../tool/postgres-encrypted-credential-store.ts'
import { PostgresSpeechUsageStore } from './postgres-speech-usage-store.ts'
import { PostgresSpeechAdminService } from './speech-admin-service.ts'
import { DEFAULT_SPEECH_WS_URL, PostgresSpeechSettings } from './speech-settings.ts'

/**
 * 语音输入方案 4.2、PR 1：总开关默认开启、无 Key 时不可用；上游地址白名单；服务商、地址与 Key 只限平台管理员；
 * 单次最长时长经平台配置服务保存并复核“平台配置”修改权限；Key 不回传明文；部署配置只在管理员保存 Key 前生效。
 */
const tenantId = 'tenant-dsh-work'
let throwaway: ThrowawayDatabase
let database: DatabaseClient
const audits: string[] = []
const audit: AuditTrail = { appendAudit: async (_actor, action, _object, _result, _trace, detail) => { audits.push(`${action}:${detail}`) } }

before(async () => {
  throwaway = await createThrowawayDatabase({ namePrefix: 'dsh_work_speech_settings', maxConnections: 4 })
  database = throwaway.client
})

after(async () => {
  await throwaway.dispose()
})

async function adminWith(...permissions: string[]) {
  const roleId = `role-speech-${randomUUID().slice(0, 8)}`
  const userId = `user-speech-${randomUUID().slice(0, 8)}`
  await database`insert into roles (id, tenant_id, code, name, permissions) values (${roleId}, ${tenantId}, ${roleId.replaceAll('-', '_')}, ${roleId}, ${database.json(permissions)})`
  await database`
    insert into users (id, tenant_id, external_subject, display_name, status, identity_provider, business_user)
    values (${userId}, ${tenantId}, ${`directory:${userId}`}, '语音设置测试', 'active', 'local', true)
  `
  await database`insert into user_roles (tenant_id, user_id, role_id) values (${tenantId}, ${userId}, ${roleId})`
  return userId
}

async function reset() {
  await database`delete from speech_settings`
  await database`delete from credential_secrets where credential_ref_id = 'credential-speech-api-key'`
  await database`delete from credential_refs where id = 'credential-speech-api-key'`
  await database`delete from platform_settings where key = 'speech.max_duration_seconds'`
  audits.length = 0
}

async function services(options: { bootstrap?: { apiKey: string; wsUrl?: string; model?: string }; credentials?: boolean } = {}) {
  const credentials = options.credentials === false
    ? undefined
    : new PostgresEncryptedCredentialStore(database, { masterKeyBase64: masterKey })
  const settings = new PostgresSpeechSettings(database, { ...(credentials ? { credentials } : {}), ...(options.bootstrap ? { bootstrap: options.bootstrap } : {}) })
  const platform = new PostgresPlatformSettingsService(database)
  await platform.load()
  const admin = new PostgresSpeechAdminService(database, audit, settings, new PostgresSpeechUsageStore(database), platform, credentials)
  return { settings, platform, admin }
}

const masterKey = randomBytes(32).toString('base64')
const status = (code: number) => (error: Error & { status?: number }) => error.status === code

test('defaults: switch on, no key, not available; employees get no upstream', async () => {
  await reset()
  const { settings, admin } = await services()
  const overview = await admin.overview()
  assert.deepEqual(
    { enabled: overview.enabled, provider: overview.provider, model: overview.model, wsUrl: overview.wsUrl, source: overview.credentialSource, available: overview.available },
    { enabled: true, provider: 'dashscope', model: 'paraformer-realtime-v2', wsUrl: DEFAULT_SPEECH_WS_URL, source: null, available: false },
  )
  assert.deepEqual(overview.maxDuration, { value: 60, revision: 0, min: 10, max: 120 })
  assert.equal(await settings.upstream(), null)
})

test('platform administrator saves a key: available immediately, key never read back, audit has no key', async () => {
  await reset()
  const platformAdmin = await adminWith('admin:*')
  const { settings, admin } = await services()
  const saved = await admin.update(platformAdmin, { apiKey: 'sk-speech-secret-1234' })
  assert.deepEqual({ source: saved.credentialSource, hint: saved.credentialHint, available: saved.available }, { source: 'admin', hint: '1234', available: true })
  assert.ok(!JSON.stringify(saved).includes('sk-speech-secret'))
  assert.equal((await settings.upstream())?.apiKey, 'sk-speech-secret-1234')
  assert.ok(audits.every(entry => !entry.includes('sk-speech-secret')))
  assert.ok(audits.some(entry => entry.includes('已更换 API Key')))

  // 轮换：旧 Key 被覆盖。
  await admin.update(platformAdmin, { apiKey: 'sk-speech-secret-5678' })
  assert.equal((await settings.upstream())?.apiKey, 'sk-speech-secret-5678')

  // 关闭后员工端不可用，Key 仍在。
  const off = await admin.update(platformAdmin, { enabled: false })
  assert.deepEqual({ enabled: off.enabled, available: off.available, source: off.credentialSource }, { enabled: false, available: false, source: 'admin' })
  assert.equal(await settings.upstream(), null)
})

test('upstream address: only wss on *.aliyuncs.com; changing it requires the key again', async () => {
  await reset()
  const platformAdmin = await adminWith('admin:*')
  const { admin } = await services()
  await admin.update(platformAdmin, { apiKey: 'sk-speech-secret-1234' })
  for (const wsUrl of [
    'ws://dashscope.aliyuncs.com/api-ws/v1/inference',
    'wss://dashscope.aliyuncs.com.evil.example/api-ws/v1/inference',
    'wss://aliyuncs.com/x',
    'wss://evil.example/api-ws/v1/inference',
    'wss://user:pass@dashscope.aliyuncs.com/api-ws/v1/inference',
    'wss://dashscope.aliyuncs.com/api-ws/v1/inference?x=1',
    'wss://dashscope.aliyuncs.com:8443/api-ws/v1/inference',
    'wss://ws-abc.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
    'wss://dashscope.aliyuncs.com/',
  ]) {
    await assert.rejects(admin.update(platformAdmin, { wsUrl, apiKey: 'sk-speech-secret-9999' }), status(422), wsUrl)
  }
  const workspaceUrl = 'wss://ws-abc.cn-beijing.aliyuncs.com/api-ws/v1/inference'
  await assert.rejects(admin.update(platformAdmin, { wsUrl: workspaceUrl }), status(422))
  const moved = await admin.update(platformAdmin, { wsUrl: workspaceUrl, apiKey: 'sk-speech-secret-2468' })
  assert.equal(moved.wsUrl, workspaceUrl)
})

test('model-module administrator: can switch and pick the model, cannot touch provider, address, key or max duration', async () => {
  await reset()
  const platformAdmin = await adminWith('admin:*')
  const modelAdmin = await adminWith('admin:model:write')
  const modelReader = await adminWith('admin:model:read')
  const { admin, platform } = await services()
  await admin.update(platformAdmin, { apiKey: 'sk-speech-secret-1234' })

  const changed = await admin.update(modelAdmin, { enabled: false, model: 'fun-asr-realtime' })
  assert.deepEqual({ enabled: changed.enabled, model: changed.model }, { enabled: false, model: 'fun-asr-realtime' })
  await assert.rejects(admin.update(modelAdmin, { model: 'not-a-model' }), status(422))
  await assert.rejects(admin.update(modelAdmin, { apiKey: 'sk-speech-secret-0000' }), status(403))
  await assert.rejects(admin.update(modelAdmin, { wsUrl: 'wss://ws-abc.cn-beijing.aliyuncs.com/api-ws/v1/inference', apiKey: 'sk-speech-secret-0000' }), status(403))
  await assert.rejects(admin.update(modelReader, { enabled: true }), status(403))

  // 能读到最长时长，但改不了（需要“平台配置”修改权限）。
  const overview = await admin.overview()
  await assert.rejects(admin.update(modelAdmin, { maxDuration: { value: 30, revision: overview.maxDuration.revision } }), status(403))
  assert.equal(platform.get('speech.max_duration_seconds'), 60)
})

test('max duration saves through platform config: revision checked and the snapshot refreshed', async () => {
  await reset()
  const configAndModel = await adminWith('admin:model:write', 'admin:config:write')
  const { admin, platform } = await services()
  const saved = await admin.update(configAndModel, { maxDuration: { value: 30, revision: 0 } })
  assert.deepEqual({ value: saved.maxDuration.value, revision: saved.maxDuration.revision }, { value: 30, revision: 1 })
  assert.equal(platform.get('speech.max_duration_seconds'), 30)
  await assert.rejects(admin.update(configAndModel, { maxDuration: { value: 40, revision: 0 } }), status(409))
  await assert.rejects(admin.update(configAndModel, { maxDuration: { value: 500, revision: 1 } }), status(422))

  // 最长时长预检不通过时其余设置也不保存（PR #324 评审 3）。
  await assert.rejects(admin.update(configAndModel, { enabled: false, maxDuration: { value: 40, revision: 0 } }), status(409))
  assert.equal((await admin.overview()).enabled, true)
  const modelOnly = await adminWith('admin:model:write')
  await assert.rejects(admin.update(modelOnly, { model: 'fun-asr-realtime', maxDuration: { value: 40, revision: 1 } }), status(403))
  assert.equal((await admin.overview()).model, 'paraformer-realtime-v2')
})

test('deployment key: used until an administrator saves one; address follows deployment config meanwhile', async () => {
  await reset()
  const platformAdmin = await adminWith('admin:*')
  const workspaceUrl = 'wss://ws-abc.cn-beijing.aliyuncs.com/api-ws/v1/inference'
  const first = await services({ bootstrap: { apiKey: 'sk-deploy-key-abcd', wsUrl: workspaceUrl } })
  await first.settings.ensureBootstrap()
  const overview = await first.admin.overview()
  assert.deepEqual({ source: overview.credentialSource, available: overview.available, wsUrl: overview.wsUrl, enabled: overview.enabled },
    { source: 'deployment', available: true, wsUrl: workspaceUrl, enabled: true })
  assert.equal((await first.settings.upstream())?.apiKey, 'sk-deploy-key-abcd')
  assert.equal((await database<{ count: number }[]>`select count(*)::int as count from credential_secrets where credential_ref_id = 'credential-speech-api-key'`)[0]!.count, 0)
  // 部署配置的 Key 只发往部署配置的地址：管理端改地址须填 Key。
  await assert.rejects(first.admin.update(platformAdmin, { wsUrl: DEFAULT_SPEECH_WS_URL }), status(422))

  // 部署配置变了地址：跟随。
  const moved = await services({ bootstrap: { apiKey: 'sk-deploy-key-abcd' } })
  await moved.settings.ensureBootstrap()
  assert.equal((await moved.admin.overview()).wsUrl, DEFAULT_SPEECH_WS_URL)

  // 开关与模型以管理端为准：重启不回退。
  const modelAdmin = await adminWith('admin:model:write')
  await moved.admin.update(modelAdmin, { model: 'fun-asr-realtime', enabled: false })
  await moved.settings.ensureBootstrap()
  const kept = await moved.admin.overview()
  assert.deepEqual({ model: kept.model, enabled: kept.enabled }, { model: 'fun-asr-realtime', enabled: false })
  await moved.admin.update(modelAdmin, { enabled: true })

  // 管理员保存 Key 后，部署配置不再覆盖。
  await moved.admin.update(platformAdmin, { apiKey: 'sk-admin-key-efgh', wsUrl: workspaceUrl })
  const restarted = await services({ bootstrap: { apiKey: 'sk-deploy-key-abcd' } })
  await restarted.settings.ensureBootstrap()
  assert.equal((await restarted.admin.overview()).wsUrl, workspaceUrl)
  assert.equal((await restarted.settings.upstream())?.apiKey, 'sk-admin-key-efgh')

  // 部署配置的地址不在白名单：跳过，不写入。
  await reset()
  const invalid = await services({ bootstrap: { apiKey: 'sk-deploy-key-abcd', wsUrl: 'wss://evil.example/x' } })
  await invalid.settings.ensureBootstrap()
  assert.equal(await invalid.settings.row(), undefined)

  // 部署配置任何一项不合法（这里是模型）时整组不用：Key 不会发往管理员设的地址（PR #324 评审 2）。
  await reset()
  const noKey = await services()
  await noKey.admin.update(platformAdmin, { wsUrl: workspaceUrl })
  const badModel = await services({ bootstrap: { apiKey: 'sk-deploy-key-abcd', model: 'typo-model' } })
  await badModel.settings.ensureBootstrap()
  assert.equal(await badModel.settings.upstream(), null)
  assert.equal(badModel.settings.hasDeploymentKey(), false)
  assert.equal((await badModel.admin.overview()).wsUrl, workspaceUrl)
  const spacedKey = await services({ bootstrap: { apiKey: 'sk deploy' } })
  assert.equal(await spacedKey.settings.upstream(), null)
})

test('concurrent saves: the address check uses the locked row, so a key never pairs with another address', async () => {
  await reset()
  const platformAdmin = await adminWith('admin:*')
  const modelAdmin = await adminWith('admin:model:write')
  const { admin, settings } = await services()
  await admin.update(platformAdmin, { apiKey: 'sk-speech-secret-aaaa' })
  const workspaceUrl = 'wss://ws-abc.cn-beijing.aliyuncs.com/api-ws/v1/inference'
  await Promise.all([
    admin.update(platformAdmin, { wsUrl: workspaceUrl, apiKey: 'sk-speech-secret-bbbb' }),
    admin.update(modelAdmin, { enabled: false }),
    admin.update(modelAdmin, { model: 'fun-asr-realtime' }),
  ])
  const row = (await settings.row())!
  assert.deepEqual({ wsUrl: row.wsUrl, enabled: row.enabled, model: row.model, hint: row.credentialHint },
    { wsUrl: workspaceUrl, enabled: false, model: 'fun-asr-realtime', hint: 'bbbb' })
})

test('a stored address saved before the path rule (e.g. the chat path) is unavailable until corrected', async () => {
  await reset()
  const platformAdmin = await adminWith('admin:*')
  const { admin, settings } = await services()
  await admin.update(platformAdmin, { apiKey: 'sk-speech-secret-1234' })
  await database`update speech_settings set ws_url = 'wss://ws-abc.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'`
  assert.equal(await settings.upstream(), null)
  assert.equal((await admin.overview()).available, false)
  const fixed = await admin.update(platformAdmin, { wsUrl: 'wss://ws-abc.cn-beijing.maas.aliyuncs.com/api-ws/v1/inference', apiKey: 'sk-speech-secret-5678' })
  assert.equal(fixed.available, true)
})

test('unreadable key (master key changed): not available, no error', async () => {
  await reset()
  const platformAdmin = await adminWith('admin:*')
  const { admin } = await services()
  await admin.update(platformAdmin, { apiKey: 'sk-speech-secret-1234' })
  const otherKey = new PostgresEncryptedCredentialStore(database, { masterKeyBase64: randomBytes(32).toString('base64') })
  const settings = new PostgresSpeechSettings(database, { credentials: otherKey })
  assert.equal(await settings.upstream(), null)
  const noStore = await services({ credentials: false })
  assert.equal((await noStore.admin.overview()).available, false)
  await assert.rejects(noStore.admin.update(platformAdmin, { apiKey: 'sk-speech-secret-0000' }), status(409))
})

test('usage summary counts calls, seconds and failures; canceled is not a failure', async () => {
  const userId = await adminWith('workbench:use')
  const usage = new PostgresSpeechUsageStore(database)
  await database`delete from speech_sessions`
  await usage.record({ userId, provider: 'dashscope', model: 'paraformer-realtime-v2', audioSeconds: 3.24, outcome: 'completed' })
  await usage.record({ userId, provider: 'dashscope', model: 'paraformer-realtime-v2', audioSeconds: 1, outcome: 'canceled' })
  await usage.record({ userId, provider: 'dashscope', model: 'paraformer-realtime-v2', audioSeconds: 0, outcome: 'error' })
  await usage.record({ userId, provider: 'dashscope', model: 'paraformer-realtime-v2', audioSeconds: 5.5, outcome: 'completed' })
  assert.deepEqual(await usage.summary(), { calls: 4, audioSeconds: 9.7, failures: 1, failureRate: 0.25 })
})
