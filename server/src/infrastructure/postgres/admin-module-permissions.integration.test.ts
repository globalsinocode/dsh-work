import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, test } from 'node:test'

import { PostgresAgentService } from '../../modules/agent/postgres-agent-service.ts'
import { IdentityAdministrationService } from '../../modules/identity/administration-service.ts'
import { assertAgentCapabilityWithinActor, PostgresAgentAccessService } from '../../modules/agent/agent-access-service.ts'
import { loadLocalAdminPermissions } from '../../modules/authorization/admin-actor.ts'
import { PostgresAuthorizationService } from '../../modules/authorization/postgres-authorization-service.ts'
import { PostgresOrganizationService, type OrganizationSnapshot } from '../../modules/organization/postgres-organization-service.ts'
import type { DatabaseClient } from './database.ts'
import { createThrowawayDatabase, type ThrowawayDatabase } from './test-database.ts'
import { toVisibilityInput, type VisibilityInput } from '../../modules/authorization/resource-visibility.ts'

// 功能规则第 13 节 AMP-S1 的 P1 证据：
// 服务层按模块复核、只认本地授予；授出不超过自身（组织架构与 Agent 能力批准）；管理 Run 用途按模块判定。

if (!process.env.DSH_WORK_TEST_DATABASE_URL) throw new Error('DSH_WORK_TEST_DATABASE_URL 未配置')

const tenantId = 'tenant-dsh-work'
let throwaway: ThrowawayDatabase
let database: DatabaseClient
let authorization: PostgresAuthorizationService
let organization: PostgresOrganizationService

const ids = {
  platformAdmin: '', orgAdmin: '', agentAdmin: '', knowledgeAdmin: '', employee: '',
}
const roles = {
  orgAdmin: `role-amp-org-${randomUUID().slice(0, 8)}`,
  agentAdmin: `role-amp-agent-${randomUUID().slice(0, 8)}`,
  knowledgeAdmin: `role-amp-knowledge-${randomUUID().slice(0, 8)}`,
  sales: `role-amp-sales-${randomUUID().slice(0, 8)}`,
  basic: `role-amp-basic-${randomUUID().slice(0, 8)}`,
  modelReader: `role-amp-model-${randomUUID().slice(0, 8)}`,
}

async function createUser(name: string, roleIds: string[], business = true) {
  const id = `user-amp-${randomUUID()}`
  await database`
    insert into users (id, tenant_id, external_subject, display_name, status, identity_provider, business_user)
    values (${id}, ${tenantId}, ${`directory:${id}`}, ${name}, 'active', 'local', ${business})
  `
  // 员工与权限列表只列出开通了登录账号的员工；测试不登录，凭据只占位。
  await database`
    insert into local_user_credentials (tenant_id, user_id, username, password_hash)
    values (${tenantId}, ${id}, ${`${id}@example.invalid`}, 'scrypt$test-only-placeholder')
  `
  for (const roleId of roleIds) {
    await database`insert into user_roles (tenant_id, user_id, role_id) values (${tenantId}, ${id}, ${roleId}) on conflict do nothing`
  }
  return id
}

async function createRole(id: string, permissions: string[]) {
  await database`
    insert into roles (id, tenant_id, code, name, permissions)
    values (${id}, ${tenantId}, ${id.replaceAll('-', '_')}, ${id}, ${database.json(permissions)})
  `
}

function rootOf(view: OrganizationSnapshot) {
  return view.departments.find(department => department.parentId === null)!.id
}

async function createDepartment(actor: string, name: string, parentId?: string) {
  const parent = parentId ?? rootOf(await organization.snapshot())
  const view = await organization.createDepartment({ parentId: parent, name, actorId: actor })
  return view.departments.find(department => department.name === name && department.parentId === parent)!.id
}

before(async () => {
  throwaway = await createThrowawayDatabase({ namePrefix: 'dsh_work_admin_module_permissions_test', maxConnections: 4 })
  database = throwaway.client
  authorization = new PostgresAuthorizationService(database)
  organization = new PostgresOrganizationService(database)
  await createRole(roles.orgAdmin, ['admin:org:write', 'workbench:use'])
  await createRole(roles.agentAdmin, ['admin:agent:write'])
  await createRole(roles.knowledgeAdmin, ['admin:knowledge:write', 'workbench:use'])
  await createRole(roles.sales, ['admin:agent:read'])
  await createRole(roles.basic, ['workbench:use'])
  await createRole(roles.modelReader, ['admin:model:read'])
  ids.platformAdmin = await createUser('平台管理员', ['role-platform-admin', 'role-employee'])
  ids.orgAdmin = await createUser('组织管理员', [roles.orgAdmin])
  // 业务员工自动持有“员工”（能检索可见知识库）；用非业务管理账号验证“自己不能检索知识库”的上限。
  ids.agentAdmin = await createUser('Agent 管理员', [roles.agentAdmin], false)
  ids.knowledgeAdmin = await createUser('知识库管理员', [roles.knowledgeAdmin])
  ids.employee = await createUser('普通员工', [roles.basic])
})

