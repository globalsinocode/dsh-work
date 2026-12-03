import { PostgresConversationRepository } from '../../modules/workbench/application/postgres-conversation-repository.ts'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, test } from 'node:test'

import { PostgresMcpConnectorService } from '../../modules/tool/postgres-mcp-connector-service.ts'
import { mcpCapabilityDigest } from '../../modules/tool/mcp-capabilities.ts'
import type { ConnectorDefinition } from '../../domain/types.ts'
import { adminModulePermission } from '../../domain/admin-permissions.ts'
import { PostgresEncryptedCredentialStore } from '../../modules/tool/postgres-encrypted-credential-store.ts'
import { MAX_MCP_CONNECTIONS_PER_ATTEMPT, type AgentRuntimePort, type McpInspectionResult, type McpRuntimeConnection, type RuntimeManifest } from '../../modules/runtime/runtime-types.ts'
import type { DatabaseClient } from './database.ts'
import { createThrowawayDatabase, type ThrowawayDatabase } from './test-database.ts'

const databaseUrl = process.env.DSH_WORK_TEST_DATABASE_URL
if (!databaseUrl) throw new Error('DSH_WORK_TEST_DATABASE_URL 未配置')

let database: DatabaseClient
let throwaway: ThrowawayDatabase | undefined
let service: PostgresMcpConnectorService
let credentialSecrets: PostgresEncryptedCredentialStore
let discovered: McpInspectionResult['capabilities'] = []
let lastInspectedConnection: McpRuntimeConnection | undefined
let inspectionGate: Promise<void> | undefined
let inspectionGateIndex: number | undefined
let notifyInspectionStarted: (() => void) | undefined
let inspectionFailure: Error | undefined
let inspectionCount = 0

const runtime: AgentRuntimePort = {
  async execute() { throw new Error('此测试不执行 Agent Loop') },
  subscribe() { return () => undefined },
  async cancel() { return { accepted: false } },
  status() { return undefined },
  async health() {
    return {
      status: 'healthy', runtimeId: 'runtime-local-01', activeExecutions: 0,
      acceptingRuns: true, dshRepository: '/test/deepseek-harness',
      transport: 'acp-stdio', message: 'test runtime',
    }
  },
  async inspectMcpConnection(connection) {
    inspectionCount += 1
    lastInspectedConnection = structuredClone(connection)
    const blocked = inspectionGate !== undefined
      && (inspectionGateIndex === undefined || inspectionGateIndex === inspectionCount)
    notifyInspectionStarted?.()
    if (blocked) await inspectionGate
    if (inspectionFailure) throw inspectionFailure
    return { latencyMs: 5, capabilities: structuredClone(discovered) }
  },
  async close() {},
}

/** 只挂起下一次发现，允许探测期间的其它管理操作（如重新检查）自行完成。 */
function blockNextInspection() {
  let release!: () => void
  inspectionGate = new Promise<void>(resolve => { release = resolve })
  inspectionGateIndex = inspectionCount + 1
  const started = new Promise<void>(resolve => { notifyInspectionStarted = resolve })
  return {
    started,
    release() {
      inspectionGate = undefined
      inspectionGateIndex = undefined
      notifyInspectionStarted = undefined
      release()
    },
  }
}

async function waitForBlockedConnectorCheck(sql: DatabaseClient) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const [activity] = await sql<{ blocked: boolean }[]>`
      select exists (
        select 1 from pg_stat_activity
         where datname = current_database()
           and pid <> pg_backend_pid()
           and wait_event_type = 'Lock'
           and state = 'active'
           and query ilike '%select status from connectors%'
      ) as blocked
    `
    if (activity?.blocked) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error('等待中的 Connector 检查未进入行锁竞争')
}

