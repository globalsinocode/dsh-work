import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { cp, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, test } from 'node:test'

import { AGENT_CAPABILITIES } from '../../domain/agent-capabilities.ts'
import { PostgresAgentService } from '../../modules/agent/postgres-agent-service.ts'
import { PostgresAgentAccessService } from '../../modules/agent/agent-access-service.ts'
import { PostgresAuthorizationService } from '../../modules/authorization/postgres-authorization-service.ts'
import { runMigrations } from './migration-runner.ts'
import { createThrowawayDatabase, type ThrowawayDatabase } from './test-database.ts'

// AE-02（RO-S3）：Agent 的能力由管理员直接批准，取代岗位角色。
if (!process.env.DSH_WORK_TEST_DATABASE_URL) throw new Error('DSH_WORK_TEST_DATABASE_URL 未配置')

const migrations = resolve(import.meta.dirname, '../../../migrations')
const tenantId = 'tenant-dsh-work'
const databases: ThrowawayDatabase[] = []
let baseline: string | undefined
after(async () => {
  await Promise.all(databases.map(database => database.dispose()))
  if (baseline) await rm(baseline, { recursive: true, force: true })
})

test('0158 把已有 Agent 声明的能力记为已批准，有知识库查看角色的批准知识库检索', async () => {
  baseline = await mkdtemp(join(tmpdir(), 'dsh-0158-baseline-'))
  for (const file of await readdir(migrations)) {
    if (file.endsWith('.sql') && file < '0158') await cp(join(migrations, file), join(baseline, file))
  }
  const database = await createThrowawayDatabase({ namePrefix: 'dsh_0158', migrationsDirectory: baseline })
  databases.push(database)
  const sql = database.client
  await sql`
    insert into roles (id, tenant_id, code, name, permissions, status) values
      ('role-cap-kb', ${tenantId}, 'cap-kb', '可检索', '["knowledge:view"]', 'active'),
      ('role-cap-plain', ${tenantId}, 'cap-plain', '普通', '["workbench:use"]', 'active')
  `
  const agent = async (id: string, roleId: string) => {
    await sql`
      insert into agents (id, tenant_id, name, description, welcome_message, owner_user_id, created_by, status, visible_role_ids)
      values (${id}, ${tenantId}, ${id}, '迁移 0158 的合成数据。', '', 'U00008', 'U00008', 'published', '[]')
    `
    await sql`
      insert into agent_principal_role_grants (tenant_id, principal_id, role_id)
      select tenant_id, id, ${roleId} from execution_principals where tenant_id = ${tenantId} and agent_id = ${id}
    `
  }
  // 以种子 Agent 的当前版本为模板，只替换声明的能力。
  const version = async (agentId: string, id: string, version: string, capabilities: Record<string, unknown>, mcpScope: unknown) => sql`
    insert into agent_versions
    select (jsonb_populate_record(null::agent_versions, to_jsonb(av) || jsonb_build_object(
      'id', ${id}::text, 'agent_id', ${agentId}::text, 'version', ${version}::text,
      'agent_spec', jsonb_set(av.agent_spec, '{capabilities}', ${sql.json(capabilities as never)}::jsonb),
      'mcp_scope', ${sql.json(mcpScope as never)}::jsonb))).*
      from agent_versions av
     where av.id = (select active_version_id from agents where tenant_id = ${tenantId} and id = 'agent-dsh-work-assistant')
  `
  await agent('agent-cap-a', 'role-cap-kb')
  await version('agent-cap-a', 'agent-version-cap-a-1', '0.1.0',
    { skills: ['skill-cap-x@1.0.0'], webSearch: true, projectTasks: false }, { mode: 'selected', connectorIds: ['conn-cap-x'] })
  await version('agent-cap-a', 'agent-version-cap-a-2', '0.2.0',
    { skills: [], webSearch: false, projectTasks: false, webFetch: true }, { mode: 'none', connectorIds: [] })
  await sql`
    update agents set active_version_id = 'agent-version-cap-a-1', draft_version_id = 'agent-version-cap-a-2'
     where tenant_id = ${tenantId} and id = 'agent-cap-a'
  `
  await agent('agent-cap-b', 'role-cap-plain')
  await version('agent-cap-b', 'agent-version-cap-b-1', '0.1.0', { skills: [], webSearch: false, projectTasks: false }, { mode: 'none', connectorIds: [] })
  await sql`update agents set active_version_id = 'agent-version-cap-b-1' where tenant_id = ${tenantId} and id = 'agent-cap-b'`

  await runMigrations(sql, migrations)

  const approvals = await sql<{ agentId: string; key: string }[]>`
    select agent_id as "agentId", capability_key as key from agent_capability_approvals
     where tenant_id = ${tenantId} and agent_id like 'agent-cap-%'
     order by agent_id, capability_key
  `
  assert.deepEqual(approvals.map(row => `${row.agentId} ${row.key}`), [
    'agent-cap-a knowledge',
    'agent-cap-a mcp:conn-cap-x',
    'agent-cap-a skill:skill-cap-x',
    'agent-cap-a switch:webFetch',
    'agent-cap-a switch:webSearch',
  ])
})

