import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import { after, before, test } from 'node:test'

import type { ApiAudience, RequestIdentity } from '../modules/identity/types.ts'
import { PostgresOperationsService } from '../modules/admin/application/postgres-operations-service.ts'
import { PostgresKnowledgeAdminService } from '../modules/knowledge/postgres-knowledge-admin-service.ts'
import { PostgresKnowledgeBaseService } from '../modules/knowledge/postgres-knowledge-base-service.ts'
import { PostgresKnowledgeConnection } from '../modules/knowledge/knowledge-connection.ts'
import { PostgresEncryptedCredentialStore } from '../modules/tool/postgres-encrypted-credential-store.ts'
import { createThrowawayDatabase, type ThrowawayDatabase } from '../infrastructure/postgres/test-database.ts'
import type { DatabaseClient } from '../infrastructure/postgres/database.ts'
import { WeKnoraDouble } from '../testing/weknora-double.ts'
import { registerKnowledgeAdminRoutes } from './admin/knowledge-admin-routes.ts'
import { registerKnowledgeRoutes } from './workbench/knowledge-routes.ts'
import { Router } from './router.ts'

// KB-ADM-01、KB-ADM-02（e2e/catalog/knowledge.md，功能规则第 11 节，WK-S3）：管理端连接配置与加密凭据、
// 全部知识库与跨部门授权。WeKnora 用按 v0.9.0 接口实现的测试 HTTP 服务。

const tenantId = 'tenant-dsh-work'
const adminBase = '/api/admin/v1/knowledge'
const root = `dept-root-${tenantId}`
const ADMIN = 'U00008'
const READER = 'U-kb-admin-reader'
const EMPLOYEE = 'U-kb-admin-employee'

let throwaway: ThrowawayDatabase
let database: DatabaseClient
let server: Server
let baseUrl = ''
let doubleUrl = ''
let connection: PostgresKnowledgeConnection
const double = new WeKnoraDouble()

function identity(userId: string, audience: ApiAudience): RequestIdentity {
  const permissions = audience === 'admin' ? (userId === ADMIN ? ['admin:*'] : ['admin:read']) : ['workbench:use']
  return {
    audience, applicationId: 'knowledge-admin-test', sessionHash: `session-${userId}`, userId, subject: userId,
    profile: { id: userId, name: userId, title: '管理员', department: '', avatarText: '管', role: 'platform_admin'},
    roleIds: [], permissions, dataScopes: [], authorizationVersion: 1, identityProvider: 'local-password',
  }
}

async function api(user: string, method: string, path: string, body?: unknown) {
  const init: RequestInit = { method, headers: { Accept: 'application/json', 'x-test-user': user } }
  if (body !== undefined) {
    (init.headers as Record<string, string>)['Content-Type'] = 'application/json'
    init.body = JSON.stringify(body)
  }
  const response = await fetch(`${baseUrl}${path}`, init)
  const text = await response.text()
  let json: { data?: any; error?: { message: string } } | null = null
  try { json = JSON.parse(text) } catch { json = null }
  return { status: response.status, data: json?.data, text }
}

async function ok(method: string, path: string, body?: unknown, user = ADMIN) {
  const result = await api(user, method, path, body)
  assert.equal(result.status, 200, `${method} ${path}: ${result.text}`)
  return result.data
}

before(async () => {
  throwaway = await createThrowawayDatabase({ namePrefix: 'dsh_work_knowledge_admin_test', maxConnections: 4 })
  database = throwaway.client
  doubleUrl = await double.start()
  const credentials = new PostgresEncryptedCredentialStore(database, { masterKeyBase64: randomBytes(32).toString('base64') })
  connection = new PostgresKnowledgeConnection(database, {
    credentials,
    bootstrap: { baseUrl: doubleUrl, apiKey: double.apiKey, embeddingModelId: 'embed-1' },
  })
  await connection.ensureBootstrap()
  const operations = new PostgresOperationsService(database)
  const router = new Router({
    authenticateApi: (request: IncomingMessage, audience: ApiAudience) =>
      Promise.resolve(identity(String(request.headers['x-test-user']), audience)),
  })
  registerKnowledgeAdminRoutes(router, new PostgresKnowledgeAdminService(database, operations, connection, credentials, {
    embeddingCheck: { pollMs: 20, timeoutMs: 300 },
  }))
  registerKnowledgeRoutes(router, new PostgresKnowledgeBaseService(database, operations, connection))
  server = createServer((request, response) => void router.handle(request, response))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  baseUrl = `http://127.0.0.1:${address.port}`

  for (const [id, role] of [[READER, 'role-employee'], [EMPLOYEE, 'role-employee']] as const) {
    await database`insert into users (id, tenant_id, external_subject, display_name, status) values (${id}, ${tenantId}, ${`test:${id}`}, ${id}, 'active')`
    await database`insert into user_roles (tenant_id, user_id, role_id) values (${tenantId}, ${id}, ${role}) on conflict do nothing`
  }
  await database`
    insert into org_departments (id, tenant_id, parent_id, name, path, status) values
      ('dept-supply', ${tenantId}, ${root}, '供应链部', ${`/${root}/dept-supply/`}, 'active'),
      ('dept-plan', ${tenantId}, 'dept-supply', '计划组', ${`/${root}/dept-supply/dept-plan/`}, 'active'),
      ('dept-finance', ${tenantId}, ${root}, '财务部', ${`/${root}/dept-finance/`}, 'active'),
      ('dept-quality', ${tenantId}, ${root}, '质量部', ${`/${root}/dept-quality/`}, 'removed')
  `
  await database`insert into org_department_members (tenant_id, department_id, user_id, is_primary) values (${tenantId}, 'dept-finance', ${EMPLOYEE}, true)`
})

after(async () => {
  server?.close()
  await double.stop()
  await throwaway?.dispose()
})

