import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'

import { expandKnowledgeScope, normalizeSessionKnowledgeBases } from '../../modules/knowledge/knowledge-scope.ts'
import type { DatabaseClient } from './database.ts'
import { createThrowawayDatabase, type ThrowawayDatabase } from './test-database.ts'

// D2（计划 6.4）：会话选择展开（父库 + 当前可见 active 后代、稳定 20 截断）与保存前归一化。
// 只验证共享 helper 的 SQL 语义；HTTP/服务与会话可见性在 knowledge-api.integration.test.ts，
// 检索链路的展开/截断/复核在 weknora-knowledge.integration.test.ts。

const tenantId = 'tenant-dsh-work'
const ROOT_DEPARTMENT = `dept-root-${tenantId}`
const USER = 'U-d2-scope'
const CONNECTION = 'conn-d2-scope'

let throwaway: ThrowawayDatabase
let database: DatabaseClient

before(async () => {
  throwaway = await createThrowawayDatabase({ namePrefix: 'dsh_work_knowledge_scope_test', maxConnections: 4 })
  database = throwaway.client
  await database`
    insert into users (id, tenant_id, external_subject, display_name, status)
    values (${USER}, ${tenantId}, ${`test:${USER}`}, 'D2 展开测试', 'active')
  `
  await database`
    insert into org_departments (id, tenant_id, parent_id, name, path)
    values ('dept-d2', ${tenantId}, ${ROOT_DEPARTMENT}, 'D2 部门', ${`/${ROOT_DEPARTMENT}/dept-d2/`})
  `
  await database`
    insert into org_department_members (tenant_id, department_id, user_id, is_primary)
    values (${tenantId}, 'dept-d2', ${USER}, true)
  `
  await database`
    insert into external_knowledge_connections (id, tenant_id, base_url, status)
    values (${CONNECTION}, ${tenantId}, 'http://127.0.0.1:1', 'active')
  `
})

after(async () => {
  await throwaway?.dispose()
})

async function base(id: string, options: {
  parentId?: string | null
  status?: string
  connectionId?: string
  createdAt?: string
  grant?: boolean
} = {}) {
  await database`
    insert into external_knowledge_bases (
      id, tenant_id, connection_id, external_id, name, owner_department_id, parent_id, status, created_by, created_at
    ) values (
      ${id}, ${tenantId}, ${options.connectionId ?? CONNECTION}, ${`ext-${id}`}, ${id.slice(0, 60)},
      'dept-d2', ${options.parentId ?? null}, ${options.status ?? 'active'}, 'U00008',
      ${options.createdAt ?? '2026-01-01T00:00:00Z'}
    )
  `
  if (options.grant !== false) {
    await database`
      insert into external_knowledge_base_grants (
        id, tenant_id, knowledge_base_id, department_id, include_descendants, granted_by, granted_via
      ) values (${`grant-${id}`}, ${tenantId}, ${id}, 'dept-d2', true, 'U00008', 'admin')
    `
  }
}

async function setGrant(id: string, value: 'active' | 'invalid') {
  await database`update external_knowledge_base_grants set status = ${value} where tenant_id = ${tenantId} and knowledge_base_id = ${id}`
}

test('D2 展开：父库 + 当前可见 active 后代；隐藏/删除/不可用/更换连接的后代不展开', async () => {
  await base('t1-root')
  await base('t1-child', { parentId: 't1-root' })
  await base('t1-grand', { parentId: 't1-child' })
  await base('t1-hidden', { parentId: 't1-root', grant: false })
  await base('t1-deleted', { parentId: 't1-root', status: 'deleted' })
  await base('t1-unavailable', { parentId: 't1-root', status: 'unavailable' })

  const scope = await expandKnowledgeScope(database, { userId: USER, selectedBaseIds: ['t1-root'] })
  assert.deepEqual(scope.bases.map(item => [item.id, item.depth]), [['t1-root', 0], ['t1-child', 1], ['t1-grand', 2]])
  assert.equal(scope.total, 3)
  assert.equal(scope.truncated, false)
  assert.equal(scope.includedCounts.get('t1-root'), 3)
  // 不同连接的库不在同一展开范围内（helper 支持显式连接过滤；生产上同一租户只有一个连接）。
  assert.deepEqual((await expandKnowledgeScope(database, {
    userId: USER, selectedBaseIds: ['t1-root'], connectionId: 'conn-other',
  })).bases, [])

  // D1 直选语义：显式选中子库时只展开该子库的子树，不隐式带上祖先。
  const direct = await expandKnowledgeScope(database, { userId: USER, selectedBaseIds: ['t1-child'] })
  assert.deepEqual(direct.bases.map(item => item.id), ['t1-child', 't1-grand'])
  // 选中本身不可见/不可用的库：整棵跳过，不泄露也不改选子库。
  assert.deepEqual((await expandKnowledgeScope(database, { userId: USER, selectedBaseIds: ['t1-hidden'] })).bases, [])
  assert.deepEqual((await expandKnowledgeScope(database, { userId: USER, selectedBaseIds: ['t1-deleted'] })).bases, [])
  assert.deepEqual((await expandKnowledgeScope(database, { userId: USER, selectedBaseIds: ['t1-unavailable'] })).bases, [])
  // 祖先不可见、子库单独可见时，直选子库照常展开（父库授权不下放，也不牵连子库）。
  await setGrant('t1-root', 'invalid')
  try {
    assert.deepEqual((await expandKnowledgeScope(database, { userId: USER, selectedBaseIds: ['t1-root'] })).bases, [])
    const childOnly = await expandKnowledgeScope(database, { userId: USER, selectedBaseIds: ['t1-child'] })
    assert.deepEqual(childOnly.bases.map(item => item.id), ['t1-child', 't1-grand'])
  } finally {
    await setGrant('t1-root', 'active')
  }
})