test('0168 把开启即批准之前已开启、仍待批准的能力开关记为已批准；撤销过的与预置专家的“创建 Skill”除外', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-0168-baseline-'))
  for (const file of await readdir(migrations)) {
    if (file.endsWith('.sql') && file < '0168') await cp(join(migrations, file), join(directory, file))
  }
  const database = await createThrowawayDatabase({ namePrefix: 'dsh_0168', migrationsDirectory: directory })
  databases.push(database)
  await rm(directory, { recursive: true, force: true })
  const sql = database.client
  const agent = async (id: string, capabilities: Record<string, unknown>) => {
    await sql`
      insert into agents (id, tenant_id, name, description, welcome_message, owner_user_id, created_by, status)
      values (${id}, ${tenantId}, ${id}, '迁移 0168 的合成数据。', '', 'U00008', 'U00008', 'draft')
    `
    await sql`
      insert into agent_versions
      select (jsonb_populate_record(null::agent_versions, to_jsonb(av) || jsonb_build_object(
        'id', ${`${id}-v1`}::text, 'agent_id', ${id}::text, 'version', '0.1.0', 'status', 'draft',
        'agent_spec', jsonb_set(av.agent_spec, '{capabilities}', ${sql.json(capabilities as never)}::jsonb)))).*
        from agent_versions av
       where av.id = (select active_version_id from agents where tenant_id = ${tenantId} and id = 'agent-dsh-work-assistant')
    `
    await sql`update agents set draft_version_id = ${`${id}-v1`} where tenant_id = ${tenantId} and id = ${id}`
  }
  // 迁移中的开关键必须覆盖全部能力开关。
  await agent('agent-sw-all', Object.fromEntries([['skills', []], ...AGENT_CAPABILITIES.map(item => [item.key, true])]))
  await agent('agent-sw-a', { skills: ['skill-sw-x@1.0.0'], webSearch: true, projectTasks: true, planning: true, webFetch: true, askUser: false })
  await agent('agent-sw-done', { skills: [], webSearch: true, projectTasks: false })
  await agent('agent-skill-creator', { skills: [], webSearch: true, projectTasks: false, skillCreation: true })
  await sql`
    insert into agent_capability_approvals (tenant_id, agent_id, capability_key) values
      (${tenantId}, 'agent-sw-a', 'switch:webSearch'), (${tenantId}, 'agent-sw-done', 'switch:webSearch')
  `
  // 管理员撤销过 agent-sw-a 的“读取网页”：迁移不能重新批准。
  await sql`
    insert into audit_events (id, tenant_id, actor_type, actor_id, action, object_type, object_id, result, trace_id, safe_context)
    values ('audit-0168-test-revoke', ${tenantId}, 'user', 'U00008', 'agent.access.update', 'agent', 'agent-sw-a', 'success', 'trace-0168-test',
            ${sql.json({ detail: '更新权限', capabilities: { added: [], removed: ['switch:webFetch'] } } as never)})
  `
  const revision = async (id: string) => Number((await sql<{ revision: number }[]>`
    select access_revision as revision from agents where tenant_id = ${tenantId} and id = ${id}
  `)[0]!.revision)
  const before = Object.fromEntries(await Promise.all(['agent-sw-a', 'agent-sw-done'].map(async id => [id, await revision(id)])))

  await runMigrations(sql, migrations)

  const approvals = await sql<{ agentId: string; key: string }[]>`
    select agent_id as "agentId", capability_key as key from agent_capability_approvals
     where tenant_id = ${tenantId} and agent_id in ('agent-sw-a', 'agent-sw-done', 'agent-skill-creator')
     order by agent_id, capability_key
  `
  assert.deepEqual(approvals.map(row => `${row.agentId} ${row.key}`), [
    'agent-skill-creator switch:webSearch',
    'agent-sw-a switch:planning',
    'agent-sw-a switch:projectTasks',
    'agent-sw-a switch:webSearch',
    'agent-sw-done switch:webSearch',
  ])
  const all = await sql<{ key: string }[]>`
    select capability_key as key from agent_capability_approvals where tenant_id = ${tenantId} and agent_id = 'agent-sw-all' order by 1
  `
  assert.deepEqual(all.map(row => row.key), AGENT_CAPABILITIES.map(item => `switch:${item.key}`).sort())
  assert.equal(await revision('agent-sw-a'), before['agent-sw-a'] + 1)
  assert.equal(await revision('agent-sw-done'), before['agent-sw-done'])
  const audits = await sql<{ agentId: string; added: string[] }[]>`
    select object_id as "agentId", safe_context -> 'added' as added from audit_events
     where tenant_id = ${tenantId} and action = 'agent.access.auto_approve' and actor_type = 'system'
       and object_id in ('agent-sw-a', 'agent-sw-done')
  `
  assert.deepEqual([...audits], [{ agentId: 'agent-sw-a', added: ['switch:planning', 'switch:projectTasks'] }])
})

