import assert from 'node:assert/strict'
import { cp, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, before, test } from 'node:test'

import type { DatabaseClient } from './database.ts'
import { runMigrations } from './migration-runner.ts'
import { createThrowawayDatabase, type ThrowawayDatabase } from './test-database.ts'

// GC-S4：迁移 0194 把内置“规划助手”改为“群助手”，管理员改过的名称或指令保留。
if (!process.env.DSH_WORK_TEST_DATABASE_URL) throw new Error('DSH_WORK_TEST_DATABASE_URL 未配置')

const migrations = resolve(import.meta.dirname, '../../../migrations')
const tenantId = 'tenant-dsh-work'
const assistantId = 'agent-project-planner'
const presetVersionId = 'agent-version-project-planner-1'
const newVersionId = 'agent-version-group-assistant-1'
const databases: ThrowawayDatabase[] = []
let baseline = ''

before(async () => {
  baseline = await mkdtemp(join(tmpdir(), 'dsh-0194-baseline-'))
  for (const file of await readdir(migrations)) {
    if (file.endsWith('.sql') && file < '0194') await cp(join(migrations, file), join(baseline, file))
  }
})

after(async () => {
  await Promise.all(databases.map(database => database.dispose()))
  await rm(baseline, { recursive: true, force: true })
})

test('预置的规划助手改为群助手：名称、指令与能力更换，可用与停用的成员都改用新版本，状态不变', async () => {
  const sql = await databaseBefore0194()
  await space(sql, 'ws-a', { status: 'available' })
  await space(sql, 'ws-b', { status: 'disabled' })
  await space(sql, 'ws-c', { status: 'available', archived: true })
  await space(sql, 'ws-d', { status: 'removed' })
  await runMigrations(sql, migrations)

  const agent = await assistant(sql)
  assert.deepEqual([agent.name, agent.versionId, agent.version, agent.versionStatus], ['群助手', newVersionId, '1.0.1', 'published'])
  assert.equal(agent.spec.metadata.name, '群助手')
  assert.equal(agent.spec.metadata.version, '1.0.1')
  assert.equal(agent.description, agent.spec.metadata.description)
  assert.equal(agent.welcomeMessage, agent.spec.catalog.welcomeMessage)
  assert.match(agent.spec.instructions.body, /^你是群助手/)
  assert.match(agent.spec.instructions.body, /project_tasks_list/)
  assert.doesNotMatch(JSON.stringify(agent.spec), /规划助手/)
  assert.deepEqual([agent.spec.capabilities.projectTasks, agent.spec.capabilities.agentRecommendation], [true, true])
  assert.deepEqual([agent.revision, agent.accessRevision], [2, 2])
  assert.deepEqual(await approvals(sql), ['knowledge', 'switch:agentRecommendation', 'switch:projectTasks'])

  const members = await memberships(sql)
  assert.deepEqual(members, [
    { workspaceId: 'ws-a', status: 'available', versionId: newVersionId, sources: [newVersionId, presetVersionId], granted: true, revision: 1 },
    // 停用的成员只换版本，重新启用时再补授权。
    { workspaceId: 'ws-b', status: 'disabled', versionId: newVersionId, sources: [], granted: false, revision: 0 },
    { workspaceId: 'ws-c', status: 'available', versionId: newVersionId, sources: [newVersionId, presetVersionId], granted: true, revision: 1 },
    { workspaceId: 'ws-d', status: 'removed', versionId: presetVersionId, sources: [], granted: false, revision: 0 },
  ])
})

