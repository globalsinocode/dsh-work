import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import { after, before, beforeEach, test } from 'node:test'

import type { ApiAudience, RequestIdentity } from '../modules/identity/types.ts'
import { PostgresOperationsService } from '../modules/admin/application/postgres-operations-service.ts'
import { PostgresAuthorizationService } from '../modules/authorization/postgres-authorization-service.ts'
import { PostgresWorkspaceKnowledgeService } from '../modules/knowledge/postgres-workspace-knowledge-service.ts'
import { PostgresKnowledgeBaseService } from '../modules/knowledge/postgres-knowledge-base-service.ts'
import { knowledgeCredentialRefId, PostgresKnowledgeConnection } from '../modules/knowledge/knowledge-connection.ts'
import { PostgresEncryptedCredentialStore } from '../modules/tool/postgres-encrypted-credential-store.ts'
import { createThrowawayDatabase, type ThrowawayDatabase } from '../infrastructure/postgres/test-database.ts'
import type { DatabaseClient } from '../infrastructure/postgres/database.ts'
import { WeKnoraDouble } from '../testing/weknora-double.ts'
import { registerKnowledgeRoutes } from './workbench/knowledge-routes.ts'
import { registerWorkspaceKnowledgeRoutes } from './workbench/workspace-knowledge-routes.ts'
import { Router } from './router.ts'

// KB-01～KB-06（e2e/catalog/knowledge.md，功能规则第 11 节，WK-S2）：员工端知识库与文档管理、
// 可见部门调整、会话所选知识库与服务不可用。WeKnora 用按 v0.9.0 接口实现的测试 HTTP 服务。

const tenantId = 'tenant-dsh-work'
const base = '/api/workbench/v1'
const root = `dept-root-${tenantId}`
const users = { viewer: 'U-kb-viewer', docs: 'U-kb-docs', bases: 'U-kb-bases', nodept: 'U-kb-nodept', outsider: 'U-kb-outsider' }

let throwaway: ThrowawayDatabase
let database: DatabaseClient
let server: Server
let baseUrl = ''
const double = new WeKnoraDouble()
let doubleUrl = ''
let connectionId = ''

function identity(userId: string, audience: ApiAudience): RequestIdentity {
  return {
    audience, applicationId: 'knowledge-test', sessionHash: `session-${userId}`, userId, subject: userId,
    profile: { id: userId, name: userId, title: '员工', department: '', avatarText: '员', role: 'employee'},
    roleIds: ['role-employee'], permissions: ['workbench:use'], dataScopes: [], authorizationVersion: 1, identityProvider: 'local-password',
  }
}

async function api(user: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const init: RequestInit = { method, headers: { Accept: 'application/json', 'x-test-user': user, ...headers } }
  if (body instanceof Buffer) init.body = new Uint8Array(body)
  else if (body !== undefined) {
    (init.headers as Record<string, string>)['Content-Type'] = 'application/json'
    init.body = JSON.stringify(body)
  }
  const response = await fetch(`${baseUrl}${path}`, init)
  const text = await response.text()
  let json: { data?: any; error?: { code: string; message: string } } | null = null
  try { json = JSON.parse(text) } catch { json = null }
  return { status: response.status, data: json?.data, error: json?.error, text }
}

async function ok(user: string, method: string, path: string, body?: unknown, headers?: Record<string, string>) {
  const result = await api(user, method, path, body, headers)
  assert.ok(result.status === 200 || result.status === 201, `${method} ${path}: ${result.status} ${result.text}`)
  return result.data
}

async function addUser(id: string, roles: string[]) {
  await database`
    insert into users (id, tenant_id, external_subject, display_name, status)
    values (${id}, ${tenantId}, ${`test:${id}`}, ${id}, 'active')
  `
  for (const role of roles) {
    await database`insert into user_roles (tenant_id, user_id, role_id) values (${tenantId}, ${id}, ${role}) on conflict do nothing`
  }
}

async function member(userId: string, departmentId: string, primary = false) {
  await database`
    insert into org_department_members (tenant_id, department_id, user_id, is_primary)
    values (${tenantId}, ${departmentId}, ${userId}, ${primary})
  `
}

async function adminBase(id: string, name: string, owner: string, grantTo: string, includeDescendants: boolean, externalId = `ext-${id}`) {
  await database`
    insert into external_knowledge_bases (id, tenant_id, connection_id, external_id, name, owner_department_id, created_by)
    values (${id}, ${tenantId}, ${connectionId}, ${externalId}, ${name}, ${owner}, 'U00008')
  `
  await database`
    insert into external_knowledge_base_grants (id, tenant_id, knowledge_base_id, department_id, include_descendants, granted_by, granted_via)
    values (${`grant-${id}`}, ${tenantId}, ${id}, ${grantTo}, ${includeDescendants}, 'U00008', 'admin')
  `
}

/** D2 会话选择测试的树节点：可指定父库、状态与是否授予计划组可见。 */
async function d2Base(id: string, name: string, options: {
  parentId?: string
  status?: string
  createdAt?: string
  grant?: boolean
} = {}) {
  await database`
    insert into external_knowledge_bases (
      id, tenant_id, connection_id, external_id, name, owner_department_id, parent_id, status, created_by, created_at
    ) values (
      ${id}, ${tenantId}, ${connectionId}, ${`ext-${id}`}, ${name}, 'dept-plan',
      ${options.parentId ?? null}, ${options.status ?? 'active'}, 'U00008',
      ${options.createdAt ?? new Date().toISOString()}
    )
  `
  if (options.grant !== false) {
    await database`
      insert into external_knowledge_base_grants (id, tenant_id, knowledge_base_id, department_id, include_descendants, granted_by, granted_via)
      values (${`grant-${id}`}, ${tenantId}, ${id}, 'dept-plan', true, 'U00008', 'admin')
    `
  }
}

async function personalSession(id: string, createdBy: string) {
  const [agentVersion] = await database<{ id: string }[]>`select id from agent_versions where tenant_id = ${tenantId} limit 1`
  await database`
    insert into sessions (id, tenant_id, workspace_id, created_by, agent_version_id, title, status)
    values (${id}, ${tenantId}, ${`ws-personal-${createdBy}`}, ${createdBy}, ${agentVersion!.id}, 'D2 选择', 'active')
  `
}