test('0169 补批准之前选中的 MCP 与全员可见的 Skill；部分可见的 Skill 与撤销过的除外', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-0169-baseline-'))
  for (const file of await readdir(migrations)) {
    if (file.endsWith('.sql') && file < '0169') await cp(join(migrations, file), join(directory, file))
  }
  const database = await createThrowawayDatabase({ namePrefix: 'dsh_0169', migrationsDirectory: directory })
  databases.push(database)
  await rm(directory, { recursive: true, force: true })
  const sql = database.client
  const agent = async (id: string, skills: string[], connectorIds: string[]) => {
    await sql`
      insert into agents (id, tenant_id, name, description, welcome_message, owner_user_id, created_by, status)
      values (${id}, ${tenantId}, ${id}, '迁移 0169 的合成数据。', '', 'U00008', 'U00008', 'draft')
    `
    await sql`
      insert into agent_versions
      select (jsonb_populate_record(null::agent_versions, to_jsonb(av) || jsonb_build_object(
        'id', ${`${id}-v1`}::text, 'agent_id', ${id}::text, 'version', '0.1.0', 'status', 'draft',
        'agent_spec', jsonb_set(av.agent_spec, '{capabilities,skills}', ${sql.json(skills as never)}::jsonb),
        'mcp_scope', ${sql.json({ mode: 'selected', connectorIds } as never)}::jsonb))).*
        from agent_versions av
       where av.id = (select active_version_id from agents where tenant_id = ${tenantId} and id = 'agent-dsh-work-assistant')
    `
    await sql`update agents set draft_version_id = ${`${id}-v1`} where tenant_id = ${tenantId} and id = ${id}`
  }
  await sql`
    insert into resource_visibility_grants (id, tenant_id, resource_type, resource_id, subject_type, subject_id) values
      ('grant-0169-open', ${tenantId}, 'skill', 'skill-0169-open', 'all', null),
      ('grant-0169-limited', ${tenantId}, 'skill', 'skill-0169-limited', 'user', 'U00008')
  `
  await agent('agent-sm-a', ['skill-0169-open@1.0.0', 'skill-0169-limited@1.0.0'], ['conn-0169-x', 'conn-0169-y'])
  await agent('agent-sm-done', ['skill-0169-limited@1.0.0'], [])
  await sql`
    insert into audit_events (id, tenant_id, actor_type, actor_id, action, object_type, object_id, result, trace_id, safe_context)
    values ('audit-0169-test-revoke', ${tenantId}, 'user', 'U00008', 'agent.access.update', 'agent', 'agent-sm-a', 'success', 'trace-0169-test',
            ${sql.json({ detail: '更新权限', capabilities: { added: [], removed: ['mcp:conn-0169-y'] } } as never)})
  `
  const revision = async (id: string) => Number((await sql<{ revision: number }[]>`
    select access_revision as revision from agents where tenant_id = ${tenantId} and id = ${id}
  `)[0]!.revision)
  const before = { a: await revision('agent-sm-a'), done: await revision('agent-sm-done') }

  await runMigrations(sql, migrations)

  const approvals = await sql<{ agentId: string; key: string }[]>`
    select agent_id as "agentId", capability_key as key from agent_capability_approvals
     where tenant_id = ${tenantId} and agent_id in ('agent-sm-a', 'agent-sm-done')
     order by agent_id, capability_key
  `
  assert.deepEqual(approvals.map(row => `${row.agentId} ${row.key}`), [
    'agent-sm-a mcp:conn-0169-x',
    'agent-sm-a skill:skill-0169-open',
  ])
  assert.equal(await revision('agent-sm-a'), before.a + 1)
  assert.equal(await revision('agent-sm-done'), before.done)
  const audits = await sql<{ agentId: string; added: string[] }[]>`
    select object_id as "agentId", safe_context -> 'added' as added from audit_events
     where tenant_id = ${tenantId} and id like 'audit-0169-agent-sm-%'
  `
  assert.deepEqual([...audits], [{ agentId: 'agent-sm-a', added: ['mcp:conn-0169-x', 'skill:skill-0169-open'] }])
})