after(async () => {
  await throwaway?.dispose()
})

test('服务层按模块复核：模块管理员只能写自己的模块，普通员工没有管理权限', async () => {
  await authorization.requireAdminModule(ids.orgAdmin, 'org', 'write')
  await authorization.requireAdminModule(ids.orgAdmin, 'org', 'read')
  await assert.rejects(authorization.requireAdminModule(ids.orgAdmin, 'agent', 'write'), { code: 'permission_denied' })
  await assert.rejects(authorization.requireAdminModule(ids.knowledgeAdmin, 'org', 'read'), /没有组织架构的查看权限/)
  await authorization.requireAdminModule(ids.platformAdmin, 'knowledge', 'write')
  await authorization.requireAdminAccess(ids.knowledgeAdmin)
  await assert.rejects(authorization.requireAdminAccess(ids.employee), { code: 'permission_denied' })
})

test('管理 Run 用途按模块判定：管理助手任一模块管理员可用，专用 Run 需要所属模块的修改权限', async () => {
  await authorization.requireAdminRunPurpose(ids.knowledgeAdmin, 'admin-assistant')
  await assert.rejects(authorization.requireAdminRunPurpose(ids.knowledgeAdmin, 'admin-skill-install'), /没有Skill的修改权限/)
  await assert.rejects(authorization.requireAdminRunPurpose(ids.knowledgeAdmin, 'admin-agent-manage'), /没有Agent的修改权限/)
  await authorization.requireAdminRunPurpose(ids.agentAdmin, 'admin-agent-manage')
  await authorization.requireAdminRunPurpose(ids.agentAdmin, 'agent-release-trial')
  await assert.rejects(authorization.requireAdminRunPurpose(ids.agentAdmin, 'admin-unknown'), /未登记权限归属/)
})

test('组织架构：不能变更自己的部门归属，负责人由组织架构管理员维护（RO-S4）', async () => {
  const d1 = await createDepartment(ids.orgAdmin, `销售一部-${randomUUID().slice(0, 6)}`)
  await organization.addMembers({ departmentId: d1, userIds: [ids.employee], actorId: ids.orgAdmin })
  const view = await organization.setManagers({ departmentId: d1, userIds: [ids.employee], actorId: ids.orgAdmin })
  assert.ok(view.managers.some(item => item.departmentId === d1 && item.userId === ids.employee))
  await assert.rejects(
    organization.setManagers({ departmentId: d1, userIds: [], actorId: ids.knowledgeAdmin }),
    /没有组织架构的修改权限/,
  )

  // 不能变更自己的部门归属；平台管理员可以。
  await assert.rejects(
    organization.addMembers({ departmentId: d1, userIds: [ids.orgAdmin], actorId: ids.orgAdmin }),
    /不能变更自己的部门归属/,
  )
  await organization.addMembers({ departmentId: d1, userIds: [ids.orgAdmin], actorId: ids.platformAdmin })
  await assert.rejects(
    organization.setPrimaryDepartment({ departmentId: d1, userId: ids.orgAdmin, actorId: ids.orgAdmin }),
    /不能变更自己的部门归属/,
  )
  await assert.rejects(
    organization.removeMember({ departmentId: d1, userId: ids.orgAdmin, actorId: ids.orgAdmin }),
    /不能变更自己的部门归属/,
  )

  // 只读或其他模块的管理员不能写组织架构。
  await assert.rejects(
    organization.createDepartment({ parentId: d1, name: '越权部门', actorId: ids.knowledgeAdmin }),
    /没有组织架构的修改权限/,
  )
})

test('普通员工没有管理权限', async () => {
  const permissions = await loadLocalAdminPermissions(database, ids.employee)
  assert.ok(!permissions.some(code => code.startsWith('admin:')))
  await assert.rejects(authorization.requireAdminAccess(ids.employee), { code: 'permission_denied' })
})