test('KB-ADM-01 连接配置：API Key 加密保存、只返回末四位，测试连接与停用立即生效', async () => {
  const initial = await ok('GET', adminBase)
  assert.equal(initial.connection.credentialSource, 'deployment')
  assert.equal(initial.connection.enabled, true)
  assert.equal(initial.connection.credentialReadable, true)

  // 管理员只改嵌入模型（Key 仍来自部署配置）：重启时部署配置不覆盖管理端的修改。
  await ok('PUT', `${adminBase}/connection`, { baseUrl: doubleUrl, embeddingModelId: 'embed-x', enabled: true })
  await connection.ensureBootstrap()
  assert.equal((await ok('GET', adminBase)).connection.embeddingModelId, 'embed-x')

  // 已保存的 Key 只发往已保存的地址：测试或保存其他地址必须填写 Key。
  const other = new WeKnoraDouble()
  const otherUrl = await other.start()
  try {
    assert.deepEqual(await ok('POST', `${adminBase}/connection/test`, { baseUrl: otherUrl }), { ok: false, reason: 'api_key_required' })
    assert.equal((await api(ADMIN, 'PUT', `${adminBase}/connection`, { baseUrl: otherUrl, enabled: true })).status, 422)
    assert.equal(other.requests.length, 0, '其他地址没有收到任何请求')

    // Key 仍来自部署配置时，地址跟随部署配置（规范化后），部署配置的 Key 不会发往管理端留下的旧地址；管理端改过的嵌入模型保留。
    await new PostgresKnowledgeConnection(database, { bootstrap: { baseUrl: `${otherUrl}/`, apiKey: double.apiKey } }).ensureBootstrap()
    const moved = (await ok('GET', adminBase)).connection
    assert.equal(moved.baseUrl, otherUrl)
    assert.equal(moved.embeddingModelId, 'embed-x')
    await connection.ensureBootstrap()
    assert.equal((await ok('GET', adminBase)).connection.baseUrl, doubleUrl)
  } finally {
    await other.stop()
  }

  // 测试连接：填写的错误 Key 返回认证失败分类，已保存的配置可用。
  assert.deepEqual(await ok('POST', `${adminBase}/connection/test`, { apiKey: 'wrong-weknora-key-0000' }), { ok: false, reason: 'auth' })
  assert.equal((await api(ADMIN, 'POST', `${adminBase}/connection/test`, { apiKey: 'bad key' })).status, 422)
  // 已保存的连接测试成功后，之前的失败不再显示为“暂不可用”。
  await database`update external_knowledge_connections set last_success_at = now() - interval '1 hour', last_failure_at = now() - interval '1 minute', last_failure_reason = 'timeout'`
  assert.deepEqual(await ok('POST', `${adminBase}/connection/test`, {}), { ok: true, reason: null })
  const tested = (await ok('GET', adminBase)).connection
  assert.ok(tested.lastSuccessAt > tested.lastFailureAt)

  const saved = await ok('PUT', `${adminBase}/connection`, {
    baseUrl: `${doubleUrl}/api/v1/`, apiKey: double.apiKey, credentialExpiresAt: '2027-05-01T00:00:00Z', embeddingModelId: 'embed-2', enabled: true,
  })
  assert.equal(saved.connection.credentialSource, 'admin')
  assert.equal(saved.connection.credentialHint, double.apiKey.slice(-4))
  assert.equal(saved.connection.baseUrl, doubleUrl, '去掉末尾斜杠与 /api/v1')
  assert.equal(saved.connection.embeddingModelId, 'embed-2')
  assert.equal(saved.connection.lastFailureAt, null, '换了 Key 后清除旧的失败记录')
  const overviewText = (await api(ADMIN, 'GET', adminBase)).text
  assert.doesNotMatch(overviewText, new RegExp(double.apiKey), '读取接口不返回明文')
  const [secret] = await database<{ ciphertext: Uint8Array }[]>`select ciphertext from credential_secrets where tenant_id = ${tenantId}`
  assert.ok(secret && !Buffer.from(secret.ciphertext).toString('utf8').includes(double.apiKey), '数据库只存密文')

  // 不更换 Key 时保存其他字段，原 Key 继续可用。
  await ok('PUT', `${adminBase}/connection`, { baseUrl: doubleUrl, embeddingModelId: 'embed-2', enabled: true })
  assert.ok(await connection.client(), '原 Key 保持不变')
  assert.equal((await ok('GET', adminBase)).connection.credentialExpiresAt, '2027-05-01T00:00:00.000Z')
  // 换新 Key 且未填写到期时间：不沿用旧 Key 的到期时间。
  const rotated = await ok('PUT', `${adminBase}/connection`, { baseUrl: doubleUrl, apiKey: double.apiKey, embeddingModelId: 'embed-2', enabled: true })
  assert.equal(rotated.connection.credentialExpiresAt, null)
  assert.ok(await connection.client(), '新 Key 立即生效')
  assert.equal((await api(ADMIN, 'PUT', `${adminBase}/connection`, { baseUrl: doubleUrl, apiKey: 'key with\nnewline', enabled: true })).status, 422)

  assert.equal((await api(ADMIN, 'PUT', `${adminBase}/connection`, { baseUrl: 'ftp://weknora', enabled: true })).status, 422)
  assert.equal((await api(ADMIN, 'PUT', `${adminBase}/connection`, { baseUrl: `${doubleUrl}/api/v1?x=1`, enabled: true })).status, 422, '地址不能带查询参数')
  assert.equal((await api(READER, 'PUT', `${adminBase}/connection`, { baseUrl: doubleUrl, enabled: true })).status, 403)
  assert.equal((await api(READER, 'GET', adminBase)).status, 200)

  // 停用后员工端立即不可用，启用后恢复。
  await ok('PUT', `${adminBase}/connection`, { baseUrl: doubleUrl, embeddingModelId: 'embed-2', enabled: false })
  assert.equal(await connection.client(), null)
  assert.equal((await ok('GET', '/api/workbench/v1/knowledge/status', undefined, EMPLOYEE)).enabled, false)
  await ok('PUT', `${adminBase}/connection`, { baseUrl: doubleUrl, embeddingModelId: 'embed-2', enabled: true })
  assert.equal((await ok('GET', '/api/workbench/v1/knowledge/status', undefined, EMPLOYEE)).enabled, true)

  // 规则调整前保存的地址（带 /api/v1）：规范化后相同，不算更换地址，不要求重填 Key。
  await database`update external_knowledge_connections set base_url = ${`${doubleUrl}/api/v1`}`
  assert.deepEqual(await ok('POST', `${adminBase}/connection/test`, { baseUrl: doubleUrl }), { ok: true, reason: null })
  assert.equal((await ok('PUT', `${adminBase}/connection`, { baseUrl: doubleUrl, embeddingModelId: 'embed-2', enabled: true })).connection.baseUrl, doubleUrl)

  // 未配置凭据主密钥时不能保存 API Key。
  const withoutMasterKey = new PostgresKnowledgeAdminService(database, new PostgresOperationsService(database), connection)
  await assert.rejects(
    withoutMasterKey.updateConnection(ADMIN, { baseUrl: doubleUrl, apiKey: 'another-weknora-key-1', enabled: true }),
    (error: { status?: number }) => error.status === 409,
  )

  const [audit] = await database<{ count: number; leaked: number }[]>`
    select count(*)::int as count, count(*) filter (where safe_context::text like ${`%${double.apiKey}%`})::int as leaked
      from audit_events where tenant_id = ${tenantId} and action = 'knowledge.connection.update'
  `
  assert.equal(audit?.count, 7)
  assert.equal(audit?.leaked, 0, '审计不含 API Key')
})