test('D2 展开：根选择次序优先，同层按 created_at、id 稳定排序；超过 20 个稳定截断并标记', async () => {
  await base('t2-root')
  for (let index = 0; index < 23; index += 1) {
    const suffix = String(index).padStart(2, '0')
    await base(`t2-child-${suffix}`, { parentId: 't2-root', createdAt: `2026-01-02T00:00:${suffix}Z` })
  }
  await base('t2b-root')
  await base('t2b-z', { parentId: 't2b-root', createdAt: '2026-01-03T00:00:00Z' })
  await base('t2b-a', { parentId: 't2b-root', createdAt: '2026-01-03T00:00:00Z' })

  const tie = await expandKnowledgeScope(database, { userId: USER, selectedBaseIds: ['t2b-root'] })
  assert.deepEqual(tie.bases.map(item => item.id), ['t2b-root', 't2b-a', 't2b-z'], '同一 created_at 按 id 排序')

  // 根选择次序（会话添加顺序）优先于 created_at。
  const ordered = await expandKnowledgeScope(database, { userId: USER, selectedBaseIds: ['t2b-root', 't2-root'] })
  assert.equal(ordered.bases[0]?.rootId, 't2b-root')
  assert.equal(ordered.bases[0]?.id, 't2b-root')

  const scope = await expandKnowledgeScope(database, { userId: USER, selectedBaseIds: ['t2-root'] })
  assert.equal(scope.total, 24)
  assert.equal(scope.truncated, true)
  assert.equal(scope.bases.length, 20)
  assert.equal(scope.includedCounts.get('t2-root'), 24)
  assert.deepEqual(scope.bases.map(item => item.id), [
    't2-root',
    ...Array.from({ length: 19 }, (_, index) => `t2-child-${String(index).padStart(2, '0')}`),
  ])
})

test('D2 归一化：可见祖先覆盖显式选中的后代时只保留祖先；祖先不可见时保留原选择', async () => {
  await base('t3-root')
  await base('t3-child', { parentId: 't3-root' })
  await base('t3-grand', { parentId: 't3-child' })
  await base('t3-hidden', { parentId: 't3-root', grant: false })
  await base('t3-deleted', { parentId: 't3-root', status: 'deleted' })

  assert.deepEqual(
    await normalizeSessionKnowledgeBases(database, {
      userId: USER, selectedBaseIds: ['t3-root', 't3-child', 't3-grand', 't3-hidden', 't3-deleted'],
    }),
    ['t3-root', 't3-hidden', 't3-deleted'],
    '可见祖先覆盖可见后代；隐藏/删除的子库不参与覆盖判断、保留原选择',
  )
  // 只选子库与孙库：可见子库覆盖孙库。
  assert.deepEqual(
    await normalizeSessionKnowledgeBases(database, { userId: USER, selectedBaseIds: ['t3-child', 't3-grand'] }),
    ['t3-child'],
  )
  // 祖先失去可见性后不再覆盖后代：保留用户选择的祖先 ID（执行时整棵跳过，由用户重新选择）。
  await setGrant('t3-root', 'invalid')
  try {
    assert.deepEqual(
      await normalizeSessionKnowledgeBases(database, {
        userId: USER, selectedBaseIds: ['t3-root', 't3-child', 't3-grand'],
      }),
      ['t3-root', 't3-child'],
      '不可见祖先不被丢弃，但可见子库仍覆盖其孙库',
    )
  } finally {
    await setGrant('t3-root', 'active')
  }
})