test('声明的能力未批准时拒绝执行；撤销批准推进授权版本，知识库检索未批准不阻断（AE-02）', async () => {
  const database = await createThrowawayDatabase({ namePrefix: 'dsh_agent_capability', maxConnections: 4 })
  databases.push(database)
  const sql = database.client
  const actor = `user-cap-${randomUUID()}`
  await sql`
    insert into users (id, tenant_id, external_subject, display_name, status, identity_provider, business_user)
    values (${actor}, ${tenantId}, ${`directory:${actor}`}, '平台管理员', 'active', 'local', true)
  `
  await sql`
    insert into user_roles (tenant_id, user_id, role_id) values
      (${tenantId}, ${actor}, 'role-platform-admin'), (${tenantId}, ${actor}, 'role-employee') on conflict do nothing
  `
  const agentId = `agent-cap-${randomUUID().slice(0, 20)}`
  const agents = new PostgresAgentService(sql)
  const created = await agents.createAgent({
    id: agentId, name: '能力批准测试', description: '验证声明的能力须先批准。', owner: '平台管理员', department: '平台治理',
    visibility: { all: true }, welcomeMessage: '', examplePrompts: ['查一下今天的新闻'],
    systemPrompt: '你是测试 Agent，只处理员工本次提供的输入，需要外部信息时使用联网搜索。', maxOutputBytes: 65536, maxToolCalls: 20, timeoutSeconds: 300,
    skills: [], webSearchEnabled: true, changeSummary: '创建能力批准测试草稿', actor,
  })
  const versionId = created.version.id
  await sql`update agent_versions set status = 'published' where tenant_id = ${tenantId} and id = ${versionId}`
  await sql`
    update agents set status = 'published', active_version_id = ${versionId}, draft_version_id = null
     where tenant_id = ${tenantId} and id = ${agentId}
  `
  const authorization = new PostgresAuthorizationService(sql)
  const access = new PostgresAgentAccessService(sql)
  const principalVersion = async () => (await agents.getAgentPrincipal(agentId)).authorizationVersion

  // 开启即批准：创建人自己能用的能力（开启的开关与“检索企业知识库”）在创建时直接批准，并写审计。
  const initial = await access.getAccess(agentId)
  assert.deepEqual(initial.capabilities.map(item => `${item.key} ${item.label} ${item.approved}`), [
    'switch:webSearch 联网搜索 true',
    'knowledge 检索企业知识库 true',
  ])
  const [autoApproved] = await sql<{ context: { added: string[] } }[]>`
    select safe_context as context from audit_events
     where tenant_id = ${tenantId} and action = 'agent.access.auto_approve' and object_id = ${agentId}
  `
  assert.deepEqual(autoApproved?.context.added, ['knowledge', 'switch:webSearch'])
  await authorization.authorizeRuntime({ userId: actor, agentVersionId: versionId })

  const before = await principalVersion()
  const revoked = await access.updateAccess({
    agentId, actor, expectedRevision: initial.revision, visibility: { all: true }, approvedCapabilities: [],
  })
  assert.equal(await principalVersion(), before + 1)
  await assert.rejects(authorization.authorizeRuntime({ userId: actor, agentVersionId: versionId }), /Agent 有未批准的能力：联网搜索/)
  const [audit] = await sql<{ context: { capabilities: { added: string[]; removed: string[] } } }[]>`
    select safe_context as context from audit_events
     where tenant_id = ${tenantId} and action = 'agent.access.update' and object_id = ${agentId}
     order by occurred_at desc limit 1
  `
  assert.deepEqual(audit?.context.capabilities, { added: [], removed: ['knowledge', 'switch:webSearch'] })

  const approved = await access.updateAccess({
    agentId, actor, expectedRevision: revoked.revision, visibility: { all: true }, approvedCapabilities: ['switch:webSearch'],
  })
  // 只新增批准不推进授权版本；“检索企业知识库”未批准不阻断执行。
  assert.equal(await principalVersion(), before + 1)
  const decision = await authorization.authorizeRuntime({ userId: actor, agentVersionId: versionId })
  assert.deepEqual([decision.roleIds, decision.permissions], [[], []])

  // 只覆盖清单中列出的能力：旧版本声明过的批准保留。
  await sql`
    insert into agent_capability_approvals (tenant_id, agent_id, capability_key, approved_by)
    values (${tenantId}, ${agentId}, 'skill:retired-skill', ${actor})
  `
  await access.updateAccess({
    agentId, actor, expectedRevision: approved.revision, visibility: { all: true }, approvedCapabilities: ['switch:webSearch', 'knowledge'],
  })
  const kept = await sql<{ key: string }[]>`
    select capability_key as key from agent_capability_approvals
     where tenant_id = ${tenantId} and agent_id = ${agentId} order by capability_key
  `
  assert.deepEqual(kept.map(row => row.key), ['knowledge', 'skill:retired-skill', 'switch:webSearch'])
  await authorization.authorizeRuntime({ userId: actor, agentVersionId: versionId })
})