test('KB-ADM-02 全部知识库：跨部门授权、归属部门、需重建与删除', async () => {
  const departments = await ok('GET', `${adminBase}/departments`)
  assert.deepEqual(departments.map((item: any) => item.label), ['全公司', '财务部', '供应链部', '供应链部 / 计划组'])

  let list = await ok('POST', `${adminBase}/bases`, { name: '全员安全制度', ownerDepartmentId: 'dept-supply' })
  const created = list.items.find((item: any) => item.name === '全员安全制度')
  assert.equal(created.embeddingModelId, 'embed-2')
  assert.equal(created.needsRebuild, false)
  assert.deepEqual(created.grants.map((grant: any) => [grant.departmentName, grant.includeDescendants, grant.grantedVia]), [['供应链部', true, 'admin']])
  assert.equal([...double.knowledgeBases.values()].at(-1)?.embedding_model_id, 'embed-2')
  assert.equal((await api(ADMIN, 'POST', `${adminBase}/bases`, { name: '根部门库', ownerDepartmentId: root })).status, 422)

  // 财务部员工此时看不到；管理员授给全公司后可见，撤销后又不可见。
  const visible = async () => (await ok('GET', '/api/workbench/v1/knowledge-bases?stats=false', undefined, EMPLOYEE)).map((item: any) => item.name)
  assert.deepEqual(await visible(), [])
  list = await ok('POST', `${adminBase}/bases/${created.id}/grants`, { departmentId: root })
  const rootGrant = list.items.find((item: any) => item.id === created.id).grants.find((grant: any) => grant.departmentName === '全公司')
  assert.ok(rootGrant)
  assert.deepEqual(await visible(), ['全员安全制度'])
  list = await ok('DELETE', `${adminBase}/bases/${created.id}/grants/${rootGrant.id}`)
  assert.deepEqual(await visible(), [])

  const auditOf = async (action: string) => (await database<{ text: string }[]>`
    select safe_context::text as text from audit_events where tenant_id = ${tenantId} and action = ${action} order by occurred_at desc limit 1
  `)[0]?.text ?? ''
  assert.match(await auditOf('knowledge.grant.revoke'), /对全公司的授权/, '审计写部门名称')

  // 再次授给已有授权的部门：按本次选择更新“含下级”。
  list = await ok('POST', `${adminBase}/bases/${created.id}/grants`, { departmentId: 'dept-supply', includeDescendants: false })
  assert.deepEqual(list.items.find((item: any) => item.id === created.id).grants.map((grant: any) => [grant.departmentName, grant.includeDescendants]), [['供应链部', false]])

  // 管理员可以撤到没有任何授权（包括员工或管理员授予的最后一条）。
  const ownerGrant = list.items.find((item: any) => item.id === created.id).grants[0]
  list = await ok('DELETE', `${adminBase}/bases/${created.id}/grants/${ownerGrant.id}`)
  assert.deepEqual(list.items.find((item: any) => item.id === created.id).grants, [])

  // 归属部门：只能是有效的非根部门。
  list = await ok('PATCH', `${adminBase}/bases/${created.id}`, { ownerDepartmentId: 'dept-plan' })
  assert.equal(list.items.find((item: any) => item.id === created.id).ownerDepartmentName, '计划组')
  assert.equal((await api(ADMIN, 'PATCH', `${adminBase}/bases/${created.id}`, { ownerDepartmentId: 'dept-quality' })).status, 422)

  // 归属部门已删除、嵌入模型与当前配置不同的知识库被标出。
  await database`
    insert into external_knowledge_bases (id, tenant_id, connection_id, external_id, name, owner_department_id, embedding_model_id, created_by)
    values ('kb-legacy', ${tenantId}, ${connection.connectionId}, 'ext-legacy', '旧版质量手册', 'dept-quality', 'embed-1', ${ADMIN})
  `
  const legacy = (await ok('GET', `${adminBase}/bases`)).items.find((item: any) => item.id === 'kb-legacy')
  assert.equal(legacy.ownerDepartmentActive, false)
  assert.equal(legacy.needsRebuild, true)
  assert.deepEqual(legacy.grants, [])

  assert.equal((await api(READER, 'POST', `${adminBase}/bases/${created.id}/grants`, { departmentId: root })).status, 403)
  list = await ok('DELETE', `${adminBase}/bases/${created.id}`)
  assert.ok(!list.items.some((item: any) => item.id === created.id))

  double.failWith = 503
  try {
    const unavailable = await ok('GET', `${adminBase}/bases`)
    assert.equal(unavailable.statsAvailable, false, 'WeKnora 不可用时仍可查看知识库与授权')
    assert.equal(unavailable.items[0].documentCount, null)
  } finally {
    double.failWith = null
  }
})

