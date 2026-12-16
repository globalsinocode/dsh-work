/**
 * MCP 员工个人授权方案 UA-S1（S1a 数据与运行时）：员工个人 Token 的 Connector 在哪些运行中固定、
 * Worker 启动时按员工解析与认证判定、跳过记录，以及删除 Connector 与员工停用时作废凭据。
 * 运行时用例直接写表构造 Connector 与员工授权；管理端登记、检查拒绝与获取方法见 S1b 用例；
 * 员工查看、保存、更换与断开授权，以及回答下方与发布验证结果中的跳过列表见 S1c 用例。
 * 真实 DSH 下的加载与工具放行见 `mcp-user-authorization-dsh.e2e.integration.test.ts`。
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { after, before, test } from 'node:test'

import { listAgentMcpUsage } from '../../modules/agent/agent-workbench-directory.ts'
import { PostgresAgentService } from '../../modules/agent/postgres-agent-service.ts'
import { PostgresAgentValidationService } from '../../modules/agent/agent-validation-service.ts'
import { loadsPersonalMcp } from '../../modules/agent/agent-runtime-snapshot.ts'
import { loadIdentityConfiguration } from '../../modules/identity/config.ts'
import { LocalAuthService } from '../../modules/identity/local-auth-service.ts'
import type { McpConnectionSnapshot, RuntimeManifest } from '../../modules/runtime/runtime-types.ts'
import { PostgresEncryptedCredentialStore } from '../../modules/tool/postgres-encrypted-credential-store.ts'
import { PostgresMcpConnectorService } from '../../modules/tool/postgres-mcp-connector-service.ts'
import { PostgresMcpUserConnectionService } from '../../modules/tool/mcp-user-connection-service.ts'
import { PostgresConversationRepository } from '../../modules/workbench/application/postgres-conversation-repository.ts'
import { fixtureAgentSpec } from '../../testing/agent-spec-fixture.ts'
import { grantRoleVisibility } from '../../testing/visibility-fixture.ts'
import { createThrowawayDatabase, type ThrowawayDatabase } from './test-database.ts'

const tenantId = 'tenant-dsh-work'
const password = 'Initial12345'

let throwaway: ThrowawayDatabase
let service: PostgresMcpConnectorService
let credentialSecrets: PostgresEncryptedCredentialStore
let auth: LocalAuthService
let adminId = ''
let mcpServer: Server
let mcpBase = ''
const probes: Array<{ path: string; authorization: string | undefined }> = []

/**
 * 假 MCP 服务：鉴权在传输层之前。`stateful-*` 模拟有状态服务对不带会话号的 ping 返回 400；
 * `stateless-*` 返回 200；其余 Token 401；`/down` 一律 503。
 */
