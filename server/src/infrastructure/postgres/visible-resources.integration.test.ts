import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'

import { normalizeVisibility, replaceVisibility } from '../../modules/authorization/resource-visibility.ts'
import { departmentVisibleResources, userUsableResources, type VisibleResource } from '../../modules/authorization/visible-resources.ts'
import type { DatabaseClient } from './database.ts'
import { createThrowawayDatabase, type ThrowawayDatabase } from './test-database.ts'

// 可见资源与可以使用（RO-S4b，验收 ORG-P0-03、ORG-08）：从部门与员工反查可见的 Agent、Skill、知识库及理由。
const tenantId = 'tenant-dsh-work'
const root = `dept-root-${tenantId}`
const ADMIN = 'U00008'
const EMPLOYEE = 'U00001'
const AGENT = 'agent-dsh-work-assistant'
const SKILL = 'skill-document'
let throwaway: ThrowawayDatabase
let database: DatabaseClient

before(async () => {
  throwaway = await createThrowawayDatabase({ namePrefix: 'dsh_work_visible_resources_test', maxConnections: 2 })
  database = throwaway.client
  await database`
    insert into org_departments (id, tenant_id, parent_id, name, path) values
      ('dept-vr-scm', ${tenantId}, ${root}, '供应链中心', ${`/${root}/dept-vr-scm/`}),
      ('dept-vr-buy', ${tenantId}, 'dept-vr-scm', '采购部', ${`/${root}/dept-vr-scm/dept-vr-buy/`}),
      ('dept-vr-fin', ${tenantId}, ${root}, '财务部', ${`/${root}/dept-vr-fin/`})
  `
  await database`
    insert into org_department_members (tenant_id, department_id, user_id, is_primary)
    values (${tenantId}, 'dept-vr-buy', ${EMPLOYEE}, false)
  `
  await database`
    insert into external_knowledge_connections (id, tenant_id, base_url) values ('conn-vr', ${tenantId}, 'http://weknora.invalid')
    on conflict do nothing
  `
  const [connection] = await database<{ id: string }[]>`select id from external_knowledge_connections where tenant_id = ${tenantId} limit 1`
  await database`
    insert into external_knowledge_bases (id, tenant_id, connection_id, external_id, name, owner_department_id, created_by) values
      ('kb-vr-buy', ${tenantId}, ${connection!.id}, 'ext-vr-buy', '采购制度库', 'dept-vr-buy', ${ADMIN}),
      ('kb-vr-handbook', ${tenantId}, ${connection!.id}, 'ext-vr-handbook', '员工手册', ${root}, ${ADMIN})
  `
  await database`
    insert into external_knowledge_base_grants (id, tenant_id, knowledge_base_id, department_id, include_descendants, granted_by, granted_via)
    values ('kbg-vr-buy', ${tenantId}, 'kb-vr-buy', 'dept-vr-buy', false, ${ADMIN}, 'admin')
  `
  await save('agent', AGENT, { departments: [{ id: 'dept-vr-scm', includeDescendants: true }] })
  // 迁移 0172 预置的规划助手对全体员工可见；本用例只核对上面设置的授权。
  await database`delete from resource_visibility_grants where tenant_id = ${tenantId} and resource_id = 'agent-project-planner'`
  await save('skill', SKILL, { userIds: [EMPLOYEE] })
  await save('knowledge_base', 'kb-vr-handbook', { all: true })
})

after(async () => {
  await throwaway.dispose()
})

async function save(type: 'agent' | 'skill' | 'knowledge_base', id: string, input: unknown) {
  const value = await normalizeVisibility(database, input)
  await database.begin(transaction => replaceVisibility(transaction, type, id, value, ADMIN))
}

const summary = (items: VisibleResource[]) => items.map(item => `${item.type}:${item.id}:${item.reasons.map(reason =>
  reason.kind === 'department' ? `${reason.departmentName}${reason.includeDescendants ? '+' : ''}` : reason.kind).join('|')}`)

test('部门的可见资源：本部门、上级含下级与全体员工；不含指定人员（ORG-08）', async () => {
  // 按类型排序（Agent、Skill、知识库），同类按名称。
  assert.deepEqual(summary(await departmentVisibleResources(database, 'dept-vr-buy')), [
    `agent:${AGENT}:供应链中心+`,
    'knowledge_base:kb-vr-buy:采购部',
    'knowledge_base:kb-vr-handbook:all',
  ])
  // 上级不含下级的授权、兄弟部门的授权不出现。
  const finance = summary(await departmentVisibleResources(database, 'dept-vr-fin'))
  assert.deepEqual(finance, ['knowledge_base:kb-vr-handbook:all'])
  const scm = summary(await departmentVisibleResources(database, 'dept-vr-scm'))
  assert.ok(scm.includes(`agent:${AGENT}:供应链中心+`))
  assert.ok(!scm.some(item => item.includes('kb-vr-buy')))
})

test('员工可以使用：经所在部门、本人与全体员工；部门删除后立即失去（ORG-08）', async () => {
  const items = summary(await userUsableResources(database, EMPLOYEE))
  assert.ok(items.includes(`agent:${AGENT}:供应链中心+`))
  assert.ok(items.includes(`skill:${SKILL}:user`))
  assert.ok(items.includes('knowledge_base:kb-vr-buy:采购部'))
  assert.ok(items.includes('knowledge_base:kb-vr-handbook:all'))
  assert.deepEqual(summary(await userUsableResources(database, ADMIN)), ['knowledge_base:kb-vr-handbook:all'])

  await database`update org_departments set status = 'removed' where tenant_id = ${tenantId} and id = 'dept-vr-scm'`
  try {
    assert.ok(!summary(await userUsableResources(database, EMPLOYEE)).some(item => item.startsWith('agent:')))
  } finally {
    await database`update org_departments set status = 'active' where tenant_id = ${tenantId} and id = 'dept-vr-scm'`
  }
  // 停用的 Skill 不再列出。
  await database`update skills set status = 'disabled' where tenant_id = ${tenantId} and id = ${SKILL}`
  assert.ok(!summary(await userUsableResources(database, EMPLOYEE)).some(item => item.startsWith('skill:')))
})