test('管理员改过名称：保留名称，指令仍更换；停在旧版本的成员也改用新版本，草稿占用的版本号跳过', async () => {
  const sql = await databaseBefore0194()
  await publish(sql, '1.0.1', spec => ({ ...spec, metadata: { ...spec.metadata, name: '项目小助理' } }))
  await space(sql, 'ws-old', { status: 'available' })
  const draftId = await version(sql, '1.0.2', 'draft', spec => ({ ...spec, metadata: { ...spec.metadata, name: '规划助手', description: '草稿说明' } }))
  await sql`update agents set draft_version_id = ${draftId} where id = ${assistantId}`
  await runMigrations(sql, migrations)

  const agent = await assistant(sql)
  assert.deepEqual([agent.name, agent.spec.metadata.name, agent.version], ['项目小助理', '项目小助理', '1.0.3'])
  assert.match(agent.spec.instructions.body, /^你是群助手/)
  assert.equal(agent.spec.capabilities.agentRecommendation, true)
  assert.equal((await memberships(sql))[0]?.versionId, newVersionId)
  // 正在编辑的草稿同样更换，否则下次发布会把名称和能力改回去；管理员写的说明不动。
  const [draft] = await sql<{ spec: AssistantSpec; status: string }[]>`select agent_spec as spec, status from agent_versions where id = ${draftId}`
  assert.deepEqual(
    [draft?.status, draft?.spec.metadata.name, draft?.spec.metadata.description, draft?.spec.metadata.version, draft?.spec.capabilities.agentRecommendation],
    ['draft', '群助手', '草稿说明', '1.0.2', true],
  )
})

test('管理员改过指令：保留指令，名称仍更换；版本固定的 Skill 一并授权给成员', async () => {
  const sql = await databaseBefore0194()
  const [skill] = await sql<{ id: string; reference: string }[]>`
    select id, skill_id || '@' || version as reference from skill_versions where tenant_id = ${tenantId} order by id limit 1
  `
  await publish(sql, '1.0.1', spec => ({
    ...spec,
    instructions: { ...spec.instructions, body: '只按我们部门的模板拆解任务。' },
    capabilities: { ...spec.capabilities, skills: [skill!.reference] },
  }))
  await space(sql, 'ws-skill', { status: 'available' })
  await runMigrations(sql, migrations)

  const agent = await assistant(sql)
  assert.deepEqual([agent.name, agent.spec.instructions.body], ['群助手', '只按我们部门的模板拆解任务。'])
  assert.deepEqual((await memberships(sql))[0]?.sources, [newVersionId, presetVersionId, skill!.id].sort())
})

test('没有群助手的环境不受影响', async () => {
  const sql = await databaseBefore0194()
  await sql`update agents set active_version_id = null, status = 'draft' where id = ${assistantId}`
  await runMigrations(sql, migrations)
  assert.equal((await sql`select 1 from agent_versions where id = ${newVersionId}`).length, 0)
})

interface AssistantSpec {
  metadata: { name: string; version: string; description: string }
  instructions: { body: string }
  catalog: { welcomeMessage: string }
  capabilities: { skills: string[]; projectTasks: boolean; agentRecommendation: boolean }
}

async function databaseBefore0194(): Promise<DatabaseClient> {
  const database = await createThrowawayDatabase({ namePrefix: 'dsh_0194', migrationsDirectory: baseline })
  databases.push(database)
  // 预置数据里已有的项目空间不参与断言。
  await database.client`
    update workspace_agent_members set status = 'removed' where agent_id = ${assistantId}
  `
  return database.client
}

/** 以预置版本为模板写一个版本，返回版本 ID。 */
async function version(sql: DatabaseClient, number: string, status: 'draft' | 'published', change: (spec: AssistantSpec) => AssistantSpec) {
  const id = `agent-version-planner-${number}`
  const [preset] = await sql<{ spec: AssistantSpec }[]>`select agent_spec as spec from agent_versions where id = ${presetVersionId}`
  const spec = change(preset!.spec)
  spec.metadata = { ...spec.metadata, version: number }
  await sql`
    insert into agent_versions
    select (jsonb_populate_record(null::agent_versions, to_jsonb(av) || jsonb_build_object(
      'id', ${id}::text, 'version', ${number}::text, 'status', ${status}::text, 'agent_spec', ${sql.json(spec as never)}::jsonb))).*
      from agent_versions av where av.id = ${presetVersionId}
  `
  return id
}