function handleMcp(path: string, authorization: string | undefined): { status: number; body: string } {
  if (path.startsWith('/down')) return { status: 503, body: 'unavailable' }
  const token = authorization?.replace(/^Bearer /, '') ?? ''
  if (token.startsWith('stateful-')) {
    return { status: 400, body: JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Bad Request: No valid session ID provided' } }) }
  }
  if (token.startsWith('stateless-')) return { status: 200, body: JSON.stringify({ jsonrpc: '2.0', id: 'dsh-work-auth-probe', result: {} }) }
  return { status: 401, body: 'unauthorized' }
}

before(async () => {
  throwaway = await createThrowawayDatabase({ namePrefix: 'dsh_work_mcp_user_auth', maxConnections: 4 })
  credentialSecrets = new PostgresEncryptedCredentialStore(throwaway.client, {
    masterKeyBase64: Buffer.alloc(32, 9).toString('base64'),
    keyId: 'integration-v1',
  })
  service = new PostgresMcpConnectorService(throwaway.client, undefined, undefined, credentialSecrets, { timeoutMs: 2_000 })
  const config = loadIdentityConfiguration({
    DSH_WORK_AUTH_MODE: 'local', DSH_WORK_SESSION_SECRET: 'mcp-user-authorization-secret-32-characters',
    DSH_WORK_WORKBENCH_ORIGINS: 'http://localhost:4174', DSH_WORK_ADMIN_ORIGINS: 'http://localhost:4180',
  })
  auth = new LocalAuthService(config, throwaway.client)
  adminId = (await auth.bootstrap({ username: 'ua.admin@example.invalid', name: '授权管理员', password })).userId

  mcpServer = createServer((request, response) => {
    probes.push({ path: request.url ?? '', authorization: request.headers.authorization })
    request.resume()
    request.on('end', () => {
      const { status, body } = handleMcp(request.url ?? '', request.headers.authorization)
      response.writeHead(status, { 'Content-Type': 'application/json' }).end(body)
    })
  })
  await new Promise<void>(resolveListen => mcpServer.listen(0, '127.0.0.1', resolveListen))
  mcpBase = `http://127.0.0.1:${(mcpServer.address() as { port: number }).port}`
})

after(async () => {
  if (mcpServer) await new Promise<void>(resolveClose => mcpServer.close(() => resolveClose()))
  await throwaway?.dispose()
})

async function createEmployee(name: string) {
  const suffix = randomUUID().slice(0, 8)
  return (await auth.createAccount({ username: `ua.${suffix}@example.invalid`, password, name }, adminId)).userId
}

/** 个人 Token 的 Connector：没有共享凭据，也没有能力清单。 */
async function seedPersonalConnector(name: string, path = '/mcp', status: 'healthy' | 'disabled' = 'healthy') {
  const suffix = randomUUID().replace(/-/g, '').slice(0, 8)
  const id = `connector-mcp-ua-${suffix}`
  const serverName = `ua_${suffix}`
  await throwaway.client`
    insert into connectors (
      id, tenant_id, key, name, connector_type, credential_ref_id, status, created_by,
      system, protocol, endpoint, auth_type, scope_description, updated_at
    ) values (
      ${id}, ${tenantId}, ${serverName}, ${name}, 'mcp', null, ${status}, ${adminId},
      'MCP', 'mcp', ${`${mcpBase}${path}`}, 'user_token', '按员工本人在该系统中的权限', now()
    )
  `
  await throwaway.client`
    insert into mcp_connector_profiles (tenant_id, connector_id, server_name, approval_status, token_instructions)
    values (${tenantId}, ${id}, ${serverName}, 'approved', '在个人设置 › Token 中创建')
  `
  return { id, serverName }
}

async function authorize(connectorId: string, userId: string, token: string, status: 'active' | 'needs_reauth' = 'active') {
  const credentialRefId = `credential-mcp-user-${randomUUID()}`
  await throwaway.client.begin(async transaction => {
    await transaction`
      insert into credential_refs (id, tenant_id, backend, external_ref, status, last_verified_at, updated_by)
      values (${credentialRefId}, ${tenantId}, 'postgres-encrypted', ${credentialRefId}, 'configured', now(), ${userId})
    `
    await credentialSecrets.create(transaction, { tenantId, credentialRefId, bearerToken: token, actorId: userId })
    await transaction`
      insert into mcp_user_authorizations (tenant_id, connector_id, user_id, status, credential_ref_id)
      values (${tenantId}, ${connectorId}, ${userId}, ${status}, ${credentialRefId})
    `
  })
  return credentialRefId
}

async function authorizationOf(connectorId: string, userId: string) {
  const [row] = await throwaway.client<{ status: string; lastUsedAt: Date | null }[]>`
    select status, last_used_at as "lastUsedAt" from mcp_user_authorizations
     where tenant_id = ${tenantId} and connector_id = ${connectorId} and user_id = ${userId}
  `
  return row
}

async function skipsOf(attemptId: string) {
  return Object.fromEntries((await throwaway.client<{ connectorId: string; reason: string }[]>`
    select connector_id as "connectorId", reason from mcp_attempt_skips where tenant_id = ${tenantId} and attempt_id = ${attemptId}
  `).map(row => [row.connectorId, row.reason]))
}

/** 一个员工的 Attempt：只写跳过记录与审计需要的 Run/Attempt 行。 */
async function attemptFor(userId: string, pins: McpConnectionSnapshot[]): Promise<RuntimeManifest> {
  const suffix = randomUUID().slice(0, 8)
  const taskId = `task-ua-${suffix}`
  const runId = `run-ua-${suffix}`
  const attemptId = `attempt-ua-${suffix}`
  await throwaway.client`
    insert into tasks (id, tenant_id, requested_by, source_type, correlation_key, budget_scope_task_id, status)
    values (${taskId}, ${tenantId}, ${userId}, 'api', ${`ua-${suffix}`}, ${taskId}, 'running')
  `
  await throwaway.client`
    insert into runs (id, tenant_id, session_id, task_id, requested_by, idempotency_key, status)
    values (${runId}, ${tenantId}, null, ${taskId}, ${userId}, ${`ua-${suffix}`}, 'running')
  `
  await throwaway.client`
    insert into run_attempts (id, tenant_id, run_id, attempt_no, runtime_id, manifest, manifest_sha256, model_route_snapshot, status)
    values (${attemptId}, ${tenantId}, ${runId}, 1, 'runtime-local-01', '{}'::jsonb, ${'a'.repeat(64)}, '{}'::jsonb, 'running')
  `
  return {
    run_id: runId, attempt_id: attemptId,
    user_context: { user_id: userId, tenant_id: tenantId, role_ids: [] },
    mcp_connections: pins,
  } as unknown as RuntimeManifest
}

test('UA-S1 个人 Token 的 Connector 只在适用的运行中固定，只要求已启用，不要求能力清单', async () => {
  const github = await seedPersonalConnector('GitHub')
  const scope = { mode: 'selected' as const, connectorIds: [github.id] }

  const pinned = await service.resolveConnections(scope, { personal: true })
  assert.deepEqual(pinned, [{
    connector_id: github.id, server_name: github.serverName, transport: 'streamable-http',
    endpoint: `${mcpBase}/mcp`, auth_type: 'user_token', capability_digest: '0'.repeat(64),
  }])
  // 项目空间、主动任务、管理与系统运行：略过，不拒绝。
  assert.deepEqual(await service.resolveConnections(scope, { personal: false }), [])
  // 发布检查不带运行场景：只检查已启用。
  assert.equal((await service.resolveConnections(scope)).length, 1)

  await throwaway.client`update connectors set status = 'disabled' where tenant_id = ${tenantId} and id = ${github.id}`
  await assert.rejects(service.resolveConnections(scope, { personal: true }), /已选 MCP Connector 不可用/)
  await assert.rejects(service.resolveConnections(scope), /已选 MCP Connector 不可用/)
  // 停用的个人授权 Connector 在不适用的运行中同样略过，不牵连项目空间的运行。
  assert.deepEqual(await service.resolveConnections(scope, { personal: false }), [])
  // 执行期复核：固定后被停用，和共享凭据的 Connector 一样拒绝。
  await assert.rejects(service.assertPinnedConnections(pinned), /已停用、删除或生效能力已变化/)
  await throwaway.client`update connectors set status = 'healthy' where tenant_id = ${tenantId} and id = ${github.id}`
  await service.assertPinnedConnections(pinned)
  await throwaway.client`update connectors set endpoint = ${`${mcpBase}/moved`} where tenant_id = ${tenantId} and id = ${github.id}`
  await assert.rejects(service.assertPinnedConnections(pinned), /已停用、删除或生效能力已变化/)
})

test('UA-S1 运行场景：只有个人空间的员工对话与定时任务、发布验证加载个人授权的 Connector', async () => {
  const userId = await createEmployee('场景员工')
  const [personal] = await throwaway.client<{ id: string }[]>`
    select id from workspaces where tenant_id = ${tenantId} and workspace_type = 'personal' and created_by = ${userId}
  `
  const [team] = await throwaway.client<{ id: string }[]>`
    select id from workspaces where tenant_id = ${tenantId} and workspace_type = 'team' limit 1
  `
  assert.ok(personal && team, '需要个人空间与项目空间')
  const eligible = (purpose: RuntimeManifest['purpose'], workspaceId: string) =>
    loadsPersonalMcp(throwaway.client, { purpose, workspaceId })
  assert.equal(await eligible(undefined, personal.id), true)
  assert.equal(await eligible('automation', personal.id), true)
  assert.equal(await eligible('agent-release-trial', team.id), true)
  assert.equal(await eligible(undefined, team.id), false)
  assert.equal(await eligible('automation', team.id), false)
  assert.equal(await eligible('agent-routine', personal.id), false)
  assert.equal(await eligible('admin-assistant', personal.id), false)
  assert.equal(await eligible('session-summary', personal.id), false)
})

test('UA-S1 Worker 启动按员工解析个人 Token，认证判定不通过的只跳过并记录原因', async () => {
  const github = await seedPersonalConnector('GitHub')
  const jira = await seedPersonalConnector('Jira')
  const wiki = await seedPersonalConnector('内部 Wiki', '/down')
  const alice = await createEmployee('甲员工')
  const bob = await createEmployee('乙员工')
  const carol = await createEmployee('丙员工')
  await authorize(github.id, alice, 'stateful-alice')
  await authorize(jira.id, alice, 'stateless-alice')
  await authorize(wiki.id, alice, 'stateless-alice-wiki')
  await authorize(github.id, bob, 'stateful-bob')
  await authorize(jira.id, bob, 'revoked-bob')
  await authorize(github.id, carol, 'stateful-carol', 'needs_reauth')
  const pins = await service.resolveConnections({ mode: 'selected', connectorIds: [github.id, jira.id, wiki.id] }, { personal: true })

  // 甲：两名员工各用自己的 Token；有状态服务对 ping 返回 400 视为通过；连不上的服务跳过、授权状态不变。
  const aliceManifest = await attemptFor(alice, pins)
  probes.length = 0
  const aliceConnections = await service.resolveRuntimeConnections(aliceManifest)
  assert.deepEqual(Object.fromEntries(aliceConnections.map(connection => [connection.snapshot.connector_id, connection.headers])), {
    [github.id]: { Authorization: 'Bearer stateful-alice' },
    [jira.id]: { Authorization: 'Bearer stateless-alice' },
  })
  assert.deepEqual(aliceConnections.map(connection => connection.snapshot), pins.filter(pin => pin.connector_id !== wiki.id), 'loaded in pin order')
  assert.equal(aliceConnections.every(connection => connection.capabilities === undefined), true)
  assert.deepEqual(probes.map(probe => probe.authorization).sort(), ['Bearer stateful-alice', 'Bearer stateless-alice', 'Bearer stateless-alice-wiki'])
  assert.deepEqual(await skipsOf(aliceManifest.attempt_id), { [wiki.id]: 'unavailable' })
  assert.equal((await authorizationOf(wiki.id, alice))?.status, 'active')
  assert.ok((await authorizationOf(github.id, alice))?.lastUsedAt, '加载后记录最近使用时间')
  assert.equal((await authorizationOf(wiki.id, alice))?.lastUsedAt, null)

  // 启动前检查通过、DSH 启动时却没有连上：记为本次没有使用，授权不变；重新启动后以新的结果为准。
  await service.recordMcpStartupSkips(aliceManifest, [github.id])
  assert.deepEqual(await skipsOf(aliceManifest.attempt_id), { [github.id]: 'unavailable', [wiki.id]: 'unavailable' })
  assert.equal((await authorizationOf(github.id, alice))?.status, 'active')
  await service.resolveRuntimeConnections(aliceManifest)
  assert.deepEqual(await skipsOf(aliceManifest.attempt_id), { [wiki.id]: 'unavailable' })

  // 乙：对方已撤销 Jira 的 Token（401）→ 标为需要重新授权并跳过；没有授权 Wiki → 未授权。
  const bobManifest = await attemptFor(bob, pins)
  const bobConnections = await service.resolveRuntimeConnections(bobManifest)
  assert.deepEqual(bobConnections.map(connection => connection.headers), [{ Authorization: 'Bearer stateful-bob' }])
  assert.deepEqual(await skipsOf(bobManifest.attempt_id), { [jira.id]: 'needs_reauth', [wiki.id]: 'not_authorized' })
  assert.equal((await authorizationOf(jira.id, bob))?.status, 'needs_reauth')

  // 丙：已标为需要重新授权的不再发请求；其余未授权。运行照常（没有个人授权的连接）。
  const carolManifest = await attemptFor(carol, pins)
  probes.length = 0
  assert.deepEqual(await service.resolveRuntimeConnections(carolManifest), [])
  assert.equal(probes.length, 0)
  assert.deepEqual(await skipsOf(carolManifest.attempt_id), {
    [github.id]: 'needs_reauth', [jira.id]: 'not_authorized', [wiki.id]: 'not_authorized',
  })

  // 同一 Attempt 恢复后重新启动：丙在期间授权了 Jira，此前的跳过记录随之删除。
  await authorize(jira.id, carol, 'stateless-carol')
  const resumed = await service.resolveRuntimeConnections(carolManifest)
  assert.deepEqual(resumed.map(connection => connection.snapshot.connector_id), [jira.id])
  assert.deepEqual(await skipsOf(carolManifest.attempt_id), { [github.id]: 'needs_reauth', [wiki.id]: 'not_authorized' })

  // 审计：actor 即凭据所属员工，并记下本次所用的认证方式。
  await service.recordMcpInvocation(aliceManifest, {
    serverName: github.serverName, callId: 'call-ua-1', capabilityName: 'list_pulls', parameterDigest: 'c'.repeat(64), result: 'success',
  })
  const [audit] = await throwaway.client<{ actorUserId: string; authType: string }[]>`
    select actor_user_id as "actorUserId", auth_type as "authType" from mcp_invocation_audits
     where tenant_id = ${tenantId} and attempt_id = ${aliceManifest.attempt_id} and call_id = 'call-ua-1'
  `
  assert.deepEqual(audit, { actorUserId: alice, authType: 'user_token' })
})

test('UA-S1 认证判定发现无效时只标记本次检查所用的凭据：员工期间换了 Token 时保持新授权', async () => {
  const github = await seedPersonalConnector('GitHub')
  const dave = await createEmployee('丁员工')
  const oldCredential = await authorize(github.id, dave, 'revoked-dave')
  const pins = await service.resolveConnections({ mode: 'selected', connectorIds: [github.id] }, { personal: true })
  const manifest = await attemptFor(dave, pins)
  // 模拟检查与写回之间员工换了 Token：探测时读的是旧凭据，写回前授权已指向新凭据。
  const slowService = new PostgresMcpConnectorService(throwaway.client, undefined, undefined, credentialSecrets, {
    fetch: async (url, init) => {
      await throwaway.client.begin(async transaction => {
        const newCredential = `credential-mcp-user-${randomUUID()}`
        await transaction`
          insert into credential_refs (id, tenant_id, backend, external_ref, status, last_verified_at, updated_by)
          values (${newCredential}, ${tenantId}, 'postgres-encrypted', ${newCredential}, 'configured', now(), ${dave})
        `
        await credentialSecrets.create(transaction, { tenantId, credentialRefId: newCredential, bearerToken: 'stateless-dave', actorId: dave })
        await transaction`
          update mcp_user_authorizations set credential_ref_id = ${newCredential}, status = 'active', authorized_at = now()
           where tenant_id = ${tenantId} and connector_id = ${github.id} and user_id = ${dave}
        `
        await transaction`delete from credential_refs where tenant_id = ${tenantId} and id = ${oldCredential}`
      })
      return fetch(url, init)
    },
  })
  assert.deepEqual(await slowService.resolveRuntimeConnections(manifest), [])
  assert.deepEqual(await skipsOf(manifest.attempt_id), { [github.id]: 'needs_reauth' })
  assert.equal((await authorizationOf(github.id, dave))?.status, 'active')
  // 检查期间换好的 Token 算跳过之后的授权：回答下方直接写“下次提问时使用”。
  await throwaway.client`update runs set current_attempt_id = ${manifest.attempt_id} where tenant_id = ${tenantId} and id = ${manifest.run_id}`
  assert.deepEqual((await connectionService().loadForRuns([manifest.run_id], dave)).map(item => item.authorized), [true])
})

test('UA-S1 作废：删除 Connector 与员工停用时删除个人授权与凭据密文', async () => {
  const github = await seedPersonalConnector('GitHub')
  const jira = await seedPersonalConnector('Jira')
  const erin = await createEmployee('戊员工')
  const frank = await createEmployee('己员工')
  const erinGithub = await authorize(github.id, erin, 'stateless-erin')
  const erinJira = await authorize(jira.id, erin, 'stateless-erin-jira')
  const frankGithub = await authorize(github.id, frank, 'stateless-frank')
  const credentialCount = async (ids: string[]) => (await throwaway.client<{ count: number }[]>`
    select (select count(*)::int from credential_refs where tenant_id = ${tenantId} and id = any(${ids}))
         + (select count(*)::int from credential_secrets where tenant_id = ${tenantId} and credential_ref_id = any(${ids})) as count
  `)[0]?.count

  const audits: string[] = []
  const audited = new PostgresMcpConnectorService(throwaway.client, undefined, {
    appendAudit: async (_actor, action, _object, _result, _trace, detail) => { if (action === 'connector.mcp.delete') audits.push(detail) },
  }, credentialSecrets)
  await audited.deleteMcpConnector({ connectorId: github.id, actor: adminId })
  assert.deepEqual(audits, ['删除 MCP Connector；所有 Agent 后续运行均停止使用；已删除 2 名员工的个人授权'])
  assert.equal(await credentialCount([erinGithub, frankGithub]), 0)
  assert.equal(await authorizationOf(github.id, erin), undefined)
  assert.equal(await authorizationOf(github.id, frank), undefined)
  assert.equal(await credentialCount([erinJira]), 2)

  await auth.setStatus(erin, 'disabled', adminId)
  assert.equal(await credentialCount([erinJira]), 0)
  assert.equal(await authorizationOf(jira.id, erin), undefined)
})

test('UA-S1b 管理端登记员工个人 Token：不连接服务、不写健康记录，检查被拒，授权人数与获取方法', async () => {
  // 未接 DSH Runtime：登记员工个人 Token 不需要连接服务与发现工具。
  const probesBefore = probes.length
  const registered = await service.registerMcpConnector({
    name: 'Jira 个人', endpoint: `${mcpBase}/mcp`, authType: 'user_token',
    tokenInstructions: '  在 Jira 个人设置 › 安全 › API Token 中创建  ', scopeDescription: '按员工本人的 Jira 权限', actor: adminId,
  })
  assert.equal(registered.authType, 'user_token')
  assert.equal(registered.status, 'healthy')
  assert.equal(registered.toolCount, 0)
  assert.equal(registered.credentialRef, '员工各自授权')
  assert.equal(registered.mcp?.authorizedUserCount, 0)
  assert.equal(registered.mcp?.tokenInstructions, '在 Jira 个人设置 › 安全 › API Token 中创建')
  assert.equal(registered.mcp?.capabilityDigest, null)
  assert.equal(probes.length, probesBefore)

  const healthRecords = async () => (await throwaway.client<{ count: number }[]>`
    select count(*)::int as count from connector_health_checks where tenant_id = ${tenantId} and connector_id = ${registered.id}
  `)[0]!.count
  assert.equal(await healthRecords(), 0)

  // 登记后运行时按个人授权固定：没有能力清单也能固定。
  const pins = await service.resolveConnections({ mode: 'selected', connectorIds: [registered.id] }, { personal: true })
  assert.deepEqual(pins.map(pin => pin.auth_type), ['user_token'])

  await assert.rejects(service.checkMcpConnector({ connectorId: registered.id, actor: adminId }), /不做检查/)
  assert.equal(await healthRecords(), 0)

  await authorize(registered.id, await createEmployee('授权甲'), 'stateless-a')
  await authorize(registered.id, await createEmployee('授权乙'), 'expired', 'needs_reauth')
  const listed = (await service.getMcpConnectors()).find(item => item.id === registered.id)
  assert.equal(listed?.mcp?.authorizedUserCount, 2)

  const updated = await service.updateMcpTokenInstructions({ connectorId: registered.id, tokenInstructions: ' 联系管理员 ', actor: adminId })
  assert.equal(updated.mcp?.tokenInstructions, '联系管理员')
  await assert.rejects(service.updateMcpTokenInstructions({ connectorId: registered.id, tokenInstructions: 'x'.repeat(2001), actor: adminId }), /不能超过 2000 字/)
  // 缺少字段或不是文本：拒绝，已保存的内容不变。
  for (const value of [undefined, null, 1]) {
    await assert.rejects(service.updateMcpTokenInstructions({
      connectorId: registered.id, tokenInstructions: value as unknown as string, actor: adminId,
    }), /必须是文本/)
  }
  assert.equal((await service.getMcpConnectors()).find(item => item.id === registered.id)?.mcp?.tokenInstructions, '联系管理员')

  await assert.rejects(service.registerMcpConnector({
    name: '带共享 Token', endpoint: `${mcpBase}/mcp`, authType: 'user_token', bearerToken: 'shared', scopeDescription: '范围', actor: adminId,
  }), /不能提交共享 Token/)
  await assert.rejects(service.registerMcpConnector({
    name: '无认证带方法', endpoint: `${mcpBase}/mcp`, authType: 'none', tokenInstructions: '方法', scopeDescription: '范围', actor: adminId,
  }), /只有员工个人 Token/)

  // 共享凭据的 Connector 没有获取方法可改，也不返回授权人数。
  const shared = await seedPersonalConnector('共享')
  await throwaway.client`update connectors set auth_type = 'none' where tenant_id = ${tenantId} and id = ${shared.id}`
  await assert.rejects(service.updateMcpTokenInstructions({ connectorId: shared.id, tokenInstructions: '方法', actor: adminId }), /不是员工个人 Token/)
  const sharedListed = (await service.getMcpConnectors()).find(item => item.id === shared.id)
  assert.equal(sharedListed?.mcp?.authorizedUserCount, undefined)
  assert.equal(sharedListed?.mcp?.tokenInstructions, undefined)
})

/* ---------- UA-S1c 员工端 ---------- */

type Audit = { actor: string; action: string; result: string; detail: string }

function connectionService(options: { audits?: Audit[]; fetch?: (input: string, init: RequestInit) => Promise<Response> } = {}) {
  return new PostgresMcpUserConnectionService(
    throwaway.client, userId => listAgentMcpUsage(throwaway.client, userId), credentialSecrets,
    { appendAudit: async (actor, action, _object, result, _trace, detail) => { options.audits?.push({ actor, action, result, detail }) } },
    { timeoutMs: 2_000, ...(options.fetch ? { fetch: options.fetch } : {}) },
  )
}

/** 一个 Agent 与它的各版本；`active`、`draft` 是版本下标。 */
async function seedAgent(name: string, versions: string[][], options: { active?: number; draft?: number; visible?: boolean } = {}) {
  const suffix = randomUUID().slice(0, 8)
  const agentId = `agent-ua-${suffix}`
  const versionIds = versions.map((_, index) => `agent-version-ua-${suffix}-${index}`)
  await throwaway.client`
    insert into agents (id, tenant_id, name, description, welcome_message, owner_user_id, created_by, status, active_version_id)
    values (${agentId}, ${tenantId}, ${name}, '', '', ${adminId}, ${adminId}, ${options.active === undefined ? 'draft' : 'published'}, null)
  `
  for (const [index, connectorIds] of versions.entries()) {
    const version = `1.${index}.0`
    await throwaway.client`
      insert into agent_versions (id, tenant_id, agent_id, version, status, created_by, agent_spec, mcp_scope)
      values (${versionIds[index]!}, ${tenantId}, ${agentId}, ${version}, ${index === options.draft ? 'draft' : 'published'}, ${adminId},
              ${throwaway.client.json(fixtureAgentSpec({ agentId, version, name, systemPrompt: '测试', skills: [] }) as never)},
              ${throwaway.client.json(connectorIds.length ? { mode: 'selected', connectorIds } : { mode: 'none', connectorIds: [] })})
    `
  }
  await throwaway.client`
    update agents set active_version_id = ${options.active === undefined ? null : versionIds[options.active]!},
                      draft_version_id = ${options.draft === undefined ? null : versionIds[options.draft]!}
     where tenant_id = ${tenantId} and id = ${agentId}
  `
  await grantRoleVisibility(throwaway.client, 'agent', agentId, options.visible === false ? [] : ['role-employee'])
  return { agentId, versionIds }
}

async function personalWorkspace(userId: string) {
  const [row] = await throwaway.client<{ id: string }[]>`
    select id from workspaces where tenant_id = ${tenantId} and workspace_type = 'personal' and created_by = ${userId}
  `
  return row!.id
}

async function seedSession(userId: string, agentVersionId: string) {
  const id = `session-ua-${randomUUID().slice(0, 8)}`
  await throwaway.client`
    insert into sessions (id, tenant_id, workspace_id, created_by, agent_version_id, title, status)
    values (${id}, ${tenantId}, ${await personalWorkspace(userId)}, ${userId}, ${agentVersionId}, '话题', 'active')
  `
  return id
}

const isRequestError = (code: string, message: RegExp) => (error: unknown) => {
  assert.equal((error as { code?: string }).code, code)
  assert.match((error as Error).message, message)
  return true
}

test('UA-S1c 已连接的应用：只列本人的 AI 同事用到的应用，含会话仍固定的旧版本；发布验证人另含待发布版本', async () => {
  const github = await seedPersonalConnector('GitHub')
  const jira = await seedPersonalConnector('Jira')
  const wiki = await seedPersonalConnector('Wiki')
  const draftOnly = await seedPersonalConnector('待发布用')
  const hidden = await seedPersonalConnector('看不到的')
  const off = await seedPersonalConnector('已停用', '/mcp', 'disabled')
  const shared = await seedPersonalConnector('共享')
  await throwaway.client`update connectors set auth_type = 'none' where tenant_id = ${tenantId} and id = ${shared.id}`
  const ids = new Set([github, jira, wiki, draftOnly, hidden, off, shared].map(item => item.id))
  const coder = await seedAgent('代码助手', [[wiki.id], [github.id, jira.id, off.id, shared.id], [draftOnly.id]], { active: 1, draft: 2 })
  await seedAgent('项目助手', [[github.id]], { active: 0 })
  await seedAgent('保密助手', [[hidden.id]], { active: 0, visible: false })
  const employee = await createEmployee('连接甲')
  const connections = connectionService()
  const summary = async (userId: string) => Object.fromEntries((await connections.list(userId))
    .filter(item => ids.has(item.connectorId)).map(item => [item.name, item.agents]))

  assert.deepEqual(await summary(employee), { GitHub: ['代码助手', '项目助手'], Jira: ['代码助手'] })
  const row = (await connections.list(employee)).find(item => item.connectorId === github.id)
  assert.deepEqual(row, {
    connectorId: github.id, name: 'GitHub', agents: ['代码助手', '项目助手'], status: 'not_authorized', enabled: true,
    authType: 'user_token', authorizedAt: null, lastUsedAt: null, tokenInstructions: '在个人设置 › Token 中创建', revocable: false,
  })
  // 较早的个人会话固定着旧版本，继续对话时仍会用到 Wiki。
  await seedSession(employee, coder.versionIds[0]!)
  assert.deepEqual((await summary(employee)).Wiki, ['代码助手'])
  // 平台管理员能发布验证：待发布版本用到的也列出（UA7）。
  assert.deepEqual((await summary(adminId))['待发布用'], ['代码助手'])
  assert.equal((await summary(adminId)).Wiki, undefined)

  // 已经授权的始终列出，可以断开：Connector 停用，或不再有可用的 AI 同事使用它。
  await authorize(off.id, employee, 'stateless-off')
  await authorize(hidden.id, employee, 'stateless-hidden')
  const listed = await connections.list(employee)
  assert.equal(listed.find(item => item.connectorId === off.id)?.enabled, false)
  assert.deepEqual(listed.find(item => item.connectorId === hidden.id)?.agents, [])
  // 停用的、看不到的与共享凭据的都不能保存 Token，也不向服务发请求。
  const before = probes.length
  await assert.rejects(connections.save(employee, off.id, 'stateless-new'), isRequestError('state_conflict', /已被管理员停用/))
  for (const id of [hidden.id, shared.id, draftOnly.id, 'connector-mcp-missing']) {
    await assert.rejects(connections.save(employee, id, 'stateless-new'), isRequestError('resource_not_found', /没有你能用的 AI 同事/))
  }
  assert.equal(probes.length, before)
})

test('UA-S1c 保存个人 Token：校验通过才保存；无效与连不上都不保存，更换失败时原 Token 保留', async () => {
  const github = await seedPersonalConnector('GitHub')
  const wiki = await seedPersonalConnector('内部 Wiki', '/down')
  await seedAgent('代码助手', [[github.id, wiki.id]], { active: 0 })
  const employee = await createEmployee('保存甲')
  const audits: Audit[] = []
  const connections = connectionService({ audits })
  const credentialRef = async () => (await throwaway.client<{ id: string }[]>`
    select credential_ref_id as id from mcp_user_authorizations
     where tenant_id = ${tenantId} and connector_id = ${github.id} and user_id = ${employee}
  `)[0]?.id
  const savedToken = async () => credentialSecrets.readBearerToken(tenantId, (await credentialRef())!)

  for (const value of [undefined, null, 1, '', '   ', 'two words', '令牌', 'x'.repeat(8193)]) {
    await assert.rejects(connections.save(employee, github.id, value), isRequestError('MCP_TOKEN_INVALID', /Token/))
  }
  await assert.rejects(connections.save(employee, github.id, 'wrong'), isRequestError('MCP_TOKEN_REJECTED', /GitHub 拒绝了这个 Token/))
  await assert.rejects(connections.save(employee, wiki.id, 'stateless-ok'), isRequestError('MCP_SERVICE_UNREACHABLE', /暂时连不上，Token 没有保存/))
  assert.equal(await authorizationOf(github.id, employee), undefined)
  assert.equal(await authorizationOf(wiki.id, employee), undefined)

  // 有状态服务对不带会话号的 ping 返回 400，视为通过；粘贴带进的首尾空白去掉。
  const saved = await connections.save(employee, github.id, '  stateful-first\n')
  assert.equal(saved.find(item => item.connectorId === github.id)?.status, 'active')
  assert.doesNotMatch(JSON.stringify(saved), /stateful-first/)
  assert.equal(await savedToken(), 'stateful-first')
  const firstRef = await credentialRef()

  // 下一次运行即加载。
  const pins = await service.resolveConnections({ mode: 'selected', connectorIds: [github.id] }, { personal: true })
  const loaded = await service.resolveRuntimeConnections(await attemptFor(employee, pins))
  assert.deepEqual(loaded.map(connection => connection.headers), [{ Authorization: 'Bearer stateful-first' }])

  // 更换失败：原 Token 与授权状态不变。
  await assert.rejects(connections.save(employee, github.id, 'wrong'), isRequestError('MCP_TOKEN_REJECTED', /拒绝/))
  assert.equal(await credentialRef(), firstRef)
  assert.equal(await savedToken(), 'stateful-first')
  assert.equal((await authorizationOf(github.id, employee))?.status, 'active')

  // 更换成功：写入新的凭据引用，旧引用与密文删除；需要重新授权的恢复为有效，最近使用时间保留。
  await throwaway.client`update mcp_user_authorizations set status = 'needs_reauth' where tenant_id = ${tenantId} and user_id = ${employee}`
  await connections.save(employee, github.id, 'stateless-second')
  assert.notEqual(await credentialRef(), firstRef)
  assert.equal(await savedToken(), 'stateless-second')
  const authorization = await authorizationOf(github.id, employee)
  assert.equal(authorization?.status, 'active')
  assert.ok(authorization?.lastUsedAt)
  const [old] = await throwaway.client<{ count: number }[]>`
    select (select count(*)::int from credential_refs where id = ${firstRef!}) + (select count(*)::int from credential_secrets where credential_ref_id = ${firstRef!}) as count
  `
  assert.equal(old?.count, 0)

  // 同时保存两次：不冲突，只留下一份凭据。
  await Promise.all([connections.save(employee, github.id, 'stateless-a'), connections.save(employee, github.id, 'stateless-b')])
  const credentials = async () => (await throwaway.client<{ count: number }[]>`
    select count(*)::int as count from credential_refs where tenant_id = ${tenantId} and updated_by = ${employee}
  `)[0]?.count
  assert.equal(await credentials(), 1)

  // 断开：凭据与授权一并删除，重复断开不报错；其他员工的授权不受影响。
  const other = await createEmployee('保存乙')
  await connections.save(other, github.id, 'stateless-other')
  const after = await connections.disconnect(employee, github.id)
  assert.equal(after.find(item => item.connectorId === github.id)?.status, 'not_authorized')
  assert.equal(await credentials(), 0)
  await connections.disconnect(employee, github.id)
  assert.equal((await authorizationOf(github.id, other))?.status, 'active')

  assert.equal(audits.every(item => !/stateful|stateless|wrong/.test(item.detail)), true, '审计不含 Token')
  assert.deepEqual(audits.filter(item => item.actor === employee).map(item => [item.action, item.result]), [
    ['connector.mcp.user_authorize', 'failed'], ['connector.mcp.user_authorize', 'failed'],
    ['connector.mcp.user_authorize', 'success'], ['connector.mcp.user_authorize', 'failed'],
    ['connector.mcp.user_authorize', 'success'], ['connector.mcp.user_authorize', 'success'], ['connector.mcp.user_authorize', 'success'],
    ['connector.mcp.user_disconnect', 'success'],
  ])
})

test('UA-S1c 校验期间管理员改了地址、删除 Connector 或停用员工：不保存', async () => {
  const github = await seedPersonalConnector('GitHub')
  await seedAgent('代码助手', [[github.id]], { active: 0 })
  const employee = await createEmployee('竞态员工')
  const during = (change: () => Promise<unknown>) => connectionService({
    fetch: async () => { await change(); return new Response('{}', { status: 200 }) },
  })
  await assert.rejects(during(() => throwaway.client`
    update connectors set endpoint = ${`${mcpBase}/moved`} where tenant_id = ${tenantId} and id = ${github.id}
  `).save(employee, github.id, 'stateless-x'), isRequestError('state_conflict', /刚刚被管理员修改/))
  await assert.rejects(during(() => auth.setStatus(employee, 'disabled', adminId))
    .save(employee, github.id, 'stateless-x'), isRequestError('state_conflict', /账号已停用/))
  await auth.setStatus(employee, 'active', adminId)
  await assert.rejects(during(() => service.deleteMcpConnector({ connectorId: github.id, actor: adminId }))
    .save(employee, github.id, 'stateless-x'), isRequestError('state_conflict', /刚刚被管理员修改/))
  assert.equal(await authorizationOf(github.id, employee), undefined)
})

test('UA-S1c 断开与保存按员工依次进行：两者加锁顺序相反，不先排队会死锁', async () => {
  const github = await seedPersonalConnector('GitHub')
  const employee = await createEmployee('并发员工')
  const credentialRefId = await authorize(github.id, employee, 'stateless-old')
  // 扮演正在更换 Token 的事务，按保存的顺序加锁：员工、授权、旧凭据引用。
  let disconnecting: Promise<unknown> | undefined
  await throwaway.client.begin(async saving => {
    await saving`select 1 from users where tenant_id = ${tenantId} and id = ${employee} for no key update`
    disconnecting = connectionService().disconnect(employee, github.id)
    disconnecting.catch(() => undefined)
    // 等断开停在某个锁上，或（没有先锁员工时）已经完成。
    let waiting = false
    for (let attempt = 0; attempt < 100 && !waiting; attempt += 1) {
      await new Promise(resolveWait => setTimeout(resolveWait, 20))
      const [row] = await throwaway.client<{ count: number }[]>`
        select count(*)::int as count from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'
      `
      waiting = row!.count > 0
    }
    assert.equal(waiting, true, '断开应等待同一员工的保存完成')
    const locked = await saving`
      select 1 from mcp_user_authorizations where tenant_id = ${tenantId} and connector_id = ${github.id} and user_id = ${employee} for update nowait
    `
    assert.equal(locked.length, 1)
    assert.equal((await saving`select 1 from credential_refs where id = ${credentialRefId} for update nowait`).length, 1)
  })
  await disconnecting
  assert.equal(await authorizationOf(github.id, employee), undefined)
})

test('UA-S1c 会话详情列出本次没有使用的应用，只给发起员工本人；授权后标为已授权，定时任务另标', async () => {
  const github = await seedPersonalConnector('GitHub')
  const wiki = await seedPersonalConnector('内部 Wiki', '/down')
  const agent = await seedAgent('代码助手', [[github.id, wiki.id]], { active: 0 })
  const employee = await createEmployee('对话员工')
  const stranger = await createEmployee('旁人')
  const connections = connectionService()
  await authorize(wiki.id, employee, 'stateless-wiki')
  const pins = await service.resolveConnections({ mode: 'selected', connectorIds: [github.id, wiki.id] }, { personal: true })

  const manifest = await attemptFor(employee, pins)
  const sessionId = await seedSession(employee, agent.versionIds[0]!)
  await throwaway.client`
    update runs set session_id = ${sessionId}, current_attempt_id = ${manifest.attempt_id}, status = 'succeeded'
     where tenant_id = ${tenantId} and id = ${manifest.run_id}
  `
  await service.resolveRuntimeConnections(manifest)
  const conversations = new PostgresConversationRepository(throwaway.client)
  conversations.setMcpSkipReader(connections)
  const skips = async () => (await conversations.getTask(manifest.run_id, employee))?.mcpSkips?.map(({ skippedAt, ...skip }) => {
    assert.ok(Math.abs(Date.parse(skippedAt) - Date.now()) < 60_000)
    return skip
  })
  const base = { runId: manifest.run_id, authType: 'user_token', authorizable: true, scheduled: false, authorized: false }
  assert.deepEqual(await skips(), [
    { ...base, connectorId: github.id, name: 'GitHub', reason: 'not_authorized' },
    { ...base, connectorId: wiki.id, name: '内部 Wiki', reason: 'unavailable' },
  ])
  assert.deepEqual(await connections.loadForRuns([manifest.run_id], stranger), [])

  await connections.save(employee, github.id, 'stateless-new')
  assert.equal((await skips())?.find(item => item.connectorId === github.id)?.authorized, true)

  // 授权仍为有效、但凭据解不开而跳过：不算已授权，仍要重新授权。
  await throwaway.client`
    update mcp_attempt_skips set reason = 'needs_reauth', created_at = now() + interval '1 second'
     where tenant_id = ${tenantId} and attempt_id = ${manifest.attempt_id} and connector_id = ${github.id}
  `
  assert.equal((await skips())?.find(item => item.connectorId === github.id)?.authorized, false)

  await throwaway.client`
    update tasks set source_type = 'automation' where tenant_id = ${tenantId} and id = (select task_id from runs where id = ${manifest.run_id})
  `
  await throwaway.client`update connectors set status = 'disabled' where tenant_id = ${tenantId} and id = ${github.id}`
  const changed = (await skips())?.find(item => item.connectorId === github.id)
  assert.equal(changed?.scheduled, true)
  assert.equal(changed?.authorizable, false)
})

test('UA-S1c 发布验证结果列出没有加载的个人授权 Connector', async () => {
  const github = await seedPersonalConnector('GitHub')
  const agent = await seedAgent('待发布助手', [[github.id]], { draft: 0 })
  const pins = await service.resolveConnections({ mode: 'selected', connectorIds: [github.id] }, { personal: true })
  const manifest = await attemptFor(adminId, pins)
  await service.resolveRuntimeConnections(manifest)
  const sessionId = await seedSession(adminId, agent.versionIds[0]!)
  const validationId = `validation-ua-${randomUUID().slice(0, 8)}`
  await throwaway.client`
    insert into agent_validations (id, tenant_id, agent_id, agent_version_id, session_id, status, created_by)
    values (${validationId}, ${tenantId}, ${agent.agentId}, ${agent.versionIds[0]!}, ${sessionId}, 'completed', ${adminId})
  `
  for (const [position, attemptId] of [manifest.attempt_id, null].entries()) {
    await throwaway.client`
      insert into agent_validation_cases (id, tenant_id, validation_id, position, source, prompt, status, attempt_id)
      values (${`${validationId}-${position}`}, ${tenantId}, ${validationId}, ${position}, 'example', '问题', 'succeeded', ${attemptId})
    `
  }
  const validations = new PostgresAgentValidationService(throwaway.client, new PostgresAgentService(throwaway.client))
  assert.deepEqual((await validations.getValidation(agent.agentId, validationId)).cases.map(item => item.mcpSkips), [
    [{ connectorId: github.id, name: 'GitHub', reason: 'not_authorized', authorizable: true }], [],
  ])

  // 验证后草稿改为不用该应用：仍在验证的版本可重跑，仍可授权；验证被取代后不再列出。
  const usesGithub = async () => (await listAgentMcpUsage(throwaway.client, adminId)).some(item => item.connectorIds.includes(github.id))
  await throwaway.client`update agents set draft_version_id = null where tenant_id = ${tenantId} and id = ${agent.agentId}`
  assert.equal(await usesGithub(), true)
  const reader = await createEmployee('普通员工')
  assert.equal((await listAgentMcpUsage(throwaway.client, reader)).some(item => item.agentId === agent.agentId), false)
  await throwaway.client`update agent_validations set status = 'superseded' where tenant_id = ${tenantId} and id = ${validationId}`
  assert.equal(await usesGithub(), false)

  await throwaway.client`update connectors set status = 'disabled' where tenant_id = ${tenantId} and id = ${github.id}`
  assert.equal((await validations.getValidation(agent.agentId, validationId)).cases[0]?.mcpSkips[0]?.authorizable, false)
})
