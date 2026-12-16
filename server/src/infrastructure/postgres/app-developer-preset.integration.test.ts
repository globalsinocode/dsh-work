import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { PostgresAgentAccessService } from '../../modules/agent/agent-access-service.ts'
import { PostgresAgentValidationService } from '../../modules/agent/agent-validation-service.ts'
import { loadAppDeveloperPreset, seedAppDeveloperDraft } from '../../modules/agent/app-developer-preset.ts'
import { PostgresAgentService } from '../../modules/agent/postgres-agent-service.ts'
import { PostgresSkillService } from '../../modules/skill/postgres-skill-service.ts'
import { PostgresMcpConnectorService } from '../../modules/tool/postgres-mcp-connector-service.ts'
import { createThrowawayDatabase, type ThrowawayDatabase } from './test-database.ts'

if (!process.env.DSH_WORK_TEST_DATABASE_URL) throw new Error('DSH_WORK_TEST_DATABASE_URL 未配置')

const preset = loadAppDeveloperPreset(fileURLToPath(new URL('../../../config/agent-presets', import.meta.url)))
const EMPLOYEE = 'U00001'
const ADMIN = 'U00008'

async function withEnvironment(run: (env: {
  db: ThrowawayDatabase['client']
  agents: PostgresAgentService
  mcp: PostgresMcpConnectorService
  validation: PostgresAgentValidationService
  seed: () => ReturnType<typeof seedAppDeveloperDraft>
}) => Promise<void>) {
  const throwaway = await createThrowawayDatabase({ namePrefix: 'dsh_work_app_developer_preset_test', maxConnections: 4 })
  try {
    const skills = new PostgresSkillService(throwaway.client)
    const mcp = new PostgresMcpConnectorService(throwaway.client)
    const agents = new PostgresAgentService(throwaway.client, skills, mcp)
    const validation = new PostgresAgentValidationService(throwaway.client, agents, skills, undefined, mcp)
    await run({
      db: throwaway.client, agents, mcp, validation,
      seed: () => seedAppDeveloperDraft(throwaway.client, agents, validation, preset),
    })
  } finally {
    await throwaway.dispose()
  }
}

test('APD-01: every environment gets a complete unpublished draft; choosing the MCP, audience and approvals makes it releasable', async () => {
  await withEnvironment(async ({ db, agents, mcp, validation, seed }) => {
    assert.deepEqual(await seed(), { status: 'created', agentId: preset.id })
    const [row] = await db<{ status: string; activeVersionId: string | null; capabilities: unknown; limits: unknown; procedures: string }[]>`
      select a.status, a.active_version_id as "activeVersionId",
             v.agent_spec -> 'capabilities' as capabilities, v.agent_spec -> 'limits' as limits,
             v.agent_spec #>> '{workProcedures,body}' as procedures
        from agents a join agent_versions v on v.tenant_id = a.tenant_id and v.id = a.draft_version_id
       where a.id = ${preset.id}
    `
    assert.ok(row)
    assert.equal(row.status, 'draft')
    assert.equal(row.activeVersionId, null)
    assert.deepEqual(row.capabilities, { skills: [], webSearch: false, projectTasks: false, askUser: true })
    assert.deepEqual(row.limits, { timeoutSeconds: 600, maxToolCalls: 60, maxOutputBytes: 65536 })
    assert.equal(row.procedures, preset.workInstructions?.trim())
    assert.ok(!(await agents.listWorkbenchAgents(EMPLOYEE)).some(agent => agent.id === preset.id))
    assert.deepEqual((await validation.getOverview(preset.id)).testCases.map(item => item.prompt), preset.testPrompts)

    const connector = await mcp.registerMcpConnector({
      name: 'Ferry', endpoint: 'https://ferry.example.test/mcp', authType: 'user_token', scopeDescription: '按员工本人权限', actor: ADMIN,
    })
    await db`
      update agent_versions v set mcp_scope = ${db.json({ mode: 'selected', connectorIds: [connector.id] })}
        from agents a where a.id = ${preset.id} and v.id = a.draft_version_id
    `
    const access = new PostgresAgentAccessService(db)
    const current = await access.getAccess(preset.id)
    await access.updateAccess({
      agentId: preset.id, actor: ADMIN, expectedRevision: current.revision,
      visibility: { all: true }, approvedCapabilities: current.capabilities.map(item => item.key),
    })
    assert.deepEqual((await validation.getOverview(preset.id)).checks.filter(check => !check.passed), [])
    assert.deepEqual(await seed(), { status: 'skipped', reason: 'exists' })
  })
})

test('APD-01: a draft left without test cases is completed; simultaneous starts create one draft', async () => {
  await withEnvironment(async ({ db, validation, seed }) => {
    const results = await Promise.all([seed(), seed()])
    assert.equal(results.filter(result => result.status === 'created').length, 1)
    await db`delete from agent_test_cases where agent_id = ${preset.id}`
    assert.deepEqual(await seed(), { status: 'resumed', agentId: preset.id })
    assert.deepEqual((await validation.getOverview(preset.id)).testCases.map(item => item.prompt), preset.testPrompts)
  })
})