/** 直接落一条历史连接器（如 user_oauth）：批准清单与摘要一致，但认证方式已不受支持。 */
async function insertLegacyConnector(input: { id: string; name: string; authType: string; serverName: string; status?: string }) {
  const capabilities = [{
    name: `${input.serverName}_read`, description: 'Read legacy data.',
    inputSchema: { type: 'object', properties: {} },
  }]
  const digest = mcpCapabilityDigest(capabilities)
  await database`
    insert into connectors (
      id, tenant_id, key, name, connector_type, status, system, protocol, endpoint,
      auth_type, scope_description, updated_at, created_by
    ) values (
      ${input.id}, 'tenant-dsh-work', ${input.serverName}, ${input.name}, 'mcp', ${input.status ?? 'healthy'},
      'MCP', 'mcp', ${`https://${input.serverName}.example.test/mcp`}, ${input.authType}, '历史认证方式', now(), 'U00008'
    )
  `
  await database`
    insert into mcp_connector_profiles (
      tenant_id, connector_id, server_name, approval_status,
      capability_digest, capability_snapshot, approved_digest, approved_snapshot,
      reviewed_by, reviewed_at, discovered_at, updated_at
    ) values (
      'tenant-dsh-work', ${input.id}, ${input.serverName}, 'approved',
      ${digest}, ${database.json(capabilities)}, ${digest}, ${database.json(capabilities)},
      'U00008', now(), now(), now()
    )
  `
  return { capabilities, digest }
}

async function latestHealth(connectorId: string) {
  const [health] = await database<{ status: string; message: string }[]>`
    select status, message from connector_health_checks
     where tenant_id = 'tenant-dsh-work' and connector_id = ${connectorId}
     order by checked_at desc, id desc limit 1
  `
  return health
}

async function connectorStatus(connectorId: string) {
  const [row] = await database<{ status: string; deletedAt: Date | null }[]>`
    select status, deleted_at as "deletedAt" from connectors
     where tenant_id = 'tenant-dsh-work' and id = ${connectorId}
  `
  return row
}

before(async () => {
  throwaway = await createThrowawayDatabase({ namePrefix: 'dsh_work_mcp_governance', maxConnections: 3 })
  database = throwaway.client
  credentialSecrets = new PostgresEncryptedCredentialStore(database, {
    masterKeyBase64: Buffer.alloc(32, 7).toString('base64'),
    keyId: 'integration-v1',
  })
  service = new PostgresMcpConnectorService(database, runtime, undefined, credentialSecrets)
})

test('PF-03 tests connection without persistence and registration rechecks before saving', async () => {
  const suffix = randomUUID().slice(0, 8)
  const token = `mcp-preflight-${suffix}`
  discovered = [{
    name: 'preflight_read', description: 'Read preflight data.',
    inputSchema: { type: 'object', properties: {} },
  }]
  const [before] = await database<{ connectorCount: number; credentialCount: number }[]>`
    select
      (select count(*)::int from connectors where tenant_id = 'tenant-dsh-work' and protocol = 'mcp') as "connectorCount",
      (select count(*)::int from credential_refs where tenant_id = 'tenant-dsh-work' and backend = 'postgres-encrypted') as "credentialCount"
  `
  const countBeforeTest = inspectionCount
  const tested = await service.testMcpConnection({
    name: `预检 MCP ${suffix}`,
    endpoint: 'https://preflight-mcp.example.test/rpc',
    authType: 'bearer',
    bearerToken: token,
    actor: 'U00008',
  })
  assert.equal(tested.status, 'reachable')
  assert.equal(tested.capabilityCount, 1)
  assert.equal(inspectionCount, countBeforeTest + 1)
  assert.equal(lastInspectedConnection?.headers.Authorization, `Bearer ${token}`)
  const [afterTest] = await database<{ connectorCount: number; credentialCount: number }[]>`
    select
      (select count(*)::int from connectors where tenant_id = 'tenant-dsh-work' and protocol = 'mcp') as "connectorCount",
      (select count(*)::int from credential_refs where tenant_id = 'tenant-dsh-work' and backend = 'postgres-encrypted') as "credentialCount"
  `
  assert.deepEqual(afterTest, before, 'connection test must not persist a Connector or credential')

  const registered = await service.registerMcpConnector({
    name: `预检 MCP ${suffix}`,
    endpoint: 'https://preflight-mcp.example.test/rpc',
    authType: 'bearer',
    bearerToken: token,
    scopeDescription: '预检后登记仍需服务端复核',
    actor: 'U00008',
  })
  assert.equal(inspectionCount, countBeforeTest + 2, 'registration must not trust a previous browser test')
  assert.equal(registered.status, 'healthy')
  assert.equal(registered.createdBy, '陈默')
  assert.match(registered.createdAt!, /^\d{4}-\d{2}-\d{2}T/)
  assert.match(registered.updatedAt!, /^\d{4}-\d{2}-\d{2}T/)
  assert.equal(registered.mcp?.approvalStatus, 'approved')
  assert.equal(registered.mcp?.approvedDigest, registered.mcp?.capabilityDigest)
  assert.equal(registered.mcp?.capabilityCount, 1)

  const activeDigest = registered.mcp?.capabilityDigest
  discovered = []
  const emptyDiscovery = await service.checkMcpConnector({ connectorId: registered.id, actor: 'U00008' })
  assert.equal(emptyDiscovery.status, 'offline')
  assert.match(emptyDiscovery.lastHealthMessage ?? '', /未发现任何 Tool/)
  assert.equal(emptyDiscovery.mcp?.capabilityDigest, activeDigest, 'an empty discovery must not replace the effective snapshot')
  discovered = [{
    name: 'preflight_read', description: 'Read preflight data.',
    inputSchema: { type: 'object', properties: {} },
  }]
  assert.equal((await service.checkMcpConnector({ connectorId: registered.id, actor: 'U00008' })).status, 'healthy')

  await assert.rejects(service.testMcpConnection({
    name: '无效地址', endpoint: 'not-a-url', authType: 'none', actor: 'U00008',
  }), { status: 422, code: 'MCP_CONNECTION_INVALID' })

  inspectionFailure = Object.assign(new Error('MCP 认证失败：该服务要求 Bearer Token'), {
    status: 422,
    code: 'MCP_AUTHENTICATION_REQUIRED',
  })
  try {
    await assert.rejects(service.testMcpConnection({
      name: '需要认证的 MCP', endpoint: 'https://auth-required.example.test/rpc', authType: 'none', actor: 'U00008',
    }), {
      status: 422,
      code: 'MCP_AUTHENTICATION_REQUIRED',
      message: 'MCP 认证失败：该服务要求 Bearer Token',
    })
  } finally {
    inspectionFailure = undefined
  }

  const [beforeFailure] = await database<{ connectorCount: number }[]>`
    select count(*)::int as "connectorCount" from connectors
     where tenant_id = 'tenant-dsh-work' and protocol = 'mcp'
  `
  inspectionFailure = new Error('合成 MCP 离线')
  try {
    await assert.rejects(service.registerMcpConnector({
      name: `离线 MCP ${suffix}`,
      endpoint: 'https://offline-mcp.example.test/rpc',
      authType: 'none',
      scopeDescription: '失败时不得落库',
      actor: 'U00008',
    }), { status: 503, code: 'MCP_CONNECTION_TEST_FAILED' })
  } finally {
    inspectionFailure = undefined
  }
  const [afterFailure] = await database<{ connectorCount: number }[]>`
    select count(*)::int as "connectorCount" from connectors
     where tenant_id = 'tenant-dsh-work' and protocol = 'mcp'
  `
  assert.deepEqual(afterFailure, beforeFailure, 'failed registration recheck must not persist a Connector')
})

test('PF-03 encrypts, resolves, and rotates a Bearer Token without returning plaintext', async () => {
  const initialToken = `mcp-initial-${randomUUID()}`
  const rotatedToken = `mcp-rotated-${randomUUID()}`
  discovered = [{
    name: 'secured_read', description: 'Read secured data.',
    inputSchema: { type: 'object', properties: {} },
  }]

  await assert.rejects(new PostgresMcpConnectorService(database, runtime).registerMcpConnector({
    name: '未配置主密钥 MCP',
    endpoint: 'https://missing-key.example.test/rpc',
    authType: 'bearer',
    bearerToken: initialToken,
    scopeDescription: '不得回退明文或环境引用',
    actor: 'U00008',
  }), {
    status: 503,
    code: 'MCP_CREDENTIAL_STORE_UNAVAILABLE',
    message: 'MCP 加密凭据存储不可用：请配置 DSH_CREDENTIAL_MASTER_KEY 并重启服务',
  })

  const registered = await service.registerMcpConnector({
    name: '安全数据 MCP',
    endpoint: 'https://secure-mcp.example.test/rpc',
    authType: 'bearer',
    bearerToken: initialToken,
    scopeDescription: '测试加密凭据边界',
    actor: 'U00008',
  })
  assert.match(registered.id, /^connector-mcp-/)
  assert.match(registered.mcp!.serverName, /^[A-Za-z0-9_-]{1,32}$/)
  assert.equal(registered.system, 'MCP')
  assert.equal(registered.credentialRef, 'Bearer Token 已加密存储')
  assert.doesNotMatch(JSON.stringify(registered), new RegExp(initialToken))

  await service.checkMcpConnector({ connectorId: registered.id, actor: 'U00008' })
  assert.equal(lastInspectedConnection?.headers.Authorization, `Bearer ${initialToken}`)
  const [stored] = await database<{
    backend: string; externalRef: string; credentialRefId: string; ciphertext: Uint8Array; version: number
  }[]>`
    select cr.backend, cr.external_ref as "externalRef", cs.credential_ref_id as "credentialRefId",
           cs.ciphertext, cs.version
      from connectors c
      join credential_refs cr on cr.tenant_id = c.tenant_id and cr.id = c.credential_ref_id
      join credential_secrets cs on cs.tenant_id = cr.tenant_id and cs.credential_ref_id = cr.id
     where c.tenant_id = 'tenant-dsh-work' and c.id = ${registered.id}
  `
  assert.equal(stored?.backend, 'postgres-encrypted')
  assert.equal(stored?.externalRef, stored?.credentialRefId)
  assert.equal(stored?.version, 1)
  assert.notEqual(Buffer.from(stored!.ciphertext).toString('utf8'), initialToken)

  let releaseInspection!: () => void
  inspectionGate = new Promise<void>(resolve => { releaseInspection = resolve })
  const inspectionStarted = new Promise<void>(resolve => { notifyInspectionStarted = resolve })
  const staleCheck = service.checkMcpConnector({ connectorId: registered.id, actor: 'U00008' })
  await inspectionStarted
  let releaseCredentialUpdate!: () => void
  const holdCredentialUpdate = new Promise<void>(resolve => { releaseCredentialUpdate = resolve })
  let notifyCredentialLocked!: () => void
  const credentialLocked = new Promise<void>(resolve => { notifyCredentialLocked = resolve })
  const credentialUpdate = database.begin(async transaction => {
    await transaction`
      update connectors set status = 'degraded', updated_at = now()
       where tenant_id = 'tenant-dsh-work' and id = ${registered.id}
    `
    await credentialSecrets.rotate(transaction, {
      tenantId: 'tenant-dsh-work',
      credentialRefId: stored!.credentialRefId,
      bearerToken: rotatedToken,
      actorId: 'U00008',
    })
    notifyCredentialLocked()
    await holdCredentialUpdate
  })
  await credentialLocked
  try {
    releaseInspection()
    await waitForBlockedConnectorCheck(database)
  } finally {
    releaseCredentialUpdate()
    await credentialUpdate
  }
  const staleResult = await staleCheck
  inspectionGate = undefined
  notifyInspectionStarted = undefined
  assert.equal(staleResult.status, 'degraded', 'an old-token inspection must not restore healthy status')

  const currentCheck = await service.checkMcpConnector({ connectorId: registered.id, actor: 'U00008' })
  assert.equal(currentCheck.status, 'healthy')
  assert.equal(lastInspectedConnection?.headers.Authorization, `Bearer ${rotatedToken}`)
  const [afterRotation] = await database<{ version: number }[]>`
    select cs.version
      from credential_secrets cs
      join connectors c on c.tenant_id = cs.tenant_id and c.credential_ref_id = cs.credential_ref_id
     where c.tenant_id = 'tenant-dsh-work' and c.id = ${registered.id}
  `
  assert.equal(afterRotation?.version, 2)

  await service.setMcpConnectorStatus({ connectorId: registered.id, status: 'disabled', actor: 'U00008' })
  const disabledRotationToken = `mcp-disabled-${randomUUID()}`
  const rotatedWhileDisabled = await service.rotateMcpCredential({
    connectorId: registered.id,
    bearerToken: disabledRotationToken,
    actor: 'U00008',
  })
  assert.equal(rotatedWhileDisabled.status, 'disabled')
  const checkedWhileDisabled = await service.checkMcpConnector({ connectorId: registered.id, actor: 'U00008' })
  assert.equal(checkedWhileDisabled.status, 'disabled')
  assert.equal(lastInspectedConnection?.headers.Authorization, `Bearer ${disabledRotationToken}`)
})

test('PF-03 upgrades a legacy Connector without rotating another Connector that shared its reference', async () => {
  const suffix = randomUUID().slice(0, 8)
  const connectorId = `connector-legacy-mcp-${suffix}`
  const siblingConnectorId = `connector-legacy-mcp-sibling-${suffix}`
  const credentialId = `credential-legacy-mcp-${suffix}`
  const serverName = `legacy_${suffix}`
  const siblingServerName = `legacy_sibling_${suffix}`
  await database.begin(async transaction => {
    await transaction`
      insert into credential_refs (id, tenant_id, backend, external_ref, status, last_verified_at, updated_by)
      values (${credentialId}, 'tenant-dsh-work', 'dsh-managed', ${`DSH_MCP_CREDENTIAL_LEGACY_${suffix.toUpperCase()}`}, 'configured', now(), 'U00008')
    `
    await transaction`
      insert into connectors (
        id, tenant_id, key, name, connector_type, credential_ref_id, status,
        system, protocol, endpoint, auth_type, scope_description, updated_at, created_by
      ) values
        (${connectorId}, 'tenant-dsh-work', ${serverName}, '旧版 Bearer MCP', 'mcp', ${credentialId}, 'degraded',
         'MCP', 'mcp', 'https://legacy-mcp.example.test/rpc', 'bearer', '升级兼容测试', now(), 'U00008'),
        (${siblingConnectorId}, 'tenant-dsh-work', ${siblingServerName}, '共享旧凭据 MCP', 'mcp', ${credentialId}, 'degraded',
         'MCP', 'mcp', 'https://legacy-mcp-sibling.example.test/rpc', 'bearer', '共享凭据隔离测试', now(), 'U00008')
    `
    await transaction`
      insert into mcp_connector_profiles (tenant_id, connector_id, server_name)
      values
        ('tenant-dsh-work', ${connectorId}, ${serverName}),
        ('tenant-dsh-work', ${siblingConnectorId}, ${siblingServerName})
    `
  })

  const beforeUpgrade = (await service.getMcpConnectors()).find(item => item.id === connectorId)
  assert.equal(beforeUpgrade?.credentialRef, 'Bearer Token 需要重新录入')
  await assert.rejects(
    service.setMcpConnectorStatus({ connectorId, status: 'enabled', actor: 'U00008' }),
    /需要先重新录入 Token/,
  )
  const failedLegacyCheck = await service.checkMcpConnector({ connectorId, actor: 'U00008' })
  assert.equal(failedLegacyCheck.status, 'offline')

  const replacementToken = `legacy-replacement-${randomUUID()}`
  const upgraded = await service.rotateMcpCredential({
    connectorId,
    bearerToken: replacementToken,
    actor: 'U00008',
  })
  assert.equal(upgraded.id, connectorId)
  assert.equal(upgraded.credentialRef, 'Bearer Token 已加密存储')
  assert.equal(upgraded.status, 'degraded')
  const [evidence] = await database<{
    credentialRefId: string
    backend: string
    secretCount: number
  }[]>`
    select c.credential_ref_id as "credentialRefId", cr.backend,
           (select count(*)::int from credential_secrets cs
             where cs.tenant_id = c.tenant_id and cs.credential_ref_id = c.credential_ref_id) as "secretCount"
      from connectors c
      join credential_refs cr on cr.tenant_id = c.tenant_id and cr.id = c.credential_ref_id
     where c.tenant_id = 'tenant-dsh-work' and c.id = ${connectorId}
  `
  assert.equal(evidence?.backend, 'postgres-encrypted')
  assert.notEqual(evidence?.credentialRefId, credentialId)
  assert.equal(evidence?.secretCount, 1)
  const [siblingEvidence] = await database<{ credentialRefId: string; backend: string; secretCount: number }[]>`
    select c.credential_ref_id as "credentialRefId", cr.backend,
           (select count(*)::int from credential_secrets cs
             where cs.tenant_id = c.tenant_id and cs.credential_ref_id = c.credential_ref_id) as "secretCount"
      from connectors c
      join credential_refs cr on cr.tenant_id = c.tenant_id and cr.id = c.credential_ref_id
     where c.tenant_id = 'tenant-dsh-work' and c.id = ${siblingConnectorId}
  `
  assert.deepEqual(siblingEvidence, {
    credentialRefId: credentialId,
    backend: 'dsh-managed',
    secretCount: 0,
  })
  const siblingAfterUpgrade = (await service.getMcpConnectors()).find(item => item.id === siblingConnectorId)
  assert.equal(siblingAfterUpgrade?.credentialRef, 'Bearer Token 需要重新录入')

  discovered = [{ name: 'legacy_read', description: 'Read legacy data.', inputSchema: { type: 'object', properties: {} } }]
  await service.checkMcpConnector({ connectorId, actor: 'U00008' })
  assert.equal(lastInspectedConnection?.headers.Authorization, `Bearer ${replacementToken}`)
})

after(async () => {
  await throwaway?.dispose()
})

test('PF-03 resolves only the Connectors an Agent Version selected and confirms capability changes', async () => {
  const suffix = randomUUID().slice(0, 8)
  const customerGet = { name: 'customer_get', description: 'Read one customer.', inputSchema: { type: 'object', properties: { id: { type: 'string' } } } }
  const customerSearch = { name: 'customer_search', description: 'Search customers.', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } }
  const customerExport = { name: 'customer_export', description: 'Export customers.', inputSchema: { type: 'object', properties: {} } }
  discovered = [customerGet, customerSearch]

  const registered = await service.registerMcpConnector({
    name: 'CRM MCP', endpoint: 'https://mcp.example.test/rpc', authType: 'none',
    scopeDescription: '测试客户主数据', actor: 'U00008',
  })
  const connectorId = registered.id
  const serverName = registered.mcp!.serverName
  assert.equal(registered.protocol, 'mcp')
  assert.equal(registered.status, 'healthy')
  assert.equal(registered.mcp?.approvalStatus, 'approved')
  assert.equal(registered.mcp?.capabilityCount, 2)
  assert.deepEqual(registered.mcp?.pendingCapabilities, [])
  const [schemaEvidence] = await database<{ grantTable: string | null }[]>`
    select to_regclass('public.agent_mcp_grants')::text as "grantTable"
  `
  assert.equal(schemaEvidence?.grantTable, null, 'selection lives on the Agent Version, not in a grant table')

  // 只有显式选择的 Agent Version 才能拿到该连接器。
  const selected = { mode: 'selected' as const, connectorIds: [connectorId] }
  const pins = await service.resolveConnections(selected)
  assert.deepEqual(pins.map(pin => [pin.connector_id, pin.server_name]), [[connectorId, serverName]])
  assert.deepEqual(await service.resolveConnections({ mode: 'none', connectorIds: [] }), [])
  assert.deepEqual(await service.resolveConnections(undefined), [])
  await assert.rejects(service.resolveConnections({ mode: 'all', connectorIds: [] } as never), { status: 422 })
  await service.validateSelection([connectorId])
  await assert.rejects(service.validateSelection([connectorId, 'connector-mcp-missing']), { status: 422 })
  await service.assertPinnedConnections(pins)

  // 新增 Tool 进入待确认：不生效，也不影响已固定的 Attempt。
  discovered = [customerGet, customerSearch, customerExport]
  const added = await service.checkMcpConnector({ connectorId, actor: 'U00008' })
  assert.equal(added.status, 'healthy')
  assert.equal(added.mcp?.approvalStatus, 'changes_pending')
  assert.equal(added.mcp?.capabilityCount, 2)
  assert.deepEqual(added.mcp?.pendingCapabilities.map(item => item.name), ['customer_export'])
  assert.equal(added.mcp?.approvedDigest, registered.mcp?.approvedDigest)
  await service.assertPinnedConnections(pins)

  await assert.rejects(
    service.approveMcpCapabilities({ connectorId, capabilityDigest: registered.mcp!.capabilityDigest!, actor: 'U00008' }),
    { status: 409 },
    'confirmation must target the list the administrator actually saw',
  )
  const approved = await service.approveMcpCapabilities({ connectorId, capabilityDigest: added.mcp!.capabilityDigest!, actor: 'U00008' })
  assert.equal(approved.mcp?.approvalStatus, 'approved')
  assert.equal(approved.mcp?.capabilityCount, 3)
  assert.equal(approved.lastHealthMessage, '已确认 MCP 能力清单，共 3 个 Tool 生效')
  assert.equal(approved.status, added.status, 'confirming the list is not a connectivity check')
  assert.deepEqual(approved.mcp?.pendingCapabilities, [])
  await assert.rejects(service.assertPinnedConnections(pins), /生效能力已变化/,
    'an already prepared Attempt stays pinned to the list it started with')
  const approvedPins = await service.resolveConnections(selected)
  assert.equal(approvedPins[0]?.capability_digest, approved.mcp?.approvedDigest)

  // Schema 变化暂停该 Tool；远端删除的 Tool 立即下线；只改描述自动生效。
  const changedGet = { ...customerGet, inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } } }
  discovered = [changedGet, { ...customerExport, description: 'Export customers as CSV.' }]
  const changed = await service.checkMcpConnector({ connectorId, actor: 'U00008' })
  assert.equal(changed.mcp?.approvalStatus, 'changes_pending')
  assert.deepEqual(changed.mcp?.capabilities.map(item => [item.name, item.description]), [['customer_export', 'Export customers as CSV.']])
  assert.deepEqual(changed.mcp?.pendingCapabilities.map(item => item.name), ['customer_get'])
  inspectionFailure = new Error('MCP 认证失败：Token 已过期')
  const failedCheck = await service.checkMcpConnector({ connectorId, actor: 'U00008' })
  assert.notEqual(failedCheck.status, 'healthy')
  const approvedWhileFailing = await service.approveMcpCapabilities({ connectorId, capabilityDigest: changed.mcp!.capabilityDigest!, actor: 'U00008' })
  assert.equal(approvedWhileFailing.status, failedCheck.status)
  assert.equal(approvedWhileFailing.lastHealthMessage, failedCheck.lastHealthMessage, 'confirming the list must not hide why the Connector is failing')
  inspectionFailure = undefined
  const reapproved = await service.checkMcpConnector({ connectorId, actor: 'U00008' })
  assert.equal(reapproved.status, 'healthy')
  assert.deepEqual(reapproved.mcp?.capabilities.map(item => item.name), ['customer_export', 'customer_get'])

  const disabled = await service.setMcpConnectorStatus({ connectorId, status: 'disabled', actor: 'U00008' })
  assert.equal(disabled.status, 'disabled')
  const checkedWhileDisabled = await service.checkMcpConnector({ connectorId, actor: 'U00008' })
  assert.equal(checkedWhileDisabled.status, 'disabled', 'discovery must not undo an explicit administrative disable')
  await assert.rejects(service.resolveConnections(selected), /已选 MCP Connector 不可用/,
    'selected must fail closed when its Connector is disabled')
  const inspectionsBeforeEnable = inspectionCount
  assert.equal((await service.setMcpConnectorStatus({ connectorId, status: 'enabled', actor: 'U00008' })).status, 'healthy')
  assert.equal(inspectionCount, inspectionsBeforeEnable + 1, '启用必须先通过 DSH 探测，不能用旧发现结果直接写 healthy')
  const finalPins = await service.resolveConnections(selected)
  assert.equal(finalPins.length, 1)

  const runId = `run-mcp-${suffix}`
  const taskId = `task-mcp-${suffix}`
  const attemptId = `attempt-mcp-${suffix}`
  await database`
    insert into tasks (id, tenant_id, requested_by, source_type, correlation_key, budget_scope_task_id, status)
    values (${taskId}, 'tenant-dsh-work', 'U00008', 'api', ${`mcp-audit-${suffix}`}, ${taskId}, 'running')
  `
  await database`
    insert into runs (id, tenant_id, session_id, task_id, requested_by, idempotency_key, status)
    values (${runId}, 'tenant-dsh-work', null, ${taskId}, 'U00008', ${`mcp-audit-${suffix}`}, 'running')
  `
  await database`
    insert into run_attempts (
      id, tenant_id, run_id, attempt_no, runtime_id, manifest, manifest_sha256,
      model_route_snapshot, status
    ) values (
      ${attemptId}, 'tenant-dsh-work', ${runId}, 1, 'runtime-local-01', '{}'::jsonb,
      ${'a'.repeat(64)}, '{}'::jsonb, 'running'
    )
  `
  const manifest = {
    run_id: runId,
    attempt_id: attemptId,
    agent_version_id: 'agent-version-dsh-work-assistant-1',
    user_context: { user_id: 'U00008', tenant_id: 'tenant-dsh-work', role_ids: ['role-platform-admin'] },
    mcp_connections: finalPins,
  } as unknown as RuntimeManifest
  const [runtimeConnection] = await service.resolveRuntimeConnections(manifest)
  assert.deepEqual(runtimeConnection?.capabilities?.map(item => item.name), ['customer_export', 'customer_get'])
  await service.recordMcpInvocation(manifest, {
    serverName, callId: 'call-1', capabilityName: 'customer_get', parameterDigest: 'b'.repeat(64), result: 'success',
  })
  const audits = await database<{ connectorId: string; capabilityName: string; result: string }[]>`
    select connector_id as "connectorId", capability_name as "capabilityName", result
      from mcp_invocation_audits
     where tenant_id = 'tenant-dsh-work' and attempt_id = ${attemptId}
  `
  assert.deepEqual([...audits], [{ connectorId, capabilityName: 'customer_get', result: 'success' }])
  await service.finalizeMcpInvocationAudit({ run_id: runId, attempt_id: attemptId } as RuntimeManifest)
  const [auditState] = await database<{ finalized: boolean }[]>`
    select mcp_audit_finalized_at is not null as finalized from run_attempts
     where tenant_id = 'tenant-dsh-work' and id = ${attemptId}
  `
  assert.equal(auditState?.finalized, true)
  await service.recordMcpInvocation(manifest, {
    serverName, callId: 'call-unknown', capabilityName: 'customer_get', parameterDigest: 'c'.repeat(64), result: 'unknown',
  })
  const [unknownAudit] = await database<{ id: string }[]>`
    select id from mcp_invocation_audits where tenant_id = 'tenant-dsh-work' and call_id = 'call-unknown'
  `
  const conversations = new PostgresConversationRepository(database)
  const pendingUnknown = () => conversations.hasUnresolvedExternalEffects(runId, attemptId)
  assert.equal(await pendingUnknown(), true)
  await assert.rejects(service.resolveMcpInvocationAudit({ auditId: unknownAudit!.id, result: 'failed', note: '  ', actor: 'U00008' }), { status: 422 })
  await assert.rejects(service.resolveMcpInvocationAudit({ auditId: 'mcp-audit-missing', result: 'failed', note: '已核对', actor: 'U00008' }), { status: 404 })
  const pendingPage = await service.listMcpInvocationReconciliation({ status: 'pending', connectorId })
  assert.equal(pendingPage.items.some(item => item.id === unknownAudit!.id), true)
  assert.equal(pendingPage.items.every(item => item.result === 'unknown' && item.resolvedResult === null), true, 'only unresolved unknown calls are pending')
  assert.equal(pendingPage.items[0]?.connectorDeleted, false)
  assert.ok(pendingPage.items[0]?.connectorName)
  await assert.rejects(service.listMcpInvocationReconciliation({ status: 'bogus' as 'pending' }), { status: 422 })
  await service.resolveMcpInvocationAudit({ auditId: unknownAudit!.id, result: 'success', note: '外部系统已有回执', actor: 'U00008' })
  assert.equal(await pendingUnknown(), true, 'a write confirmed as applied must not be retried')
  await database`update mcp_invocation_audits set resolved_result = 'failed' where id = ${unknownAudit!.id}`
  assert.equal(await pendingUnknown(), false, 'a write confirmed as not applied may be retried')
  await database`update mcp_invocation_audits set resolved_result = 'success' where id = ${unknownAudit!.id}`
  const resolvedPage = await service.listMcpInvocationReconciliation({ status: 'resolved', connectorId })
  const resolvedItem = resolvedPage.items.find(item => item.id === unknownAudit!.id)
  assert.equal(resolvedItem?.result, 'unknown')
  assert.equal(resolvedItem?.resolvedResult, 'success')
  assert.ok(resolvedItem?.resolvedByName)
  assert.equal(resolvedPage.connectors.find(item => item.id === connectorId)?.resolvedCount, 1)
  await assert.rejects(service.resolveMcpInvocationAudit({ auditId: unknownAudit!.id, result: 'failed', note: '再次登记', actor: 'U00008' }), { status: 409 })
  const resolvedAudit = (await service.listMcpInvocationAudits(connectorId)).find(item => item.id === unknownAudit!.id)
  assert.equal(resolvedAudit?.result, 'unknown', 'the original audit fact is preserved')
  assert.equal(resolvedAudit?.resolvedResult, 'success')
  assert.equal(resolvedAudit?.resolutionNote, '外部系统已有回执')
  const projectedAudits = (await service.listMcpInvocationAudits(connectorId)).filter(item => item.id !== unknownAudit!.id)
  assert.equal(projectedAudits[0]?.attemptId, attemptId)
  assert.equal(projectedAudits[0]?.parameterDigest, 'b'.repeat(64))

  await service.setMcpConnectorStatus({ connectorId, status: 'disabled', actor: 'U00008' })
  await assert.rejects(service.assertPinnedConnections(finalPins), /已停用、删除或生效能力已变化/)

  const deletion = await service.deleteMcpConnector({ connectorId, actor: 'U00008' })
  assert.equal(deletion.credentialDestroyed, false)
  assert.equal((await service.getMcpConnectors()).some(connector => connector.id === connectorId), false)
  await assert.rejects(service.resolveConnections(selected), /已选 MCP Connector 不可用/)
  await assert.rejects(service.validateSelection([connectorId]), { status: 422 })
  const retainedAudits = await service.listMcpInvocationAudits(connectorId)
  assert.equal(retainedAudits[0]?.attemptId, attemptId, 'deletion must retain invocation evidence')
  const afterDeletion = await service.listMcpInvocationReconciliation({ status: 'resolved', connectorId })
  assert.equal(afterDeletion.items[0]?.connectorDeleted, true, 'reconciliation stays reachable after connector deletion')
})

test('PF-03 deletion removes the Connector from Agent selections and destroys an exclusive encrypted credential', async () => {
  const suffix = randomUUID().slice(0, 8)
  discovered = [{
    name: 'deletion_read', description: 'Read deletion fixture.',
    inputSchema: { type: 'object', properties: {} },
  }]
  const registered = await service.registerMcpConnector({
    name: `待删除 MCP ${suffix}`,
    endpoint: 'https://delete-mcp.example.test/rpc',
    authType: 'bearer',
    bearerToken: `delete-token-${suffix}`,
    scopeDescription: '删除治理测试',
    actor: 'U00008',
  })
  const connectorId = registered.id
  const selected = { mode: 'selected' as const, connectorIds: [connectorId] }
  assert.equal((await service.resolveConnections(selected)).length, 1)
  const [before] = await database<{ credentialRefId: string }[]>`
    select credential_ref_id as "credentialRefId" from connectors
     where tenant_id = 'tenant-dsh-work' and id = ${connectorId}
  `
  assert.ok(before?.credentialRefId)

  const result = await service.deleteMcpConnector({ connectorId, actor: 'U00008' })
  assert.deepEqual(result, { connectorId, credentialDestroyed: true })
  const [evidence] = await database<{
    status: string; deletedAt: Date | null; deletedBy: string | null; credentialRefId: string | null;
    profileCount: number; healthCount: number;
    credentialRefCount: number; secretCount: number
  }[]>`
    select c.status, c.deleted_at as "deletedAt", c.deleted_by as "deletedBy",
           c.credential_ref_id as "credentialRefId",
           (select count(*)::int from mcp_connector_profiles p
             where p.tenant_id = c.tenant_id and p.connector_id = c.id) as "profileCount",
           (select count(*)::int from connector_health_checks h
             where h.tenant_id = c.tenant_id and h.connector_id = c.id) as "healthCount",
           (select count(*)::int from credential_refs cr
             where cr.tenant_id = c.tenant_id and cr.id = ${before!.credentialRefId}) as "credentialRefCount",
           (select count(*)::int from credential_secrets cs
             where cs.tenant_id = c.tenant_id and cs.credential_ref_id = ${before!.credentialRefId}) as "secretCount"
      from connectors c
     where c.tenant_id = 'tenant-dsh-work' and c.id = ${connectorId}
  `
  assert.equal(evidence?.status, 'disabled')
  assert.ok(evidence?.deletedAt)
  assert.equal(evidence?.deletedBy, 'U00008')
  assert.equal(evidence?.credentialRefId, null)
  assert.equal(evidence?.profileCount, 1)
  assert.ok((evidence?.healthCount ?? 0) >= 1)
  assert.equal(evidence?.credentialRefCount, 0)
  assert.equal(evidence?.secretCount, 0)
  await assert.rejects(service.resolveConnections(selected), /已选 MCP Connector 不可用/)
  await assert.rejects(service.deleteMcpConnector({ connectorId, actor: 'U00008' }), /不存在/)
})

test('PF-03 has no tenant-wide Connector cap; the per-Attempt limit applies to each Agent selection', async () => {
  const suffix = randomUUID().slice(0, 8)
  discovered = [{ name: 'capacity_read', description: 'Read capacity test data.', inputSchema: { type: 'object', properties: {} } }]
  const ids: string[] = []
  for (let index = 0; index <= MAX_MCP_CONNECTIONS_PER_ATTEMPT; index += 1) {
    ids.push((await service.registerMcpConnector({
      name: `容量 MCP ${index} ${suffix}`,
      endpoint: `https://capacity-${index}-${suffix}.example.test/rpc`,
      authType: 'none',
      scopeDescription: '租户不再限制连接器总数',
      actor: 'U00008',
    })).id)
  }
  const [final] = await database<{ connectorCount: number }[]>`
    select count(*)::int as "connectorCount" from connectors
     where tenant_id = 'tenant-dsh-work' and protocol = 'mcp' and status = 'healthy' and deleted_at is null
  `
  assert.ok(final!.connectorCount > MAX_MCP_CONNECTIONS_PER_ATTEMPT)
  await assert.rejects(service.resolveConnections({ mode: 'selected', connectorIds: ids }), { status: 422 })
  assert.equal((await service.resolveConnections({ mode: 'selected', connectorIds: ids.slice(0, MAX_MCP_CONNECTIONS_PER_ATTEMPT) })).length, MAX_MCP_CONNECTIONS_PER_ATTEMPT)
})

