import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, test } from 'node:test'

import { PostgresAgentService } from '../../modules/agent/postgres-agent-service.ts'
import { PostgresSkillService } from '../../modules/skill/postgres-skill-service.ts'
import { PostgresOperationsService } from '../../modules/admin/application/postgres-operations-service.ts'
import { createDatabase, type DatabaseClient } from './database.ts'
import { createThrowawayDatabase, type ThrowawayDatabase } from './test-database.ts'

if (!process.env.DSH_WORK_TEST_DATABASE_URL) throw new Error('DSH_WORK_TEST_DATABASE_URL 未配置')

const tenantId = 'tenant-dsh-work'
const ADMIN = 'U00008'

let throwaway: ThrowawayDatabase
let database: DatabaseClient
let counted: DatabaseClient
let agents: PostgresAgentService
let countedAgents: PostgresAgentService
const queries: string[] = []

before(async () => {
  throwaway = await createThrowawayDatabase({ namePrefix: 'dsh_work_runtime_snapshot_queries_test', maxConnections: 2 })
  database = throwaway.client
  const operations = new PostgresOperationsService(database)
  agents = new PostgresAgentService(database, new PostgresSkillService(database, operations))
  // 单独一条带 debug 的连接，只统计运行快照发出的 SQL。
  counted = createDatabase({ url: throwaway.url, maxConnections: 1, debug: (_connection, query) => { queries.push(query) } })
  const countedOperations = new PostgresOperationsService(counted)
  countedAgents = new PostgresAgentService(counted, new PostgresSkillService(counted, countedOperations))
})

after(async () => {
  await counted?.end().catch(() => undefined)
  await throwaway?.dispose()
})

function agentInput(id: string) {
  return {
    id,
    name: '快照查询计数助手',
    description: '用于统计一次运行快照的 SQL 查询次数。',
    owner: '平台治理', department: '平台治理',
    welcomeMessage: '', examplePrompts: ['整理当前工作空间文档'],
    systemPrompt: '你是只读文档助手，只能读取当前工作空间已经授权的文件。',
    maxOutputBytes: 65536, maxToolCalls: 20, timeoutSeconds: 300,
    skills: ['skill-document@1.0.0'],
    changeSummary: '快照查询计数', actor: ADMIN,
    executionRoleIds: ['role-employee'], executionDataScopes: ['workspace:authorized'],
  }
}

test('一次运行快照的 SQL 查询次数固定：不再另查执行身份，Skill 只解析一次', async () => {
  const created = await agents.createAgent(agentInput(`agent-snapshot-queries-${randomUUID().slice(0, 8)}`))
  // 预热连接，避免把建连查询算进去。
  await counted`select 1`
  queries.length = 0
  const snapshot = await countedAgents.getRuntimeSnapshot(created.version.id)
  assert.deepEqual(snapshot.skills, ['skill-document@1.0.0'])
  assert.equal(snapshot.skillInstructions.length, 1)
  assert.ok(snapshot.principalId)
  // 主查询 1 + Skill 发布状态（批量）1 + 解析 Skill 版本 1 + 覆盖场景 1。
  assert.equal(queries.length, 4, `运行快照查询次数回退：\n${queries.join('\n---\n')}`)
  assert.equal(queries.some(query => /agent_principal_role_grants/.test(query)), false, '不再另查执行身份的岗位角色')
})

test('运行快照仍拒绝已停用的 Skill 和已停用的执行身份', async () => {
  const created = await agents.createAgent(agentInput(`agent-snapshot-guards-${randomUUID().slice(0, 8)}`))
  await database`update skills set status = 'disabled' where tenant_id = ${tenantId} and id = 'skill-document'`
  try {
    await assert.rejects(countedAgents.getRuntimeSnapshot(created.version.id), /未发布或已停用：skill-document@1\.0\.0/)
  } finally {
    await database`update skills set status = 'published' where tenant_id = ${tenantId} and id = 'skill-document'`
  }
  await countedAgents.getRuntimeSnapshot(created.version.id)

  await database`
    update execution_principals set status = 'disabled'
     where tenant_id = ${tenantId} and kind = 'agent' and agent_id = ${created.agent.id}
  `
  await assert.rejects(countedAgents.getRuntimeSnapshot(created.version.id), /执行身份已停用/)
})