async function storedSelection(sessionId: string) {
  return (await database<{ id: string }[]>`
    select knowledge_base_id as id from session_knowledge_bases
     where tenant_id = ${tenantId} and session_id = ${sessionId}
     order by added_at, knowledge_base_id
  `).map(row => row.id)
}

before(async () => {
  throwaway = await createThrowawayDatabase({ namePrefix: 'dsh_work_knowledge_api_test', maxConnections: 4 })
  database = throwaway.client
  doubleUrl = await double.start()
  // D1：员工删除与管理端共用删除状态机，进入 deleting 占位前必须能按固定受管凭据版本读取 Key；
  // 这里等价于管理端保存过 API Key（部署配置 Key 会被明确阻断）。
  const credentials = new PostgresEncryptedCredentialStore(database, { masterKeyBase64: randomBytes(32).toString('base64') })
  const connection = new PostgresKnowledgeConnection(database, { credentials, bootstrap: { baseUrl: doubleUrl, apiKey: double.apiKey, embeddingModelId: 'embed-1' } })
  await connection.ensureBootstrap()
  await database.begin(async transaction => {
    await transaction`
      insert into credential_refs (id, tenant_id, backend, external_ref, status, updated_by)
      values (${knowledgeCredentialRefId}, ${tenantId}, 'dsh-managed', 'weknora:api-key', 'configured', 'U00008')
    `
    await credentials.create(transaction, {
      tenantId, credentialRefId: knowledgeCredentialRefId, bearerToken: double.apiKey, actorId: 'U00008',
    })
    await transaction`
      update external_knowledge_connections
         set credential_ref = ${knowledgeCredentialRefId}, credential_hint = ${double.apiKey.slice(-4)},
             configuration_revision = configuration_revision + 1
       where tenant_id = ${tenantId}
    `
  })
  connectionId = connection.connectionId
  const service = new PostgresKnowledgeBaseService(database, new PostgresOperationsService(database), connection, credentials)
  const router = new Router({
    authenticateApi: (request: IncomingMessage, audience: ApiAudience) =>
      Promise.resolve(identity(String(request.headers['x-test-user']), audience)),
  })
  registerKnowledgeRoutes(router, service)
  registerWorkspaceKnowledgeRoutes(
    router, new PostgresWorkspaceKnowledgeService(database, new PostgresOperationsService(database), connection), new PostgresAuthorizationService(database),
  )
  server = createServer((request, response) => void router.handle(request, response))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  baseUrl = `http://127.0.0.1:${address.port}`

  await database`
    insert into roles (id, tenant_id, code, name, permissions) values
      ('role-kb-bases', ${tenantId}, 'kb_bases', '知识库模块管理员', '["admin:knowledge:write"]')
  `
  await addUser(users.viewer, ['role-employee'])
  await addUser(users.docs, ['role-employee'])
  await addUser(users.bases, ['role-employee', 'role-kb-bases'])
  await addUser(users.nodept, ['role-employee', 'role-kb-bases'])
  await addUser(users.outsider, ['role-employee', 'role-kb-bases'])
  // 根 → 供应链部 → 计划组；根 → 采购组；根 → 财务部。
  await database`
    insert into org_departments (id, tenant_id, parent_id, name, path) values
      ('dept-supply', ${tenantId}, ${root}, '供应链部', ${`/${root}/dept-supply/`}),
      ('dept-plan', ${tenantId}, 'dept-supply', '计划组', ${`/${root}/dept-supply/dept-plan/`}),
      ('dept-proc', ${tenantId}, ${root}, '采购组', ${`/${root}/dept-proc/`}),
      ('dept-finance', ${tenantId}, ${root}, '财务部', ${`/${root}/dept-finance/`})
  `
  for (const user of [users.viewer, users.docs]) await member(user, 'dept-plan', true)
  await member(users.bases, 'dept-plan', true)
  await member(users.bases, 'dept-proc')
  await member(users.bases, root)
  await member(users.outsider, 'dept-finance', true)
  await adminBase('kb-supply', '供应链制度库', 'dept-supply', 'dept-supply', true)
  await adminBase('kb-supply-only', '供应链部内部库', 'dept-supply', 'dept-supply', false)
  await adminBase('kb-all', '全员制度汇编', 'dept-finance', root, true)
})

after(async () => {
  server?.close()
  await double.stop()
  await throwaway?.dispose()
})

beforeEach(() => {
  double.failWith = null
})

let planBase = ''

test('KB-02 新建知识库：归属部门默认授给本部门含下级，WeKnora 建库带统一嵌入模型', async () => {
  const created = await ok(users.bases, 'POST', `${base}/knowledge-bases`, { name: '计划组工作手册', description: '排产与补货', ownerDepartmentId: 'dept-plan' })
  planBase = created.id
  assert.equal(created.ownerDepartmentName, '计划组')
  assert.equal(created.canManageBase, true)
  assert.equal(created.canManageDocuments, true, '员工端新建的知识库由创建人维护文档（RO-S5b）')
  assert.deepEqual(created.grants.map((grant: any) => [grant.departmentName, grant.includeDescendants, grant.grantedVia]), [['计划组', true, 'employee']])
  const [request] = [...double.knowledgeBases.values()]
  assert.equal(request?.embedding_model_id, 'embed-1')
  assert.equal(request?.type, 'document')

  assert.equal((await api(users.bases, 'POST', `${base}/knowledge-bases`, { name: '根部门库', ownerDepartmentId: root })).status, 422)
  assert.equal((await api(users.bases, 'POST', `${base}/knowledge-bases`, { name: '别人的库', ownerDepartmentId: 'dept-finance' })).status, 422)
  assert.equal((await api(users.docs, 'POST', `${base}/knowledge-bases`, { name: '无权新建', ownerDepartmentId: 'dept-plan' })).status, 403)
  assert.equal((await api(users.nodept, 'POST', `${base}/knowledge-bases`, { name: '没有部门', ownerDepartmentId: 'dept-plan' })).status, 422)
  assert.equal((await api(users.bases, 'POST', `${base}/knowledge-bases`, { name: '   ', ownerDepartmentId: 'dept-plan' })).status, 422)
  // 管理员在管理端指定的维护人（RO-S5b）；此处直接写入。
  await database`
    insert into external_knowledge_base_maintainers (tenant_id, knowledge_base_id, user_id) values (${tenantId}, ${planBase}, ${users.docs})
  `
})