test('KB-ADM-02 维护人：管理员整体设置，只能选在职业务员工，维护人可见并管理文档（RO8）', async () => {
  let list = await ok('POST', `${adminBase}/bases`, { name: '供应链维护人库', ownerDepartmentId: 'dept-supply' })
  const base = list.items.find((item: any) => item.name === '供应链维护人库')
  assert.deepEqual(base.maintainers, [])
  const visible = async () => (await ok('GET', '/api/workbench/v1/knowledge-bases?stats=false', undefined, EMPLOYEE)).map((item: any) => item.name)
  assert.ok(!(await visible()).includes('供应链维护人库'))

  // 非业务账号不能当维护人。
  assert.equal((await api(ADMIN, 'PUT', `${adminBase}/bases/${base.id}/maintainers`, { userIds: [EMPLOYEE] })).status, 422)
  await database`update users set business_user = true where tenant_id = ${tenantId} and id = ${EMPLOYEE}`
  assert.equal((await api(ADMIN, 'PUT', `${adminBase}/bases/${base.id}/maintainers`, { userIds: ['U-missing'] })).status, 422)
  assert.equal((await api(ADMIN, 'PUT', `${adminBase}/bases/${base.id}/maintainers`, {
    userIds: Array.from({ length: 21 }, (_, index) => `U-${index}`),
  })).status, 422)
  assert.equal((await api(READER, 'PUT', `${adminBase}/bases/${base.id}/maintainers`, { userIds: [EMPLOYEE] })).status, 403)

  list = await ok('PUT', `${adminBase}/bases/${base.id}/maintainers`, { userIds: [EMPLOYEE] })
  assert.deepEqual(list.items.find((item: any) => item.id === base.id).maintainers.map((user: any) => user.id), [EMPLOYEE])
  const [audit] = await database<{ text: string }[]>`
    select safe_context::text as text from audit_events where tenant_id = ${tenantId} and action = 'knowledge.maintainers.set' order by occurred_at desc limit 1
  `
  assert.match(audit?.text ?? '', /供应链维护人库/)

  // 财务部员工不在可见部门中，成为维护人后能看到并管理文档。
  assert.ok((await visible()).includes('供应链维护人库'))
  const detail = await ok('GET', `/api/workbench/v1/knowledge-bases/${base.id}`, undefined, EMPLOYEE)
  assert.equal(detail.canManageDocuments, true)
  assert.equal(detail.canManageBase, false)

  list = await ok('PUT', `${adminBase}/bases/${base.id}/maintainers`, { userIds: [] })
  assert.deepEqual(list.items.find((item: any) => item.id === base.id).maintainers, [])
  assert.ok(!(await visible()).includes('供应链维护人库'))
  await ok('DELETE', `${adminBase}/bases/${base.id}`)
})

test('KB-ADM-05 配置提示：摘要模型标记、重排序结果，管理员再次授予的授权归管理员（功能规则第 11 节）', async () => {
  let list = await ok('POST', `${adminBase}/bases`, { name: '摘要检查库', ownerDepartmentId: 'dept-finance' })
  const created = list.items.find((item: any) => item.name === '摘要检查库')
  const externalId = [...double.knowledgeBases.keys()].at(-1)!
  assert.ok(!('summary_model_id' in (double.knowledgeBases.get(externalId) ?? {})), '平台建库不带摘要模型')
  assert.equal(created.summaryModelConfigured, false)
  assert.equal(created.status, 'active')
  double.summaryModels.set(externalId, 'chat-model-online')
  list = await ok('GET', `${adminBase}/bases`)
  assert.equal(list.items.find((item: any) => item.id === created.id).summaryModelConfigured, true)

  await database`update external_knowledge_connections set last_rerank_outcome = 'model_unavailable', last_rerank_at = now() where tenant_id = ${tenantId}`
  const overview = await ok('GET', adminBase)
  assert.equal(overview.connection.lastRerankOutcome, 'model_unavailable')
  assert.ok(overview.connection.lastRerankAt)
  // 不可用次数按失败审计统计（连接停用不写该审计，评审 #116）。
  await database`
    insert into audit_events (id, tenant_id, actor_type, actor_id, action, object_type, object_id, result, trace_id)
    values ('audit-kb-unavailable-1', ${tenantId}, 'user', ${EMPLOYEE}, 'knowledge.retrieve.unavailable', 'run', 'run-x', 'failed', 'trace-x')
  `
  const counted = await ok('GET', adminBase)
  assert.equal(counted.health.unavailable24h, overview.health.unavailable24h + 1)
  assert.equal(counted.health.retrievals24h, overview.health.retrievals24h + 1)

  // 员工授予的授权被管理员再次授予（含相同或不同的“含下级”）后归管理员，员工不能再撤销。
  await database`
    insert into external_knowledge_base_grants (id, tenant_id, knowledge_base_id, department_id, include_descendants, granted_by, granted_via)
    values ('grant-employee-plan', ${tenantId}, ${created.id}, 'dept-plan', true, ${EMPLOYEE}, 'employee')
  `
  list = await ok('POST', `${adminBase}/bases/${created.id}/grants`, { departmentId: 'dept-plan', includeDescendants: true })
  const plan = list.items.find((item: any) => item.id === created.id).grants.find((grant: any) => grant.departmentId === 'dept-plan')
  assert.equal(plan.grantedVia, 'admin')
  assert.equal(plan.id, 'grant-employee-plan', '更新原授权，不新增')
  await ok('DELETE', `${adminBase}/bases/${created.id}`)
})