async function publish(sql: DatabaseClient, number: string, change: (spec: AssistantSpec) => AssistantSpec) {
  const id = await version(sql, number, 'published', change)
  await sql`
    update agents a set active_version_id = av.id, name = av.agent_spec #>> '{metadata,name}'
      from agent_versions av where av.id = ${id} and a.id = av.agent_id
  `
}

/** 一个项目空间与固定在预置版本上的规划助手成员；可用的成员带授权来源。 */
async function space(sql: DatabaseClient, id: string, options: { status: 'available' | 'disabled' | 'removed'; archived?: boolean }) {
  await sql.begin(async (transaction) => {
    await transaction`
      insert into workspaces (id, tenant_id, name, description, workspace_type, status, created_by)
      values (${id}, ${tenantId}, ${id}, '', 'team', ${options.archived ? 'archived' : 'active'}, 'U00008')
    `
    await transaction`
      insert into workspace_members (tenant_id, workspace_id, user_id, member_role, added_by)
      values (${tenantId}, ${id}, 'U00008', 'owner', 'U00008')
    `
    await transaction`
      insert into workspace_agent_members (id, tenant_id, workspace_id, agent_id, agent_version_id, status, added_by)
      values (${`wam-${id}`}, ${tenantId}, ${id}, ${assistantId}, ${presetVersionId}, ${options.status}, 'U00008')
    `
    if (options.status !== 'available') return
    await transaction`
      insert into workspace_grant_sources (id, tenant_id, workspace_id, capability_type, capability_version_id, source_type, source_ref_id, status, created_by)
      values (${`wgs-${id}`}, ${tenantId}, ${id}, 'agent', ${presetVersionId}, 'agent_member', ${`wam-${id}`}, 'active', 'U00008')
    `
    await transaction`
      insert into workspace_capability_grants (tenant_id, workspace_id, capability_type, capability_version_id)
      values (${tenantId}, ${id}, 'agent', ${presetVersionId})
    `
  })
}

async function assistant(sql: DatabaseClient) {
  const [row] = await sql<{
    name: string; description: string; welcomeMessage: string; revision: number; accessRevision: number
    versionId: string; version: string; versionStatus: string; spec: AssistantSpec
  }[]>`
    select a.name, a.description, a.welcome_message as "welcomeMessage", a.revision, a.access_revision as "accessRevision",
           av.id as "versionId", av.version, av.status as "versionStatus", av.agent_spec as spec
      from agents a join agent_versions av on av.id = a.active_version_id
     where a.id = ${assistantId}
  `
  return row!
}

async function approvals(sql: DatabaseClient) {
  const rows = await sql<{ key: string }[]>`
    select capability_key as key from agent_capability_approvals where agent_id = ${assistantId} order by capability_key
  `
  return rows.map(row => row.key)
}

async function memberships(sql: DatabaseClient) {
  const rows = await sql<{ workspaceId: string; status: string; versionId: string; sources: string[]; granted: boolean; revision: number }[]>`
    select m.workspace_id as "workspaceId", m.status, m.agent_version_id as "versionId",
           array(select s.capability_version_id from workspace_grant_sources s
                  where s.source_ref_id = m.id and s.status = 'active' order by s.capability_version_id) as sources,
           exists (select 1 from workspace_capability_grants g
                    where g.workspace_id = m.workspace_id and g.capability_version_id = ${newVersionId}) as granted,
           w.team_auth_revision as revision
      from workspace_agent_members m join workspaces w on w.id = m.workspace_id
     where m.agent_id = ${assistantId} and m.workspace_id = any(${['ws-a', 'ws-b', 'ws-c', 'ws-d', 'ws-old', 'ws-skill']})
     order by m.workspace_id
  `
  return rows.map(row => ({ ...row }))
}
