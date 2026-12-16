import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, test } from 'node:test'

import { PostgresAgentService } from '../../modules/agent/postgres-agent-service.ts'
import type { DatabaseClient } from './database.ts'
import { publishDraftWithSealedTrial } from './test-release-fixture.ts'
import { createThrowawayDatabase, type ThrowawayDatabase } from './test-database.ts'

const databaseUrl = process.env.DSH_WORK_TEST_DATABASE_URL
if (!databaseUrl) throw new Error('DSH_WORK_TEST_DATABASE_URL 未配置')

let database: DatabaseClient
let throwaway: ThrowawayDatabase
let agents: PostgresAgentService

/**
 * 草稿只能验证通过后发布。本套件验证版本/回滚/可见性等生命周期机制，以夹具直接
 * 发布草稿；验证到发布的端到端覆盖见 agent-release-governance 套件。
 */
const publishDraft = (agentId: string) => publishDraftWithSealedTrial(database, agents, agentId, 'U00008')

before(async () => {
  // 一次性库：避免共享 dev 库的历史数据累积影响断言。
  throwaway = await createThrowawayDatabase({ namePrefix: 'dsh_work_m4_agent_test', maxConnections: 3 })
  database = throwaway.client
  agents = new PostgresAgentService(database)
})

after(async () => {
  await throwaway.dispose()
})