test('PF-03 enable probes before writing healthy and a failed probe keeps the Connector disabled with an offline record', async () => {
  const suffix = randomUUID().slice(0, 8)
  const audits: Array<{ action: string; result: string; detail: string }> = []
  const audited = new PostgresMcpConnectorService(database, runtime, {
    async appendAudit(_actor, action, _objectId, result, _trace, detail) {
      audits.push({ action, result, detail })
    },
  }, credentialSecrets)
  discovered = [{ name: 'enable_probe_read', description: 'Read.', inputSchema: { type: 'object', properties: {} } }]
  const connector = await audited.registerMcpConnector({
    name: `启用探测 MCP ${suffix}`, endpoint: `https://enable-probe-${suffix}.example.test/mcp`,
    authType: 'none', scopeDescription: '启用即探测', actor: 'U00008',
  })
  await audited.setMcpConnectorStatus({ connectorId: connector.id, status: 'disabled', actor: 'U00008' })
  audits.length = 0

  const inspectionsBefore = inspectionCount
  inspectionFailure = new Error('MCP 发现超时：https://secret.example.test/rpc?token=top-secret Bearer abc')
  try {
    await assert.rejects(
      audited.setMcpConnectorStatus({ connectorId: connector.id, status: 'enabled', actor: 'U00008' }),
      (error: Error & { status?: number; code?: string }) => {
        assert.equal(error.status, 503)
        assert.equal(error.code, 'MCP_CONNECTOR_ENABLE_PROBE_FAILED')
        assert.match(error.message, new RegExp(connector.name))
        assert.match(error.message, /timeout/)
        assert.doesNotMatch(error.message, /secret\.example\.test|top-secret|\?token|Bearer abc/)
        return true
      },
    )
  } finally {
    inspectionFailure = undefined
  }
  assert.equal(inspectionCount, inspectionsBefore + 1, '启用失败也必须真实探测一次，不能沿用旧发现结果')
  assert.equal((await connectorStatus(connector.id))?.status, 'disabled')
  const failedHealth = await latestHealth(connector.id)
  assert.equal(failedHealth?.status, 'offline')
  assert.match(failedHealth?.message ?? '', /启用探测失败（timeout）/)
  assert.doesNotMatch(failedHealth?.message ?? '', /secret\.example\.test|top-secret|\?token/)
  assert.ok(audits.some(item => item.action === 'connector.mcp.enable' && item.result === 'failed' && /timeout/.test(item.detail)))

  // Runtime 未接入探测能力时同样 503 且保持停用。
  const withoutRuntime = new PostgresMcpConnectorService(database, undefined, undefined, credentialSecrets)
  await assert.rejects(
    withoutRuntime.setMcpConnectorStatus({ connectorId: connector.id, status: 'enabled', actor: 'U00008' }),
    (error: Error & { status?: number }) => {
      assert.equal(error.status, 503)
      assert.match(error.message, /discovery_unavailable/)
      return true
    },
  )
  assert.equal((await connectorStatus(connector.id))?.status, 'disabled')
})