test('Agent 能力授权：非平台管理员只能批准自己也能使用的能力（RO-S3）', async () => {
  const agentId = `agent-amp-${randomUUID().slice(0, 20)}`
  await new PostgresAgentService(database).createAgent({
    id: agentId, name: '模块权限测试 Agent', description: '验证 Agent 管理员授权上限。', owner: '平台管理员', department: '平台治理',
    visibility: { all: true }, welcomeMessage: '', examplePrompts: ['整理这段文字'],
    systemPrompt: '你是文本整理 Agent，只使用当前输入。', maxOutputBytes: 65536, maxToolCalls: 20, timeoutSeconds: 300,
    skills: [], changeSummary: '创建模块权限测试草稿', actor: ids.platformAdmin,
  })
  const access = new PostgresAgentAccessService(database)
  const update = async (actor: string, change: { visibility?: VisibilityInput; approved?: string[]; roleIds?: string[]; dataScopes?: string[] }) => {
    const current = await access.getAccess(agentId)
    return access.updateAccess({
      agentId, actor, expectedRevision: current.revision,
      visibility: change.visibility ?? toVisibilityInput(current.visibility),
      ...(change.approved ? { approvedCapabilities: change.approved } : {}),
    })
  }

  // 开启即批准：平台管理员创建时直接批准了“检索企业知识库”；先撤销，再验证授出上限。
  assert.deepEqual((await access.getAccess(agentId)).capabilities.map(item => [item.key, item.approved]), [['knowledge', true]])
  await update(ids.platformAdmin, { approved: [] })
  // Agent 管理员没有知识库查看级别：不能批准“检索企业知识库”。
  await assert.rejects(update(ids.agentAdmin, { approved: ['knowledge'] }), /不能批准自己不可用的企业知识库检索/)
  // 知识库管理员不能改 Agent。
  await assert.rejects(update(ids.knowledgeAdmin, { approved: [] }), /没有Agent的修改权限/)

  // 平台管理员批准后：Agent 管理员不能再把它开放给新的人，也不能把它设为主动任务的接收方；只收窄可以。
  await update(ids.platformAdmin, { approved: ['knowledge'] })
  await assert.rejects(assertAgentCapabilityWithinActor(database, ids.agentAdmin, agentId), /不能批准自己不可用的企业知识库检索/)
  await update(ids.agentAdmin, { visibility: { all: false } })
  await assert.rejects(update(ids.agentAdmin, { visibility: { all: true } }), /不能批准自己不可用/)
  await update(ids.platformAdmin, { visibility: { all: true } })
  // 撤销批准不受限制；之后可以再扩大可见范围。
  await update(ids.agentAdmin, { approved: [] })
  await update(ids.agentAdmin, { visibility: { all: false } })
  await update(ids.agentAdmin, { visibility: { all: true } })
  await assertAgentCapabilityWithinActor(database, ids.agentAdmin, agentId)
})

test('Agent 创建与重新启用：创建不带执行授权，重新启用时已批准的能力不超过操作人', async () => {
  const agents = new PostgresAgentService(database)
  const allowedId = `agent-amp-c-${randomUUID().slice(0, 16)}`
  // 旧客户端传入的执行角色被忽略，不再因此拒绝；Agent 管理员自己不能检索知识库，开启即批准也不会批准它。
  await agents.createAgent({
    id: allowedId, name: '创建授权测试', description: '验证创建与重新启用时的授权上限。', owner: 'Agent 管理员', department: '平台治理',
    visibility: { all: true }, welcomeMessage: '', examplePrompts: ['整理这段文字'],
    systemPrompt: '你是文本整理 Agent，只使用当前输入。', maxOutputBytes: 65536, maxToolCalls: 20, timeoutSeconds: 300,
    skills: [], changeSummary: '创建测试草稿', actor: ids.agentAdmin, executionRoleIds: [roles.sales],
  })
  const [{ count }] = await database<{ count: number }[]>`
    select count(*)::int as count from agent_capability_approvals where tenant_id = ${tenantId} and agent_id = ${allowedId}
  `
  assert.equal(count, 0)
  await database`insert into agent_capability_approvals (tenant_id, agent_id, capability_key, approved_by) values (${tenantId}, ${allowedId}, 'knowledge', ${ids.platformAdmin})`
  // 重新启用只适用于已发布后停用的 Agent：直接把草稿置为已发布并停用，再验证重新启用时的授权上限。
  await database`update agent_versions set status = 'published', published_at = now() where tenant_id = ${tenantId} and agent_id = ${allowedId}`
  await database`
    update agents set active_version_id = draft_version_id, draft_version_id = null, status = 'disabled'
     where tenant_id = ${tenantId} and id = ${allowedId}
  `
  await assert.rejects(agents.setStatus({ agentId: allowedId, status: 'published', actor: ids.agentAdmin }), /不能批准自己不可用的企业知识库检索/)
  await agents.setStatus({ agentId: allowedId, status: 'published', actor: ids.platformAdmin })
})