test('KB-ADM-04 更换连接地址：原有知识库标为原连接已更换，确认新地址中存在后才能恢复（功能规则第 11 节）', async () => {
  let list = await ok('POST', `${adminBase}/bases`, { name: '迁移验证库', ownerDepartmentId: 'dept-finance' })
  const created = list.items.find((item: any) => item.name === '迁移验证库')
  const externalId = [...double.knowledgeBases.keys()].at(-1)!
  const visible = async () => (await ok('GET', '/api/workbench/v1/knowledge-bases?stats=false', undefined, EMPLOYEE)).map((item: any) => item.name)
  const statusOf = (items: any[], id: string) => items.find(item => item.id === id)?.status
  assert.deepEqual(await visible(), ['迁移验证库'])

  // 只改末尾斜杠或补上 /api/v1：规范化后相同，不算更换。
  await ok('PUT', `${adminBase}/connection`, { baseUrl: `${doubleUrl}/api/v1/`, embeddingModelId: 'embed-2', enabled: true })
  assert.equal(statusOf((await ok('GET', `${adminBase}/bases`)).items, created.id), 'active')

  // 新地址是另一个 WeKnora，其中只有“迁移验证库”（例如同一实例换了访问地址）。
  const other = new WeKnoraDouble(double.apiKey)
  const otherUrl = await other.start()
  try {
    other.knowledgeBases.set(externalId, { name: '迁移验证库' })
    await ok('PUT', `${adminBase}/connection`, { baseUrl: otherUrl, apiKey: double.apiKey, embeddingModelId: 'embed-2', enabled: true })
    list = await ok('GET', `${adminBase}/bases`)
    assert.equal(statusOf(list.items, created.id), 'unavailable')
    assert.equal(statusOf(list.items, 'kb-legacy'), 'unavailable')
    assert.deepEqual(await visible(), [], '员工端不显示原连接的知识库')
    const [audit] = await database<{ text: string }[]>`
      select safe_context::text as text from audit_events
       where tenant_id = ${tenantId} and action = 'knowledge.connection.update' order by occurred_at desc limit 1
    `
    assert.match(audit?.text ?? '', /标为原连接已更换/)

    assert.equal((await api(READER, 'POST', `${adminBase}/bases/${created.id}/restore`)).status, 403)
    list = await ok('POST', `${adminBase}/bases/${created.id}/restore`)
    assert.equal(statusOf(list.items, created.id), 'active')
    assert.deepEqual(await visible(), ['迁移验证库'])
    assert.equal((await api(ADMIN, 'POST', `${adminBase}/bases/kb-legacy/restore`)).status, 409, '新地址中没有的知识库不能恢复')
    assert.equal((await api(ADMIN, 'POST', `${adminBase}/bases/${created.id}/restore`)).status, 409, '有效的知识库不需要恢复')
  } finally {
    await other.stop()
  }

  // 部署配置提供连接、管理员从未保存过 Key 时，部署配置的地址变化同样标为原连接已更换。
  await database`update external_knowledge_connections set credential_ref = null, base_url = ${doubleUrl} where tenant_id = ${tenantId}`
  await database`update external_knowledge_bases set status = 'active' where tenant_id = ${tenantId} and status = 'unavailable'`
  const moved = new PostgresKnowledgeConnection(database, { bootstrap: { baseUrl: 'http://127.0.0.1:9', apiKey: double.apiKey } })
  await moved.ensureBootstrap()
  const [row] = await database<{ count: number }[]>`
    select count(*)::int as count from external_knowledge_bases where tenant_id = ${tenantId} and status = 'unavailable'
  `
  assert.ok((row?.count ?? 0) >= 2)
})

test('KB-ADM-08 校验嵌入模型：临时库上传小文件等解析，结束即删除；无效、超时、清理失败如实返回', async () => {
  double.reset()
  // 前面的用例改过连接：先恢复为测试替身的地址与 Key。
  await ok('PUT', `${adminBase}/connection`, { baseUrl: doubleUrl, enabled: true, apiKey: double.apiKey })
  const verify = (body: Record<string, unknown>, user = ADMIN) => api(user, 'POST', `${adminBase}/connection/verify-embedding-model`, body)
  const leftover = () => [...double.knowledgeBases.values()].filter(base => String(base.name).startsWith('dsh-work 嵌入模型校验'))

  // 有效模型：解析完成，临时库已删除；建库请求带的是待校验的模型。
  double.embeddingModels = new Set(['embed-valid'])
  const valid = await verify({ embeddingModelId: ' embed-valid ' })
  assert.equal(valid.status, 200, valid.text)
  assert.deepEqual(valid.data, { ok: true, reason: null, detail: null, cleanupFailed: false })
  assert.ok(double.requests.some(request => request.method === 'POST' && request.path === '/api/v1/knowledge-bases' && (request.body as { embedding_model_id?: string } | null)?.embedding_model_id === 'embed-valid'))
  assert.deepEqual(leftover(), [])

  // 填了模型名称：WeKnora 建库成功、解析失败，返回 parse_failed 与 WeKnora 的说明。
  assert.deepEqual((await verify({ embeddingModelId: 'bge-m3' })).data, { ok: false, reason: 'parse_failed', detail: 'parse failed', cleanupFailed: false })
  assert.deepEqual(leftover(), [])

  // 一直停在解析中：超时返回 parse_timeout，临时库同样删除。
  double.embeddingModels = null
  assert.equal((await verify({ embeddingModelId: 'embed-valid' })).data.reason, 'parse_timeout')
  assert.deepEqual(leftover(), [])

  // 临时库删不掉：结果照常返回，并提示需要到 WeKnora 中清理。
  double.embeddingModels = new Set(['embed-valid'])
  double.failDeleteKnowledgeBaseWith = 500
  assert.deepEqual((await verify({ embeddingModelId: 'embed-valid' })).data, { ok: true, reason: null, detail: null, cleanupFailed: true })
  // 临时库已不存在（404）不算删除失败。
  double.failDeleteKnowledgeBaseWith = 404
  assert.equal((await verify({ embeddingModelId: 'embed-valid' })).data.cleanupFailed, false)
  double.failDeleteKnowledgeBaseWith = null

  // 已保存的 Key 只发往已保存的地址；连接类故障返回原因分类。
  assert.equal((await verify({ embeddingModelId: 'embed-valid', baseUrl: 'http://127.0.0.1:9/' })).data.reason, 'api_key_required')
  double.failWith = 503
  assert.equal((await verify({ embeddingModelId: 'embed-valid' })).data.reason, 'server')
  double.failWith = null

  // 校验要填写模型 ID；只读管理员不能执行。
  assert.equal((await verify({ embeddingModelId: '  ' })).status, 422)
  assert.equal((await verify({ embeddingModelId: 'embed-valid' }, READER)).status, 403)
  const [audit] = await database<{ count: number }[]>`
    select count(*)::int as count from audit_events where tenant_id = ${tenantId} and action = 'knowledge.embedding_model.verify'
  `
  // 实际执行的 7 次（含未发往 WeKnora 的 api_key_required）都写审计；422 与 403 不算执行。
  assert.equal(audit?.count, 7, 'each executed check is audited')
})