test('PF-03 enable rejects config/status changes committed during the probe with 409', async () => {
  const cases: Array<{
    label: string
    authType: 'none' | 'bearer'
    mutate: (connector: ConnectorDefinition) => Promise<void>
  }> = [
    {
      label: 'disable', authType: 'none',
      mutate: async connector => { await service.setMcpConnectorStatus({ connectorId: connector.id, status: 'disabled', actor: 'U00008' }) },
    },
    {
      label: 'delete', authType: 'none',
      mutate: async connector => { await service.deleteMcpConnector({ connectorId: connector.id, actor: 'U00008' }) },
    },
    {
      label: 'endpoint', authType: 'none',
      mutate: async connector => {
        await database`update connectors set endpoint = ${`https://moved-${connector.id}.example.test/mcp`} where tenant_id = 'tenant-dsh-work' and id = ${connector.id}`
      },
    },
    {
      label: 'auth_type', authType: 'none',
      mutate: async connector => {
        await database`update connectors set auth_type = 'bearer' where tenant_id = 'tenant-dsh-work' and id = ${connector.id}`
      },
    },
    {
      label: 'credential', authType: 'bearer',
      mutate: async connector => {
        await service.rotateMcpCredential({ connectorId: connector.id, bearerToken: `rotated-${randomUUID()}`, actor: 'U00008' })
      },
    },
    {
      label: 'recheck', authType: 'none',
      mutate: async connector => { await service.checkMcpConnector({ connectorId: connector.id, actor: 'U00008' }) },
    },
    {
      label: 'approval', authType: 'none',
      mutate: async connector => {
        const listed = (await service.getMcpConnectors()).find(item => item.id === connector.id)
        await service.approveMcpCapabilities({
          connectorId: connector.id, capabilityDigest: listed!.mcp!.capabilityDigest!, actor: 'U00008',
        })
      },
    },
  ]

  for (const scenario of cases) {
    const suffix = randomUUID().slice(0, 8)
    discovered = [{
      name: `concurrent_${scenario.label}_read`, description: 'Read.',
      inputSchema: { type: 'object', properties: {} },
    }]
    const connector = await service.registerMcpConnector({
      name: `并发 ${scenario.label} MCP ${suffix}`, endpoint: `https://concurrent-${scenario.label}-${suffix}.example.test/mcp`,
      authType: scenario.authType,
      ...(scenario.authType === 'bearer' ? { bearerToken: `concurrent-token-${suffix}` } : {}),
      scopeDescription: '启用探测并发冲突', actor: 'U00008',
    })
    const obstruction = blockNextInspection()
    const enabling = service.setMcpConnectorStatus({ connectorId: connector.id, status: 'enabled', actor: 'U00008' })
    await obstruction.started
    try {
      await scenario.mutate(connector)
    } finally {
      obstruction.release()
    }
    await assert.rejects(
      enabling,
      { status: 409, message: '连接器配置或状态已变化，请重新检查' },
      `探测期间 ${scenario.label} 变化必须返回 409`,
    )
    const state = await connectorStatus(connector.id)
    if (scenario.label === 'disable') {
      assert.equal(state?.status, 'disabled', '已提交的停用不能被迟到的启用覆盖')
    }
    const [enableHealth] = await database<{ count: number }[]>`
      select count(*)::int as count from connector_health_checks
       where tenant_id = 'tenant-dsh-work' and connector_id = ${connector.id}
         and message like '启用探测通过%'
    `
    assert.equal(enableHealth?.count, 0, `${scenario.label} 冲突后不得写 healthy 健康记录`)
  }
})