test('AMP-01 员工与权限模块：授出不超过自身、只读超出自身的角色、不能操作自己与权限更高的账号、编码系统生成', async () => {
  const administration = new IdentityAdministrationService(database)
  const hrRole = `role-amp-hr-${randomUUID().slice(0, 8)}`
  await createRole(hrRole, ['admin:identity:write', 'admin:ops:read'])
  const hr = await createUser('人事管理员', [hrRole, 'role-employee'])
  const plain = await createUser('普通员工二', ['role-employee'])
  const strong = await createUser('Agent 查看员', ['role-employee', roles.sales])

  // 新建角色：编码由系统生成；授出超出本人或 admin:* 被拒绝。
  const created = await administration.createRole({ name: `人事助理-${randomUUID().slice(0, 6)}`, permissions: ['admin:ops:read'], actorId: hr })
  assert.match(created.code, /^role_[0-9a-f]{8}$/)
  await assert.rejects(administration.createRole({ name: '越权角色', permissions: ['admin:agent:read'], actorId: hr }), /缺少权限 admin:agent:read/)
  await assert.rejects(administration.createRole({ name: '平台角色', permissions: ['admin:*'], actorId: hr }), /只有平台管理员可以授出/)

  // 平台管理员角色与含超出权限的角色只读。
  await assert.rejects(administration.updateRole({ roleId: 'role-platform-admin', name: '平台管理员', status: 'active', permissions: ['admin:*'], actorId: hr }), /内置角色不能修改/)
  await assert.rejects(administration.updateRole({ roleId: roles.knowledgeAdmin, name: '知识库管理员', status: 'active', permissions: [], actorId: hr }), /这个角色现有的权限超出了你自己的授权/)
  await administration.updateRole({ roleId: created.id, name: '人事助理（改名）', status: 'active', permissions: ['admin:ops:read'], actorId: hr })
  // 停用的角色重新启用后会恢复权限：含超出权限的停用角色同样只读。
  await database`update roles set status = 'disabled' where tenant_id = ${tenantId} and id = ${roles.sales}`
  await assert.rejects(administration.updateRole({ roleId: roles.sales, name: '销售（改名）', status: 'disabled', permissions: [], actorId: hr }), /这个角色现有的权限超出了你自己的授权/)
  await database`update roles set status = 'active' where tenant_id = ${tenantId} and id = ${roles.sales}`

  // 减权会让持有人降权（AP13 ④，2026-11-15）：持有人有平台管理员或权限更高的人时只能加权、改名称说明。
  const shared = `role-amp-shared-${randomUUID().slice(0, 8)}`
  await createRole(shared, ['admin:ops:read'])
  const sharedHolder = await createUser('共享角色持有人', [shared])
  await administration.updateRole({ roleId: shared, name: '共享（改名）', status: 'active', permissions: ['admin:ops:read'], actorId: hr })
  await administration.updateRole({ roleId: shared, name: '共享', status: 'disabled', permissions: ['admin:ops:read'], actorId: hr })
  await administration.updateRole({ roleId: shared, name: '共享', status: 'active', permissions: ['admin:ops:read'], actorId: hr })
  await database`insert into user_roles (tenant_id, user_id, role_id) values (${tenantId}, ${ids.platformAdmin}, ${shared}) on conflict do nothing`
  await database`insert into user_roles (tenant_id, user_id, role_id) values (${tenantId}, ${strong}, ${shared}) on conflict do nothing`
  await administration.updateRole({ roleId: shared, name: '共享（再改名）', status: 'active', permissions: ['admin:ops:read', 'admin:identity:read'], actorId: hr })
  // 读改成写只存写码，按包含关系仍是升级，不算减权。
  await administration.updateRole({ roleId: shared, name: '共享（再改名）', status: 'active', permissions: ['admin:ops:read', 'admin:identity:write'], actorId: hr })
  await assert.rejects(administration.updateRole({ roleId: shared, name: '共享', status: 'active', permissions: ['admin:ops:read'], actorId: hr }), /有你不能操作的持有人/)
  await assert.rejects(administration.updateRole({ roleId: shared, name: '共享', status: 'active', permissions: ['admin:ops:read', 'admin:identity:read'], actorId: hr }), /有你不能操作的持有人/)
  await assert.rejects(administration.updateRole({ roleId: shared, name: '共享', status: 'disabled', permissions: ['admin:ops:read', 'admin:identity:write'], actorId: hr }), /有你不能操作的持有人/)
  await database`delete from user_roles where tenant_id = ${tenantId} and role_id = ${shared} and user_id = ${ids.platformAdmin}`
  await assert.rejects(administration.updateRole({ roleId: shared, name: '共享', status: 'disabled', permissions: ['admin:ops:read', 'admin:identity:write'], actorId: hr }), /有你不能操作的持有人/)
  await database`delete from user_roles where tenant_id = ${tenantId} and role_id = ${shared} and user_id = ${strong}`
  await administration.updateRole({ roleId: shared, name: '共享', status: 'disabled', permissions: ['admin:ops:read'], actorId: hr })
  assert.ok(sharedHolder)
  // 平台管理员不受此限。
  await database`insert into user_roles (tenant_id, user_id, role_id) values (${tenantId}, ${strong}, ${shared}) on conflict do nothing`
  await administration.updateRole({ roleId: shared, name: '共享', status: 'disabled', permissions: [], actorId: ids.platformAdmin })

  // 分配角色。
  await administration.grantRole({ userId: plain, roleId: roles.basic, actorId: hr })
  await assert.rejects(administration.grantRole({ userId: plain, roleId: roles.sales, actorId: hr }), /要分配的角色超出了你自己的授权/)

  // 不能操作自己、平台管理员或权限比自己高的账号。
  await assert.rejects(administration.grantRole({ userId: hr, roleId: roles.basic, actorId: hr }), /不能操作自己的账号/)
  await assert.rejects(administration.revokeSessions({ userId: ids.platformAdmin, actorId: hr }), /不能操作平台管理员的账号/)
  await assert.rejects(administration.revokeRole({ userId: strong, roleId: roles.sales, actorId: hr }), /对方的权限比你高/)
  // 停用的平台管理员仍按其持有的授权判断，不能被“重新启用后接管”。
  const dormant = await createUser('停用的平台管理员', ['role-platform-admin'])
  await database`update users set status = 'disabled' where tenant_id = ${tenantId} and id = ${dormant}`
  await assert.rejects(administration.revokeSessions({ userId: dormant, actorId: hr }), /不能操作平台管理员的账号/)

  // 跨模块选择器只按姓名搜索（评审 #127）：不能按账号标识反查员工。
  const marker = `marker-${randomUUID().slice(0, 8)}`
  await database`update users set email = ${`${marker}@example.invalid`} where tenant_id = ${tenantId} and id = ${plain}`
  assert.ok((await administration.listUsers({ query: marker })).items.some(item => item.id === plain))
  assert.equal((await administration.listUsers({ query: marker, nameOnly: true })).items.length, 0)
  assert.ok((await administration.listUsers({ query: '普通员工二', nameOnly: true })).items.some(item => item.id === plain))

  // 没有员工与权限修改权限的模块管理员被拒绝。
  await assert.rejects(administration.createRole({ name: '知识库越权', permissions: [], actorId: ids.knowledgeAdmin }), /没有员工与权限的修改权限/)
})