test('Agent lifecycle publishes, versions, rolls back and controls employee visibility', async () => {
  const suffix = randomUUID().slice(0, 8)
  const agentId = `agent-integration-${suffix}`
  const created = await agents.createAgent({
    id: agentId,
    name: '集成测试助手',
    description: '用于验证 Agent 完整版本生命周期和员工端可见性。',
    owner: '不会采用客户端负责人',
    department: '不会采用客户端部门',
    visibility: { all: true },
    welcomeMessage: '',
    examplePrompts: ['请介绍你的能力'],
    systemPrompt: '你是集成测试助手，只能根据当前授权数据回答，并且必须给出简洁、可验证的结论。',
    maxOutputBytes: 65536, maxToolCalls: 20,
    timeoutSeconds: 300,
    skills: ['skill-document@1.0.0'],
    changeSummary: '创建集成测试 Agent',
    actor: 'U00008',
  })
  assert.equal(created.agent.owner, '陈默')
  assert.equal(created.agent.status, 'draft')
  assert.equal(created.agent.version, '0.1.0')
  assert.equal(created.agent.pendingVersionStatus, 'draft')
  assert.equal(created.version.agentId, agentId)

  // 状态直改不再能发布草稿：必须经验证与发布（全部案例判定通过）
  await assert.rejects(
    agents.setStatus({ agentId, status: 'published', actor: 'U00008' }),
    /验证通过后才能发布/,
  )
  await publishDraft(agentId)
  assert.equal((await agents.getAgents()).find(agent => agent.id === agentId)?.status, 'published')
  assert.equal((await agents.getAgents()).find(agent => agent.id === agentId)?.pendingVersionStatus, null)

  const employeeAgents = await agents.listWorkbenchAgents('U00001')
  assert.ok(employeeAgents.some(agent => agent.id === agentId && agent.version === '0.1.0'))
  const activeVersionId = await agents.resolveWorkbenchAgentVersion(agentId, 'U00001')
  const snapshot = await agents.getRuntimeSnapshot(activeVersionId)
  assert.match(snapshot.systemPrompt, /集成测试助手/)
  assert.deepEqual(snapshot.skills, ['skill-document@1.0.0'])

  const draft = await agents.updateAgent({
    agentId,
    name: '集成测试助手二版',
    description: '用于验证 Agent 新版本、测试、发布和回滚能力。',
    owner: '陈默',
    department: 'platform',
    welcomeMessage: '欢迎使用二版测试助手。',
    examplePrompts: ['请验证二版能力'],
    systemPrompt: '你是集成测试助手二版，只能在授权范围内回答，并明确标注结论所依据的输入。',
    maxOutputBytes: 131072, maxToolCalls: 20,
    timeoutSeconds: 240,
    skills: ['skill-document@1.0.0'],
    changeSummary: '创建二版配置',
    actor: 'U00008',
  })
  assert.equal(draft.agent.status, 'draft')
  assert.equal(draft.agent.version, '0.2.0')
  assert.equal((await agents.listWorkbenchAgents('U00001')).find(agent => agent.id === agentId)?.version, '0.1.0')

  await publishDraft(agentId)
  assert.equal((await agents.getAgents()).find(agent => agent.id === agentId)?.version, '0.2.0')

  const rolledBack = await agents.rollback({ agentId, version: '0.1.0', actor: 'U00008' })
  assert.equal(rolledBack.agent.version, '0.1.0')
  const disabled = await agents.setStatus({ agentId, status: 'disabled', actor: 'U00008' })
  assert.equal(disabled.agent.status, 'disabled')
  assert.ok(!(await agents.listWorkbenchAgents('U00001')).some(agent => agent.id === agentId))
  const enabled = await agents.setStatus({ agentId, status: 'published', actor: 'U00008' })
  assert.equal(enabled.agent.status, 'published')

  const postRollbackDraft = await agents.updateAgent({
    agentId,
    name: '集成测试助手三版',
    description: '验证回滚后仍然按照历史最高版本继续生成单调递增版本。',
    owner: '陈默',
    department: 'platform',
    welcomeMessage: '欢迎使用三版测试助手。',
    examplePrompts: ['请验证回滚后的新版本'],
    systemPrompt: '你是集成测试助手三版，只能在授权范围内回答，并提供可验证的依据。',
    maxOutputBytes: 131072, maxToolCalls: 20,
    timeoutSeconds: 240,
    skills: ['skill-document@1.0.0'],
    changeSummary: '验证回滚后的版本单调递增',
    actor: 'U00008',
  })
  assert.equal(postRollbackDraft.agent.version, '0.3.0')

  // 停用/启用是独立管理状态：存在待发布草稿时仍可停用并重新启用，
  // 草稿保留在治理流程中。停用的真实效果是员工目录不可见，而不是草稿消失。
  const disabledWithDraft = await agents.setStatus({ agentId, status: 'disabled', actor: 'U00008' })
  assert.equal(disabledWithDraft.agent.status, 'disabled')
  assert.ok(!(await agents.listWorkbenchAgents('U00001')).some(agent => agent.id === agentId))
  await agents.setStatus({ agentId, status: 'published', actor: 'U00008' })
  assert.ok((await agents.listWorkbenchAgents('U00001')).some(agent => agent.id === agentId))
  assert.equal((await agents.getAgents()).find(agent => agent.id === agentId)?.version, '0.3.0')

  // 发布历史保存在版本上：每个曾发布的版本保留发布时间与发布人。
  const versionNumbers = (await database<{ version: string }[]>`
    select version from agent_versions where agent_id = ${agentId}
  `).map(row => row.version)
  const published = (await Promise.all(versionNumbers.map(version => agents.getAgentVersionByNumber(agentId, version))))
    .filter(version => version?.status === 'published').map(version => version!)
  assert.deepEqual(published.map(version => version.version).sort(), ['0.1.0', '0.2.0'])
  assert.ok(published.every(version => version.publishedAt && version.publishedBy))

  // 按 Agent 与版本号读取单个版本，不再全量读取全部版本。
  const v010 = await agents.getAgentVersionByNumber(agentId, '0.1.0')
  assert.equal(v010?.agentId, agentId)
  assert.equal((await agents.getAgentVersion(v010!.id))?.version, '0.1.0')
  assert.equal(await agents.getAgentVersion('agent-version-missing'), undefined)
  assert.equal(await agents.getAgentVersionByNumber(agentId, '9.9.9'), undefined)
})