test('PF-03 enable rejects discovered capability drift with 409 until rechecked and approved', async () => {
  const suffix = randomUUID().slice(0, 8)
  const read = { name: 'drift_read', description: 'Read.', inputSchema: { type: 'object', properties: {} } }
  const write = { name: 'drift_write', description: 'Write.', inputSchema: { type: 'object', properties: {} } }
  discovered = [read]
  const connector = await service.registerMcpConnector({
    name: `能力漂移 MCP ${suffix}`, endpoint: `https://capability-drift-${suffix}.example.test/mcp`,
    authType: 'none', scopeDescription: '能力清单漂移', actor: 'U00008',
  })
  await service.setMcpConnectorStatus({ connectorId: connector.id, status: 'disabled', actor: 'U00008' })
  discovered = [read, write]
  await assert.rejects(
    service.setMcpConnectorStatus({ connectorId: connector.id, status: 'enabled', actor: 'U00008' }),
    { status: 409, message: '能力清单已变化，请先重新检查并确认' },
  )
  assert.equal((await connectorStatus(connector.id))?.status, 'disabled', '能力清单不一致时不得启用')

  const checked = await service.checkMcpConnector({ connectorId: connector.id, actor: 'U00008' })
  assert.equal(checked.mcp?.approvalStatus, 'changes_pending')
  await service.approveMcpCapabilities({
    connectorId: connector.id, capabilityDigest: checked.mcp!.capabilityDigest!, actor: 'U00008',
  })
  assert.equal((await service.setMcpConnectorStatus({ connectorId: connector.id, status: 'enabled', actor: 'U00008' })).status, 'healthy')
})