test('KB-01 可见范围按部门与“包含下级”计算，没有部门时为空', async () => {
  const names = async (user: string) => (await ok(user, 'GET', `${base}/knowledge-bases`)).map((item: any) => item.name).sort()
  assert.deepEqual(await names(users.viewer), ['供应链制度库', '全员制度汇编', '计划组工作手册'].sort())
  assert.deepEqual(await names(users.outsider), ['全员制度汇编'])
  assert.deepEqual(await names(users.nodept), [])
  // 不可见与不存在同样回答，不泄露名称。
  const hidden = await api(users.outsider, 'GET', `${base}/knowledge-bases/kb-supply`)
  assert.equal(hidden.status, 404)
  assert.doesNotMatch(hidden.text, /供应链/)
  assert.equal((await api(users.outsider, 'GET', `${base}/knowledge-bases/${planBase}/documents`)).status, 404)
  const status = await ok(users.viewer, 'GET', `${base}/knowledge/status`)
  assert.deepEqual(status, { enabled: true, level: 'view' })
})

test('KB-01 操作权限：文档管理只属于维护人，知识库管理只对归属本人所在部门的知识库生效（RO-S5b）', async () => {
  const file = Buffer.from('安全库存按七天用量计算。')
  const upload = (user: string, id: string, name: string) =>
    api(user, 'POST', `${base}/knowledge-bases/${id}/documents`, file, { 'X-File-Name': encodeURIComponent(name), 'Content-Type': 'text/plain' })
  assert.equal((await upload(users.viewer, planBase, 'a.txt')).status, 403)
  assert.equal((await upload(users.docs, 'kb-supply', 'a.txt')).status, 403, '可见但不是维护人的知识库不能管理文档')
  assert.equal((await upload(users.docs, 'kb-all', 'a.txt')).status, 403, '可见但不是维护人的知识库不能管理文档')
  const uploaded = await upload(users.docs, planBase, '安全库存口径.txt')
  assert.equal(uploaded.status, 201, uploaded.text)
  assert.equal(uploaded.data.status, 'parsing')
  assert.equal(uploaded.data.uploadedBy, users.docs)
  assert.equal((await upload(users.docs, planBase, '安全库存口径.txt')).status, 409)
  assert.equal((await api(users.docs, 'PATCH', `${base}/knowledge-bases/${planBase}`, { name: '改名' })).status, 403)
  assert.equal((await api(users.docs, 'POST', `${base}/knowledge-bases/${planBase}/grants`, { departmentId: 'dept-proc' })).status, 403)
  assert.equal((await api(users.bases, 'PATCH', `${base}/knowledge-bases/kb-supply`, { name: '改名' })).status, 403)

  // 维护人不受部门限制，本人总能看到所维护的知识库：财务部的员工维护供应链部内部库。
  assert.equal((await api(users.outsider, 'GET', `${base}/knowledge-bases/kb-supply-only`)).status, 404)
  await database`
    insert into external_knowledge_base_maintainers (tenant_id, knowledge_base_id, user_id) values (${tenantId}, 'kb-supply-only', ${users.outsider})
  `
  try {
    const maintained = await ok(users.outsider, 'GET', `${base}/knowledge-bases/kb-supply-only`)
    assert.equal(maintained.canManageDocuments, true)
    assert.equal(maintained.canManageBase, false)
    const other = await upload(users.outsider, 'kb-supply-only', '内部流程.txt')
    assert.equal(other.status, 201, other.text)
  } finally {
    await database`delete from external_knowledge_base_maintainers where tenant_id = ${tenantId} and knowledge_base_id = 'kb-supply-only'`
  }
})

