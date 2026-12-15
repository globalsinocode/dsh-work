import { WeKnoraKnowledgeProvider } from '../../server/src/modules/knowledge/weknora-knowledge-provider.ts'
/**
 * KB-09 / KB-ADM-07 P1 浏览器夹具：个人库创建、他人不可见、平台管理员转为部门库后目标部门可见；
 * D1 另提供管理端部门父子库树、个人库治理与删除占位/对账的固定夹具（前缀 `D1 `）。
 *
 * 一次性 PostgreSQL 上运行真实知识库服务、管理端服务与 WeKnora 测试替身；
 * 员工端与管理员端使用测试身份（U00001 / U00002 / U00008 / U00009），不连接生产 DSH。
 * 控制面（/api/testing/knowledge-*）只在本测试脚本注册，不影响生产代码。
 */
import { randomBytes } from 'node:crypto'
import { envelope, readJsonBody, requireRequestIdentity } from '../../server/src/http/router.ts'
import { registerKnowledgeAdminRoutes } from '../../server/src/http/admin/knowledge-admin-routes.ts'
import { registerKnowledgeRoutes } from '../../server/src/http/workbench/knowledge-routes.ts'
import { personalWorkbenchFixture } from '../../server/src/infrastructure/postgres/personal-workbench-test-fixture.ts'
import { PersonalBrowserRuntime } from '../../server/src/infrastructure/postgres/personal-browser-runtime.ts'
import { PostgresOperationsService } from '../../server/src/modules/admin/application/postgres-operations-service.ts'
import { PostgresKnowledgeConnection } from '../../server/src/modules/knowledge/knowledge-connection.ts'
import { PostgresKnowledgeAdminService } from '../../server/src/modules/knowledge/postgres-knowledge-admin-service.ts'
import { PostgresKnowledgeBaseService } from '../../server/src/modules/knowledge/postgres-knowledge-base-service.ts'
import { PostgresEncryptedCredentialStore } from '../../server/src/modules/tool/postgres-encrypted-credential-store.ts'
import { WeKnoraDouble } from '../../server/src/testing/weknora-double.ts'

const tenantId = 'tenant-dsh-work'
const EMPLOYEE = 'U00001'
const COLLEAGUE = 'U00002'
const port = Number(process.env.DSH_WORK_SERVER_PORT ?? 4395)

const double = new WeKnoraDouble()
const doubleUrl = await double.start()
let connection!: PostgresKnowledgeConnection
let credentials!: PostgresEncryptedCredentialStore
const fixture = await personalWorkbenchFixture('dsh_kb_personal_browser', {
  port,
  runtime: new PersonalBrowserRuntime(),
  knowledge: async database => {
    credentials = new PostgresEncryptedCredentialStore(database, { masterKeyBase64: randomBytes(32).toString('base64') })
    connection = new PostgresKnowledgeConnection(database, { credentials, bootstrap: { baseUrl: doubleUrl, apiKey: double.apiKey, embeddingModelId: 'embed-p1' } })
    await connection.ensureBootstrap()
    return new WeKnoraKnowledgeProvider(database, connection, new PostgresOperationsService(database))
  },
  browser: true,
})
double.embeddingModels = new Set(['embed-p1'])

const sql = fixture.db.client
// 补充知识库权限与第二个员工；根部门由 0113 迁移预置。
await sql`
  insert into roles (id, tenant_id, code, name, permissions) values
    ('role-kb-bases', ${tenantId}, 'kb_bases', '知识库管理', '["workbench:use","knowledge:bases"]'),
    ('role-kb-view', ${tenantId}, 'kb_view', '知识库查看', '["workbench:use","knowledge:view"]')
  on conflict (id) do nothing
`
await sql`insert into user_roles (tenant_id, user_id, role_id) values (${tenantId}, ${EMPLOYEE}, 'role-kb-bases') on conflict do nothing`
await sql`
  insert into users (id, tenant_id, external_subject, display_name, status)
  values (${COLLEAGUE}, ${tenantId}, ${`test:${COLLEAGUE}`}, '周衡', 'active')
  on conflict (id) do nothing
`
await sql`insert into user_roles (tenant_id, user_id, role_id) values (${tenantId}, ${COLLEAGUE}, 'role-kb-view') on conflict do nothing`
await sql`insert into user_roles (tenant_id, user_id, role_id) values (${tenantId}, ${COLLEAGUE}, 'role-employee') on conflict do nothing`
await sql`
  insert into org_departments (id, tenant_id, parent_id, name, path) values
    ('dept-plan', ${tenantId}, ${`dept-root-${tenantId}`}, '计划组', ${`/dept-root-${tenantId}/dept-plan/`}),
    ('dept-finance', ${tenantId}, ${`dept-root-${tenantId}`}, '财务部', ${`/dept-root-${tenantId}/dept-finance/`})
  on conflict (id) do nothing
`
await sql`insert into org_department_members (tenant_id, department_id, user_id, is_primary) values (${tenantId}, 'dept-plan', ${EMPLOYEE}, true) on conflict do nothing`
await sql`insert into org_department_members (tenant_id, department_id, user_id, is_primary) values (${tenantId}, 'dept-finance', ${COLLEAGUE}, true) on conflict do nothing`