test('KB-ADM-02 个人库：仅平台管理员可见，不进入需要处理，转换需显式意图', async () => {
  await database`
    insert into external_knowledge_bases (id, tenant_id, connection_id, external_id, name, owner_user_id, embedding_model_id, created_by)
    values ('kb-personal', ${tenantId}, ${connection.connectionId}, 'ext-personal', '员工个人库', ${EMPLOYEE}, 'embed-2', ${EMPLOYEE})
  `
  const list = await ok('GET', `${adminBase}/bases`)
  const personal = list.items.find((item: any) => item.id === 'kb-personal')
  assert.ok(personal)
  assert.equal(personal.scope, 'personal')
  assert.equal(personal.ownerUserId, EMPLOYEE)
  assert.equal(personal.ownerName, EMPLOYEE)
  assert.equal(personal.ownerDepartmentId, null)
  assert.equal(personal.ownerDepartmentName, null)
  assert.equal(personal.ownerDepartmentActive, null)
  assert.deepEqual(personal.grants, [])
  // 只有知识模块查看权限的管理员看不到个人库。
  const readerList = await ok('GET', `${adminBase}/bases`, undefined, READER)
  assert.ok(!readerList.items.some((item: any) => item.id === 'kb-personal'))

  // 个人库不能直接增删授权。
  assert.equal((await api(ADMIN, 'POST', `${adminBase}/bases/kb-personal/grants`, { departmentId: 'dept-finance' })).status, 409)
  assert.equal((await api(ADMIN, 'DELETE', `${adminBase}/bases/kb-personal/grants/none`)).status, 404)
  // 个人库也不能设置全员/人员可见范围或维护人，否则会被共享给他人。
  assert.equal((await api(ADMIN, 'PUT', `${adminBase}/bases/kb-personal/audience`, { allEmployees: true, userIds: [] })).status, 409)
  assert.equal((await api(ADMIN, 'PUT', `${adminBase}/bases/kb-personal/maintainers`, { userIds: [EMPLOYEE] })).status, 409)
  assert.equal((await database<{ n: number }[]>`
    select count(*)::int as n from external_knowledge_base_maintainers where tenant_id = ${tenantId} and knowledge_base_id = 'kb-personal'
  `)[0]?.n, 0)

  // 未带转换意图、伪造所有者/scope 均被拒绝。
  assert.equal((await api(ADMIN, 'PATCH', `${adminBase}/bases/kb-personal`, { ownerDepartmentId: 'dept-finance' })).status, 422)
  assert.equal((await api(ADMIN, 'PATCH', `${adminBase}/bases/kb-personal`, { ownerUserId: EMPLOYEE, ownerDepartmentId: 'dept-finance' })).status, 422)
  assert.equal((await api(ADMIN, 'PATCH', `${adminBase}/bases/kb-personal`, { scope: 'personal', ownerDepartmentId: 'dept-finance' })).status, 422)
  assert.equal((await api(READER, 'PATCH', `${adminBase}/bases/kb-personal`, { ownerDepartmentId: 'dept-finance', convertToDepartment: true })).status, 403)

  // 平台管理员显式转换：清空 owner_user_id，只保留目标部门的管理员授权。
  const converted = await ok('PATCH', `${adminBase}/bases/kb-personal`, { ownerDepartmentId: 'dept-finance', convertToDepartment: true })
  const after = converted.items.find((item: any) => item.id === 'kb-personal')
  assert.equal(after.scope, 'department')
  assert.equal(after.ownerUserId, null)
  assert.equal(after.ownerDepartmentName, '财务部')
  assert.deepEqual(after.grants.map((grant: any) => [grant.departmentName, grant.includeDescendants, grant.grantedVia]), [['财务部', true, 'admin']])
  const [convertAudit] = await database<{ text: string }[]>`
    select safe_context::text as text from audit_events
     where tenant_id = ${tenantId} and action = 'knowledge.base.convert' order by occurred_at desc limit 1
  `
  assert.match(convertAudit?.text ?? '', /转为部门库|财务部/)

  // 转换后目标部门员工可见；重复转换稳定冲突。
  const visible = (await ok('GET', '/api/workbench/v1/knowledge-bases?stats=false', undefined, EMPLOYEE)).map((item: any) => item.name)
  assert.ok(visible.includes('员工个人库'))
  assert.equal((await api(ADMIN, 'PATCH', `${adminBase}/bases/kb-personal`, { ownerDepartmentId: 'dept-finance', convertToDepartment: true })).status, 409)

  await ok('DELETE', `${adminBase}/bases/kb-personal`)
})