test('KB-04 文档列表、修改、重新解析、删除、预览与下载；文档必须属于该知识库', async () => {
  const listed = await ok(users.viewer, 'GET', `${base}/knowledge-bases/${planBase}/documents`)
  const document = listed.items.find((item: any) => item.fileName === '安全库存口径.txt')
  assert.ok(document)
  assert.equal(document.uploadedBy, users.docs, '上传人取自平台审计')
  assert.equal((await ok(users.viewer, 'GET', `${base}/knowledge-bases/${planBase}/documents?status=parsing`)).items.length, 1)
  assert.equal((await ok(users.viewer, 'GET', `${base}/knowledge-bases/${planBase}/documents?status=completed`)).items.length, 0)

  // “解析中”包含 WeKnora 的 pending、processing、finalizing，“解析失败”包含 cancelled，与列表显示一致。
  const externalId = double.documents.find(item => item.fileName === '安全库存口径.txt')!.knowledgeBaseId
  double.documents.push(
    { id: 'doc-pending', knowledgeBaseId: externalId, title: '待解析', fileName: 'pending.txt', createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-01T00:00:00Z', parseStatus: 'pending' },
    // 创建得早、更新得晚：顺序按创建时间（与 WeKnora 一致），不按更新时间。
    { id: 'doc-finalizing', knowledgeBaseId: externalId, title: '收尾中', fileName: 'finalizing.txt', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-11-02T09:00:00Z', parseStatus: 'finalizing' },
    { id: 'doc-cancelled', knowledgeBaseId: externalId, title: '已取消', fileName: 'cancelled.txt', updatedAt: '2026-11-02T00:00:00Z', parseStatus: 'cancelled' },
  )
  try {
    const documentsOf = (query: string) => ok(users.viewer, 'GET', `${base}/knowledge-bases/${planBase}/documents?${query}`)
    const parsing = await documentsOf('status=parsing')
    assert.equal(parsing.total, 3)
    assert.deepEqual(parsing.items.map((item: any) => item.fileName), ['安全库存口径.txt', 'pending.txt', 'finalizing.txt'])
    // 每个状态只有一篇：若直接把第 2 页透传给 WeKnora，第 2 页会是空的。
    assert.deepEqual((await documentsOf('status=parsing&page=2&pageSize=2')).items.map((item: any) => item.fileName), ['finalizing.txt'])
    assert.deepEqual((await documentsOf('status=failed')).items.map((item: any) => item.fileName), ['cancelled.txt'])
    // WeKnora 的 page_size 上限为 1000：合并窗口超出时明确拒绝，而不是返回残缺的页。
    assert.equal((await api(users.viewer, 'GET', `${base}/knowledge-bases/${planBase}/documents?status=parsing&page=21&pageSize=50`)).status, 422)
  } finally {
    double.documents = double.documents.filter(item => !['doc-pending', 'doc-finalizing', 'doc-cancelled'].includes(item.id))
  }

  await ok(users.docs, 'PATCH', `${base}/knowledge-bases/${planBase}/documents/${document.id}`, { title: '安全库存计算口径' })
  await ok(users.docs, 'POST', `${base}/knowledge-bases/${planBase}/documents/${document.id}/reparse`)
  const preview = await ok(users.viewer, 'GET', `${base}/knowledge-bases/${planBase}/documents/${document.id}/preview`)
  assert.equal(preview.text, 'preview:安全库存计算口径')
  double.previewType = 'application/pdf'
  const unsupported = await api(users.viewer, 'GET', `${base}/knowledge-bases/${planBase}/documents/${document.id}/preview`)
  assert.deepEqual([unsupported.status, unsupported.error?.code], [422, 'preview_unsupported'])
  double.previewType = 'text/html'
  const download = await api(users.viewer, 'GET', `${base}/knowledge-bases/${planBase}/documents/${document.id}/download`)
  assert.equal(download.status, 200)
  assert.equal(download.text, 'download:安全库存计算口径')

  // 文档属于其他知识库：同一员工可见的另一个知识库下访问它被拒绝。
  assert.equal((await api(users.viewer, 'GET', `${base}/knowledge-bases/kb-supply/documents/${document.id}/download`)).status, 404)
  assert.equal((await api(users.viewer, 'DELETE', `${base}/knowledge-bases/${planBase}/documents/${document.id}`)).status, 403)
  await ok(users.docs, 'DELETE', `${base}/knowledge-bases/${planBase}/documents/${document.id}`)
  assert.equal((await ok(users.viewer, 'GET', `${base}/knowledge-bases/${planBase}/documents`)).items.length, 0)

  const actions = await database<{ action: string }[]>`
    select action from audit_events where tenant_id = ${tenantId} and action like 'knowledge.document.%' order by occurred_at
  `
  assert.deepEqual(actions.map(row => row.action), [
    // 两条上传：本部门维护人，以及 KB-01 中跨部门维护人的上传。
    'knowledge.document.upload', 'knowledge.document.upload', 'knowledge.document.update', 'knowledge.document.reparse',
    'knowledge.document.download', 'knowledge.document.delete',
  ])
})

test('KB-03 可见部门：只能授给本人所属的非根部门，不能撤销管理员授权或撤到为空', async () => {
  const added = await ok(users.bases, 'POST', `${base}/knowledge-bases/${planBase}/grants`, { departmentId: 'dept-proc', includeDescendants: false })
  assert.deepEqual(added.grants.map((grant: any) => grant.departmentName), ['计划组', '采购组'])
  await ok(users.bases, 'POST', `${base}/knowledge-bases/${planBase}/grants`, { departmentId: 'dept-proc' })
  assert.equal((await ok(users.bases, 'GET', `${base}/knowledge-bases/${planBase}`)).grants.length, 2, '重复授予幂等')
  assert.equal((await api(users.bases, 'POST', `${base}/knowledge-bases/${planBase}/grants`, { departmentId: root })).status, 403, '本人属于根部门也不能授给根部门')
  assert.equal((await api(users.bases, 'POST', `${base}/knowledge-bases/${planBase}/grants`, { departmentId: 'dept-finance' })).status, 403)
  // 采购组的成员（本人）因此可见；撤销后回到只有计划组。
  const procurement = added.grants.find((grant: any) => grant.departmentName === '采购组')
  const revoked = await ok(users.bases, 'DELETE', `${base}/knowledge-bases/${planBase}/grants/${procurement.id}`)
  assert.equal(revoked.grants.length, 1)
  assert.equal((await api(users.bases, 'DELETE', `${base}/knowledge-bases/${planBase}/grants/${revoked.grants[0].id}`)).status, 409)
  // 可选部门不含根部门，即使本人属于根部门。
  assert.deepEqual((await ok(users.bases, 'GET', `${base}/knowledge/departments`)).map((item: any) => item.name), ['计划组', '采购组'])
  // 并发撤销两条授权：只能成功一条，知识库仍保留一个可见部门。
  const twice = await ok(users.bases, 'POST', `${base}/knowledge-bases/${planBase}/grants`, { departmentId: 'dept-proc' })
  const results = await Promise.all(twice.grants.map((grant: any) => api(users.bases, 'DELETE', `${base}/knowledge-bases/${planBase}/grants/${grant.id}`)))
  assert.deepEqual(results.map(result => result.status).sort(), [200, 409])
  assert.equal((await ok(users.bases, 'GET', `${base}/knowledge-bases/${planBase}`)).grants.length, 1)
  const remaining = (await ok(users.bases, 'GET', `${base}/knowledge-bases/${planBase}`)).grants[0]
  if (remaining.departmentName !== '计划组') {
    // 留下的是采购组时补回计划组，后续用例仍按计划组成员可见。
    await ok(users.bases, 'POST', `${base}/knowledge-bases/${planBase}/grants`, { departmentId: 'dept-plan' })
  }

  await database`
    insert into external_knowledge_base_grants (id, tenant_id, knowledge_base_id, department_id, include_descendants, granted_by, granted_via)
    values ('grant-admin-plan', ${tenantId}, ${planBase}, 'dept-finance', false, 'U00008', 'admin')
  `
  assert.equal((await api(users.bases, 'DELETE', `${base}/knowledge-bases/${planBase}/grants/grant-admin-plan`)).status, 403)
  assert.deepEqual((await ok(users.outsider, 'GET', `${base}/knowledge-bases`)).map((item: any) => item.name).sort(), ['全员制度汇编', '计划组工作手册'].sort())

  // 功能规则第 11 节：所在部门已删除的授权不算剩余的可见部门，不能借它撤到实际无人可见。
  await database`
    insert into org_departments (id, tenant_id, parent_id, name, path, status)
    values ('dept-old', ${tenantId}, ${root}, '已撤并部门', ${`/${root}/dept-old/`}, 'removed')
  `
  const lonely = await ok(users.bases, 'POST', `${base}/knowledge-bases`, { name: '只授一个部门的库', ownerDepartmentId: 'dept-plan' })
  await database`
    insert into external_knowledge_base_grants (id, tenant_id, knowledge_base_id, department_id, include_descendants, granted_by, granted_via)
    values ('grant-removed-dept', ${tenantId}, ${lonely.id}, 'dept-old', true, ${users.bases}, 'employee')
  `
  assert.equal((await api(users.bases, 'DELETE', `${base}/knowledge-bases/${lonely.id}/grants/${lonely.grants[0].id}`)).status, 409)
  const removedLonely = await ok(users.bases, 'DELETE', `${base}/knowledge-bases/${lonely.id}`)
  // D1：删除响应保留 `{ deleted: true }`，并返回与管理员共用的收敛状态供前端显示。
  assert.equal(removedLonely.deleted, true)
  assert.equal(removedLonely.status, 'deleted')
})

test('KB-05 会话所选知识库：只能为本人个人空间的会话添加当前可见的知识库', async () => {
  const personal = { id: `ws-personal-${users.viewer}` }
  const [agentVersion] = await database<{ id: string }[]>`select id from agent_versions where tenant_id = ${tenantId} limit 1`
  const session = async (id: string, workspaceId: string, createdBy: string) => database`
    insert into sessions (id, tenant_id, workspace_id, created_by, agent_version_id, title, status)
    values (${id}, ${tenantId}, ${workspaceId}, ${createdBy}, ${agentVersion!.id}, '制度问答', 'active')
  `
  await session('session-kb-personal', personal.id, users.viewer)
  const path = `${base}/sessions/session-kb-personal/knowledge-bases`
  assert.deepEqual(await ok(users.viewer, 'GET', path), [])
  const selected = await ok(users.viewer, 'PUT', path, { knowledgeBaseIds: [planBase, 'kb-supply'] })
  assert.deepEqual(selected.map((item: any) => [item.name, item.available]), [['计划组工作手册', true], ['供应链制度库', true]])
  assert.equal((await api(users.viewer, 'PUT', path, { knowledgeBaseIds: [planBase, 'kb-supply-only'] })).status, 404, '不可见的知识库不能添加')
  assert.equal((await api(users.outsider, 'GET', path)).status, 404, '不能读取他人的会话')

  const [team] = await database<{ id: string }[]>`select id from workspaces where tenant_id = ${tenantId} and workspace_type = 'team' limit 1`
  if (team) {
    await session('session-kb-team', team.id, users.viewer)
    assert.equal((await api(users.viewer, 'PUT', `${base}/sessions/session-kb-team/knowledge-bases`, { knowledgeBaseIds: [planBase] })).status, 422)
  }

  // KB-02 删除：知识库立即不在列表中，会话中标为不可用。
  await ok(users.bases, 'DELETE', `${base}/knowledge-bases/${planBase}`)
  assert.ok(!(await ok(users.viewer, 'GET', `${base}/knowledge-bases`)).some((item: any) => item.id === planBase))
  assert.deepEqual((await ok(users.viewer, 'GET', path)).map((item: any) => item.available), [false, true])
  const removed = await ok(users.viewer, 'PUT', path, { knowledgeBaseIds: ['kb-supply'] })
  assert.deepEqual(removed.map((item: any) => item.name), ['供应链制度库'])
})

test('GC-S4 群知识库接口：只限群成员，归档后只读，个人空间没有', async () => {
  const workspace = 'ws-kb-group'
  await database`
    insert into workspaces (id, tenant_id, name, description, workspace_type, created_by, status)
    values (${workspace}, ${tenantId}, '补货项目', '', 'team', ${users.viewer}, 'active')`
  for (const [userId, role] of [[users.viewer, 'owner'], [users.docs, 'member']] as const) {
    await database`
      insert into workspace_members (tenant_id, workspace_id, user_id, member_role, added_by)
      values (${tenantId}, ${workspace}, ${userId}, ${role}, ${users.viewer})`
  }
  const path = `${base}/workspaces/${workspace}/knowledge-bases`
  for (const suffix of ['', '/candidates', '/pause-preview']) assert.equal((await api(users.outsider, 'GET', path + suffix)).status, 403)
  assert.equal((await api(users.outsider, 'POST', path, { knowledgeBaseId: 'kb-all' })).status, 403)

  assert.ok((await ok(users.viewer, 'GET', `${path}/candidates`)).some((item: { id: string; available: boolean }) => item.id === 'kb-supply' && item.available))
  assert.equal((await api(users.viewer, 'POST', path, {})).status, 422)
  assert.equal((await api(users.viewer, 'POST', path, { knowledgeBaseId: 'kb-missing' })).status, 404)
  assert.deepEqual(await ok(users.viewer, 'POST', path, { knowledgeBaseId: 'kb-supply' }), {
    items: [{ id: 'kb-supply', name: '供应链制度库', paused: false }], hiddenCount: 0,
  })
  assert.deepEqual(await ok(users.docs, 'GET', `${path}/pause-preview?userId=${users.outsider}&userId=${users.bases}`), { names: ['供应链制度库'] })

  await database`update workspaces set status = 'archived', archived_at = now() where tenant_id = ${tenantId} and id = ${workspace}`
  assert.equal((await ok(users.docs, 'GET', path)).items.length, 1)
  assert.equal((await api(users.docs, 'DELETE', `${path}/kb-supply`)).status, 403)
  await database`update workspaces set status = 'active', archived_at = null where tenant_id = ${tenantId} and id = ${workspace}`
  assert.deepEqual(await ok(users.docs, 'DELETE', `${path}/kb-supply`), { items: [], hiddenCount: 0 })

  const [personal] = await database<{ id: string }[]>`
    select id from workspaces where tenant_id = ${tenantId} and workspace_type = 'personal' and created_by = ${users.viewer}`
  assert.equal((await api(users.viewer, 'GET', `${base}/workspaces/${personal!.id}/knowledge-bases`)).status, 422)
})

test('KB-06 WeKnora 不可用时返回明确提示，不含密钥与正文', async () => {
  double.failWith = 503
  const result = await api(users.viewer, 'GET', `${base}/knowledge-bases`)
  assert.equal(result.status, 503)
  assert.match(result.error?.message ?? '', /知识库服务暂不可用/)
  assert.doesNotMatch(result.text, new RegExp(double.apiKey))
  // 对话中的选择器不读取 WeKnora 统计，WeKnora 不可用时仍可选择。
  const picker = await ok(users.viewer, 'GET', `${base}/knowledge-bases?stats=false`)
  assert.ok(picker.length > 0)
  // “用这个知识库提问”带入单个知识库同样不读取统计。
  assert.equal((await api(users.viewer, 'GET', `${base}/knowledge-bases/${picker[0].id}`)).status, 503)
  assert.equal((await ok(users.viewer, 'GET', `${base}/knowledge-bases/${picker[0].id}?stats=false`)).id, picker[0].id)

  // 连接被停用时与执行前检索同一口径：员工端不显示入口，接口回答不可用。
  double.failWith = null
  await database`update external_knowledge_connections set status = 'disabled' where tenant_id = ${tenantId}`
  try {
    assert.deepEqual(await ok(users.viewer, 'GET', `${base}/knowledge/status`), { enabled: false, level: 'view' })
    assert.equal((await api(users.viewer, 'GET', `${base}/knowledge-bases`)).status, 503)
  } finally {
    await database`update external_knowledge_connections set status = 'active' where tenant_id = ${tenantId}`
  }
})

test('KB-09 个人库：不带部门创建，仅本人可见并可管理，不能授权', async () => {
  const created = await ok(users.bases, 'POST', `${base}/knowledge-bases`, { name: '个人笔记库', description: '只给自己看' })
  assert.equal(created.scope, 'personal')
  assert.equal(created.ownerUserId, users.bases)
  assert.equal(created.ownerDepartmentId, null)
  assert.equal(created.ownerDepartmentName, null)
  assert.deepEqual(created.grants, [])
  assert.equal(created.canManageBase, true)

  // 没有部门的员工也可以创建个人库，但仍然不能建部门库。
  const noDepartment = await ok(users.nodept, 'POST', `${base}/knowledge-bases`, { name: '无部门个人库' })
  assert.equal(noDepartment.scope, 'personal')
  assert.equal((await api(users.nodept, 'POST', `${base}/knowledge-bases`, { name: '无部门部门库', ownerDepartmentId: 'dept-plan' })).status, 422)

  // 创建请求不能绕过服务端指定所有者或 scope。
  assert.equal((await api(users.bases, 'POST', `${base}/knowledge-bases`, { name: '伪造个人库', ownerUserId: users.viewer })).status, 422)
  assert.equal((await api(users.bases, 'POST', `${base}/knowledge-bases`, { name: '伪造个人库', scope: 'personal' })).status, 422)

  const names = async (user: string) => (await ok(user, 'GET', `${base}/knowledge-bases`)).map((item: any) => item.name)
  assert.ok((await names(users.bases)).includes('个人笔记库'))
  assert.ok((await names(users.nodept)).includes('无部门个人库'))
  assert.ok(!(await names(users.outsider)).includes('个人笔记库'))
  assert.equal((await api(users.outsider, 'GET', `${base}/knowledge-bases/${created.id}`)).status, 404)
  assert.equal((await api(users.outsider, 'GET', `${base}/knowledge-bases/${created.id}/documents`)).status, 404)
  assert.doesNotMatch((await api(users.outsider, 'GET', `${base}/knowledge-bases/${created.id}`)).text, /个人笔记库/)

  // 所有者可以管理文档；他人不能访问。
  const upload = (user: string) => api(user, 'POST', `${base}/knowledge-bases/${created.id}/documents`, Buffer.from('私密内容'),
    { 'X-File-Name': encodeURIComponent('私密.txt'), 'Content-Type': 'text/plain' })
  const uploaded = await upload(users.bases)
  assert.equal(uploaded.status, 201, uploaded.text)
  assert.equal((await upload(users.outsider)).status, 404)

  // 个人库不能授权；撤销不存在的授权同样是 404。
  const grant = await api(users.bases, 'POST', `${base}/knowledge-bases/${created.id}/grants`, { departmentId: 'dept-plan' })
  assert.equal(grant.status, 409)
  assert.match(grant.error?.message ?? '', /个人库只能自己使用/)
  assert.equal((await api(users.bases, 'DELETE', `${base}/knowledge-bases/${created.id}/grants/none`)).status, 404)

  // 删除后所有者不再可见，另一名员工也不受影响。
  await ok(users.bases, 'DELETE', `${base}/knowledge-bases/${created.id}`)
  assert.ok(!(await names(users.bases)).includes('个人笔记库'))
})

test('KB-10 D1 父子库：创建子库、树形字段、子库列表、移动与深度/成环拒绝', async () => {
  const rootBase = await ok(users.bases, 'POST', `${base}/knowledge-bases`, { name: '流程制度库', ownerDepartmentId: 'dept-plan' })
  const child = await ok(users.bases, 'POST', `${base}/knowledge-bases`, { name: '流程制度子库', parentId: rootBase.id })
  assert.equal(child.parentId, rootBase.id)
  assert.equal(child.parentName, '流程制度库')
  assert.deepEqual(child.ancestors, [{ id: rootBase.id, name: '流程制度库' }])
  assert.equal(child.depth, 1)
  assert.equal(child.trueDepth, 1)
  assert.equal(child.canCreateChild, true)
  assert.equal(child.ownerDepartmentId, 'dept-plan')
  assert.deepEqual(child.grants.map((grant: any) => grant.departmentName), ['计划组'])

  const rootDetail = await ok(users.viewer, 'GET', `${base}/knowledge-bases/${rootBase.id}`)
  assert.equal(rootDetail.visibleChildCount, 1)
  assert.deepEqual((await ok(users.viewer, 'GET', `${base}/knowledge-bases/${rootBase.id}/children`)).map((item: any) => item.id), [child.id])
  // 员工端列表只展示根库与“上级不可见”的子库，不把子库平铺。
  const listed = await ok(users.docs, 'GET', `${base}/knowledge-bases`)
  assert.ok(listed.some((item: any) => item.id === rootBase.id))
  assert.ok(!listed.some((item: any) => item.id === child.id))

  const grandchild = await ok(users.bases, 'POST', `${base}/knowledge-bases`, { name: '流程制度孙库', parentId: child.id })
  assert.equal(grandchild.trueDepth, 2)
  assert.equal(grandchild.canCreateChild, false)
  const tooDeep = await api(users.bases, 'POST', `${base}/knowledge-bases`, { name: '流程制度第 4 层', parentId: grandchild.id })
  assert.equal(tooDeep.status, 422)
  assert.match(tooDeep.error?.message ?? '', /子库最多 3 层/)

  const another = await ok(users.bases, 'POST', `${base}/knowledge-bases`, { name: '流程制度另一个根库', ownerDepartmentId: 'dept-plan' })
  const moved = await ok(users.bases, 'POST', `${base}/knowledge-bases/${child.id}/move`, { parentId: another.id })
  assert.equal(moved.parentId, another.id)
  assert.equal(moved.parentName, '流程制度另一个根库')
  assert.equal((await api(users.bases, 'POST', `${base}/knowledge-bases/${another.id}/move`, { parentId: child.id })).status, 409)
  assert.equal((await api(users.bases, 'POST', `${base}/knowledge-bases/${another.id}/move`, { parentId: another.id })).status, 409)

  // 权限与参数校验。
  assert.equal((await api(users.docs, 'POST', `${base}/knowledge-bases`, { name: '文档管理员子库', parentId: rootBase.id })).status, 403)
  assert.equal((await api(users.outsider, 'POST', `${base}/knowledge-bases`, { name: '不可见父库子库', parentId: rootBase.id })).status, 404)
  assert.equal((await api(users.bases, 'POST', `${base}/knowledge-bases`, { name: '坏父库', parentId: 123 })).status, 422)
  assert.equal((await api(users.bases, 'POST', `${base}/knowledge-bases/${child.id}/move`, {})).status, 422)
  // 删除占位规则（D1）：有子库时不能删除，需先删/移出子库。
  assert.equal((await api(users.bases, 'DELETE', `${base}/knowledge-bases/${another.id}`)).status, 409)
  await ok(users.bases, 'DELETE', `${base}/knowledge-bases/${grandchild.id}`)
  await ok(users.bases, 'DELETE', `${base}/knowledge-bases/${child.id}`)
  await ok(users.bases, 'DELETE', `${base}/knowledge-bases/${another.id}`)
  await ok(users.bases, 'DELETE', `${base}/knowledge-bases/${rootBase.id}`)
})

test('KB-11 D2 会话选择：includedCount、展开 20 上限 422、归一化持久化与失权提示', async () => {
  await personalSession('session-kb-d2', users.viewer)
  const path = `${base}/sessions/session-kb-d2/knowledge-bases`

  // D2 归一化：同时选可见父库与可见子库，只持久化父库；includedCount = 自身 + 可见 active 后代。
  await d2Base('kb-d2-norm', 'D2 归一化父库')
  await d2Base('kb-d2-norm-child', 'D2 归一化子库', { parentId: 'kb-d2-norm' })
  const normalized = await ok(users.viewer, 'PUT', path, { knowledgeBaseIds: ['kb-d2-norm', 'kb-d2-norm-child'] })
  assert.deepEqual(normalized.map((item: any) => item.id), ['kb-d2-norm'])
  assert.equal(normalized[0].includedCount, 2)
  assert.equal(normalized[0].truncated, undefined)
  assert.equal(normalized[0].hiddenParentSkipped, undefined)
  assert.deepEqual(await storedSelection('session-kb-d2'), ['kb-d2-norm'], '持久化归一化后的选择')

  // includedCount 排除隐藏、已删除与不可用的子库。
  await d2Base('kb-d2-count', 'D2 计数父库')
  await d2Base('kb-d2-count-visible', 'D2 可见子库', { parentId: 'kb-d2-count' })
  await d2Base('kb-d2-count-hidden', 'D2 隐藏子库', { parentId: 'kb-d2-count', grant: false })
  await d2Base('kb-d2-count-deleted', 'D2 删除子库', { parentId: 'kb-d2-count', status: 'deleted' })
  await d2Base('kb-d2-count-unavailable', 'D2 不可用子库', { parentId: 'kb-d2-count', status: 'unavailable' })
  const counted = await ok(users.viewer, 'PUT', path, { knowledgeBaseIds: ['kb-d2-count'] })
  assert.equal(counted[0].includedCount, 2)

  // 添加时按展开后的可见总数校验 20 上限：父库 + 21 个可见子库 = 22，返回 422 且不写入选择。
  await d2Base('kb-d2-over', 'D2 超限父库')
  for (let index = 0; index < 21; index += 1) {
    await d2Base(`kb-d2-over-${String(index).padStart(2, '0')}`, `D2 超限子库${index}`, { parentId: 'kb-d2-over' })
  }
  const over = await api(users.viewer, 'PUT', path, { knowledgeBaseIds: ['kb-d2-over'] })
  assert.equal(over.status, 422)
  assert.match(over.error?.message ?? '', /选择的知识库及其可见子库共 22 个，超过单次对话 20 个上限，请改选子库/)
  assert.deepEqual(await storedSelection('session-kb-d2'), ['kb-d2-count'], '超限请求不写入')

  // 选择后新增子库导致展开超过 20：读取按实时展开标记 truncated，includedCount 仍是截断前计数。
  await d2Base('kb-d2-grow', 'D2 增长父库')
  await d2Base('kb-d2-grow-0', 'D2 增长子库0', { parentId: 'kb-d2-grow' })
  assert.equal((await ok(users.viewer, 'PUT', path, { knowledgeBaseIds: ['kb-d2-grow'] }))[0].includedCount, 2)
  for (let index = 1; index <= 20; index += 1) {
    await d2Base(`kb-d2-grow-${index}`, `D2 增长子库${index}`, { parentId: 'kb-d2-grow', createdAt: '2026-02-01T00:00:00Z' })
  }
  const truncated = await ok(users.viewer, 'GET', path)
  assert.equal(truncated[0].truncated, true)
  assert.equal(truncated[0].includedCount, 22)

  // 选中父库后父库失权：available=false + hiddenParentSkipped，执行时整棵跳过；
  // 存储的选择保持父库 ID，不静默改写成仍可见的子库（用户需重新选择）。
  await database`
    update external_knowledge_base_grants set status = 'invalid'
     where tenant_id = ${tenantId} and knowledge_base_id = 'kb-d2-grow'
  `
  const hidden = await ok(users.viewer, 'GET', path)
  assert.equal(hidden[0].available, false)
  assert.equal(hidden[0].hiddenParentSkipped, true)
  assert.equal(hidden[0].includedCount, 1)
  assert.deepEqual(await storedSelection('session-kb-d2'), ['kb-d2-grow'])
  assert.doesNotMatch(JSON.stringify(hidden), /D2 增长子库/, '失权提示不泄露隐藏子库名称')
  await database`
    update external_knowledge_base_grants set status = 'active'
     where tenant_id = ${tenantId} and knowledge_base_id = 'kb-d2-grow'
  `
})



test('KB-12 subtree totals are permission filtered, unpaginated, and refreshed after moves', async () => {
  await d2Base('kb-stats-root', '统计根库')
  await d2Base('kb-stats-a', '统计子库 A', { parentId: 'kb-stats-root' })
  await d2Base('kb-stats-grand', '统计孙库', { parentId: 'kb-stats-a' })
  await d2Base('kb-stats-b', '统计子库 B', { parentId: 'kb-stats-root' })
  await d2Base('kb-stats-hidden', '秘密库', { parentId: 'kb-stats-root', grant: false })
  await d2Base('kb-stats-unavailable', '不可用库', { parentId: 'kb-stats-root', status: 'unavailable' })
  await d2Base('kb-stats-deleted', '已删除库', { parentId: 'kb-stats-root', status: 'deleted' })
  await d2Base('kb-stats-other', '另一个统计根库')
  const counts: Record<string, number> = { root: 2, a: 3, grand: 5, b: 7, hidden: 10, unavailable: 10, deleted: 10, other: 0 }
  for (const [name, count] of Object.entries(counts)) {
    const externalId = `ext-kb-stats-${name}`
    double.knowledgeBases.set(externalId, { name })
    for (let i = 0; i < count; i++) double.documents.push({ id: `stats-${name}-${i}`, knowledgeBaseId: externalId, title: `文档${i}`, fileName: `文档${i}.pdf`, updatedAt: '2026-12-01T00:00:00Z', parseStatus: name === 'grand' && i === 0 ? 'processing' : 'completed' })
  }
  const detail = await ok(users.viewer, 'GET', `${base}/knowledge-bases/kb-stats-root`)
  assert.equal(detail.documentCount, 2)
  assert.equal(detail.subtreeDocumentCount, 17)
  assert.equal(detail.subtreeProcessingCount, 1)
  const listed = await ok(users.viewer, 'GET', `${base}/knowledge-bases`)
  assert.equal(listed.find((item: any) => item.id === 'kb-stats-root').subtreeDocumentCount, 17)
  const children = await ok(users.viewer, 'GET', `${base}/knowledge-bases/kb-stats-root/children`)
  assert.equal(children.find((item: any) => item.id === 'kb-stats-a').subtreeDocumentCount, 8)
  assert.ok(!JSON.stringify(children).includes('秘密库'))
  const docs = await ok(users.viewer, 'GET', `${base}/knowledge-bases/kb-stats-root/documents?page=1&pageSize=1`)
  assert.equal(docs.total, 2)
  assert.equal(docs.items.length, 1)
  double.documents.push({ id: 'stats-new-upload', knowledgeBaseId: 'ext-kb-stats-root', title: '新增文档', fileName: '新增.pdf', updatedAt: '2026-12-12T00:00:00Z' })
  assert.equal((await ok(users.viewer, 'GET', `${base}/knowledge-bases/kb-stats-root`)).subtreeDocumentCount, 18)
  double.documents.pop()
  const before = double.requests.length
  const light = await ok(users.viewer, 'GET', `${base}/knowledge-bases/kb-stats-root?stats=false`)
  assert.equal(light.subtreeDocumentCount, null)
  assert.equal(double.requests.length, before)
  assert.equal((await api(users.bases, 'DELETE', `${base}/knowledge-bases/kb-stats-root`)).status, 409)
  await ok(users.bases, 'POST', `${base}/knowledge-bases/kb-stats-b/move`, { parentId: 'kb-stats-other' })
  assert.equal((await ok(users.viewer, 'GET', `${base}/knowledge-bases/kb-stats-root`)).subtreeDocumentCount, 10)
  assert.equal((await ok(users.viewer, 'GET', `${base}/knowledge-bases/kb-stats-other`)).subtreeDocumentCount, 7)
  await database`update external_knowledge_base_grants set status='invalid', invalidated_at=now() where knowledge_base_id='kb-stats-a'`
  assert.equal((await ok(users.viewer, 'GET', `${base}/knowledge-bases/kb-stats-root`)).subtreeDocumentCount, 2)
})

test('有权查看才抽样分块，正文/图片/未知返回可区分且不泄露正文', async () => {
  const created = await ok(users.bases, 'POST', `${base}/knowledge-bases`, { name: '文档健康回归库', description: '', ownerDepartmentId: 'dept-plan' })
  const [row] = await database`select external_id from external_knowledge_bases where id=${created.id}`
  const version = new Date().toISOString()
  for (const id of ['health-image', 'health-text', 'health-empty']) double.documents.push({ id, knowledgeBaseId: row!.external_id, title: id, fileName: `${id}.pdf`, updatedAt: version })
  double.chunks.push({ id: 'img-only', knowledgeId: 'health-image', content: '![扫描件](resource://page.jpg)', score: 0.8 }, { id: 'plain', knowledgeId: 'health-text', content: '这是只有知识库服务端可以读取的内部抽样正文，内容足够长才能满足三十字符规则。', score: 0.8 })
  const before = double.requests.length
  assert.equal((await api(users.outsider, 'GET', `${base}/knowledge-bases/${created.id}/documents`)).status, 404)
  assert.equal(double.requests.length, before)
  const listed = await ok(users.viewer, 'GET', `${base}/knowledge-bases/${created.id}/documents`)
  const states = new Map(listed.items.map((item: any) => [item.id, item.retrievalState]))
  assert.equal(states.get('health-image'), 'images_only')
  assert.equal(states.get('health-text'), 'text')
  assert.equal(states.get('health-empty'), 'unknown')
  assert.ok(!JSON.stringify(listed).includes('只有知识库服务端可以读取'))
})
