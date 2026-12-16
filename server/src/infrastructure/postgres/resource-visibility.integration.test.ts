import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'

import {
  audienceRoleIds, describeVisibility, isVisibleToUser, normalizeVisibility, readOneVisibility, replaceVisibility,
} from '../../modules/authorization/resource-visibility.ts'
import { previewVisibilityAudience } from '../../modules/authorization/visibility-audience.ts'
import { visibleBaseIdsSql } from '../../modules/knowledge/knowledge-access.ts'
import type { DatabaseClient } from './database.ts'
import { createThrowawayDatabase, type ThrowawayDatabase } from './test-database.ts'

// 可见范围（RO-S2，验收 VIS-01/03/05）：全体员工、部门（含下级可选）与人员按人判定，立即生效。
const tenantId = 'tenant-dsh-work'
const root = `dept-root-${tenantId}`
const ADMIN = 'U00008'
const EMPLOYEE = 'U00001'
let throwaway: ThrowawayDatabase
let database: DatabaseClient

before(async () => {
  throwaway = await createThrowawayDatabase({ namePrefix: 'dsh_work_visibility_test', maxConnections: 2 })
  database = throwaway.client
  await database`
    insert into org_departments (id, tenant_id, parent_id, name, path) values
      ('dept-vis-sales', ${tenantId}, ${root}, '销售部', ${`/${root}/dept-vis-sales/`}),
      ('dept-vis-east', ${tenantId}, 'dept-vis-sales', '华东组', ${`/${root}/dept-vis-sales/dept-vis-east/`})
  `
  await database`
    insert into org_department_members (tenant_id, department_id, user_id, is_primary)
    values (${tenantId}, 'dept-vis-east', ${EMPLOYEE}, false)
  `
})

after(async () => {
  await throwaway.dispose()
})

async function save(type: 'agent' | 'knowledge_base', id: string, input: unknown) {
  const value = await normalizeVisibility(database, input)
  await database.begin(transaction => replaceVisibility(transaction, type, id, value, ADMIN))
}

test('Agent：部门含下级覆盖子部门，不含下级只覆盖本部门；人员与全体员工立即生效（VIS-01）', async () => {
  await save('agent', 'agent-vis', { departments: [{ id: 'dept-vis-sales' }] })
  assert.equal(await isVisibleToUser(database, 'agent', 'agent-vis', EMPLOYEE), true)
  assert.equal(describeVisibility(await readOneVisibility(database, 'agent', 'agent-vis')), '销售部（含下级）')

  await save('agent', 'agent-vis', { departments: [{ id: 'dept-vis-sales', includeDescendants: false }] })
  assert.equal(await isVisibleToUser(database, 'agent', 'agent-vis', EMPLOYEE), false)

  await save('agent', 'agent-vis', { userIds: [EMPLOYEE] })
  assert.equal(await isVisibleToUser(database, 'agent', 'agent-vis', EMPLOYEE), true)
  assert.equal(await isVisibleToUser(database, 'agent', 'agent-vis', ADMIN), false)

  await save('agent', 'agent-vis', { all: true })
  assert.equal(await isVisibleToUser(database, 'agent', 'agent-vis', ADMIN), true)

  await save('agent', 'agent-vis', { all: false })
  assert.equal(await isVisibleToUser(database, 'agent', 'agent-vis', EMPLOYEE), false)
  assert.equal(describeVisibility(await readOneVisibility(database, 'agent', 'agent-vis')), '无人')

  // 部门停用后，按它授予的可见范围立即失效。
  await save('agent', 'agent-vis', { departments: [{ id: 'dept-vis-sales' }] })
  await database`update org_departments set status = 'removed' where tenant_id = ${tenantId} and id = 'dept-vis-sales'`
  try {
    assert.equal(await isVisibleToUser(database, 'agent', 'agent-vis', EMPLOYEE), false)
  } finally {
    await database`update org_departments set status = 'active' where tenant_id = ${tenantId} and id = 'dept-vis-sales'`
  }
})

test('可见员工持有的非管理类角色（受控记忆按此过滤，RO-S5 重新设计）', async () => {
  await save('agent', 'agent-vis-ceiling', { userIds: [EMPLOYEE, ADMIN] })
  const roles = await audienceRoleIds(database, 'agent', 'agent-vis-ceiling')
  assert.ok(roles.includes('role-employee'))
  assert.ok(!roles.includes('role-platform-admin'), '管理类角色不因员工持有而进入上限')
  await save('agent', 'agent-vis-ceiling', { all: false })
  assert.deepEqual(await audienceRoleIds(database, 'agent', 'agent-vis-ceiling'), [])
})

test('知识库：在部门授权之外，可授给全体员工或指定人员（VIS-03）', async () => {
  const visible = async (userId: string) => (await visibleBaseIdsSql(database, userId)).map(row => row.knowledge_base_id as string)
  assert.ok(!(await visible(ADMIN)).includes('kb-vis'))
  await save('knowledge_base', 'kb-vis', { userIds: [ADMIN] })
  assert.ok((await visible(ADMIN)).includes('kb-vis'))
  assert.ok(!(await visible(EMPLOYEE)).includes('kb-vis'))
  await save('knowledge_base', 'kb-vis', { all: true })
  assert.ok((await visible(EMPLOYEE)).includes('kb-vis'))
})

test('可见范围预览：人数与员工端判定一致（部门含下级、人员去重、只计在职），并标出操作人本人是否在内', async () => {
  const activeUsers = async () => (await database<{ id: string }[]>`
    select id from users where tenant_id = ${tenantId} and status = 'active'
  `).map(row => row.id)
  // 逐个按员工端判定 isVisibleToUser 计数，与预览结果比较。
  const expected = async (input: unknown) => {
    await save('agent', 'agent-vis-audience', input)
    let count = 0
    for (const id of await activeUsers()) if (await isVisibleToUser(database, 'agent', 'agent-vis-audience', id)) count += 1
    return count
  }
  const cases: unknown[] = [
    { all: true },
    { departments: [{ id: 'dept-vis-sales' }] },
    { departments: [{ id: 'dept-vis-sales', includeDescendants: false }] },
    { departments: [{ id: 'dept-vis-east' }], userIds: [EMPLOYEE] },
    { userIds: [ADMIN] },
  ]
  for (const input of cases) {
    const preview = await previewVisibilityAudience(database, input, ADMIN)
    assert.equal(preview.userCount, await expected(input), JSON.stringify(input))
  }
  assert.deepEqual(await previewVisibilityAudience(database, { departments: [{ id: 'dept-vis-sales' }] }, ADMIN), { userCount: 1, includesActor: false })
  assert.equal((await previewVisibilityAudience(database, { departments: [{ id: 'dept-vis-sales' }] }, EMPLOYEE)).includesActor, true)
  assert.equal((await previewVisibilityAudience(database, { all: true }, ADMIN)).includesActor, true)
  assert.deepEqual(await previewVisibilityAudience(database, { all: false }, ADMIN), { userCount: 0, includesActor: false })
  // 已删除的部门、已停用的人员不计入，也不让预览失败（保存时仍会拒绝）。
  assert.deepEqual(
    await previewVisibilityAudience(database, { departments: [{ id: 'dept-vis-sales' }, { id: 'dept-missing' }], userIds: ['user-missing'] }, EMPLOYEE),
    { userCount: 1, includesActor: true },
  )
})
