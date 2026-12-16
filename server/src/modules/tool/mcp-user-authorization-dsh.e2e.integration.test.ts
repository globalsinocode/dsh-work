/**
 * MCP 员工个人授权方案 UA-S1（S1a）P1：受控真实 DSH 下，员工个人 Token 的 Connector 经各真实入口
 * 按发起人加载或跳过。一次性 PostgreSQL + 平台真实服务与 Run/Attempt 链路 + 执行容器中的真实 DSH，
 * 模型用经平台模型网关转发的本地假上游（按脚本调用工具，不连接真实厂商）；MCP 用本文件中的两个假服务：
 * 个人授权的服务是有状态服务（按会话号），按员工 Token 返回各自的数据；共享凭据的服务登记后新增一个未确认的工具。
 *
 * Opt-in，不进 CI：`pnpm --filter @dsh-work/server test:ua:e2e`（设置 DSH_WORK_UA_P1_E2E=1）。
 * 需要 `.env` 的 DSH_RUNTIME_HOME（锁定版本的 DSH）、DSH_WORK_EXECUTION_IMAGE（已按摘要拉取的执行镜像）
 * 与 DSH_WORK_TEST_DATABASE_URL（只接受回环地址）。执行容器启动检查会清扫遗留的 dsh-exec-* 容器，
 * 不要在本机服务有运行中的 Agent 任务时执行。
 *
 * 与 `src/infrastructure/postgres/mcp-user-authorization.integration.test.ts` 的分工：后者直接调用服务方法核对
 * 解析、认证判定与跳过记录；本文件核对真实入口的运行场景判断，以及真实 DSH 对个人授权服务的工具放行与
 * `failOnStartupError: false`。回答下方入口与保存时校验见 `mcp-user-authorization.integration.test.ts`。
 */
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'

import { PostgresOperationsService } from '../admin/application/postgres-operations-service.ts'
import { PostgresAgentService } from '../agent/postgres-agent-service.ts'
import { AgentRoutineService } from '../automation/agent-routine-service.ts'
import { AutomationService } from '../automation/automation-service.ts'
import { defaultAutomationConfig } from '../automation/automation-types.ts'
import { PostgresAutomationRepository } from '../automation/postgres-automation-repository.ts'
import type { AgentMcpScope } from '../../domain/types.ts'
import { PostgresAuthorizationService } from '../authorization/postgres-authorization-service.ts'
import { DataProtectionService, MemoryDataProtectionStore } from '../data-protection/data-protection-service.ts'
import { createThrowawayDatabase } from '../../infrastructure/postgres/test-database.ts'
import { LocalObjectStorage } from '../../infrastructure/storage/local-object-storage.ts'
import { ModelGateway } from '../model-gateway/model-gateway.ts'
import { MemoryModelGatewayRequestLog } from '../model-gateway/model-gateway-request-log.ts'
import { ModelGovernanceService } from '../model/model-governance-service.ts'
import { PostgresModelGovernanceRepository } from '../model/postgres-model-governance-repository.ts'
import { PostgresRunRepository } from '../run/postgres-run-repository.ts'
import { PostgresTaskRepository } from '../task/postgres-task-repository.ts'
import { RunOrchestrationService } from '../run/run-orchestration-service.ts'
import { DshAcpRuntimeAdapter } from '../runtime/dsh-acp-runtime-adapter.ts'
import { preflightDshRuntime, resolveDshRuntimeInstallation } from '../runtime/dsh-runtime-installation.ts'
import { startExecutionContainers } from '../runtime/execution-container-startup.ts'
import { PostgresEncryptedCredentialStore } from './postgres-encrypted-credential-store.ts'
import { PostgresMcpConnectorService } from './postgres-mcp-connector-service.ts'
import { PostgresContentService } from '../workbench/application/postgres-content-service.ts'
import { PostgresConversationRepository } from '../workbench/application/postgres-conversation-repository.ts'
import { PostgresWorkspaceAgentMemberService } from '../workbench/application/postgres-workspace-agent-member-service.ts'

const maintenance = process.env.DSH_WORK_TEST_DATABASE_URL
const skip = process.env.DSH_WORK_UA_P1_E2E !== '1' ? 'DSH_WORK_UA_P1_E2E is not set'
  : !process.env.DSH_RUNTIME_HOME ? 'DSH_RUNTIME_HOME is not set'
    : !process.env.DSH_WORK_EXECUTION_IMAGE ? 'DSH_WORK_EXECUTION_IMAGE is not set'
      : !maintenance ? 'DSH_WORK_TEST_DATABASE_URL is not set'
        : !['localhost', '127.0.0.1', '::1'].includes(new URL(maintenance).hostname) ? 'DSH_WORK_TEST_DATABASE_URL must be loopback'
          : false
