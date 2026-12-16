import assert from 'node:assert/strict'
import { copyFile, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { after, before, test } from 'node:test'

import type { DatabaseClient } from './database.ts'
import { runMigrations } from './migration-runner.ts'
import { createThrowawayDatabase, type ThrowawayDatabase } from './test-database.ts'
import { agentSpecFromConfiguration, type AgentSpec } from '../../modules/agent/agent-spec.ts'

const migrationsDirectory = resolve(import.meta.dirname, '../../../migrations')
const backfillMigration = '0152_agent_spec_backfill.sql'
const tenantId = 'tenant-dsh-work'
const legacyAgentId = 'agent-spec-backfill-legacy'

let database: DatabaseClient
let throwaway: ThrowawayDatabase
let baselineDirectory = ''
let backfillDirectory = ''

interface LegacyColumns {
  agentId: string; version: string; name: string; description: string; welcomeMessage: string
  examplePrompts: string[]; systemPrompt: string; skills: string[]
  webSearchEnabled: boolean; projectTasksEnabled: boolean; agentRecommendationEnabled: boolean
  skillCreationEnabled: boolean; webFetchEnabled: boolean
  timeoutSeconds: number; maxToolCalls: number; maxOutputBytes: number
}

const legacyVersions: Array<{ id: string; columns: LegacyColumns }> = [
  { id: 'agent-version-backfill-plain', columns: {
    agentId: legacyAgentId, version: '0.1.0', name: '回填旧版本', description: '0046 之前创建、没有 agent_spec 的版本。',
    welcomeMessage: '你好', examplePrompts: ['示例一', '示例二'], systemPrompt: '你是回填测试助手，只回答授权范围内的问题。',
    skills: [], webSearchEnabled: false, projectTasksEnabled: false, agentRecommendationEnabled: false,
    skillCreationEnabled: false, webFetchEnabled: false, timeoutSeconds: 300, maxToolCalls: 20, maxOutputBytes: 65536,
  } },
  { id: 'agent-version-backfill-flags', columns: {
    agentId: legacyAgentId, version: '0.2.0', name: '回填旧版本二', description: '所有能力开关都开启的旧版本。',
    welcomeMessage: '', examplePrompts: ['示例'], systemPrompt: '你是回填测试助手二版，所有能力开关均开启。',
    skills: ['skill-document@1.0.0'], webSearchEnabled: true, projectTasksEnabled: true, agentRecommendationEnabled: true,
    skillCreationEnabled: true, webFetchEnabled: true, timeoutSeconds: 120, maxToolCalls: 7, maxOutputBytes: 4096,
  } },
]

before(async () => {
  baselineDirectory = await mkdtemp(resolve(tmpdir(), 'dsh-work-spec-baseline-'))
  backfillDirectory = await mkdtemp(resolve(tmpdir(), 'dsh-work-spec-backfill-'))
  for (const file of (await readdir(migrationsDirectory)).sort()) {
    if (file < backfillMigration) await copyFile(resolve(migrationsDirectory, file), resolve(baselineDirectory, file))
  }
  await copyFile(resolve(migrationsDirectory, backfillMigration), resolve(backfillDirectory, backfillMigration))
  throwaway = await createThrowawayDatabase({ namePrefix: 'dsh_work_agent_spec_backfill', maxConnections: 3, migrate: false })
  database = throwaway.client
  await runMigrations(database, baselineDirectory)
  await seedLegacyVersions()
})

after(async () => {
  await throwaway.dispose()
  await Promise.all([
    rm(baselineDirectory, { recursive: true, force: true }),
    rm(backfillDirectory, { recursive: true, force: true }),
  ])
})

async function seedLegacyVersions() {
  await database`
    insert into agents (id, tenant_id, name, description, welcome_message, owner_user_id, created_by, status)
    values (${legacyAgentId}, ${tenantId}, '回填旧版本', '0046 之前创建的 Agent。', '你好', 'U00008', 'U00008', 'draft')
  `
  for (const { id, columns: c } of legacyVersions) {
    await database`
      insert into agent_versions (
        id, tenant_id, agent_id, version, name, description, welcome_message, example_prompts, system_prompt,
        skill_refs, web_search_enabled, project_tasks_enabled, agent_recommendation_enabled, skill_creation_enabled,
        web_fetch_enabled, timeout_seconds, max_tool_calls, max_output_bytes, status, created_by, agent_spec
      ) values (
        ${id}, ${tenantId}, ${c.agentId}, ${c.version}, ${c.name}, ${c.description}, ${c.welcomeMessage},
        ${database.json(c.examplePrompts)}, ${c.systemPrompt}, ${database.json(c.skills)}, ${c.webSearchEnabled},
        ${c.projectTasksEnabled}, ${c.agentRecommendationEnabled}, ${c.skillCreationEnabled}, ${c.webFetchEnabled},
        ${c.timeoutSeconds}, ${c.maxToolCalls}, ${c.maxOutputBytes}, 'draft', 'U00008', null
      )
    `
  }
}

test('0152 按 agentSpecFromConfiguration 的规则回填 null 的 agent_spec，之后 agent_spec 必填', async () => {
  const [{ before: specsBefore }] = await database<{ before: Record<string, unknown> }[]>`
    select coalesce(jsonb_object_agg(id, agent_spec), '{}'::jsonb) as before
      from agent_versions where agent_spec is not null
  `
  const [{ nullCount }] = await database<{ nullCount: number }[]>`
    select count(*)::int as "nullCount" from agent_versions where agent_spec is null
  `
  assert.ok(nullCount >= legacyVersions.length, '基线中应存在待回填的旧版本')

  await runMigrations(database, backfillDirectory)

  for (const { id, columns: c } of legacyVersions) {
    const [row] = await database<{ agentSpec: AgentSpec }[]>`
      select agent_spec as "agentSpec" from agent_versions where tenant_id = ${tenantId} and id = ${id}
    `
    const expected = JSON.parse(JSON.stringify(agentSpecFromConfiguration({
      id: c.agentId, name: c.name, description: c.description, systemPrompt: c.systemPrompt,
      welcomeMessage: c.welcomeMessage, examplePrompts: c.examplePrompts, skills: c.skills,
      webSearchEnabled: c.webSearchEnabled, projectTasksEnabled: c.projectTasksEnabled,
      agentRecommendationEnabled: c.agentRecommendationEnabled, skillCreationEnabled: c.skillCreationEnabled,
      webFetchEnabled: c.webFetchEnabled, timeoutSeconds: c.timeoutSeconds, maxToolCalls: c.maxToolCalls,
      maxOutputBytes: c.maxOutputBytes,
    }, c.version, null)))
    assert.deepEqual(row?.agentSpec, expected, `${id} 的回填结果应与 TS 生成的定义一致`)
  }

  const [{ remaining }] = await database<{ remaining: number }[]>`
    select count(*)::int as remaining from agent_versions where agent_spec is null
  `
  assert.equal(remaining, 0)
  const [{ after: specsAfter }] = await database<{ after: Record<string, unknown> }[]>`
    select coalesce(jsonb_object_agg(id, agent_spec), '{}'::jsonb) as after
      from agent_versions where id in ${database(Object.keys(specsBefore).length ? Object.keys(specsBefore) : [''])}
  `
  assert.deepEqual(specsAfter, specsBefore, '已有 agent_spec 的行不变')

  await assert.rejects(
    database`update agent_versions set agent_spec = null where tenant_id = ${tenantId} and id = ${legacyVersions[0]!.id}`,
    /null value in column "agent_spec"/,
  )
  // 迁移结束后保护已发布版本的触发器重新生效。
  await assert.rejects(
    database`update agent_versions set system_prompt = system_prompt
              where tenant_id = ${tenantId} and id = 'agent-version-dsh-work-assistant-1'`,
    /published versions are immutable/,
  )
})