test('PF-03 enable validates auth type, status and credential refs without writing healthy', async () => {
  const suffix = randomUUID().slice(0, 8)
  discovered = [{ name: 'validate_read', description: 'Read.', inputSchema: { type: 'object', properties: {} } }]
  const connector = await service.registerMcpConnector({
    name: `校验 MCP ${suffix}`, endpoint: `https://validate-${suffix}.example.test/mcp`, authType: 'bearer',
    bearerToken: `validate-token-${suffix}`, scopeDescription: '启用前校验', actor: 'U00008',
  })
  await service.setMcpConnectorStatus({ connectorId: connector.id, status: 'disabled', actor: 'U00008' })

  // 非法 status 返回 422，不能静默停用。
  await assert.rejects(
    service.setMcpConnectorStatus({ connectorId: connector.id, status: 'bogus' as never, actor: 'U00008' }),
    { status: 422 },
  )
  assert.equal((await connectorStatus(connector.id))?.status, 'disabled')

  const [credential] = await database<{ id: string }[]>`
    select credential_ref_id as id from connectors where tenant_id = 'tenant-dsh-work' and id = ${connector.id}
  `
  const beforeProbe = inspectionCount
  await database`update credential_refs set status = 'revoked' where tenant_id = 'tenant-dsh-work' and id = ${credential!.id}`
  try {
    await assert.rejects(
      service.setMcpConnectorStatus({ connectorId: connector.id, status: 'enabled', actor: 'U00008' }),
      { status: 409 },
    )
    assert.equal(inspectionCount, beforeProbe, '凭据不可用时不应先花预算探测')

    await database`update credential_refs set status = 'missing' where tenant_id = 'tenant-dsh-work' and id = ${credential!.id}`
    await assert.rejects(
      service.setMcpConnectorStatus({ connectorId: connector.id, status: 'enabled', actor: 'U00008' }),
      { status: 409 },
    )
    assert.equal((await connectorStatus(connector.id))?.status, 'disabled', '凭据 refs 为 missing/revoked 时不得写 healthy')
  } finally {
    await database`update credential_refs set status = 'configured' where tenant_id = 'tenant-dsh-work' and id = ${credential!.id}`
  }

  // 历史 user_oauth 认证方式：启用返回 422 且消息含连接器名；停用仍立即生效（便于运营清理）。
  const legacyId = `connector-mcp-oauth-${suffix}`
  const legacyName = `历史 OAuth MCP ${suffix}`
  await insertLegacyConnector({ id: legacyId, name: legacyName, authType: 'user_oauth', serverName: `legacy_oauth_${suffix}`, status: 'disabled' })
  await assert.rejects(
    service.setMcpConnectorStatus({ connectorId: legacyId, status: 'enabled', actor: 'U00008' }),
    (error: Error & { status?: number }) => {
      assert.equal(error.status, 422)
      assert.match(error.message, new RegExp(legacyName))
      assert.match(error.message, /user_oauth/)
      assert.match(error.message, /已不受支持/)
      return true
    },
  )
  assert.equal((await connectorStatus(legacyId))?.status, 'disabled')
  assert.equal((await service.setMcpConnectorStatus({ connectorId: legacyId, status: 'disabled', actor: 'U00008' })).status, 'disabled')
})