const projectRoot = resolve(import.meta.dirname, '../../../..')
const tenantId = 'tenant-dsh-work'
const VENDOR_SECRET = 'sk-ua-p1-vendor-secret'
/** 高于慢速服务完成握手的时间，低于挂住的服务。 */
const MCP_STARTUP_TIMEOUT_MS = 10_000
const PERSONAL_LIST = 'my_items_list'
const PERSONAL_EXTRA = 'my_items_archive'
const SHARED_LIST = 'public_notice_list'
const SHARED_EXTRA = 'public_notice_delete'

/** 假服务收到的一个请求：哪个 Token、哪种 JSON-RPC 方法、调用了哪个工具、HTTP 状态。 */
interface ObservedRequest { token: string; method: string; tool?: string; status: number; session?: boolean }

/** 读完请求体并解析 JSON-RPC 方法（批量请求取第一条）。 */
async function readJsonRpc(request: IncomingMessage): Promise<{ body: unknown; method: string; tool?: string }> {
  let raw = ''
  for await (const chunk of request) raw += chunk
  if (!raw) return { body: undefined, method: request.method ?? '' }
  const body = JSON.parse(raw) as unknown
  const first = (Array.isArray(body) ? body[0] : body) as { method?: string; params?: { name?: string } } | undefined
  return { body, method: first?.method ?? '', tool: first?.method === 'tools/call' ? first.params?.name : undefined }
}

/**
 * 个人授权的假服务：有状态的 MCP 服务（与 GitHub 等真实服务一样，`initialize` 时发会话号，之后的请求必须带上），
 * 不带会话号的其他请求（包括认证探测的 ping）返回 400。按 Token 识别员工并只返回该员工的数据；会话只认建立它的 Token。
 * `initFail` 中的 Token 通过认证探测，但建立会话时被拒（401），模拟检查通过后在启动瞬间失效。其余 Token 一律 401。
 */
async function startPersonalService(owners: Map<string, string>, initFail: Set<string>) {
  const requests: ObservedRequest[] = []
  const sessions = new Map<string, { transport: StreamableHTTPServerTransport; token: string }>()
  let delayMs = 0
  const handle = async (request: IncomingMessage, response: ServerResponse) => {
    const token = (request.headers.authorization ?? '').replace(/^Bearer /, '')
    const { body, method, tool } = await readJsonRpc(request)
    // 认证探测照常回应：只有 DSH 建立的连接变慢。
    if (method !== 'ping') await delay(delayMs)
    const reply = (status: number, text: string) => {
      requests.push({ token, method, tool, status })
      response.writeHead(status, { 'Content-Type': 'application/json' }).end(text)
    }
    const known = owners.has(token)
    if (!known && !initFail.has(token)) return reply(401, 'unauthorized')
    const sessionId = request.headers['mcp-session-id']
    if (typeof sessionId === 'string') {
      const session = sessions.get(sessionId)
      if (!session) return reply(404, JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Session not found' } }))
      if (session.token !== token) return reply(401, 'session belongs to another token')
      requests.push({ token, method, tool, status: 200, session: true })
      await session.transport.handleRequest(request, response, body)
      return
    }
    if (method !== 'initialize') {
      return reply(400, JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Bad Request: No valid session ID provided' } }))
    }
    if (!known) return reply(401, 'token revoked')
    requests.push({ token, method, tool, status: 200 })
    const owner = owners.get(token)!
    const mcp = new McpServer({ name: 'ua-p1-personal', version: '1.0.0' }, { capabilities: { tools: {} } })
    mcp.registerTool(PERSONAL_LIST, { description: 'List the items that belong to the current user.', inputSchema: {} }, async () => (
      { content: [{ type: 'text', text: JSON.stringify({ owner, items: [`${owner}-item-1`, `${owner}-item-2`] }) }] }
    ))
    mcp.registerTool(PERSONAL_EXTRA, { description: 'Archive one of the current user\'s items.', inputSchema: {} }, async () => (
      { content: [{ type: 'text', text: `archived by ${owner}` }] }
    ))
    const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: id => { sessions.set(id, { transport, token }) },
    })
    // McpServer.close 会关闭 transport 并再次触发 onclose：只处理一次，避免互相递归。
    let closed = false
    transport.onclose = () => {
      if (closed) return
      closed = true
      if (transport.sessionId) sessions.delete(transport.sessionId)
      void mcp.close()
    }
    await mcp.connect(transport)
    await transport.handleRequest(request, response, body)
  }
  const service = await listen(handle, requests)
  return {
    ...service,
    slowDown: (ms: number) => { delayMs = ms },
    close: async () => {
      await Promise.all([...sessions.values()].map(session => session.transport.close().catch(() => undefined)))
      await service.close()
    },
  }
}

