import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'

import type { DatabaseClient } from './database.ts'
import { createThrowawayDatabase, type ThrowawayDatabase } from './test-database.ts'
import { fixtureAgentSpec } from '../../testing/agent-spec-fixture.ts'

// 0154：版本定义只存 agent_spec，扁平列已删除；限额检查改在 agent_spec 上。
const tenantId = 'tenant-dsh-work'
const agentId = 'agent-spec-only'
let throwaway: ThrowawayDatabase
let database: DatabaseClient

before(async () => {
  throwaway = await createThrowawayDatabase({ namePrefix: 'dsh_work_agent_spec_only', maxConnections: 2 })
  database = throwaway.client
  await database`
    insert into agents (id, tenant_id, name, description, welcome_message, owner_user_id, created_by, status)
    values (${agentId}, ${tenantId}, '只存定义', '版本定义只存 agent_spec。', '你好', 'U00008', 'U00008', 'draft')
  `
})

after(async () => { await throwaway.dispose() })

const insert = (id: string, limits: { timeoutSeconds?: number; maxToolCalls?: number; maxOutputBytes?: number }) => database`
  insert into agent_versions (id, tenant_id, agent_id, version, status, created_by, agent_spec)
  values (${id}, ${tenantId}, ${agentId}, ${id}, 'draft', 'U00008',
          ${database.json(fixtureAgentSpec({ agentId, version: id, systemPrompt: '你是只存定义的测试助手，只回答授权问题。', ...limits }))})
`

test('0154 删除扁平列，限额检查改在 agent_spec 上', async () => {
  const columns = (await database<{ column: string }[]>`
    select column_name as column from information_schema.columns
     where table_schema = current_schema() and table_name = 'agent_versions'
  `).map(row => row.column)
  for (const dropped of ['name', 'system_prompt', 'skill_refs', 'timeout_seconds', 'web_search_enabled', 'web_fetch_enabled']) {
    assert.equal(columns.includes(dropped), false, `${dropped} 应已删除`)
  }
  assert.ok(columns.includes('agent_spec') && columns.includes('mcp_scope'))

  await insert('0.1.0', {})
  await assert.rejects(insert('0.2.0', { timeoutSeconds: 5 }), /agent_versions_spec_limits/)
  await assert.rejects(insert('0.3.0', { maxToolCalls: 0 }), /agent_versions_spec_limits/)
  await assert.rejects(insert('0.4.0', { maxOutputBytes: 2_000_000 }), /agent_versions_spec_limits/)
})