test('PF-03 rejects historical user_oauth connectors at runtime with 422 before the generic unusable 403', async () => {
  const suffix = randomUUID().slice(0, 8)
  const id = `connector-mcp-oauth-runtime-${suffix}`
  const serverName = `oauth_runtime_${suffix}`
  const { digest } = await insertLegacyConnector({
    id, name: `历史 OAuth 运行 MCP ${suffix}`, authType: 'user_oauth', serverName,
  })
  await assert.rejects(
    service.resolveConnections({ mode: 'selected', connectorIds: [id] }),
    (error: Error & { status?: number }) => {
      assert.equal(error.status, 422)
      assert.match(error.message, /历史 OAuth 运行 MCP/)
      assert.match(error.message, /user_oauth/)
      assert.match(error.message, /已不受支持/)
      return true
    },
  )
  // isUsable 的认证方式守卫是纵深防御：固定清单路径按既有的通用不可用 403 收口。
  await assert.rejects(
    service.assertPinnedConnections([{
      connector_id: id,
      server_name: serverName,
      transport: 'streamable-http',
      endpoint: `https://${serverName}.example.test/mcp`,
      auth_type: 'user_oauth' as never,
      capability_digest: digest,
    }]),
    { status: 403 },
  )
})

test('EA-S1 sends employee identity only to enabled, Bearer, exclusive Connectors and audits the call context', async () => {
  const suffix = randomUUID().slice(0, 8)
  discovered = [{ name: 'receivables_list', description: 'List my receivables.', inputSchema: { type: 'object', properties: {} } }]
  const bearer = await service.registerMcpConnector({
    name: `应收 MCP ${suffix}`, endpoint: `https://ar-${suffix}.example.test/mcp`, authType: 'bearer',
    bearerToken: `ar-token-${suffix}`, scopeDescription: '按员工权限返回应收', actor: 'U00008',
  })
  const open = await service.registerMcpConnector({
    name: `公开 MCP ${suffix}`, endpoint: `https://open-${suffix}.example.test/mcp`, authType: 'none',
    scopeDescription: '公开查询', actor: 'U00008',
  })
  assert.deepEqual(bearer.mcp?.employeeIdentity, { enabled: false, available: true })
  assert.equal(open.mcp?.employeeIdentity.available, false)
  await assert.rejects(service.setMcpEmployeeIdentity({ connectorId: open.id, enabled: true, actor: 'U00008' }), { status: 409 },
    'a Connector without credentials could be impersonated by anyone')
  const enabled = await service.setMcpEmployeeIdentity({ connectorId: bearer.id, enabled: true, actor: 'U00008' })
  assert.deepEqual(enabled.mcp?.employeeIdentity, { enabled: true, available: true })

  // 员工：手机号登录（带 +86 保存）并已绑定钉钉。
  await database`
    insert into local_user_credentials (tenant_id, user_id, username, password_hash, must_change_password)
    values ('tenant-dsh-work', 'U00008', '+8613800138008', 'test-hash', false)
    on conflict (tenant_id, user_id) do update set username = excluded.username
  `
  await database`
    insert into external_account_bindings (id, tenant_id, channel, user_id, external_user_id, bound_by, status)
    values (${`binding-${suffix}`}, 'tenant-dsh-work', 'dingtalk', 'U00008', ${`ding-${suffix}`}, 'self', 'valid')
    on conflict do nothing
  `
  const [personal] = await database<{ id: string }[]>`
    select id from workspaces where tenant_id = 'tenant-dsh-work' and workspace_type = 'personal' and created_by = 'U00008' limit 1
  `
  const [team] = await database<{ id: string }[]>`
    select id from workspaces where tenant_id = 'tenant-dsh-work' and workspace_type = 'team' limit 1
  `
  assert.ok(personal && team, 'seed data has a personal and a team workspace')
  const pins = await service.resolveConnections({ mode: 'selected', connectorIds: [bearer.id, open.id] })
  const [agentVersion] = await database<{ id: string; agentId: string }[]>`
    select id, agent_id as "agentId" from agent_versions where tenant_id = 'tenant-dsh-work' limit 1
  `

  let sequence = 0
  async function attempt(input: { workspaceId: string; purpose?: string; disclosureUserId?: string; pins?: typeof pins }) {
    sequence += 1
    const runId = `run-ea-${suffix}-${sequence}`
    const taskId = `task-ea-${suffix}-${sequence}`
    const attemptId = `attempt-ea-${suffix}-${sequence}`
    await database`
      insert into tasks (id, tenant_id, requested_by, source_type, correlation_key, budget_scope_task_id, status)
      values (${taskId}, 'tenant-dsh-work', 'U00008', 'api', ${`ea-${suffix}-${sequence}`}, ${taskId}, 'running')
    `
    await database`
      insert into runs (id, tenant_id, session_id, task_id, requested_by, idempotency_key, status)
      values (${runId}, 'tenant-dsh-work', null, ${taskId}, 'U00008', ${`ea-${suffix}-${sequence}`}, 'running')
    `
    await database`
      insert into run_attempts (id, tenant_id, run_id, attempt_no, runtime_id, manifest, manifest_sha256, model_route_snapshot, status)
      values (${attemptId}, 'tenant-dsh-work', ${runId}, 1, 'runtime-local-01', '{}'::jsonb, ${'a'.repeat(64)}, '{}'::jsonb, 'running')
    `
    const manifest = {
      run_id: runId, attempt_id: attemptId, workspace_id: input.workspaceId,
      agent_version_id: agentVersion?.id ?? null,
      ...(input.purpose ? { purpose: input.purpose } : {}),
      user_context: { user_id: 'U00008', tenant_id: 'tenant-dsh-work', role_ids: ['role-platform-admin'] },
      principal_context: { initiated_by: 'U00008', executed_as: 'principal-x', disclosure_user_id: input.disclosureUserId ?? 'U00008', executor_authorization_version: 1 },
      mcp_connections: input.pins ?? pins,
    } as unknown as RuntimeManifest
    const connections = await service.resolveRuntimeConnections(manifest)
    const byConnector = (id: string) => connections.find(item => item.snapshot.connector_id === id)?.headers ?? {}
    return { manifest, bearerHeaders: byConnector(bearer.id), openHeaders: byConnector(open.id), attemptId }
  }

  // 个人空间：personal，带员工标识；未开启的连接器什么都不带。
  const own = await attempt({ workspaceId: personal!.id })
  assert.match(own.bearerHeaders['Authorization'] ?? '', /^Bearer /)
  assert.equal(own.bearerHeaders['X-DSH-Work-Visibility'], 'personal')
  assert.equal(own.bearerHeaders['X-DSH-Work-Viewer-User-Id'], 'U00008')
  assert.equal(own.bearerHeaders['X-DSH-Work-Viewer-Mobile'], '13800138008')
  assert.equal(own.bearerHeaders['X-DSH-Work-Viewer-Dingtalk-Userid'], `ding-${suffix}`)
  assert.equal(own.bearerHeaders['X-DSH-Work-Attempt-Id'], own.attemptId)
  if (agentVersion) assert.equal(own.bearerHeaders['X-DSH-Work-Agent-Id'], agentVersion.agentId)
  assert.deepEqual(Object.keys(own.openHeaders).filter(name => name.startsWith('X-DSH-Work-')), [])
  await service.recordMcpInvocation(own.manifest, {
    serverName: bearer.mcp!.serverName, callId: 'call-ea-1', capabilityName: 'receivables_list', parameterDigest: 'd'.repeat(64), result: 'success',
  })
  await service.recordMcpInvocation(own.manifest, {
    serverName: open.mcp!.serverName, callId: 'call-ea-2', capabilityName: 'receivables_list', parameterDigest: 'e'.repeat(64), result: 'success',
  })
  const audits = await service.listMcpInvocationAudits(bearer.id)
  assert.equal(audits.find(item => item.attemptId === own.attemptId)?.callContext, 'personal')
  assert.equal((await service.listMcpInvocationAudits(open.id)).find(item => item.attemptId === own.attemptId)?.callContext, null)

  // 项目空间：shared，不带任何员工标识。
  const shared = await attempt({ workspaceId: team!.id })
  assert.equal(shared.bearerHeaders['X-DSH-Work-Visibility'], 'shared')
  assert.deepEqual(Object.keys(shared.bearerHeaders).filter(name => name.startsWith('X-DSH-Work-Viewer-')), [])

  // 放在项目空间的主动任务只给接收人：personal，员工标识为接收人。
  const routine = await attempt({ workspaceId: team!.id, purpose: 'agent-routine', disclosureUserId: 'U00008' })
  assert.equal(routine.bearerHeaders['X-DSH-Work-Visibility'], 'personal')
  assert.equal(routine.bearerHeaders['X-DSH-Work-Viewer-User-Id'], 'U00008')

  // 发布验证不发送，以免把发起验证的管理员标识发给外部应用。
  const trial = await attempt({ workspaceId: personal!.id, purpose: 'agent-release-trial' })
  assert.deepEqual(Object.keys(trial.bearerHeaders).filter(name => name.startsWith('X-DSH-Work-')), [])

  // 凭据与其他连接器共用：不能开启，已开启的本次运行不发送员工身份。
  const [credential] = await database<{ id: string }[]>`select credential_ref_id as id from connectors where tenant_id = 'tenant-dsh-work' and id = ${bearer.id}`
  await database`update connectors set credential_ref_id = ${credential!.id}, auth_type = 'bearer' where tenant_id = 'tenant-dsh-work' and id = ${open.id}`
  const [listed] = (await service.getMcpConnectors()).filter(item => item.id === bearer.id)
  assert.deepEqual(listed?.mcp?.employeeIdentity.enabled, true)
  assert.equal(listed?.mcp?.employeeIdentity.available, false)
  // 改动后的连接器快照变了，本次只固定应收连接器。
  const afterSharing = await attempt({ workspaceId: personal!.id, pins: await service.resolveConnections({ mode: 'selected', connectorIds: [bearer.id] }) })
  assert.deepEqual(Object.keys(afterSharing.bearerHeaders).filter(name => name.startsWith('X-DSH-Work-')), [])
  // 已开启时重复开启不做任何事；关闭后在凭据共用时不能再开启。
  assert.equal((await service.setMcpEmployeeIdentity({ connectorId: bearer.id, enabled: false, actor: 'U00008' })).mcp?.employeeIdentity.enabled, false)
  await assert.rejects(service.setMcpEmployeeIdentity({ connectorId: bearer.id, enabled: true, actor: 'U00008' }), { status: 409 })
})