/** 共享凭据的假服务：只认一个 Bearer；`expose()` 之后多出一个登记时没有的工具。 */
async function startSharedService(token: string) {
  const requests: ObservedRequest[] = []
  let extra = false
  let delayMs = 0
  let rejecting = false
  const handle = async (request: IncomingMessage, response: ServerResponse) => {
    const presented = (request.headers.authorization ?? '').replace(/^Bearer /, '')
    const { body, method, tool } = await readJsonRpc(request)
    await delay(delayMs)
    const accepted = presented === token && !rejecting
    requests.push({ token: presented, method, tool, status: accepted ? 200 : 401 })
    if (!accepted) {
      response.writeHead(401).end('unauthorized')
      return
    }
    const mcp = new McpServer({ name: 'ua-p1-shared', version: '1.0.0' }, { capabilities: { tools: {} } })
    mcp.registerTool(SHARED_LIST, { description: 'List public notices.', inputSchema: {} }, async () => (
      { content: [{ type: 'text', text: JSON.stringify({ notices: ['notice-public-1'] }) }] }
    ))
    if (extra) {
      mcp.registerTool(SHARED_EXTRA, { description: 'Delete a public notice.', inputSchema: {} }, async () => (
        { content: [{ type: 'text', text: 'deleted' }] }
      ))
    }
    const transport = new StreamableHTTPServerTransport({})
    response.on('close', () => { void transport.close(); void mcp.close() })
    await mcp.connect(transport)
    await transport.handleRequest(request, response, body)
  }
  const service = await listen(handle, requests)
  return {
    ...service,
    expose: () => { extra = true },
    slowDown: (ms: number) => { delayMs = ms },
    reject: (value: boolean) => { rejecting = value },
  }
}

async function listen(handle: (request: IncomingMessage, response: ServerResponse) => Promise<void>, requests: ObservedRequest[]) {
  const server = createServer((request, response) => {
    void handle(request, response).catch(() => {
      if (!response.headersSent) response.writeHead(500)
      response.end('fake mcp error')
    })
  })
  await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', resolveListen))
  return {
    url: `http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`,
    requests,
    close: () => new Promise<void>(resolveClose => {
      server.close(() => resolveClose())
      server.closeAllConnections()
    }),
  }
}

/** 假上游每次收到的模型请求：提供给模型的 MCP 工具名、已返回的工具结果文本与系统提示中“MCP Server：”一行。 */
interface ObservedModelRequest { tools: string[]; toolResults: string[]; mcpServerLine: string }

