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
const alignMigration = '0153_agent_spec_align_flat_columns.sql'
const tenantId = 'tenant-dsh-work'
const agentId = 'agent-spec-align-legacy'

let database: DatabaseClient
let throwaway: ThrowawayDatabase
let baselineDirectory = ''
let alignDirectory = ''

interface FlatColumns {
  version: string; name: string; description: string; welcomeMessage: string
  examplePrompts: string[]; systemPrompt: string; skills: string[]
  webSearchEnabled: boolean; projectTasksEnabled: boolean; agentRecommendationEnabled: boolean
  skillCreationEnabled: boolean; webFetchEnabled: boolean
  timeoutSeconds: number; maxToolCalls: number; maxOutputBytes: number
}

function specOf(c: FlatColumns, existing: AgentSpec | null = null): AgentSpec {
  return JSON.parse(JSON.stringify(agentSpecFromConfiguration({ id: agentId, ...c }, c.version, existing)))
}

const aligned: FlatColumns = {
  version: '0.1.0', name: '已对齐版本', description: '扁平列与定义一致。', welcomeMessage: '你好',
  examplePrompts: ['示例一'], systemPrompt: '你是对齐测试助手，只回答授权范围内的问题。', skills: [],
  webSearchEnabled: false, projectTasksEnabled: false, agentRecommendationEnabled: false,
  skillCreationEnabled: false, webFetchEnabled: false, timeoutSeconds: 300, maxToolCalls: 20, maxOutputBytes: 65536,
}
const drifted: FlatColumns = {
  version: '0.2.0', name: '扁平列名称', description: '扁平列描述。', welcomeMessage: '扁平列欢迎语',
  examplePrompts: ['扁平列示例'], systemPrompt: '扁平列中的旧指令，运行时从未读取。', skills: ['skill-document@1.0.0'],
  webSearchEnabled: true, projectTasksEnabled: true, agentRecommendationEnabled: true,
  skillCreationEnabled: true, webFetchEnabled: true, timeoutSeconds: 120, maxToolCalls: 7, maxOutputBytes: 4096,
}
// 漂移版本的 agent_spec：指令正文、工作规程、模型要求与扁平列不同，能力与限额也不同。
const driftedSpec: AgentSpec = {
  ...specOf({
    ...drifted, name: '定义中的旧名称', description: '定义中的旧描述。', welcomeMessage: '旧欢迎语', examplePrompts: ['旧示例'],
    systemPrompt: '定义中的指令正文，运行时一直读取它。', skills: [], webSearchEnabled: false, projectTasksEnabled: false,
    agentRecommendationEnabled: false, skillCreationEnabled: false, webFetchEnabled: false,
    timeoutSeconds: 300, maxToolCalls: 20, maxOutputBytes: 65536,
  }),
  workProcedures: { path: 'AGENTS.md', body: '定义中的工作规程，迁移后必须保留。' },
  model: { requirements: ['long-context'] },
}
// 能力开关在定义中开启、扁平列关闭：对齐后可选开关从定义中去掉。
const flagsOffSpec: AgentSpec = specOf({ ...aligned, version: '0.3.0', agentRecommendationEnabled: true, webFetchEnabled: true })

before(async () => {
  baselineDirectory = await mkdtemp(resolve(tmpdir(), 'dsh-work-spec-align-baseline-'))
  alignDirectory = await mkdtemp(resolve(tmpdir(), 'dsh-work-spec-align-'))
  for (const file of (await readdir(migrationsDirectory)).sort()) {
    if (file < alignMigration) await copyFile(resolve(migrationsDirectory, file), resolve(baselineDirectory, file))
  }
  await copyFile(resolve(migrationsDirectory, alignMigration), resolve(alignDirectory, alignMigration))
  throwaway = await createThrowawayDatabase({ namePrefix: 'dsh_work_agent_spec_align', maxConnections: 3, migrate: false })
  database = throwaway.client
  await runMigrations(database, baselineDirectory)
  await database`
    insert into agents (id, tenant_id, name, description, welcome_message, owner_user_id, created_by, status)
    values (${agentId}, ${tenantId}, '对齐旧版本', '扁平列与定义不一致的 Agent。', '你好', 'U00008', 'U00008', 'draft')
  `
  await insertVersion('agent-version-align-aligned', aligned, specOf(aligned))
  await insertVersion('agent-version-align-drifted', drifted, driftedSpec)
  await insertVersion('agent-version-align-flags-off', { ...aligned, version: '0.3.0' }, flagsOffSpec)
})

after(async () => {
  await throwaway.dispose()
  await Promise.all([
    rm(baselineDirectory, { recursive: true, force: true }),
    rm(alignDirectory, { recursive: true, force: true }),
  ])
})