test('EA-S1 switch changes are audited once, and read-only connector administrators cannot change them', async () => {
  const suffix = randomUUID().slice(0, 8)
  const audits: Array<{ actor: string; action: string; objectId: string }> = []
  const audited = new PostgresMcpConnectorService(database, runtime, {
    async appendAudit(actor, action, objectId) { audits.push({ actor, action, objectId }) },
  } as ConstructorParameters<typeof PostgresMcpConnectorService>[2], credentialSecrets)
  discovered = [{ name: 'orders_list', description: 'List orders.', inputSchema: { type: 'object', properties: {} } }]
  const connector = await audited.registerMcpConnector({
    name: `订单 MCP ${suffix}`, endpoint: `https://orders-${suffix}.example.test/mcp`, authType: 'bearer',
    bearerToken: `orders-token-${suffix}`, scopeDescription: '订单', actor: 'U00008',
  })
  audits.length = 0

  await audited.setMcpEmployeeIdentity({ connectorId: connector.id, enabled: true, actor: 'U00008' })
  await audited.setMcpEmployeeIdentity({ connectorId: connector.id, enabled: true, actor: 'U00008' })
  await audited.setMcpEmployeeIdentity({ connectorId: connector.id, enabled: false, actor: 'U00008' })
  assert.deepEqual(audits.map(item => [item.actor, item.action, item.objectId]), [
    ['U00008', 'connector.mcp.employee_identity.enable', connector.id],
    ['U00008', 'connector.mcp.employee_identity.disable', connector.id],
  ], 'repeating the current value changes nothing and is not audited')

  // 只读的连接器管理员只能查看。
  const roleId = `role-connector-reader-${suffix}`
  const readerId = `user-connector-reader-${suffix}`
  await database`
    insert into roles (id, tenant_id, code, name, permissions)
    values (${roleId}, 'tenant-dsh-work', ${roleId.replaceAll('-', '_')}, ${roleId}, ${database.json([adminModulePermission('connector', 'read')])})
  `
  await database`
    insert into users (id, tenant_id, external_subject, display_name, status, identity_provider, business_user)
    values (${readerId}, 'tenant-dsh-work', ${`directory:${readerId}`}, '只读管理员', 'active', 'local', true)
  `
  await database`insert into user_roles (tenant_id, user_id, role_id, source_key) values ('tenant-dsh-work', ${readerId}, ${roleId}, 'local')`
  await assert.rejects(audited.setMcpEmployeeIdentity({ connectorId: connector.id, enabled: true, actor: readerId }), { status: 403 })
  const [state] = await database<{ enabled: boolean }[]>`
    select employee_identity_enabled as enabled from mcp_connector_profiles where tenant_id = 'tenant-dsh-work' and connector_id = ${connector.id}
  `
  assert.equal(state?.enabled, false)
  assert.equal(audits.length, 2)
})