const operations = new PostgresOperationsService(sql)
const knowledge = new PostgresKnowledgeBaseService(sql, operations, connection, credentials)
const admin = new PostgresKnowledgeAdminService(sql, operations, connection, credentials)

/**
 * D1（KB-ADM-07）夹具数据：管理端只能在受管凭据的连接上进入删除占位，所以先按管理端保存一次连接
 * （与真实管理员保存连接配置同一入口），再补充部门库树、个人库与存量原连接已更换库。
 * 夹具断言只依赖这些固定名称；员工端 KB-09 不受影响。
 */
await admin.updateConnection('U00008', {
  baseUrl: doubleUrl,
  apiKey: double.apiKey,
  embeddingModelId: 'embed-p1',
  enabled: true,
})
const connectionId = connection.connectionId
await sql`
  insert into roles (id, tenant_id, code, name, permissions) values
    ('role-kb-admin', ${tenantId}, 'kb_admin', '知识库管理员', '["admin:knowledge:write"]')
  on conflict (id) do nothing
`
await sql`
  insert into users (id, tenant_id, external_subject, display_name, status)
  values ('U00009', ${tenantId}, 'test:U00009', '知识库模块管理员', 'active')
  on conflict (id) do nothing
`
await sql`insert into user_roles (tenant_id, user_id, role_id) values (${tenantId}, 'U00009', 'role-kb-admin') on conflict do nothing`
await sql`
  insert into external_knowledge_bases (
    id, tenant_id, connection_id, external_id, name, owner_department_id, parent_id, embedding_model_id, status, created_by
  ) values
    ('d1-plan-parent', ${tenantId}, ${connectionId}, 'ext-d1-plan-parent', 'D1 计划组父库', 'dept-plan', null, 'embed-p1', 'active', 'U00008'),
    ('d1-plan-child', ${tenantId}, ${connectionId}, 'ext-d1-plan-child', 'D1 计划组现有子库', 'dept-plan', 'd1-plan-parent', 'embed-p1', 'active', 'U00008'),
    ('d1-plan-other-parent', ${tenantId}, ${connectionId}, 'ext-d1-plan-other-parent', 'D1 计划组第二父库', 'dept-plan', null, 'embed-p1', 'active', 'U00008'),
    ('d1-plan-other-child', ${tenantId}, ${connectionId}, 'ext-d1-plan-other-child', 'D1 计划组第二子库', 'dept-plan', 'd1-plan-other-parent', 'embed-p1', 'active', 'U00008'),
    ('d1-finance-parent', ${tenantId}, ${connectionId}, 'ext-d1-finance-parent', 'D1 财务父库', 'dept-finance', null, 'embed-p1', 'active', 'U00008'),
    ('d1-delete-leaf', ${tenantId}, ${connectionId}, 'ext-d1-delete-leaf', 'D1 待删除叶子库', 'dept-plan', null, 'embed-p1', 'active', 'U00008'),
    ('d1-unavailable', ${tenantId}, ${connectionId}, 'ext-d1-unavailable', 'D1 原连接已更换库', 'dept-plan', null, 'embed-p1', 'unavailable', 'U00008')
  on conflict (id) do nothing
`
await sql`
  insert into external_knowledge_bases (
    id, tenant_id, connection_id, external_id, name, owner_user_id, parent_id, embedding_model_id, status, created_by
  ) values
    ('d1-personal-standalone', ${tenantId}, ${connectionId}, 'ext-d1-personal-standalone', 'D1 独立个人库', ${EMPLOYEE}, null, 'embed-p1', 'active', ${EMPLOYEE}),
    ('d1-personal-parent', ${tenantId}, ${connectionId}, 'ext-d1-personal-parent', 'D1 个人父库', ${EMPLOYEE}, null, 'embed-p1', 'active', ${EMPLOYEE}),
    ('d1-personal-child', ${tenantId}, ${connectionId}, 'ext-d1-personal-child', 'D1 个人子库', ${EMPLOYEE}, 'd1-personal-parent', 'embed-p1', 'active', ${EMPLOYEE})
  on conflict (id) do nothing
`
await sql`
  insert into external_knowledge_base_grants (id, tenant_id, knowledge_base_id, department_id, granted_via, granted_by)
  select 'grant-d1-' || id, tenant_id, id, owner_department_id, 'admin', 'U00008'
    from external_knowledge_bases
   where tenant_id = ${tenantId} and id like 'd1-%' and owner_department_id is not null
  on conflict (id) do nothing
`

