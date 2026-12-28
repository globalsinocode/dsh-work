import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { after, before, test } from 'node:test'

import { registerAgentModelRoutes } from '../../http/admin/agent-model-routes.ts'
import { Router } from '../../http/router.ts'
import { PostgresAuthorizationService } from '../../modules/authorization/postgres-authorization-service.ts'
import { ModelGovernanceService } from '../../modules/model/model-governance-service.ts'
import type { AgentModelSetting } from '../../modules/model/model-types.ts'
import { PostgresModelGovernanceRepository } from '../../modules/model/postgres-model-governance-repository.ts'
import { PostgresEncryptedCredentialStore } from '../../modules/tool/postgres-encrypted-credential-store.ts'
import { testApiAuthenticator } from '../../testing/test-identity.ts'
import type { DatabaseClient } from './database.ts'
import { createThrowawayDatabase, type ThrowawayDatabase } from './test-database.ts'

// Agent 指定模型：属于 Agent、立即生效；指定的模型不可用时报错，不回退到平台默认。
const tenantId = 'tenant-dsh-work'
const actor = 'U00008'
const agentId = 'agent-dsh-work-assistant'

let throwaway: ThrowawayDatabase
let database: DatabaseClient
let service: ModelGovernanceService
let server: Server
let baseUrl = ''

before(async () => {
  throwaway = await createThrowawayDatabase({ namePrefix: 'dsh_work_agent_model_binding', maxConnections: 4 })
  database = throwaway.client
  const credentials = new PostgresEncryptedCredentialStore(database, { masterKeyBase64: Buffer.alloc(32, 7).toString('base64') })
  service = new ModelGovernanceService(new PostgresModelGovernanceRepository(database, credentials), tenantId)
  const router = new Router({ authenticateApi: async (request, audience) => {
    const identity = await testApiAuthenticator(request, audience)
    const header = request.headers['x-test-user-id']
    return typeof header === 'string' ? { ...identity, userId: header } : identity
  } })
  registerAgentModelRoutes(router, service, new PostgresAuthorizationService(database))
  server = createServer((request, response) => void router.handle(request, response))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('测试 HTTP Server 没有获得端口')
  baseUrl = `http://127.0.0.1:${address.port}/api/admin/v1/agents`
})

after(async () => {
  if (server?.listening) await new Promise<void>(resolve => server.close(() => resolve()))
  await throwaway?.dispose()
})

async function addModel(input: { trustLevel?: 'internal' | 'external'; apiKey?: string; capabilities?: string[] } = {}) {
  const suffix = randomUUID().slice(0, 8)
  const provider = await service.createProvider({
    key: `vendor-${suffix}`, name: `厂商 ${suffix}`, providerType: 'openai-completions',
    trustLevel: input.trustLevel ?? 'external', baseUrl: 'https://llm.example.com/v1',
    apiKey: 'apiKey' in input ? input.apiKey : 'test-key-0123456789', actor,
  })
  const updated = await service.createProviderModel({
    providerId: provider.id, modelKey: `qwen-${suffix}`, displayName: `模型 ${suffix}`, capabilities: input.capabilities ?? ['text'], actor,
  })
  return { provider, model: updated.models[0]! }
}