async function insertVersion(id: string, c: FlatColumns, spec: AgentSpec) {
  await database`
    insert into agent_versions (
      id, tenant_id, agent_id, version, name, description, welcome_message, example_prompts, system_prompt,
      skill_refs, web_search_enabled, project_tasks_enabled, agent_recommendation_enabled, skill_creation_enabled,
      web_fetch_enabled, timeout_seconds, max_tool_calls, max_output_bytes, status, created_by, agent_spec
    ) values (
      ${id}, ${tenantId}, ${agentId}, ${c.version}, ${c.name}, ${c.description}, ${c.welcomeMessage},
      ${database.json(c.examplePrompts)}, ${c.systemPrompt}, ${database.json(c.skills)}, ${c.webSearchEnabled},
      ${c.projectTasksEnabled}, ${c.agentRecommendationEnabled}, ${c.skillCreationEnabled}, ${c.webFetchEnabled},
      ${c.timeoutSeconds}, ${c.maxToolCalls}, ${c.maxOutputBytes}, 'draft', 'U00008',
      ${database.json(JSON.parse(JSON.stringify(spec)))}
    )
  `
}

async function readSpec(id: string) {
  const [row] = await database<{ agentSpec: AgentSpec }[]>`
    select agent_spec as "agentSpec" from agent_versions where tenant_id = ${tenantId} and id = ${id}
  `
  return row!.agentSpec
}

test('0153 按扁平列对齐 agent_spec 的目录、能力与限额，保留指令正文、工作规程与模型要求', async () => {
  const [{ before: specsBefore }] = await database<{ before: Record<string, AgentSpec> }[]>`
    select jsonb_object_agg(id, agent_spec) as before from agent_versions
  `

  await runMigrations(database, alignDirectory)

  // 已对齐的行原样保留。
  assert.deepEqual(await readSpec('agent-version-align-aligned'), specsBefore['agent-version-align-aligned'])

  const migratedDrifted = await readSpec('agent-version-align-drifted')
  assert.deepEqual(migratedDrifted, specOf({ ...drifted, systemPrompt: driftedSpec.instructions.body }, driftedSpec))
  assert.equal(migratedDrifted.instructions.body, '定义中的指令正文，运行时一直读取它。')
  assert.equal(migratedDrifted.workProcedures?.body, '定义中的工作规程，迁移后必须保留。')
  assert.deepEqual(migratedDrifted.model.requirements, ['long-context'])

  const flagsOff = await readSpec('agent-version-align-flags-off')
  assert.deepEqual(flagsOff, specOf({ ...aligned, version: '0.3.0' }))
  assert.equal('agentRecommendation' in flagsOff.capabilities, false)
  assert.equal('webFetch' in flagsOff.capabilities, false)

  // 迁移后所有版本的定义都与扁平列一致（服务改为只读 agent_spec 后行为不变）。
  const [{ mismatched }] = await database<{ mismatched: number }[]>`
    select count(*)::int as mismatched from agent_versions av
     where av.agent_spec #>> '{instructions,body}' is distinct from av.system_prompt
        or av.agent_spec #>> '{metadata,name}' is distinct from av.name
        or av.agent_spec #>> '{metadata,description}' is distinct from av.description
        or av.agent_spec #>> '{catalog,welcomeMessage}' is distinct from av.welcome_message
        or av.agent_spec #> '{catalog,examplePrompts}' is distinct from av.example_prompts
        or av.agent_spec #> '{capabilities,skills}' is distinct from av.skill_refs
        or (av.agent_spec #>> '{capabilities,webSearch}')::boolean is distinct from av.web_search_enabled
        or (av.agent_spec #>> '{capabilities,projectTasks}')::boolean is distinct from av.project_tasks_enabled
        or coalesce((av.agent_spec #>> '{capabilities,agentRecommendation}')::boolean, false) <> av.agent_recommendation_enabled
        or coalesce((av.agent_spec #>> '{capabilities,skillCreation}')::boolean, false) <> av.skill_creation_enabled
        or coalesce((av.agent_spec #>> '{capabilities,webFetch}')::boolean, false) <> av.web_fetch_enabled
        or (av.agent_spec #>> '{limits,timeoutSeconds}')::integer <> av.timeout_seconds
        or (av.agent_spec #>> '{limits,maxToolCalls}')::integer <> av.max_tool_calls
        or (av.agent_spec #>> '{limits,maxOutputBytes}')::integer <> av.max_output_bytes
  `
  assert.equal(mismatched, 0)

  // 迁移结束后保护已发布版本的触发器重新生效。
  await assert.rejects(
    database`update agent_versions set system_prompt = system_prompt
              where tenant_id = ${tenantId} and id = 'agent-version-dsh-work-assistant-1'`,
    /published versions are immutable/,
  )
})