fixture.router.get('/api/admin/v1/session', (_request, context) => {
  const identity = requireRequestIdentity(context, 'admin')
  return envelope('admin', {
    user: identity.profile,
    identityProvider: identity.identityProvider,
    apiAudience: 'admin',
    permissions: identity.permissions,
  })
})
fixture.router.get('/api/admin/v1/health', () => envelope('admin', { status: 'ok', testOnly: true }))
registerKnowledgeRoutes(fixture.router, knowledge, fixture.auth)
registerKnowledgeAdminRoutes(fixture.router, admin)

// —— D1 浏览器夹具控制面（仅测试脚本注册）：让用例在真实删除路径上制造外部效果未知的 deleting 占位。 ——
fixture.router.post('/api/testing/knowledge-double', async request => {
  const body = await readJsonBody<Record<string, unknown>>(request)
  double.failWith = typeof body.failWith === 'number' ? body.failWith : null
  return envelope('admin', { failWith: double.failWith })
})

/** 只读审计断言：按 objectId 过滤知识库审计，证明删除/对账确实留痕。 */
fixture.router.get('/api/testing/knowledge-audit', async (_request, context) => {
  const objectId = context.url.searchParams.get('objectId')
  const rows = await sql<{ action: string; result: string; objectId: string }[]>`
    select action, result, object_id as "objectId" from audit_events
     where tenant_id = ${tenantId} and action like 'knowledge.base.%'
     order by occurred_at, id
  `
  return envelope('admin', objectId ? rows.filter(row => row.objectId === objectId) : rows)
})

/** 用例 finally 清理：删掉 D1 夹具与用例创建的行，并复位 WeKnora 替身。 */
fixture.router.post('/api/testing/knowledge-reset', async () => {
  double.failWith = null
  const bases = await sql<{ id: string }[]>`
    select id from external_knowledge_bases where tenant_id = ${tenantId} and name like 'D1 %'
  `
  const ids = bases.map(row => row.id)
  if (ids.length) {
    await sql`delete from session_knowledge_bases where tenant_id = ${tenantId} and knowledge_base_id in ${sql(ids)}`
    await sql`delete from external_knowledge_base_grants where tenant_id = ${tenantId} and knowledge_base_id in ${sql(ids)}`
    await sql`update external_knowledge_bases set parent_id = null where tenant_id = ${tenantId} and id in ${sql(ids)}`
    await sql`delete from external_knowledge_bases where tenant_id = ${tenantId} and id in ${sql(ids)}`
  }
  return envelope('admin', { removed: ids.length })
})

// R07 test-only outage controls, fixture database and fake HTTP service only.
fixture.router.post('/api/testing/knowledge-recovery', async request => {
  const input = await readJsonBody<{ outage?: boolean }>(request)
  double.failWith = input.outage ? 503 : null
  return { ok: true }
})
fixture.router.get('/api/testing/knowledge-recovery', () => ({ searches: double.requests.filter(row => row.path === '/api/v1/knowledge-search').length }))