async function api(method: 'GET' | 'PATCH', id: string, body?: unknown, userId = actor) {
  const response = await fetch(`${baseUrl}/${id}/model`, {
    method, headers: { 'content-type': 'application/json', 'x-test-user-id': userId },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const payload = await response.json() as { data?: AgentModelSetting; error?: { code: string; message: string } }
  return { status: response.status, data: payload.data, error: payload.error }
}

test('存量 Agent 跟随平台默认；指定后立即使用该模型，清空后恢复，审计写明前后', async () => {
  const fallback = await service.resolveDefaultRoute()
  assert.equal((await service.resolveAgentRoute(agentId)).routeId, fallback.routeId)
  const initial = await api('GET', agentId)
  assert.equal(initial.data?.modelId, null)
  assert.equal(initial.data?.defaultModel?.id, fallback.modelId)

  const { provider, model } = await addModel({ capabilities: ['text', 'vision'] })
  const [before] = await database<{ revision: number }[]>`select revision from agents where id = ${agentId}`
  const bound = await api('PATCH', agentId, { modelId: model.id })
  assert.equal(bound.status, 200)
  assert.equal(bound.data?.modelId, model.id)
  const option = bound.data?.options.find(item => item.id === model.id)
  assert.deepEqual(option, {
    id: model.id, name: model.displayName, modelKey: model.modelKey, providerName: provider.name,
    available: true, webSearch: false, imageInput: true,
  }, '候选只含选择所需字段，不含服务地址与凭据')
  const [afterBind] = await database<{ revision: number }[]>`select revision from agents where id = ${agentId}`
  assert.equal(afterBind?.revision, before?.revision, '不影响正在编辑的草稿')

  const route = await service.resolveAgentRoute(agentId)
  assert.equal(route.modelKey, model.modelKey)
  assert.equal(route.providerKey, provider.key)
  assert.equal(route.routeId, `agent-model:${agentId}`)
  assert.equal((await service.resolveAgentRoute('agent-other')).routeId, fallback.routeId, '其他 Agent 不受影响')
  assert.equal((await service.resolveDefaultRoute()).routeId, fallback.routeId)

  assert.equal((await api('PATCH', agentId, { modelId: null })).data?.modelId, null)
  assert.equal((await service.resolveAgentRoute(agentId)).routeId, fallback.routeId)
  const audits = await database<{ context: { before: string | null; after: string | null } }[]>`
    select safe_context as context from audit_events
     where tenant_id = ${tenantId} and action = 'agent.model.update' and object_type = 'agent' and object_id = ${agentId}
     order by occurred_at
  `
  assert.deepEqual(audits.map(item => [item.context.before, item.context.after]), [
    [null, `${provider.key}/${model.modelKey}`], [`${provider.key}/${model.modelKey}`, null],
  ], '不同 Provider 可以有同名模型，审计须带 Provider')
})

test('指定的模型停用、缺少能力时报错，不回退到平台默认', async () => {
  const { provider, model } = await addModel()
  await service.setAgentModel({ agentId, modelId: model.id, actor })
  try {
    await assert.rejects(service.resolveAgentRoute(agentId, ['structured-output']), { code: 'MODEL_CAPABILITY_MISMATCH', message: /Agent 指定的模型/ })
    await service.setProviderModelStatus({ modelId: model.id, status: 'disabled', actor })
    await assert.rejects(service.resolveAgentRoute(agentId), { code: 'MODEL_ROUTE_NOT_READY', message: /指定的模型“.+”（qwen-.+）已停用/, suggestion: /“能力 → 模型”/ })
    const setting = await service.getAgentModel(agentId)
    assert.equal(setting.options.find(item => item.id === model.id)?.available, false, '已指定但不可用的模型仍列出')
    await service.setProviderModelStatus({ modelId: model.id, status: 'active', actor })
    await service.setProviderStatus({ providerId: provider.id, status: 'disabled', actor })
    await assert.rejects(service.resolveAgentRoute(agentId), { code: 'MODEL_ROUTE_NOT_READY', message: /所属的 Provider“.+”已停用/ })
  } finally {
    await service.setAgentModel({ agentId, modelId: null, actor })
  }
})

test('不能指定未录入密钥、已停用或不存在的模型；参数与权限校验', async () => {
  const { model: withoutKey } = await addModel({ apiKey: undefined })
  assert.equal((await api('PATCH', agentId, { modelId: withoutKey.id })).status, 409)
  const { model: disabled } = await addModel()
  await service.setProviderModelStatus({ modelId: disabled.id, status: 'disabled', actor })
  assert.equal((await api('PATCH', agentId, { modelId: disabled.id })).status, 409)
  assert.equal((await api('PATCH', agentId, { modelId: 'model-missing' })).status, 422)
  assert.ok((await api('PATCH', agentId, {})).status >= 400, '缺少字段不当作改回默认')
  assert.equal((await api('PATCH', 'agent-missing', { modelId: null })).status, 404)
  assert.equal((await api('GET', 'agent-missing')).status, 404)
  const { model } = await addModel()
  assert.equal((await api('PATCH', agentId, { modelId: model.id }, 'U00001')).status, 403, '普通员工不能修改')
  assert.equal((await service.getAgentModel(agentId)).modelId, null)
  const options = (await service.getAgentModel(agentId)).options.map(item => item.id)
  assert.equal(options.includes(withoutKey.id) || options.includes(disabled.id), false)
})

test('被 Agent 使用的模型不能删除，并列出 Agent 名称', async () => {
  const { provider, model } = await addModel()
  await service.setAgentModel({ agentId, modelId: model.id, actor })
  const [agent] = await database<{ name: string }[]>`select name from agents where id = ${agentId}`
  const listed = (await service.listProviders()).find(item => item.id === provider.id)
  assert.deepEqual(listed?.models[0]?.agentNames, [agent!.name])
  await assert.rejects(service.deleteProviderModel({ modelId: model.id, actor }), (error: { status?: number; message: string }) => {
    assert.equal(error.status, 409)
    assert.ok(error.message.includes(`“${agent!.name}”`))
    return true
  })
  await service.setAgentModel({ agentId, modelId: null, actor })
  await service.deleteProviderModel({ modelId: model.id, actor })
})

test('默认为内部部署时，任一 Agent 指定外部厂商模型就按外部厂商预检', async () => {
  const { model: internal } = await addModel({ trustLevel: 'internal' })
  const { model: external } = await addModel({ trustLevel: 'external' })
  await service.createRoute({ key: 'internal-default', name: '内部默认', providerModelId: internal.id, enabled: true, actor })
  assert.equal(await service.strictestTrustLevel(), 'internal')
  await service.setAgentModel({ agentId, modelId: external.id, actor })
  assert.equal(await service.strictestTrustLevel(), 'external')
  await service.setAgentModel({ agentId, modelId: internal.id, actor })
  assert.equal(await service.strictestTrustLevel(), 'internal')
  await service.setAgentModel({ agentId, modelId: null, actor })
})