// D1（工作流 D）：管理端部门库树、调整上级、归属变更冲突、删除占位与受控对账、连接配置修订。
test('KB-ADM-07 管理端部门库树：建子库继承归属、真实深度 422、移动防环/防跨部门、归属变更冲突', async () => {
  // 前面的用例改过连接（嵌入模型为空）：先恢复可建库的连接配置。
  await ok('PUT', `${adminBase}/connection`, { baseUrl: doubleUrl, apiKey: double.apiKey, embeddingModelId: 'embed-2', enabled: true })
  const createRoot = async (name: string, ownerDepartmentId: string) => {
    const list = await ok('POST', `${adminBase}/bases`, { name, ownerDepartmentId })
    return list.items.find((item: any) => item.name === name)
  }
  const createChild = async (name: string, parentId: string, extra: Record<string, unknown> = {}) => {
    const list = await ok('POST', `${adminBase}/bases`, { name, parentId, ...extra })
    return list.items.find((item: any) => item.name === name)
  }
  const itemOf = async (id: string) => (await ok('GET', `${adminBase}/bases`)).items.find((item: any) => item.id === id)

  const supplyRoot = await createRoot('树-供应链根库', 'dept-supply')
  const otherRoot = await createRoot('树-供应链第二根库', 'dept-supply')
  const financeRoot = await createRoot('树-财务根库', 'dept-finance')
  assert.equal(supplyRoot.parentId, null)
  assert.equal(supplyRoot.depth, 0)
  assert.equal(supplyRoot.trueDepth, 0)

  // 子库继承父库归属部门；可以有 3 层（根 0、子 1、孙 2）。
  const child = await createChild('树-计划子库', supplyRoot.id)
  assert.equal(child.parentId, supplyRoot.id)
  assert.equal(child.parentName, '树-供应链根库')
  assert.equal(child.ownerDepartmentName, '供应链部')
  assert.equal(child.trueDepth, 1)
  assert.equal(child.depth, 1)
  assert.equal(child.childCount, 0)
  assert.equal((await itemOf(supplyRoot.id)).childCount, 1)
  const grandchild = await createChild('树-计划孙库', child.id)
  assert.equal(grandchild.trueDepth, 2)
  // 第 4 层被拒绝；子库归属必须与父库一致。
  assert.equal((await api(ADMIN, 'POST', `${adminBase}/bases`, { name: '树-第四层', parentId: grandchild.id })).status, 422)
  assert.equal((await api(ADMIN, 'POST', `${adminBase}/bases`, { name: '树-跨部门子库', parentId: supplyRoot.id, ownerDepartmentId: 'dept-finance' })).status, 422)
  // 管理端不能给个人库建子库（个人库父库按不可见处理）。
  await database`
    insert into external_knowledge_bases (id, tenant_id, connection_id, external_id, name, owner_user_id, embedding_model_id, created_by)
    values ('kb-http-personal', ${tenantId}, ${connection.connectionId}, 'ext-http-personal', 'HTTP 个人库', ${EMPLOYEE}, 'embed-2', ${EMPLOYEE})
  `
  assert.equal((await api(ADMIN, 'POST', `${adminBase}/bases`, { name: '树-个人库子库', parentId: 'kb-http-personal' })).status, 403)

  // 调整上级：设为顶级库再移回；成环、跨部门、跨个人库与深度超限被拒绝。
  let list = await ok('POST', `${adminBase}/bases/${grandchild.id}/move`, { parentId: null })
  assert.equal(list.items.find((item: any) => item.id === grandchild.id).parentId, null)
  list = await ok('POST', `${adminBase}/bases/${grandchild.id}/move`, { parentId: child.id })
  assert.equal(list.items.find((item: any) => item.id === grandchild.id).parentId, child.id)
  assert.equal((await api(ADMIN, 'POST', `${adminBase}/bases/${supplyRoot.id}/move`, { parentId: grandchild.id })).status, 409, '不能移到自己的后代下')
  assert.equal((await api(ADMIN, 'POST', `${adminBase}/bases/${child.id}/move`, { parentId: financeRoot.id })).status, 422, '不能跨部门移动')
  assert.equal((await api(ADMIN, 'POST', `${adminBase}/bases/${child.id}/move`, { parentId: 'kb-http-personal' })).status, 422, '不能移到个人库下')
  // 深度：供应链根库整棵子树高 2，移到另一个根库的子库（深 1）下会到第 4 层。
  const otherChild = await createChild('树-第二根子库', otherRoot.id)
  assert.equal((await api(ADMIN, 'POST', `${adminBase}/bases/${supplyRoot.id}/move`, { parentId: otherChild.id })).status, 422, '整棵子树最多 3 层')
  // 管理端不能移动个人库：个人库树只由员工本人维护。
  await database`
    insert into external_knowledge_bases (id, tenant_id, connection_id, external_id, name, owner_user_id, embedding_model_id, created_by, parent_id)
    values ('kb-http-personal-child', ${tenantId}, ${connection.connectionId}, 'ext-http-personal-child', 'HTTP 个人子库', ${EMPLOYEE}, 'embed-2', ${EMPLOYEE}, 'kb-http-personal')
  `
  assert.equal((await api(ADMIN, 'POST', `${adminBase}/bases/kb-http-personal-child/move`, { parentId: null })).status, 403)

  // 修改归属（convertToDepartment 是 updateOwner 的布尔参数）：有父库或子库时 409。
  assert.equal((await api(ADMIN, 'PATCH', `${adminBase}/bases/${child.id}`, { ownerDepartmentId: 'dept-finance' })).status, 409, '有父库时不能改归属')
  assert.equal((await api(ADMIN, 'PATCH', `${adminBase}/bases/${supplyRoot.id}`, { ownerDepartmentId: 'dept-finance' })).status, 409, '有子库时不能改归属')
  assert.equal((await api(ADMIN, 'PATCH', `${adminBase}/bases/kb-http-personal-child`, { ownerDepartmentId: 'dept-finance', convertToDepartment: true })).status, 409, '有树关系时不能转换个人库')
  assert.equal((await api(ADMIN, 'PATCH', `${adminBase}/bases/kb-http-personal`, { ownerDepartmentId: 'dept-finance', convertToDepartment: true })).status, 409, '个人库有子库时不能转换')
  // 无父子关系的部门库不受影响。
  const standalone = await createRoot('树-独立库', 'dept-supply')
  list = await ok('PATCH', `${adminBase}/bases/${standalone.id}`, { ownerDepartmentId: 'dept-finance' })
  assert.equal(list.items.find((item: any) => item.id === standalone.id).ownerDepartmentName, '财务部')

  // 删除限制：有子库时 409；叶子可删。
  assert.equal((await api(ADMIN, 'DELETE', `${adminBase}/bases/${supplyRoot.id}`)).status, 409)
  await ok('DELETE', `${adminBase}/bases/${grandchild.id}`)
  await ok('DELETE', `${adminBase}/bases/${child.id}`)
  await ok('DELETE', `${adminBase}/bases/${supplyRoot.id}`)
  await ok('DELETE', `${adminBase}/bases/${otherChild.id}`)
  await ok('DELETE', `${adminBase}/bases/${otherRoot.id}`)
  await ok('DELETE', `${adminBase}/bases/${financeRoot.id}`)
  await ok('DELETE', `${adminBase}/bases/${standalone.id}`)
  await database`delete from external_knowledge_bases where tenant_id = ${tenantId} and id in ('kb-http-personal', 'kb-http-personal-child')`
})

