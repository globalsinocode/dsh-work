/**
 * KB-09 P1 浏览器夹具：个人库创建、他人不可见、平台管理员转为部门库后目标部门可见。
 *
 * 一次性 PostgreSQL 上运行真实知识库服务、管理端服务与 WeKnora 测试替身；
 * 员工端与管理员端使用测试身份（U00001 / U00002 / U00008），不连接生产 DSH。
 */
import { randomBytes } from 'node:crypto'
import { envelope, requireRequestIdentity } from '../../server/src/http/router.ts'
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
const fixture = await personalWorkbenchFixture('dsh_kb_personal_browser', {
  port,
  runtime: new PersonalBrowserRuntime(),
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

const credentials = new PostgresEncryptedCredentialStore(sql, { masterKeyBase64: randomBytes(32).toString('base64') })
const connection = new PostgresKnowledgeConnection(sql, {
  credentials,
  bootstrap: { baseUrl: doubleUrl, apiKey: double.apiKey, embeddingModelId: 'embed-p1' },
})
await connection.ensureBootstrap()
const operations = new PostgresOperationsService(sql)
const knowledge = new PostgresKnowledgeBaseService(sql, operations, connection)
const admin = new PostgresKnowledgeAdminService(sql, operations, connection, credentials)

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