test('ORG-07 员工自动持有“员工”，不能分配或撤销；内置角色只有平台管理员与员工（RO-S4）', async () => {
  const administration = new IdentityAdministrationService(database)
  const fresh = await createUser('新员工', [])
  const [held] = await database`
    select 1 from user_roles where tenant_id = ${tenantId} and user_id = ${fresh} and role_id = 'role-employee'
  `
  assert.ok(held, '新建的业务员工自动持有“员工”')
  await authorization.authorizeWorkbench({ userId: fresh })
  await assert.rejects(administration.grantRole({ userId: fresh, roleId: 'role-employee', actorId: ids.platformAdmin }), /由系统自动持有/)
  await assert.rejects(administration.revokeRole({ userId: fresh, roleId: 'role-employee', actorId: ids.platformAdmin }), /由系统自动持有/)
  await assert.rejects(administration.updateRole({ roleId: 'role-employee', name: '员工', status: 'active', permissions: [], actorId: ids.platformAdmin }), /内置角色不能修改/)
  await assert.rejects(administration.createRole({ name: '员工端角色', permissions: ['workbench:use'], actorId: ids.platformAdmin }), /未知的本地权限/)
  const system = (await administration.listRoles()).filter(role => role.system).map(role => role.id).sort()
  assert.deepEqual(system, ['role-employee', 'role-platform-admin'])
})