test('KB-ADM-07 删除占位、对账与连接配置修订（受控入口仅平台管理员）', async () => {
  const revisionOf = async () => (await database<{ revision: number }[]>`
    select configuration_revision::int as revision from external_knowledge_connections
     where tenant_id = ${tenantId} and id = ${connection.connectionId}
  `)[0]!.revision
  const statusOf = async (id: string) => (await database<{ status: string }[]>`
    select status from external_knowledge_bases where tenant_id = ${tenantId} and id = ${id}
  `)[0]?.status

  // 地址/凭据变化在同一连接行事务内单调 +1；未换 Key 的保存不增加。
  const beforeRevision = await revisionOf()
  await ok('PUT', `${adminBase}/connection`, { baseUrl: doubleUrl, apiKey: double.apiKey, embeddingModelId: 'embed-2', enabled: true })
  assert.equal(await revisionOf(), beforeRevision + 1, '轮换 API Key 增加配置修订')
  await ok('PUT', `${adminBase}/connection`, { baseUrl: `${doubleUrl}/api/v1/`, embeddingModelId: 'embed-2', enabled: true })
  assert.equal(await revisionOf(), beforeRevision + 1, '规范化后相同地址且未换 Key 不增加修订')

  const list = await ok('POST', `${adminBase}/bases`, { name: 'HTTP 占位库', ownerDepartmentId: 'dept-finance' })
  const base = list.items.find((item: any) => item.name === 'HTTP 占位库')
  double.failWith = 503 // 删除与列表同时失败：外部效果未知 → 保持 deleting。
  try {
    await ok('DELETE', `${adminBase}/bases/${base.id}`)
  } finally {
    double.failWith = null
  }
  assert.equal(await statusOf(base.id), 'deleting')
  assert.ok(!(await ok('GET', `${adminBase}/bases`)).items.some((item: any) => item.id === base.id), '普通列表排除 deleting')
  assert.equal((await api(ADMIN, 'DELETE', `${adminBase}/bases/${base.id}`)).status, 409, 'deleting 不能再次删除')
  assert.equal((await api(ADMIN, 'POST', `${adminBase}/bases/${base.id}/restore`)).status, 409, 'deleting 不能恢复')

  // 受控对账视图：仅平台管理员，含固定/当前修订匹配且不泄露端点。
  const deleting = await ok('GET', `${adminBase}/bases/deleting`)
  const view = deleting.find((item: any) => item.id === base.id)
  assert.ok(view)
  assert.equal(view.connectionRevisionUnchanged, true)
  assert.equal(view.addressFingerprintMatchesCurrent, true)
  assert.equal(view.credentialVersionPresent, true)
  assert.doesNotMatch((await api(ADMIN, 'GET', `${adminBase}/bases/deleting`)).text, new RegExp(doubleUrl))
  assert.equal((await api(READER, 'GET', `${adminBase}/bases/deleting`)).status, 403)
  // 前端契约：普通列表排除 deleting；`?status=deleting` 仅平台管理员可见；`?scope=personal` 个人库治理视图。
  assert.ok(!(await ok('GET', `${adminBase}/bases`)).items.some((item: any) => item.id === base.id))
  const deletingQuery = await ok('GET', `${adminBase}/bases?status=deleting`)
  assert.ok(deletingQuery.items.some((item: any) => item.id === base.id && item.status === 'deleting'))
  assert.equal((await api(READER, 'GET', `${adminBase}/bases?status=deleting`)).status, 403)
  assert.equal((await api(ADMIN, 'GET', `${adminBase}/bases?status=bogus`)).status, 422)
  const personalQuery = await ok('GET', `${adminBase}/bases?scope=personal`)
  assert.ok(personalQuery.items.every((item: any) => item.scope === 'personal'))
  assert.ok(!personalQuery.items.some((item: any) => item.id === base.id))
  assert.equal((await api(READER, 'GET', `${adminBase}/bases?scope=personal`)).status, 403)

  // 存在 deleting 占位时管理端换址/轮换凭据 409（对账收敛后才允许）。
  const pinnedRevision = await revisionOf()
  assert.equal((await api(ADMIN, 'PUT', `${adminBase}/connection`, { baseUrl: 'http://127.0.0.1:9', apiKey: double.apiKey, enabled: true })).status, 409)
  assert.equal(await revisionOf(), pinnedRevision, '拒绝后连接修订不变')

  // reconcile 仅平台管理员；连接未变时用固定旧实例重试收敛（前端契约：返回 KnowledgeAdminBaseList）。
  assert.equal((await api(READER, 'POST', `${adminBase}/bases/${base.id}/reconcile`, { outcome: 'retry' })).status, 403)
  assert.equal((await api(ADMIN, 'POST', `${adminBase}/bases/${base.id}/reconcile`, { outcome: 'bogus' })).status, 422)
  const reconciled = await ok('POST', `${adminBase}/bases/${base.id}/reconcile`, { outcome: 'retry' })
  assert.ok(Array.isArray(reconciled.items), 'reconcile 返回管理端列表契约')
  assert.equal(reconciled.reconcile.status, 'deleted')
  assert.equal(await statusOf(base.id), 'deleted')
  const [reconcileAudit] = await database<{ count: number }[]>`
    select count(*)::int as count from audit_events where tenant_id = ${tenantId} and action = 'knowledge.base.reconcile' and object_id = ${base.id}
  `
  assert.ok((reconcileAudit?.count ?? 0) >= 1, '对账写审计')

  // 存量 unavailable：直接删除 409；只有 verified_deleted + 证据 + 确认才收敛。
  await database`
    insert into external_knowledge_bases (id, tenant_id, connection_id, external_id, name, owner_department_id, embedding_model_id, created_by, status)
    values ('kb-http-unavailable', ${tenantId}, ${connection.connectionId}, 'ext-http-unavailable', 'HTTP 存量不可用库', 'dept-finance', 'embed-2', ${ADMIN}, 'unavailable')
  `
  assert.equal((await api(ADMIN, 'DELETE', `${adminBase}/bases/kb-http-unavailable`)).status, 409)
  assert.equal((await api(ADMIN, 'POST', `${adminBase}/bases/kb-http-unavailable/reconcile`, { outcome: 'retry' })).status, 422)
  assert.equal((await api(ADMIN, 'POST', `${adminBase}/bases/kb-http-unavailable/reconcile`, { outcome: 'verified_deleted', evidence: '已核实旧实例清理', confirmed: false })).status, 422)
  const verified = await ok('POST', `${adminBase}/bases/kb-http-unavailable/reconcile`, {
    outcome: 'verified_deleted', evidence: '只读核对旧实例库表确认已删除（工单 OPS-3）', confirmed: true,
  })
  assert.equal(verified.reconcile.status, 'deleted')
  assert.equal(await statusOf('kb-http-unavailable'), 'deleted')

  // 前端契约：空 POST（不带 outcome）默认为 retry，且返回管理端列表。
  let emptyBodyList = await ok('POST', `${adminBase}/bases`, { name: 'HTTP 空体对账库', ownerDepartmentId: 'dept-finance' })
  const emptyBodyBase = emptyBodyList.items.find((item: any) => item.name === 'HTTP 空体对账库')
  double.failWith = 503
  try {
    await ok('DELETE', `${adminBase}/bases/${emptyBodyBase.id}`)
  } finally {
    double.failWith = null
  }
  emptyBodyList = await api(ADMIN, 'POST', `${adminBase}/bases/${emptyBodyBase.id}/reconcile`)
  assert.equal(emptyBodyList.status, 200, emptyBodyList.text)
  assert.equal(emptyBodyList.data.reconcile.status, 'deleted', '空请求体默认 retry')
  assert.ok(Array.isArray(emptyBodyList.data.items))
})