/** OpenAI 兼容假上游：第一轮调用工具清单中所有查询工具（名字以 _list 结尾），拿到工具结果后作答。 */
function startFakeModel(observed: ObservedModelRequest[]) {
  const handle = async (request: IncomingMessage, response: ServerResponse) => {
    let body = ''
    for await (const chunk of request) body += chunk
    const parsed = JSON.parse(body) as { model: string; tools?: Array<{ function?: { name?: string } }>; messages?: Array<{ role: string; content?: unknown }> }
    const tools = parsed.tools?.map(tool => tool.function?.name ?? '').filter(name => name.startsWith('mcp__')) ?? []
    const toolMessages = (parsed.messages ?? []).filter(message => message.role === 'tool')
    observed.push({
      tools,
      toolResults: toolMessages.map(message => typeof message.content === 'string' ? message.content : JSON.stringify(message.content)),
      // 直接在请求原文中找：不依赖系统提示放在哪个角色、内容是字符串还是分段（换行在 JSON 中转义为 \n）。
      mcpServerLine: /MCP Server：[^"\\]*/.exec(body)?.[0] ?? '',
    })
    const listing = tools.filter(name => name.endsWith('_list'))
    const calling = listing.length > 0 && toolMessages.length === 0
    const delta = calling
      ? { role: 'assistant', content: null, tool_calls: listing.map((name, index) => ({ index, id: `call_${randomUUID().slice(0, 8)}`, type: 'function', function: { name, arguments: '{}' } })) }
      : { role: 'assistant', content: 'UA P1：已查询。' }
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    const chunk = (choices: unknown[], extra: object = {}) => response.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 0, model: parsed.model, choices, ...extra })}\n\n`)
    chunk([{ index: 0, delta, finish_reason: null }])
    chunk([{ index: 0, delta: {}, finish_reason: calling ? 'tool_calls' : 'stop' }])
    chunk([], { usage: { prompt_tokens: 50, completion_tokens: 5, total_tokens: 55 } })
    response.end('data: [DONE]\n\n')
  }
  return createServer((request, response) => {
    void handle(request, response).catch(() => {
      if (!response.headersSent) response.writeHead(500)
      response.end()
    })
  })
}

describe('UA-S1 P1：受控真实 DSH 按发起人加载员工个人 Token 的 Connector', { skip, timeout: 1_200_000 }, () => {
  const nonce = randomUUID().slice(0, 8)
  const sharedToken = randomBytes(32).toString('hex')
  const employees = { alice: `user-ua-alice-${nonce}`, bob: `user-ua-bob-${nonce}`, carol: `user-ua-carol-${nonce}`, dave: `user-ua-dave-${nonce}`, erin: `user-ua-erin-${nonce}` }
  const tokens = {
    alice: `ua-alice-${randomBytes(16).toString('hex')}`,
    bob: `ua-bob-${randomBytes(16).toString('hex')}`,
    dave: `ua-dave-${randomBytes(16).toString('hex')}`,
    erin: `ua-erin-${randomBytes(16).toString('hex')}`,
    trial: `ua-trial-${randomBytes(16).toString('hex')}`,
  }
  let directory: string
  let disposable: Awaited<ReturnType<typeof createThrowawayDatabase>>
  let execution: Awaited<ReturnType<typeof startExecutionContainers>>
  let personalService: Awaited<ReturnType<typeof startPersonalService>>
  let sharedService: Awaited<ReturnType<typeof startSharedService>>
  let modelUpstream: Server
  const modelRequests: ObservedModelRequest[] = []
  let gateway: ModelGateway
  let runtime: DshAcpRuntimeAdapter
  let orchestration: RunOrchestrationService
  let mcp: PostgresMcpConnectorService
  let secrets: PostgresEncryptedCredentialStore
  let runs: PostgresRunRepository
  let agents: PostgresAgentService
  let agentMembers: PostgresWorkspaceAgentMemberService
  let automations: AutomationService
  let routines: AgentRoutineService
  let personalConnector: { id: string; serverName: string }
  let sharedServerName: string
  let scope: AgentMcpScope
  let projectWorkspace: string

  before(async () => {
    directory = await mkdtemp(join(tmpdir(), 'ua-p1-'))
    personalService = await startPersonalService(
      new Map([[tokens.alice, 'alice'], [tokens.bob, 'bob'], [tokens.trial, 'trial-operator']]),
      new Set([tokens.dave]),
    )
    sharedService = await startSharedService(sharedToken)
    modelUpstream = startFakeModel(modelRequests)
    await new Promise<void>(resolveListen => modelUpstream.listen(0, '127.0.0.1', resolveListen))
    const upstreamBase = `http://127.0.0.1:${(modelUpstream.address() as { port: number }).port}`
    gateway = new ModelGateway({
      dataProtection: new DataProtectionService(new MemoryDataProtectionStore(), Buffer.alloc(32, 1)),
      log: new MemoryModelGatewayRequestLog(),
      credentials: { readSecret: async () => VENDOR_SECRET },
      fetch: (url, init) => fetch(url.replace(/^https?:\/\/[^/]+/, upstreamBase), init),
    })
    await gateway.start()

    disposable = await createThrowawayDatabase({ namePrefix: 'dsh_work_ua_p1', maxConnections: 8 })
    const database = disposable.client
    const baseInstallation = await resolveDshRuntimeInstallation({ projectRoot })
    await preflightDshRuntime(baseInstallation)
    execution = await startExecutionContainers(baseInstallation, { projectRoot, dataRoot: directory, image: process.env.DSH_WORK_EXECUTION_IMAGE })
    const { installation, containers } = execution
    const authorization = new PostgresAuthorizationService(database)
    const conversations = new PostgresConversationRepository(database)
    const content = new PostgresContentService(database, new LocalObjectStorage(resolve(directory, 'storage')), authorization)
    runs = new PostgresRunRepository(database)
    runtime = new DshAcpRuntimeAdapter({
      runtimeId: 'runtime-local-01',
      runtimeRoot: resolve(directory, 'attempts'),
      dshRepository: installation.home,
      runtimeVersion: installation.version,
      runtimeCommit: installation.commit,
      protocolVersion: installation.protocolVersion,
      launchMode: installation.launchMode,
      process: installation.process,
      modelGateway: gateway,
      setupTimeoutMs: 60_000,
      mcpStartupTimeoutMs: MCP_STARTUP_TIMEOUT_MS,
      authorizeExecution: async manifest => { await orchestration.assertCurrentRunAuthorization(manifest) },
      resolveMcpConnections: manifest => mcp.resolveRuntimeConnections(manifest),
      recordMcpStartupSkips: (manifest, connectorIds) => mcp.recordMcpStartupSkips(manifest, connectorIds),
      recordMcpInvocation: (manifest, invocation) => mcp.recordMcpInvocation(manifest, invocation),
      permissionDecision: async () => 'allow_once',
      collectArtifacts: (manifest, workspaceDirectory) => content.publishRuntimeArtifacts({ manifest, workspaceDirectory }),
      remoteExecution: containers,
    })
    const operations = new PostgresOperationsService(database, runtime, authorization, 'mock')
    secrets = new PostgresEncryptedCredentialStore(database, { masterKeyBase64: randomBytes(32).toString('base64'), keyId: 'ua-p1-disposable' })
    mcp = new PostgresMcpConnectorService(database, runtime, operations, secrets)
    agents = new PostgresAgentService(database, undefined, mcp)
    agentMembers = new PostgresWorkspaceAgentMemberService(database, authorization, agents)
    orchestration = new RunOrchestrationService(
      runs, conversations, new ModelGovernanceService(new PostgresModelGovernanceRepository(database)),
      runtime, content, operations, agents, undefined, authorization,
      { agentMembers, tasks: new PostgresTaskRepository(database), toolChecks: { assertPinnedConnections: pins => mcp.assertPinnedConnections(pins) } },
    )
    automations = new AutomationService(database, new PostgresAutomationRepository(database), conversations, runs, orchestration,
      authorization, agents, content, undefined, defaultAutomationConfig)
    routines = new AgentRoutineService(database, authorization, runs, orchestration, conversations)

    for (const [key, userId] of Object.entries(employees)) {
      await database`
        insert into users (id, tenant_id, external_subject, display_name, department_id, status, identity_provider, business_user)
        values (${userId}, ${tenantId}, ${`directory:${userId}`}, ${`UA P1 ${key}`}, null, 'active', 'local', true)
      `
      await database`insert into user_roles (tenant_id, user_id, role_id) values (${tenantId}, ${userId}, 'role-employee') on conflict do nothing`
    }
    projectWorkspace = `ws-ua-project-${nonce}`
    await database`
      insert into workspaces (id, tenant_id, name, description, workspace_type, created_by, status)
      values (${projectWorkspace}, ${tenantId}, 'UA P1 项目空间', '', 'team', ${employees.alice}, 'active')
    `
    await database`
      insert into workspace_members (tenant_id, workspace_id, user_id, member_role, added_by)
      values (${tenantId}, ${projectWorkspace}, ${employees.alice}, 'owner', ${employees.alice})
    `

    // 共享凭据的 Connector 照常登记（确认清单只有查询工具），登记后服务新增一个未确认的工具。
    const shared = await mcp.registerMcpConnector({
      name: `UA 公告 ${nonce}`, endpoint: sharedService.url, authType: 'bearer', bearerToken: sharedToken,
      scopeDescription: '一次性假服务（共享凭据）', actor: 'U00008',
    })
    assert.equal(shared.status, 'healthy')
    sharedServerName = shared.mcp!.serverName
    sharedService.expose()

    // 个人授权的 Connector：管理端登记在 UA-S1b，这里直接写表。
    personalConnector = { id: `connector-mcp-ua-${nonce}`, serverName: `ua_${nonce}` }
    await database`
      insert into connectors (
        id, tenant_id, key, name, connector_type, credential_ref_id, status, created_by,
        system, protocol, endpoint, auth_type, scope_description, updated_at
      ) values (
        ${personalConnector.id}, ${tenantId}, ${personalConnector.serverName}, ${`UA 我的事项 ${nonce}`}, 'mcp', null, 'healthy', 'U00008',
        'MCP', 'mcp', ${personalService.url}, 'user_token', '按员工本人在该系统中的权限', now()
      )
    `
    await database`
      insert into mcp_connector_profiles (tenant_id, connector_id, server_name, approval_status)
      values (${tenantId}, ${personalConnector.id}, ${personalConnector.serverName}, 'approved')
    `
    await authorize(employees.alice, tokens.alice)
    await authorize(employees.bob, tokens.bob)
    await authorize(employees.dave, tokens.dave)
    await authorize(employees.erin, `ua-erin-revoked-${nonce}`)
    scope = { mode: 'selected', connectorIds: [personalConnector.id, shared.id] }
  })

  after(async () => {
    await orchestration?.close().catch(() => undefined)
    await runtime?.close().catch(() => undefined)
    execution?.containers.close()
    await gateway?.stop().catch(() => undefined)
    if (modelUpstream) await new Promise<void>(resolveClose => modelUpstream.close(() => resolveClose()))
    await personalService?.close()
    await sharedService?.close()
    await disposable?.dispose()
    if (directory) await rm(directory, { recursive: true, force: true })
  })

  /** 员工保存个人 Token：保存与校验另有集成测试，这里直接写表。 */
  async function authorize(userId: string, token: string) {
    const credentialRefId = `credential-mcp-user-${randomUUID()}`
    await disposable.client.begin(async transaction => {
      await transaction`
        insert into credential_refs (id, tenant_id, backend, external_ref, status, last_verified_at, updated_by)
        values (${credentialRefId}, ${tenantId}, 'postgres-encrypted', ${credentialRefId}, 'configured', now(), ${userId})
      `
      await secrets.create(transaction, { tenantId, credentialRefId, bearerToken: token, actorId: userId })
      await transaction`
        insert into mcp_user_authorizations (tenant_id, connector_id, user_id, status, credential_ref_id)
        values (${tenantId}, ${personalConnector.id}, ${userId}, 'active', ${credentialRefId})
      `
    })
  }

  async function publishedAgent(suffix: string) {
    const id = `agent-ua-${suffix}-${nonce}`
    const created = await agents.createAgent({
      id, name: `UA P1 ${suffix}`, description: '一次性核对员工个人授权。', owner: employees.alice, department: '验收',
      visibility: { all: true }, executionRoleIds: ['role-employee'], executionDataScopes: ['workspace:authorized'],
      welcomeMessage: '', examplePrompts: ['查一下我的事项'],
      systemPrompt: '你是一次性验收助手。按用户要求调用查询工具并简短回答。', workInstructions: '', skills: [], mcpScope: scope,
      maxOutputBytes: 65536, maxToolCalls: 12, timeoutSeconds: 180, changeSummary: 'UA P1', actor: 'U00008',
    })
    await disposable.client`
      update agent_versions set status = 'published', published_at = now(), published_by = 'U00008'
       where tenant_id = ${tenantId} and id = ${created.version.id} and status = 'draft'
    `
    await disposable.client`
      update agents set status = 'published', active_version_id = ${created.version.id}, draft_version_id = null
       where tenant_id = ${tenantId} and id = ${id}
    `
    return created
  }

  async function personalWorkspaceOf(userId: string) {
    const [row] = await disposable.client<{ id: string }[]>`
      select id from workspaces where tenant_id = ${tenantId} and workspace_type = 'personal' and created_by = ${userId}
    `
    assert.ok(row, 'the personal workspace is created with the user')
    return row.id
  }

  function mark() {
    return { personal: personalService.requests.length, shared: sharedService.requests.length, model: modelRequests.length }
  }

  /** 等运行结束并汇总本次运行期间的观察：假服务收到的请求、模型看到的工具与工具结果、跳过记录、固定的连接。 */
  async function finish(runId: string, since: ReturnType<typeof mark>, expected: 'succeeded' | 'failed' = 'succeeded') {
    const deadline = Date.now() + 240_000
    let status = ''
    while (Date.now() < deadline) {
      status = (await runs.getRun(tenantId, runId))?.status ?? ''
      if (['succeeded', 'failed', 'cancelled'].includes(status)) break
      await new Promise(resolveWait => setTimeout(resolveWait, 500))
    }
    const [attempt] = await disposable.client<{ id: string; manifest: { mcp_connections?: Array<{ connector_id: string }> }; errorCode: string | null }[]>`
      select id, manifest, error_code as "errorCode" from run_attempts where tenant_id = ${tenantId} and run_id = ${runId} order by attempt_no desc limit 1
    `
    if (expected === 'failed') assert.equal(status, 'failed')
    else assert.equal(status, 'succeeded', `run ${runId} did not succeed: ${attempt?.errorCode ?? 'no error code'}`)
    const skips = await disposable.client<{ connectorId: string; reason: string }[]>`
      select connector_id as "connectorId", reason from mcp_attempt_skips where tenant_id = ${tenantId} and attempt_id = ${attempt!.id}
    `
    const seen = modelRequests.slice(since.model)
    const offered = new Set(seen.flatMap(request => request.tools))
    return {
      attemptId: attempt!.id,
      errorCode: attempt!.errorCode,
      modelRequests: seen.length,
      serialized: JSON.stringify(attempt!.manifest),
      pinned: (attempt!.manifest.mcp_connections ?? []).map(connection => connection.connector_id).sort(),
      personalRequests: personalService.requests.slice(since.personal),
      sharedRequests: sharedService.requests.slice(since.shared),
      offered: (server: string, tool: string) => offered.has(`mcp__${server}__${tool}`),
      /** 每次模型请求中系统提示列出的 MCP Server（去重后的各种列法）。 */
      mcpServerLists: [...new Set(seen.map(request => request.mcpServerLine))]
        .map(line => line.replace(/^MCP Server：/, '').split('、')),
      toolResults: seen.flatMap(request => request.toolResults).join('\n'),
      skips: Object.fromEntries(skips.map(row => [row.connectorId, row.reason])),
    }
  }

  async function conversation(userId: string, workspaceId: string, agent: Awaited<ReturnType<typeof publishedAgent>>, key: string, memberId?: string) {
    const session = await orchestration.createSession({ userId, workspaceId, title: `UA P1 ${key}`, agentVersionId: agent.version.id })
    const run = await orchestration.startRun({
      userId, sessionId: session.id, prompt: '查一下我的事项和公告。', idempotencyKey: `ua-${key}-${nonce}`,
      ...(memberId ? { workspaceAgentMemberId: memberId } : {}),
    })
    assert.ok(run)
    return run.id
  }

  it('两名员工在个人空间各用自己的 Token：拿到各自的数据，个人授权的服务全部工具开放，共享凭据的服务照旧逐工具确认', async () => {
    const agent = await publishedAgent('personal')
    for (const [name, other] of [['alice', 'bob'], ['bob', 'alice']] as const) {
      const since = mark()
      const result = await finish(await conversation(employees[name], await personalWorkspaceOf(employees[name]), agent, `personal-${name}`), since)
      assert.deepEqual(result.pinned, [personalConnector.id, scope.connectorIds![1]!].sort())
      assert.ok(result.offered(personalConnector.serverName, PERSONAL_LIST))
      assert.ok(result.offered(personalConnector.serverName, PERSONAL_EXTRA), 'tools of a personal server are offered without a confirmed list')
      assert.ok(result.offered(sharedServerName, SHARED_LIST))
      assert.equal(result.offered(sharedServerName, SHARED_EXTRA), false, 'an unconfirmed tool of a shared server stays hidden')
      assert.match(result.toolResults, new RegExp(`${name}-item-1`))
      assert.doesNotMatch(result.toolResults, new RegExp(`${other}-item`))
      const calls = result.personalRequests.filter(request => request.method === 'tools/call')
      assert.ok(calls.length >= 1 && calls.every(request => request.token === tokens[name]), 'every personal call carries this employee\'s own token')
      assert.ok(calls.every(request => request.session), 'DSH works with the stateful service through its session id')
      assert.deepEqual(result.mcpServerLists, [[personalConnector.serverName, sharedServerName].sort()])
      assert.ok(result.personalRequests.some(request => request.method === 'ping' && request.status === 400), 'the start check pings once (a stateful 400 passes)')
      assert.deepEqual(result.skips, {})
      assert.ok(!result.serialized.includes(tokens[name]), 'the token is never persisted in the Manifest')
      const audits = await disposable.client<{ actorUserId: string; authType: string }[]>`
        select actor_user_id as "actorUserId", auth_type as "authType" from mcp_invocation_audits
         where tenant_id = ${tenantId} and attempt_id = ${result.attemptId} and connector_id = ${personalConnector.id}
      `
      assert.ok(audits.length >= 1 && audits.every(row => row.actorUserId === employees[name] && row.authType === 'user_token'))
    }
  })

  it('未授权、对方已撤销、检查通过后启动时被拒：运行都成功，只是没有个人授权服务的工具', async () => {
    const agent = await publishedAgent('skipped')
    const cases = [
      { name: 'carol', skip: 'not_authorized', pinged: false, listed: false },
      { name: 'erin', skip: 'needs_reauth', pinged: true, listed: false },
      { name: 'dave', skip: 'unavailable', pinged: true, listed: true },
    ] as const
    for (const item of cases) {
      const userId = employees[item.name]
      const since = mark()
      const result = await finish(await conversation(userId, await personalWorkspaceOf(userId), agent, `skipped-${item.name}`), since)
      assert.equal(result.offered(personalConnector.serverName, PERSONAL_LIST), false, `${item.name} gets no personal tools`)
      // 启动前就跳过的服务不出现在系统提示的能力边界里；DSH 启动时才被拒的，系统提示已随进程固定，仍会列出。
      assert.deepEqual(result.mcpServerLists, [!item.listed ? [sharedServerName] : [personalConnector.serverName, sharedServerName].sort()])
      assert.ok(result.offered(sharedServerName, SHARED_LIST), 'the shared server still loads')
      assert.match(result.toolResults, /notice-public-1/)
      assert.deepEqual(result.skips, { [personalConnector.id]: item.skip })
      assert.equal(result.personalRequests.some(request => request.method === 'ping'), item.pinged)
      assert.equal(result.personalRequests.some(request => request.method === 'tools/call'), false)
    }
    // 对方撤销：标为需要重新授权，下一次运行不再发请求。
    const [erin] = await disposable.client<{ status: string }[]>`
      select status from mcp_user_authorizations where tenant_id = ${tenantId} and connector_id = ${personalConnector.id} and user_id = ${employees.erin}
    `
    assert.equal(erin?.status, 'needs_reauth')
    // 检查通过、建立会话时被拒（failOnStartupError: false）：DSH 确实尝试过连接，Attempt 没有失败，授权不变。
    assert.ok(personalService.requests.some(request => request.token === tokens.dave && request.method === 'initialize' && request.status === 401))
  })

  it('服务响应较慢：等个人授权与共享凭据的服务都连上才发出问题，首个模型请求就带上它们的工具', async () => {
    const agent = await publishedAgent('slow')
    // 握手与列工具要多次往返；不等连接时首个模型请求早已发出。
    personalService.slowDown(1_200)
    sharedService.slowDown(1_200)
    try {
      const since = mark()
      const result = await finish(await conversation(employees.alice, await personalWorkspaceOf(employees.alice), agent, 'slow'), since)
      const [first] = modelRequests.slice(since.model)
      assert.ok(first?.tools.includes(`mcp__${personalConnector.serverName}__${PERSONAL_LIST}`))
      assert.ok(first?.tools.includes(`mcp__${sharedServerName}__${SHARED_LIST}`))
      assert.match(result.toolResults, /alice-item-1/)
      assert.match(result.toolResults, /notice-public-1/)
      assert.deepEqual(result.skips, {})
    } finally {
      personalService.slowDown(0)
      sharedService.slowDown(0)
    }
  })

  it('服务一直连不上：个人授权的记为本次没有使用并继续，共享凭据的让运行失败且不发出模型请求', async () => {
    const agent = await publishedAgent('hanging')
    const start = async (key: string) => conversation(employees.alice, await personalWorkspaceOf(employees.alice), agent, key)
    personalService.slowDown(60_000)
    try {
      const since = mark()
      const result = await finish(await start('hanging-personal'), since)
      assert.equal(result.offered(personalConnector.serverName, PERSONAL_LIST), false)
      assert.match(result.toolResults, /notice-public-1/)
      assert.deepEqual(result.skips, { [personalConnector.id]: 'unavailable' })
    } finally {
      personalService.slowDown(0)
    }
    sharedService.slowDown(60_000)
    try {
      const since = mark()
      const result = await finish(await start('hanging-shared'), since, 'failed')
      assert.equal(result.errorCode, 'CONNECTOR_TIMEOUT')
      assert.equal(result.modelRequests, 0)
    } finally {
      sharedService.slowDown(0)
    }
    sharedService.reject(true)
    try {
      const since = mark()
      const result = await finish(await start('rejected-shared'), since, 'failed')
      assert.equal(result.errorCode, 'CONNECTOR_UNAVAILABLE')
      assert.equal(result.modelRequests, 0)
    } finally {
      sharedService.reject(false)
    }
  })

  it('项目空间的对话、主动任务不加载个人授权的 Connector；个人空间的定时任务加载', async () => {
    const agent = await publishedAgent('scenes')
    const member = await agentMembers.addAgentMember(projectWorkspace, agent.agent.id, employees.alice, ['role-employee'])

    let since = mark()
    let result = await finish(await conversation(employees.alice, projectWorkspace, agent, 'project', member.id), since)
    assert.deepEqual(result.pinned, [scope.connectorIds![1]])
    assert.deepEqual(result.personalRequests, [], 'a project-space run never presents the employee\'s token')
    assert.ok(result.offered(sharedServerName, SHARED_LIST))

    const routine = await routines.create('U00008', {
      agentId: agent.agent.id, agentVersionId: agent.version.id, workspaceId: projectWorkspace, recipientUserId: employees.alice,
      name: 'UA P1 主动任务', schedule: { kind: 'manual', timezone: 'Asia/Shanghai' }, inputTemplate: { prompt: '查一下事项并提醒接收人。' },
    })
    await routines.enable('U00008', agent.agent.id, routine.id, { expectedRevision: routine.revision })
    since = mark()
    const proactive = await routines.runNow('U00008', agent.agent.id, routine.id, `ua-routine-${nonce}`)
    assert.equal(proactive.admissionStatus, 'accepted')
    result = await finish(proactive.runId!, since)
    assert.deepEqual(result.pinned, [scope.connectorIds![1]])
    assert.deepEqual(result.personalRequests, [], 'an agent routine never loads a personal connector (UA3)')

    const automation = await automations.create(employees.alice, {
      name: 'UA P1 个人定时', agentId: agent.agent.id, workspaceId: await personalWorkspaceOf(employees.alice),
      schedule: { kind: 'manual', timezone: 'Asia/Shanghai' }, inputTemplate: { prompt: '查一下我的事项。' },
    })
    await automations.enable(employees.alice, automation.id)
    since = mark()
    const scheduled = await automations.runNow(employees.alice, automation.id, `ua-automation-${nonce}`)
    assert.equal(scheduled.admissionStatus, 'accepted')
    result = await finish(scheduled.runId!, since)
    assert.match(result.toolResults, /alice-item-1/)
    assert.ok(result.personalRequests.some(request => request.method === 'tools/call' && request.token === tokens.alice))
  })

  it('发布验证：操作人本人授权后加载该 Connector，工具调用由 DSH 返回 trial_only', async () => {
    // 发布验证由有 Agent 管理权限的平台管理员发起（种子数据中的 U00008），用操作人本人的 Token（UA7）。
    await authorize('U00008', tokens.trial)
    const agent = await publishedAgent('trial')
    const session = { id: `admin-session-ua-${nonce}` }
    await disposable.client`
      insert into sessions (id, tenant_id, created_by, title, status, audience, workspace_id, agent_version_id)
      values (${session.id}, ${tenantId}, 'U00008', 'UA P1 发布验证', 'active', 'admin', null, null)
    `
    const since = mark()
    const { runId } = await orchestration.startReleaseTrialCase({
      userId: 'U00008', sessionId: session.id, agentVersionId: agent.version.id, message: '查一下事项。', idempotencyKey: `ua-trial-${nonce}`,
    })
    const result = await finish(runId, since)
    assert.ok(result.offered(personalConnector.serverName, PERSONAL_LIST))
    assert.match(result.toolResults, /trial_only/)
    assert.ok(result.personalRequests.some(request => request.method === 'ping' && request.token === tokens.trial))
    assert.equal(result.personalRequests.some(request => request.method === 'tools/call'), false, 'no tool call reaches the service')
  })
})
