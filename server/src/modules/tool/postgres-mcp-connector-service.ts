import { tenantId } from '../../domain/tenant.ts'
import { createHash, randomUUID } from 'node:crypto'
import { isIP } from 'node:net'

import { addressScope } from '../../infrastructure/network-address.ts'

import type { AgentMcpScope, ConnectorDefinition, McpConnectionTestResult, McpConnectorDeletionResult, McpInvocationAudit, McpReconciliationItem, McpReconciliationPage, McpSkipReason, RegisterMcpConnectorInput, TestMcpConnectionInput } from '../../domain/types.ts'
import type { DatabaseClient, DatabaseTransaction } from '../../infrastructure/postgres/database.ts'
import type { AuditTrail } from '../../domain/audit-trail.ts'
import { authorizationDenied } from '../../domain/authorization-errors.ts'
import { RequestError, invalidRequest, notFound, stateConflict } from '../../domain/request-errors.ts'
import { isPersonalMcpAuthType, type AgentRuntimePort, type McpAuthType, type McpConnectionSnapshot, type McpRuntimeConnection, type RuntimeManifest } from '../runtime/runtime-types.ts'
import { probeMcpAuthentication, type McpProbeFetch } from './mcp-authentication-probe.ts'
import { createMcpServerName, insertPersonalMcpConnector, invalidMcpConnectionInput, requireMcpEndpoint, requirePersonalMcpConnector } from './mcp-personal-connector.ts'
import { normalizeAgentMcpScope } from './agent-mcp-scope.ts'
import { mcpCapabilityDigest, mergeMcpCapabilities, normalizeMcpCapabilities, pendingMcpCapabilities, type McpCapability } from './mcp-capabilities.ts'
import type { McpOAuthAuthorization, McpOAuthGrantToRevoke, PostgresMcpOAuthService } from './mcp-oauth-service.ts'
import { normalizeBearerToken, type PostgresEncryptedCredentialStore } from './postgres-encrypted-credential-store.ts'
import { requireAdminModuleActor } from '../authorization/admin-actor.ts'


/** Agent 与运行编排使用的 MCP 端口：调用方传入 Agent Version 的使用范围，MCP 模块不读取 Agent 表。 */
export interface McpScopePort {
  /** 传入事务时在该事务内以 `for share` 锁住选定连接器，防止并发删除与调用方的写入交错。 */
  validateSelection(connectorIds: readonly string[], transaction?: DatabaseTransaction): Promise<void>
  /**
   * `personal`（MCP 员工个人授权方案 5.4）：本次运行是否加载员工个人授权的 Connector。为 false 时略过它们；
   * 为 true 时只要求已启用并固定进快照，是否加载由 Worker 启动时按员工的授权决定。缺省（发布检查）同 true。
   */
  resolveConnections(scope: AgentMcpScope | null | undefined, options?: { personal: boolean }): Promise<McpConnectionSnapshot[]>
  assertPinnedConnections(pins: readonly McpConnectionSnapshot[]): Promise<void>
}

interface McpConnectorRow {
  id: string
  name: string
  status: ConnectorDefinition['status']
  endpoint: string
  authType: string
  credentialBackend: string | null
  scopeDescription: string
  latencyMs: number | null
  lastCheckedAt: Date | null
  lastHealthMessage: string | null
  lastHealthCheckedAt: Date | null
  createdAt: Date
  createdBy: string
  updatedAt: Date
  serverName: string
  approvalStatus: NonNullable<ConnectorDefinition['mcp']>['approvalStatus']
  capabilityDigest: string | null
  approvedDigest: string | null
  capabilitySnapshot: McpCapability[]
  approvedSnapshot: McpCapability[]
  discoveredAt: Date | null
  reviewedAt: Date | null
  reviewedBy: string | null
  tokenInstructions: string
  authorizedUserCount: number
  oauth: {
    registration: 'dynamic' | 'manual'; clientId: string; scopes: string[]; redirectUri: string
    /** issuer、授权、令牌、注册、撤销地址，只用于判断是否含 HTTP。 */
    addresses: Array<string | null>
  } | null
}

interface CredentialRevision {
  credentialRefId: string | null
  credentialBackend: string | null
  credentialVersion: number | null
}

interface RuntimeConnectionRow {
  connectorId: string
  /** 运行期 422 需要向用户指明是哪个连接器。 */
  connectorName: string
  serverName: string
  endpoint: string
  authType: McpAuthType
  approvedDigest: string | null
  approvedSnapshot: McpCapability[]
  connectorStatus: ConnectorDefinition['status']
  credentialRefId: string | null
  credentialStatus: string | null
  credentialBackend: string | null
  credentialVersion: number | null
}

/** 启用探测前固定的连接器配置；成功后逐项比对，防止用旧探测结果覆盖并发变更。 */
interface EnableConfigSnapshot {
  connectorName: string
  connectorStatus: ConnectorDefinition['status']
  endpoint: string
  authType: string
  connectorUpdatedAt: number
  credentialRefId: string | null
  credentialBackend: string | null
  credentialStatus: string | null
  credentialVersion: number | null
  profileServerName: string
  approvalStatus: NonNullable<ConnectorDefinition['mcp']>['approvalStatus']
  capabilityDigest: string | null
  approvedDigest: string | null
  capabilitySnapshot: McpCapability[]
  approvedSnapshot: McpCapability[]
  capabilitySnapshotDigest: string
  approvedSnapshotDigest: string
  profileUpdatedAt: number
}

interface EnableConnectorRow {
  connectorName: string
  connectorStatus: ConnectorDefinition['status']
  endpoint: string
  authType: string
  connectorUpdatedAt: Date
  credentialRefId: string | null
  credentialBackend: string | null
  credentialStatus: string | null
  credentialVersion: number | null
}

interface EnableProfileRow {
  serverName: string
  approvalStatus: NonNullable<ConnectorDefinition['mcp']>['approvalStatus']
  capabilityDigest: string | null
  approvedDigest: string | null
  capabilitySnapshot: McpCapability[]
  approvedSnapshot: McpCapability[]
  profileUpdatedAt: Date
}

interface ConnectorDiscovery {
  status: 'healthy' | 'offline'
  message: string
  latencyMs: number
  capabilities?: McpCapability[]
}

const CONFIG_CHANGED_MESSAGE = '连接器配置或状态已变化，请重新检查'
const CAPABILITY_CHANGED_MESSAGE = '能力清单已变化，请先重新检查并确认'

interface PersonalAuthorizationRow extends McpOAuthAuthorization {
  connectorId: string
  status: 'active' | 'needs_reauth'
}

export class PostgresMcpConnectorService implements McpScopePort {
  private readonly database: DatabaseClient
  private readonly runtime?: AgentRuntimePort
  private readonly operations?: AuditTrail
  private readonly credentialSecrets?: PostgresEncryptedCredentialStore
  private readonly probeOptions: { fetch?: McpProbeFetch; timeoutMs?: number }
  private readonly oauth?: PostgresMcpOAuthService
  private readonly oauthCallbackUrl?: string
  private readonly oauthAllowInternalHttp: boolean

  constructor(
    database: DatabaseClient,
    runtime?: AgentRuntimePort,
    operations?: AuditTrail,
    credentialSecrets?: PostgresEncryptedCredentialStore,
    /** 认证判定（5.4）的请求实现与超时；只有测试替换。 */
    probeOptions: { fetch?: McpProbeFetch; timeoutMs?: number } = {},
    /** 员工 OAuth（5.3）；未配置凭据主密钥时没有。 */
    oauth?: PostgresMcpOAuthService,
    /** 当前的 OAuth 回调地址（UA18）；与登记时不同的，提示管理员更新。 */
    oauthCallbackUrl?: string,
    /** 内网 HTTP 开关（UA22），只用于管理端“HTTP 授权”标注。 */
    oauthAllowInternalHttp = false,
  ) {
    this.database = database
    this.runtime = runtime
    this.operations = operations
    this.credentialSecrets = credentialSecrets
    this.probeOptions = probeOptions
    this.oauth = oauth
    this.oauthCallbackUrl = oauthCallbackUrl
    this.oauthAllowInternalHttp = oauthAllowInternalHttp
  }

  /* ---------- 管理端 ---------- */

  async getMcpConnectors(): Promise<ConnectorDefinition[]> {
    const rows = await this.database<McpConnectorRow[]>`
      select c.id, c.name, c.status, c.endpoint, c.auth_type as "authType",
             cr.backend as "credentialBackend", c.scope_description as "scopeDescription",
             c.latency_ms as "latencyMs", c.last_checked_at as "lastCheckedAt", hc.message as "lastHealthMessage", hc.checked_at as "lastHealthCheckedAt",
             c.created_at as "createdAt", creator.display_name as "createdBy", c.updated_at as "updatedAt",
             p.server_name as "serverName", p.approval_status as "approvalStatus",
             p.capability_digest as "capabilityDigest", p.approved_digest as "approvedDigest",
             p.capability_snapshot as "capabilitySnapshot", p.approved_snapshot as "approvedSnapshot",
             p.discovered_at as "discoveredAt", p.reviewed_at as "reviewedAt", reviewer.display_name as "reviewedBy",
             p.token_instructions as "tokenInstructions",
             (select count(*)::int from mcp_user_authorizations ua
               where ua.tenant_id = c.tenant_id and ua.connector_id = c.id) as "authorizedUserCount",
             case when o.connector_id is not null then jsonb_build_object(
               'registration', o.registration, 'clientId', o.client_id, 'scopes', to_jsonb(o.scopes), 'redirectUri', o.redirect_uri,
               'addresses', jsonb_build_array(o.issuer, o.authorization_endpoint, o.token_endpoint, o.registration_endpoint, o.revocation_endpoint)
             ) end as oauth
        from connectors c
        join mcp_connector_profiles p on p.tenant_id = c.tenant_id and p.connector_id = c.id
        join users creator on creator.tenant_id = c.tenant_id and creator.id = c.created_by
        left join users reviewer on reviewer.tenant_id = p.tenant_id and reviewer.id = p.reviewed_by
        left join credential_refs cr on cr.tenant_id = c.tenant_id and cr.id = c.credential_ref_id
        left join mcp_oauth_clients o on o.tenant_id = c.tenant_id and o.connector_id = c.id
        left join lateral (
          select message, checked_at from connector_health_checks
           where tenant_id = c.tenant_id and connector_id = c.id
           order by checked_at desc, id desc limit 1
        ) hc on true
       where c.tenant_id = ${tenantId} and c.protocol = 'mcp' and c.deleted_at is null
       order by c.name
    `
    return rows.map(row => toConnectorDefinition(row, this.oauthCallbackUrl, this.oauthAllowInternalHttp))
  }

  async testMcpConnection(input: TestMcpConnectionInput): Promise<McpConnectionTestResult> {
    const actor = await requireAdminModuleActor(this.database, input.actor, 'connector', 'write')
    try {
      const inspected = await this.inspectRegistrationInput(input)
      await this.audit(
        actor.id,
        'connector.mcp.test',
        `mcp-test-${createHash('sha256').update(inspected.endpoint).digest('hex').slice(0, 16)}`,
        'success',
        `MCP 连通测试通过；通过 DSH 发现 ${inspected.capabilities.length} 个 Tool`,
      )
      return {
        status: 'reachable',
        endpoint: inspected.endpoint,
        latencyMs: inspected.latencyMs,
        capabilityCount: inspected.capabilities.length,
        capabilities: inspected.capabilities,
      }
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : 'MCP 连通测试失败'
      await this.audit(actor.id, 'connector.mcp.test', 'mcp-test-failed', 'failed', message)
      if (isTypedServiceError(cause)) throw cause
      throw new RequestError(503, 'MCP_CONNECTION_TEST_FAILED', message)
    }
  }

  /** 登记前再次通过 DSH 发现；登记时看到的完整清单即为首个生效清单。 */
  async registerMcpConnector(input: RegisterMcpConnectorInput): Promise<ConnectorDefinition> {
    const actor = await requireAdminModuleActor(this.database, input.actor, 'connector', 'write')
    const id = `connector-mcp-${randomUUID()}`
    if (!input.scopeDescription.trim()) throw stateConflict('整体权限范围不能为空')
    if (input.authType === 'user_token') return this.registerUserTokenConnector(input, actor.id)
    if (input.tokenInstructions) throw invalidMcpConnectionInput('只有员工个人 Token 的 MCP 可以填写获取 Token 的方法')
    const inspected = await this.inspectRegistrationInput({ ...input, authType: input.authType }, id)
    const digest = mcpCapabilityDigest(inspected.capabilities)

    await this.database.begin(async transaction => {
      let credentialId: string | null = null
      if (input.authType === 'bearer') {
        credentialId = `credential-mcp-${randomUUID()}`
        await transaction`
          insert into credential_refs (id, tenant_id, backend, external_ref, status, last_verified_at, updated_by)
          values (${credentialId}, ${tenantId}, 'postgres-encrypted', ${credentialId}, 'configured', now(), ${actor.id})
        `
        await this.credentialSecrets!.create(transaction, {
          tenantId, credentialRefId: credentialId, bearerToken: input.bearerToken!, actorId: actor.id,
        })
      }
      await transaction`
        insert into connectors (
          id, tenant_id, key, name, connector_type, credential_ref_id, status, created_by,
          system, protocol, endpoint, auth_type, scope_description,
          latency_ms, last_checked_at, updated_at
        ) values (
          ${id}, ${tenantId}, ${inspected.serverName}, ${input.name.trim()}, 'mcp', ${credentialId}, 'healthy', ${actor.id},
          'MCP', 'mcp', ${inspected.endpoint}, ${input.authType}, ${input.scopeDescription.trim()},
          ${inspected.latencyMs}, now(), now()
        )
      `
      await transaction`
        insert into mcp_connector_profiles (
          tenant_id, connector_id, server_name, approval_status,
          capability_digest, capability_snapshot, approved_digest, approved_snapshot,
          reviewed_by, reviewed_at, discovered_at, updated_at
        ) values (
          ${tenantId}, ${id}, ${inspected.serverName}, 'approved',
          ${digest}, ${transaction.json(asJson(inspected.capabilities))},
          ${digest}, ${transaction.json(asJson(inspected.capabilities))},
          ${actor.id}, now(), now(), now()
        )
      `
      await this.insertHealthCheck(transaction, id, 'healthy', inspected.latencyMs,
        `已通过 DSH 发现并生效 ${inspected.capabilities.length} 个 MCP Tool`, actor.id)
    })
    await this.audit(actor.id, 'connector.mcp.register', id, 'success', `连通复核通过并登记 MCP Connector；生效 ${inspected.capabilities.length} 个 Tool`)
    return this.requireConnector(id)
  }

  /** 员工个人 Token（方案 5.5）：不连接服务，直接登记。员工 OAuth 的登记见 `PostgresMcpOAuthClientService`。 */
  private async registerUserTokenConnector(input: RegisterMcpConnectorInput, actorId: string): Promise<ConnectorDefinition> {
    const connector = requirePersonalMcpConnector(input)
    if (input.bearerToken) throw invalidMcpConnectionInput('员工个人 Token 的 MCP 不能提交共享 Token')
    const tokenInstructions = normalizeTokenInstructions(input.tokenInstructions ?? '')
    await this.database.begin(transaction =>
      insertPersonalMcpConnector(transaction, connector, { authType: 'user_token', tokenInstructions, actorId }))
    await this.audit(actorId, 'connector.mcp.register', connector.id, 'success', '登记员工个人 Token 的 MCP Connector；员工各自授权后开放其全部工具')
    return this.requireConnector(connector.id)
  }

  /** 修改员工获取 Token 的方法（UA10）；只对员工个人 Token 的 Connector 有效。 */
  async updateMcpTokenInstructions(input: { connectorId: string; tokenInstructions: string; actor: string }): Promise<ConnectorDefinition> {
    const actor = await requireAdminModuleActor(this.database, input.actor, 'connector', 'write')
    const tokenInstructions = normalizeTokenInstructions(input.tokenInstructions)
    const [updated] = await this.database<{ id: string }[]>`
      update mcp_connector_profiles p
         set token_instructions = ${tokenInstructions}, updated_at = now()
        from connectors c
       where p.tenant_id = ${tenantId} and p.connector_id = ${input.connectorId}
         and c.tenant_id = p.tenant_id and c.id = p.connector_id
         and c.protocol = 'mcp' and c.auth_type = 'user_token' and c.deleted_at is null
      returning p.connector_id as id
    `
    if (!updated) throw notFound('目标不是员工个人 Token 的 MCP Connector')
    await this.audit(actor.id, 'connector.mcp.token_instructions', input.connectorId, 'success', '修改员工获取 Token 的方法')
    return this.requireConnector(input.connectorId)
  }

  /**
   * 编辑名称与上游权限说明（方案 5.6，UA19～UA21）。四种认证方式相同；服务名、凭据、员工授权、清单、
   * 健康与启停状态都不变，运行快照不含名称与说明，因此不影响运行。服务地址与认证方式不能改（UA20）。
   */
  async updateMcpConnector(input: { connectorId: string; changes: Record<string, unknown>; actor: string }): Promise<ConnectorDefinition> {
    const actor = await requireAdminModuleActor(this.database, input.actor, 'connector', 'write')
    const changes = input.changes && typeof input.changes === 'object' && !Array.isArray(input.changes) ? input.changes : {}
    const unsupported = Object.keys(changes).filter(key => key !== 'name' && key !== 'scopeDescription')
    if (unsupported.length) throw invalidMcpConnectionInput('只能修改名称与上游权限说明；服务地址或认证方式变了请新增连接器')
    const name = typeof changes['name'] === 'string' ? changes['name'].trim() : ''
    if (!name) throw invalidMcpConnectionInput('连接器名称不能为空')
    const scopeDescription = typeof changes['scopeDescription'] === 'string' ? changes['scopeDescription'].trim() : ''
    if (!scopeDescription) throw invalidMcpConnectionInput('上游权限说明不能为空')
    const result = await this.database.begin(async transaction => {
      const [current] = await transaction<{ name: string; scopeDescription: string }[]>`
        select name, scope_description as "scopeDescription" from connectors
         where tenant_id = ${tenantId} and id = ${input.connectorId} and protocol = 'mcp' and deleted_at is null
         for update
      `
      if (!current) throw notFound('MCP Connector 不存在或已删除')
      const nameChanged = current.name !== name
      const descriptionChanged = current.scopeDescription !== scopeDescription
      if (nameChanged || descriptionChanged) {
        await transaction`
          update connectors set name = ${name}, scope_description = ${scopeDescription}, updated_at = now()
           where tenant_id = ${tenantId} and id = ${input.connectorId}
        `
      }
      return { previousName: current.name, nameChanged, descriptionChanged }
    })
    if (result.nameChanged || result.descriptionChanged) {
      const parts = [
        ...(result.nameChanged ? [`名称：${result.previousName} → ${name}`] : []),
        ...(result.descriptionChanged ? ['上游权限说明已修改'] : []),
      ]
      await this.audit(actor.id, 'connector.mcp.update', input.connectorId, 'success', `编辑 MCP Connector；${parts.join('；')}`)
    }
    return this.requireConnector(input.connectorId)
  }

  /**
   * 重新发现能力。名称与输入 Schema 未变的 Tool 继续生效（描述随之更新），远端删除的
   * Tool 立即下线；新增或 Schema 变化的 Tool 进入待确认，须管理员确认后才生效。
   */
  async checkMcpConnector(input: { connectorId: string; actor: string }): Promise<ConnectorDefinition> {
    const actor = await requireAdminModuleActor(this.database, input.actor, 'connector', 'write')
    // 员工个人授权的 Connector 没有共享凭据与能力清单可检查（方案 5.5），直接拒绝，不写健康记录。
    const [target] = await this.database<{ authType: string }[]>`
      select auth_type as "authType" from connectors
       where tenant_id = ${tenantId} and id = ${input.connectorId} and protocol = 'mcp' and deleted_at is null
    `
    if (target && isPersonalMcpAuthType(target.authType)) {
      throw stateConflict('员工个人授权的 MCP Connector 不做检查：员工各自授权时校验自己的凭据')
    }
    const checkedCredential = await this.readCredentialRevision(this.database, input.connectorId)
    const discovery = await this.discoverConnector(input.connectorId)
    const { status, latencyMs } = discovery
    let message = discovery.message
    const discovered = discovery.capabilities

    await this.database.begin(async transaction => {
      const [connector] = await transaction<{ status: ConnectorDefinition['status'] }[]>`
        select status from connectors
         where tenant_id = ${tenantId} and id = ${input.connectorId} and protocol = 'mcp' and deleted_at is null
         for update
      `
      if (!connector) throw notFound(`MCP Connector 不存在：${input.connectorId}`)
      const currentCredential = await this.readCredentialRevision(transaction, input.connectorId)
      if (!sameCredentialRevision(checkedCredential, currentCredential)) {
        await this.insertHealthCheck(transaction, input.connectorId, 'degraded', latencyMs,
          'MCP Bearer 凭据已在检查期间更新；本次旧凭据检查结果已丢弃，请重新检查', actor.id)
        return
      }
      if (discovered) {
        const [profile] = await transaction<{ approvedSnapshot: McpCapability[] }[]>`
          select approved_snapshot as "approvedSnapshot" from mcp_connector_profiles
           where tenant_id = ${tenantId} and connector_id = ${input.connectorId}
           for update
        `
        if (!profile) throw invalidRequest('MCP Connector 缺少治理配置')
        const { effective, pending } = mergeMcpCapabilities(profile.approvedSnapshot, discovered)
        await transaction`
          update mcp_connector_profiles
             set capability_snapshot = ${transaction.json(asJson(discovered))},
                 capability_digest = ${mcpCapabilityDigest(discovered)},
                 approved_snapshot = ${transaction.json(asJson(effective))},
                 approved_digest = ${mcpCapabilityDigest(effective)},
                 approval_status = ${pending.length ? 'changes_pending' : 'approved'},
                 discovered_at = now(), updated_at = now()
           where tenant_id = ${tenantId} and connector_id = ${input.connectorId}
        `
        message = pending.length
          ? `发现 ${discovered.length} 个 MCP Tool，已生效 ${effective.length} 个，${pending.length} 个待确认`
          : `MCP 能力清单已同步，共 ${effective.length} 个 Tool 生效`
      }
      const nextStatus = connector.status === 'disabled' ? 'disabled' : status
      if (connector.status === 'disabled') message = `${message}；连接器保持人工停用，需显式启用`
      await transaction`
        update connectors set status = ${nextStatus}, latency_ms = ${latencyMs},
                              last_checked_at = now(), updated_at = now()
         where tenant_id = ${tenantId} and id = ${input.connectorId}
      `
      await this.insertHealthCheck(transaction, input.connectorId, status, latencyMs, message, actor.id)
    })
    await this.audit(actor.id, 'connector.health.check', input.connectorId, status === 'offline' ? 'failed' : 'success', message)
    return this.requireConnector(input.connectorId)
  }

  /** 把当前发现清单整体确认为生效清单；清单已再次变化时返回冲突，要求刷新后再确认。 */
  async approveMcpCapabilities(input: { connectorId: string; capabilityDigest: string; actor: string }): Promise<ConnectorDefinition> {
    const actor = await requireAdminModuleActor(this.database, input.actor, 'connector', 'write')
    let approvedCount = 0
    await this.database.begin(async transaction => {
      const [profile] = await transaction<{ capabilityDigest: string | null; capabilitySnapshot: McpCapability[] }[]>`
        select p.capability_digest as "capabilityDigest", p.capability_snapshot as "capabilitySnapshot"
          from mcp_connector_profiles p
          join connectors c on c.tenant_id = p.tenant_id and c.id = p.connector_id
         where p.tenant_id = ${tenantId} and p.connector_id = ${input.connectorId}
           and c.protocol = 'mcp' and c.deleted_at is null
         for update of p
      `
      if (!profile) throw notFound(`MCP Connector 不存在：${input.connectorId}`)
      if (!profile.capabilityDigest || profile.capabilityDigest !== input.capabilityDigest) {
        throw stateConflict('MCP 能力清单已变化，请刷新后再确认')
      }
      approvedCount = profile.capabilitySnapshot.length
      await transaction`
        update mcp_connector_profiles
           set approved_snapshot = capability_snapshot, approved_digest = capability_digest,
               approval_status = 'approved', reviewed_by = ${actor.id}, reviewed_at = now(), updated_at = now()
         where tenant_id = ${tenantId} and connector_id = ${input.connectorId}
      `
    })
    await this.audit(actor.id, 'connector.mcp.capabilities.approve', input.connectorId, 'success', `确认 MCP 能力清单，共 ${approvedCount} 个 Tool 生效`)
    return this.requireConnector(input.connectorId)
  }

  /** 受控软删除：后续解析立即排除该连接器；独占密文删除，治理证据与调用审计保留。 */
  async deleteMcpConnector(input: { connectorId: string; actor: string }): Promise<McpConnectorDeletionResult> {
    const actor = await requireAdminModuleActor(this.database, input.actor, 'connector', 'write')
    let credentialDestroyed = false
    let personal = false
    let personalAuthorizations = 0
    let grants: McpOAuthGrantToRevoke[] = []
    await this.database.begin(async transaction => {
      const [connector] = await transaction<{ credentialRefId: string | null; authType: McpAuthType }[]>`
        select credential_ref_id as "credentialRefId", auth_type as "authType" from connectors
         where tenant_id = ${tenantId} and id = ${input.connectorId} and protocol = 'mcp' and deleted_at is null
         for update
      `
      if (!connector) throw notFound(`MCP Connector 不存在：${input.connectorId}`)
      await transaction`
        update connectors
           set status = 'disabled', credential_ref_id = null,
               deleted_at = now(), deleted_by = ${actor.id}, updated_at = now()
         where tenant_id = ${tenantId} and id = ${input.connectorId}
      `
      personal = isPersonalMcpAuthType(connector.authType)
      grants = await this.oauth?.collectGrants(transaction, { connectorId: input.connectorId }) ?? []
      // 5.2 作废：删除 Connector 时删除所有员工对它的个人授权（凭据引用级联删除密文与授权）。
      personalAuthorizations = (await transaction<{ id: string }[]>`
        delete from credential_refs cr
         using mcp_user_authorizations a
         where a.tenant_id = cr.tenant_id and a.credential_ref_id = cr.id
           and a.tenant_id = ${tenantId} and a.connector_id = ${input.connectorId}
        returning cr.id
      `).length
      // 员工 OAuth：登记的客户端、未完成的授权请求与 Client Secret 一并删除。
      await transaction`delete from mcp_oauth_authorization_requests where tenant_id = ${tenantId} and connector_id = ${input.connectorId}`
      const [client] = await transaction<{ clientSecretRefId: string | null }[]>`
        delete from mcp_oauth_clients where tenant_id = ${tenantId} and connector_id = ${input.connectorId}
        returning client_secret_ref_id as "clientSecretRefId"
      `
      if (client?.clientSecretRefId) await transaction`delete from credential_refs where tenant_id = ${tenantId} and id = ${client.clientSecretRefId}`
      if (connector.credentialRefId) {
        const deleted = await transaction<{ id: string }[]>`
          delete from credential_refs cr
           where cr.tenant_id = ${tenantId} and cr.id = ${connector.credentialRefId}
             and not exists (
               select 1 from connectors c where c.tenant_id = cr.tenant_id and c.credential_ref_id = cr.id
             )
          returning id
        `
        credentialDestroyed = deleted.length > 0
      }
    })
    void this.oauth?.revokeGrants(grants, actor.id)
    await this.audit(actor.id, 'connector.mcp.delete', input.connectorId, 'success',
      `删除 MCP Connector；所有 Agent 后续运行均停止使用；${personal
        ? `已删除 ${personalAuthorizations} 名员工的个人授权`
        : credentialDestroyed ? '已销毁独占凭据' : '未删除共享或空凭据'}`)
    return { connectorId: input.connectorId, credentialDestroyed }
  }

  async rotateMcpCredential(input: { connectorId: string; bearerToken: string; actor: string }): Promise<ConnectorDefinition> {
    const actor = await requireAdminModuleActor(this.database, input.actor, 'connector', 'write')
    if (!this.credentialSecrets) throw mcpCredentialStoreUnavailable()
    const secrets = this.credentialSecrets
    await this.database.begin(async transaction => {
      const [connector] = await transaction<{ credentialRefId: string | null }[]>`
        select credential_ref_id as "credentialRefId" from connectors
         where tenant_id = ${tenantId} and id = ${input.connectorId}
           and protocol = 'mcp' and auth_type = 'bearer' and deleted_at is null
         for update
      `
      if (!connector?.credentialRefId) throw stateConflict('目标不是已配置 Bearer 认证的 MCP Connector')
      const [credential] = await transaction<{ backend: string }[]>`
        select backend from credential_refs where tenant_id = ${tenantId} and id = ${connector.credentialRefId} for update
      `
      if (!credential) throw notFound('MCP Bearer 凭据引用不存在')
      const [secret] = await transaction<{ version: number }[]>`
        select version from credential_secrets
         where tenant_id = ${tenantId} and credential_ref_id = ${connector.credentialRefId} for update
      `
      const [usage] = await transaction<{ connectorCount: number }[]>`
        select count(*)::int as "connectorCount" from connectors
         where tenant_id = ${tenantId} and credential_ref_id = ${connector.credentialRefId}
      `
      const mustSplitCredential = credential.backend !== 'postgres-encrypted' || !secret || (usage?.connectorCount ?? 0) > 1
      let targetCredentialId = connector.credentialRefId
      if (mustSplitCredential) {
        if (!['dsh-managed', 'postgres-encrypted'].includes(credential.backend)) {
          throw invalidRequest('MCP Bearer 凭据后端不支持页面轮换')
        }
        targetCredentialId = `credential-mcp-${randomUUID()}`
        await transaction`
          insert into credential_refs (id, tenant_id, backend, external_ref, status, last_verified_at, updated_by)
          values (${targetCredentialId}, ${tenantId}, 'postgres-encrypted', ${targetCredentialId}, 'configured', now(), ${actor.id})
        `
        await secrets.create(transaction, { tenantId, credentialRefId: targetCredentialId, bearerToken: input.bearerToken, actorId: actor.id })
      } else {
        await secrets.rotate(transaction, { tenantId, credentialRefId: targetCredentialId, bearerToken: input.bearerToken, actorId: actor.id })
        await transaction`
          update credential_refs
             set status = 'configured', last_verified_at = now(), updated_by = ${actor.id}, updated_at = now()
           where tenant_id = ${tenantId} and id = ${targetCredentialId}
        `
      }
      await transaction`
        update connectors
           set credential_ref_id = ${targetCredentialId},
               status = case when status = 'disabled' then 'disabled' else 'degraded' end,
               updated_at = now()
         where tenant_id = ${tenantId} and id = ${input.connectorId}
      `
    })
    await this.audit(actor.id, 'connector.mcp.credential.rotate', input.connectorId, 'success', '录入或轮换 MCP Bearer 凭据；等待重新检查')
    return this.requireConnector(input.connectorId)
  }

  /**
   * 启用即探测（方案 5.3）：先固定配置、事务外通过 DSH 发现，成功后在固定锁顺序的新事务里
   * 逐项比对固定值并核对批准清单，全部通过才写 healthy；失败保持原状态并写 offline 健康记录。
   * 停用保持立即生效；探测期间已提交的停用不会被迟到的启用覆盖（配置版本比对）。
   */
  async setMcpConnectorStatus(input: { connectorId: string; status: 'enabled' | 'disabled'; actor: string }): Promise<ConnectorDefinition> {
    const actor = await requireAdminModuleActor(this.database, input.actor, 'connector', 'write')
    if (input.status !== 'enabled' && input.status !== 'disabled') {
      throw invalidRequest('status 仅支持 enabled 或 disabled')
    }
    if (input.status === 'disabled') {
      await this.database.begin(async transaction => {
        const [connector] = await transaction<{ id: string }[]>`
          select id from connectors
           where tenant_id = ${tenantId} and id = ${input.connectorId}
             and protocol = 'mcp' and deleted_at is null
           for update
        `
        if (!connector) throw notFound('目标不是 MCP Connector')
        await transaction`
          update connectors set status = 'disabled', updated_at = now()
           where tenant_id = ${tenantId} and id = ${input.connectorId}
        `
      })
      await this.audit(actor.id, 'connector.mcp.disable', input.connectorId, 'success', 'MCP Connector 已停用')
      return this.requireConnector(input.connectorId)
    }

    const pin = await this.readEnableConfig(this.database, input.connectorId)
    if (isPersonalMcpAuthType(pin.authType)) {
      // 员工个人授权的 Connector 没有能力清单（UA5），也没有平台凭据可用于探测：直接启用。
      await this.database.begin(async transaction => {
        const current = await this.lockEnableConfig(transaction, input.connectorId)
        if (!sameEnableConfig(pin, current)) throw stateConflict(CONFIG_CHANGED_MESSAGE)
        await transaction`
          update connectors set status = 'healthy', updated_at = now()
           where tenant_id = ${tenantId} and id = ${input.connectorId}
        `
      })
      await this.audit(actor.id, 'connector.mcp.enable', input.connectorId, 'success', 'MCP Connector 已启用')
      return this.requireConnector(input.connectorId)
    }
    assertEnablePreconditions(pin)

    // 事务外发现：30s 端到端 deadline 由 Adapter 的 inspectMcpConnection 负责，服务只等待结果。
    const discovery = await this.discoverConnector(input.connectorId)
    if (discovery.status !== 'healthy' || !discovery.capabilities) {
      await this.recordEnableProbeFailure(input.connectorId, pin.connectorName, discovery, actor.id)
    }
    const { latencyMs } = discovery
    const capabilities = discovery.capabilities!
    const approvedMessage = `启用探测通过；发现 ${capabilities.length} 个 Tool，与批准清单一致`

    await this.database.begin(async transaction => {
      // 固定锁顺序：connector → profile → credential_refs → credential_secrets。
      const current = await this.lockEnableConfig(transaction, input.connectorId)
      if (!sameEnableConfig(pin, current)) throw stateConflict(CONFIG_CHANGED_MESSAGE)
      if (!capabilitiesMatchApproval(current, capabilities)) throw stateConflict(CAPABILITY_CHANGED_MESSAGE)
      await transaction`
        update connectors
           set status = 'healthy', latency_ms = ${latencyMs}, last_checked_at = now(), updated_at = now()
         where tenant_id = ${tenantId} and id = ${input.connectorId}
      `
      await this.insertHealthCheck(transaction, input.connectorId, 'healthy', latencyMs, approvedMessage, actor.id)
    })
    await this.audit(actor.id, 'connector.mcp.enable', input.connectorId, 'success', approvedMessage)
    return this.requireConnector(input.connectorId)
  }

  async listMcpInvocationAudits(connectorId: string): Promise<McpInvocationAudit[]> {
    const [connector] = await this.database<{ id: string }[]>`
      select id from connectors where tenant_id = ${tenantId} and id = ${connectorId} and protocol = 'mcp'
    `
    if (!connector) throw notFound(`MCP Connector 不存在：${connectorId}`)
    return this.database<McpInvocationAudit[]>`
      select id, run_id as "runId", attempt_id as "attemptId", connector_id as "connectorId",
             actor_user_id as "actorUserId", executor_principal_id as "executorPrincipalId",
             capability_name as "capabilityName",
             parameter_digest as "parameterDigest", result, call_context as "callContext", occurred_at as "occurredAt",
             resolved_result as "resolvedResult", resolved_by as "resolvedBy",
             resolved_at as "resolvedAt", resolution_note as "resolutionNote"
        from mcp_invocation_audits
       where tenant_id = ${tenantId} and connector_id = ${connectorId}
       order by occurred_at desc
       limit 50
    `
  }

  /** 跨连接器（含已删除连接器）的结果未知调用，不受单连接器最近 50 条的限制。 */
  async listMcpInvocationReconciliation(input: {
    status: 'pending' | 'resolved'
    connectorId?: string
  }): Promise<McpReconciliationPage> {
    if (input.status !== 'pending' && input.status !== 'resolved') throw invalidRequest('status 仅支持 pending 或 resolved')
    const limit = 200
    const connectorId = input.connectorId || null
    const items = await this.database<McpReconciliationItem[]>`
      select a.id, a.run_id as "runId", a.attempt_id as "attemptId", a.connector_id as "connectorId",
             c.name as "connectorName", c.deleted_at is not null as "connectorDeleted",
             a.actor_user_id as "actorUserId", actor.display_name as "actorName",
             a.executor_principal_id as "executorPrincipalId",
             coalesce(agent.name, human.display_name, principal.system_key) as "executorName",
             a.capability_name as "capabilityName", a.parameter_digest as "parameterDigest",
             a.result, a.occurred_at as "occurredAt", a.resolved_result as "resolvedResult",
             a.resolved_by as "resolvedBy", resolver.display_name as "resolvedByName",
             a.resolved_at as "resolvedAt", a.resolution_note as "resolutionNote"
        from mcp_invocation_audits a
        join connectors c on c.tenant_id = a.tenant_id and c.id = a.connector_id
        left join users actor on actor.tenant_id = a.tenant_id and actor.id = a.actor_user_id
        left join users resolver on resolver.tenant_id = a.tenant_id and resolver.id = a.resolved_by
        left join execution_principals principal on principal.tenant_id = a.tenant_id and principal.id = a.executor_principal_id
        left join agents agent on agent.tenant_id = a.tenant_id and agent.id = principal.agent_id
        left join users human on human.tenant_id = a.tenant_id and human.id = principal.human_user_id
       where a.tenant_id = ${tenantId} and a.result = 'unknown'
         and (a.resolved_result is not null) = ${input.status === 'resolved'}
         and (${connectorId}::text is null or a.connector_id = ${connectorId})
       order by coalesce(a.resolved_at, a.occurred_at) desc
       limit ${limit}
    `
    const connectors = await this.database<McpReconciliationPage['connectors']>`
      select c.id, c.name, c.deleted_at is not null as deleted,
             (count(*) filter (where a.resolved_result is null))::int as "pendingCount",
             (count(*) filter (where a.resolved_result is not null))::int as "resolvedCount"
        from mcp_invocation_audits a
        join connectors c on c.tenant_id = a.tenant_id and c.id = a.connector_id
       where a.tenant_id = ${tenantId} and a.result = 'unknown'
       group by c.id, c.name, c.deleted_at
       order by c.name
    `
    return { items: [...items], limit, connectors: [...connectors] }
  }

  /** 管理员核对权威状态后登记结果未知的调用；原始 result 不变；登记未生效后解除重试拦截，登记已生效后继续拦截。 */
  async resolveMcpInvocationAudit(input: {
    auditId: string
    result: 'success' | 'failed'
    note: string
    actor: string
  }): Promise<void> {
    const actor = await requireAdminModuleActor(this.database, input.actor, 'connector', 'write')
    if (input.result !== 'success' && input.result !== 'failed') throw invalidRequest('result 仅支持 success 或 failed')
    const note = typeof input.note === 'string' ? input.note.trim() : ''
    if (!note || note.length > 1000) throw invalidRequest('请填写 1～1000 字的核对依据')
    const [resolved] = await this.database<{ id: string }[]>`
      update mcp_invocation_audits
         set resolved_result = ${input.result}, resolved_by = ${actor.id}, resolved_at = now(), resolution_note = ${note}
       where tenant_id = ${tenantId} and id = ${input.auditId} and result = 'unknown' and resolved_result is null
       returning id
    `
    if (!resolved) {
      const [existing] = await this.database<{ id: string }[]>`
        select id from mcp_invocation_audits where tenant_id = ${tenantId} and id = ${input.auditId}
      `
      if (!existing) throw notFound(`MCP 调用审计不存在：${input.auditId}`)
      throw stateConflict('该调用不是待核对状态')
    }
    await this.audit(actor.id, 'connector.mcp.invocation.resolve', input.auditId, 'success', `登记 MCP 调用核对结果：${input.result}`)
  }

  /* ---------- Agent 与运行端口 ---------- */

  /** 草稿保存：选定的连接器必须存在且未删除；可用性在验证和执行准备时检查。 */
  async validateSelection(connectorIds: readonly string[], transaction?: DatabaseTransaction): Promise<void> {
    if (!connectorIds.length) return
    const sql = transaction ?? this.database
    const rows = await sql<{ id: string }[]>`
      select id from connectors
       where tenant_id = ${tenantId} and protocol = 'mcp' and deleted_at is null
         and id = any(${[...connectorIds]})
      ${transaction ? sql`for share` : sql``}
    `
    if (rows.length !== new Set(connectorIds).size) {
      throw new RequestError(422, 'validation_failed', '选定的 MCP Connector 不存在、已删除或不属于当前租户')
    }
  }

  /**
   * 新 Attempt：解析 Agent Version 选定的连接器；任一不可用即拒绝，不回退。
   * 员工个人授权的 Connector 在不适用的运行中略过（项目空间、主动任务、管理与系统运行，5.4），
   * 适用时只要求已启用：员工是否已授权在 Worker 启动时判断，未授权只跳过，不拒绝。
   */
  async resolveConnections(value: AgentMcpScope | null | undefined, options?: { personal: boolean }): Promise<McpConnectionSnapshot[]> {
    const scope = normalizeAgentMcpScope(value)
    if (scope.mode === 'none') return []
    const rows = await this.loadRuntimeRows(scope.connectorIds)
    const omitted = new Set(options?.personal === false
      ? rows.filter(row => isPersonalMcpAuthType(row.authType)).map(row => row.connectorId)
      : [])
    const required = scope.connectorIds.filter(id => !omitted.has(id))
    const usable = rows.filter(row => !omitted.has(row.connectorId) && isUsable(row))
    if (usable.length !== required.length) {
      const available = new Set(usable.map(row => row.connectorId))
      throw authorizationDenied(`已选 MCP Connector 不可用：${required.filter(id => !available.has(id)).join('、')}`)
    }
    return usable.map(row => {
      assertRuntimeCredential(row)
      return toSnapshot(row)
    })
  }

  /** 执行期与恢复复核：Attempt 固定的每个连接仍可用，且生效清单与固定摘要一致。 */
  async assertPinnedConnections(pins: readonly McpConnectionSnapshot[]): Promise<void> {
    if (!pins.length) return
    const rows = new Map((await this.loadRuntimeRows(pins.map(pin => pin.connector_id))).map(row => [row.connectorId, row]))
    for (const pin of pins) {
      const row = rows.get(pin.connector_id)
      if (!row || !isUsable(row) || !sameSnapshot(toSnapshot(row), pin)) {
        throw authorizationDenied(`固定的 MCP Connector 已停用、删除或生效能力已变化：${pin.connector_id}`)
      }
      assertRuntimeCredential(row)
    }
  }

  /**
   * Adapter 启动 Worker：复核固定连接并解析凭据与生效清单。员工个人授权的连接按 Manifest 的员工解析：
   * 未授权、需要重新授权或认证判定不通过的本次不加载，原因记入 `mcp_attempt_skips`（5.4），不让 Attempt 失败。
   */
  async resolveRuntimeConnections(manifest: RuntimeManifest): Promise<McpRuntimeConnection[]> {
    const pins = manifest.mcp_connections ?? []
    if (!pins.length) return []
    await this.assertPinnedConnections(pins)
    const personal = await this.resolvePersonalConnections(manifest, pins.filter(pin => isPersonalMcpAuthType(pin.auth_type)))
    const resolved = await Promise.all(pins.map(pin => isPersonalMcpAuthType(pin.auth_type)
      ? personal.get(pin.connector_id)
      : this.resolveRuntimeConnection(pin.connector_id, pin)))
    return resolved.filter((connection): connection is McpRuntimeConnection => connection !== undefined)
  }

  /** 启动前检查通过、DSH 启动时却没有连上的个人授权 Connector：本次没有使用，授权本身不变。 */
  async recordMcpStartupSkips(manifest: RuntimeManifest, connectorIds: readonly string[]): Promise<void> {
    await this.database`
      insert into mcp_attempt_skips (tenant_id, attempt_id, connector_id, reason)
      select ${tenantId}, ${manifest.attempt_id}, connector_id, 'unavailable'
        from unnest(${[...connectorIds]}::text[]) as connector_id
      on conflict (tenant_id, attempt_id, connector_id) do update set reason = excluded.reason, created_at = excluded.created_at
    `
  }

  async recordMcpInvocation(manifest: RuntimeManifest, input: {
    serverName: string
    callId: string
    capabilityName: string
    parameterDigest: string
    result: 'success' | 'failed' | 'unknown'
  }): Promise<void> {
    const pin = manifest.mcp_connections?.find(connection => connection.server_name === input.serverName)
    if (!pin) throw authorizationDenied(`MCP 调用不属于当前 Attempt 固定清单：${input.serverName}`)
    await this.database`
      insert into mcp_invocation_audits (
        id, tenant_id, run_id, attempt_id, connector_id, actor_user_id, executor_principal_id,
        call_id, capability_name, parameter_digest, result, auth_type
      ) values (
        ${`mcp-audit-${randomUUID()}`}, ${tenantId}, ${manifest.run_id}, ${manifest.attempt_id},
        ${pin.connector_id}, ${manifest.user_context.user_id},
        (select t.executed_as_principal_id from runs r join tasks t
           on t.tenant_id = r.tenant_id and t.id = r.task_id
          where r.tenant_id = ${tenantId} and r.id = ${manifest.run_id}),
        ${input.callId}, ${input.capabilityName},
        ${input.parameterDigest}, ${input.result}, ${pin.auth_type}
      )
      on conflict (tenant_id, attempt_id, call_id) do update
        set result = excluded.result, occurred_at = now()
    `
  }

  async finalizeMcpInvocationAudit(manifest: RuntimeManifest): Promise<void> {
    const [attempt] = await this.database<{ id: string }[]>`
      update run_attempts
         set mcp_audit_finalized_at = coalesce(mcp_audit_finalized_at, now())
       where tenant_id = ${tenantId} and id = ${manifest.attempt_id} and run_id = ${manifest.run_id}
       returning id
    `
    if (!attempt) throw new Error(`MCP 调用审计无法关联 Attempt：${manifest.attempt_id}`)
  }

  /* ---------- 内部 ---------- */

  /** 5.4 启动前检查：按 Manifest 的员工读授权，用其凭据做认证判定；返回本次加载的连接，跳过的写入跳过记录。 */
  private async resolvePersonalConnections(
    manifest: RuntimeManifest,
    pins: readonly McpConnectionSnapshot[],
  ): Promise<Map<string, McpRuntimeConnection>> {
    const loaded = new Map<string, McpRuntimeConnection>()
    if (!pins.length) return loaded
    const userId = manifest.user_context.user_id
    // 跳过记录的时间取读取授权之前：员工在检查期间（最长 5 秒）换好的 Token 晚于它，才算跳过之后的授权。
    const [{ checkedAt }] = await this.database<[{ checkedAt: string }]>`select clock_timestamp()::text as "checkedAt"`
    const authorizations = new Map((await this.database<PersonalAuthorizationRow[]>`
      select a.connector_id as "connectorId", a.status, a.credential_ref_id as "credentialRefId",
             a.token_expires_at as "tokenExpiresAt"
        from mcp_user_authorizations a
       where a.tenant_id = ${tenantId} and a.user_id = ${userId}
         and a.connector_id = any(${pins.map(pin => pin.connector_id)})
    `).map(row => [row.connectorId, row]))
    const skips = new Map<string, McpSkipReason>()
    await Promise.all(pins.map(async pin => {
      const authorization = authorizations.get(pin.connector_id)
      if (!authorization) return void skips.set(pin.connector_id, 'not_authorized')
      if (authorization.status !== 'active') return void skips.set(pin.connector_id, 'needs_reauth')
      if (!this.credentialSecrets) throw mcpCredentialStoreUnavailable()
      if (pin.auth_type === 'user_oauth') {
        if (!this.oauth) throw mcpCredentialStoreUnavailable()
        const result = await this.oauth.checkAuthorization({
          connectorId: pin.connector_id, endpoint: pin.endpoint, userId, runId: manifest.run_id,
        }, authorization)
        if ('skip' in result) skips.set(pin.connector_id, result.skip)
        else loaded.set(pin.connector_id, { snapshot: pin, headers: { Authorization: `Bearer ${result.token}` } })
        return
      }
      let token: string
      try {
        token = await this.credentialSecrets.readBearerToken(tenantId, authorization.credentialRefId)
      } catch {
        // 凭据在读取前被断开或替换，或用当前主密钥解不开：本次跳过，员工重新授权即写入新凭据。
        return void skips.set(pin.connector_id, 'needs_reauth')
      }
      const headers = { Authorization: `Bearer ${token}` }
      const probe = await probeMcpAuthentication(pin.endpoint, headers, this.probeOptions)
      if (probe === 'unreachable') return void skips.set(pin.connector_id, 'unavailable')
      if (probe === 'invalid') {
        // 只标记本次检查所用的那份凭据：员工在检查期间换了 Token 时保持新授权。
        await this.database`
          update mcp_user_authorizations set status = 'needs_reauth', updated_at = now()
           where tenant_id = ${tenantId} and connector_id = ${pin.connector_id} and user_id = ${userId}
             and credential_ref_id = ${authorization.credentialRefId}
        `
        return void skips.set(pin.connector_id, 'needs_reauth')
      }
      loaded.set(pin.connector_id, { snapshot: pin, headers })
    }))
    await this.database.begin(async transaction => {
      if (loaded.size) {
        await transaction`
          update mcp_user_authorizations set last_used_at = now()
           where tenant_id = ${tenantId} and user_id = ${userId} and connector_id = any(${[...loaded.keys()]})
        `
        // 同一 Attempt 恢复后重新启动时，此前的跳过不再成立。
        await transaction`
          delete from mcp_attempt_skips
           where tenant_id = ${tenantId} and attempt_id = ${manifest.attempt_id} and connector_id = any(${[...loaded.keys()]})
        `
      }
      for (const [connectorId, reason] of skips) {
        await transaction`
          insert into mcp_attempt_skips (tenant_id, attempt_id, connector_id, reason, created_at)
          values (${tenantId}, ${manifest.attempt_id}, ${connectorId}, ${reason}, ${checkedAt}::text::timestamptz)
          on conflict (tenant_id, attempt_id, connector_id) do update set reason = excluded.reason, created_at = excluded.created_at
        `
      }
    })
    return loaded
  }

  private async loadRuntimeRows(connectorIds: readonly string[]): Promise<RuntimeConnectionRow[]> {
    return this.database<RuntimeConnectionRow[]>`
      select c.id as "connectorId", c.name as "connectorName", p.server_name as "serverName", c.endpoint, c.auth_type as "authType",
             p.approved_digest as "approvedDigest", p.approved_snapshot as "approvedSnapshot",
             c.status as "connectorStatus", cr.id as "credentialRefId", cr.status as "credentialStatus",
             cr.backend as "credentialBackend", cs.version as "credentialVersion"
        from connectors c
        join mcp_connector_profiles p on p.tenant_id = c.tenant_id and p.connector_id = c.id
        left join credential_refs cr on cr.tenant_id = c.tenant_id and cr.id = c.credential_ref_id
        left join credential_secrets cs on cs.tenant_id = c.tenant_id and cs.credential_ref_id = c.credential_ref_id
       where c.tenant_id = ${tenantId} and c.protocol = 'mcp' and c.deleted_at is null
         and c.id = any(${[...connectorIds]})
       order by p.server_name
    `
  }

  /**
   * 只做发现：通过 DSH 探测当前连接器，返回状态/说明/耗时与能力清单。
   * 不写 profile、不写健康记录；30s 发现预算由 Adapter 的 inspectMcpConnection 负责。
   */
  private async discoverConnector(connectorId: string): Promise<ConnectorDiscovery> {
    const started = performance.now()
    const elapsed = () => Math.max(0, Math.round(performance.now() - started))
    const runtime = this.runtime
    if (!runtime?.inspectMcpConnection) {
      return { status: 'offline', message: '当前 DSH Runtime 未接入 MCP 检查能力', latencyMs: elapsed() }
    }
    try {
      const connection = await this.resolveRuntimeConnection(connectorId)
      const capabilities = normalizeMcpCapabilities((await runtime.inspectMcpConnection(connection)).capabilities)
      if (!capabilities.length) throw invalidRequest('MCP Server 未发现任何 Tool；Resources 与 Prompts 当前不受支持')
      return { status: 'healthy', message: '', latencyMs: elapsed(), capabilities }
    } catch (error) {
      return {
        status: 'offline',
        message: error instanceof Error ? error.message : 'MCP 发现失败',
        latencyMs: elapsed(),
      }
    }
  }

  private async readEnableConfig(
    sql: DatabaseClient | DatabaseTransaction,
    connectorId: string,
  ): Promise<EnableConfigSnapshot> {
    const [connector] = await sql<EnableConnectorRow[]>`
      select c.name as "connectorName", c.status as "connectorStatus", c.endpoint, c.auth_type as "authType",
             c.updated_at as "connectorUpdatedAt", c.credential_ref_id as "credentialRefId",
             cr.backend as "credentialBackend", cr.status as "credentialStatus",
             cs.version as "credentialVersion"
        from connectors c
        left join credential_refs cr on cr.tenant_id = c.tenant_id and cr.id = c.credential_ref_id
        left join credential_secrets cs on cs.tenant_id = c.tenant_id and cs.credential_ref_id = c.credential_ref_id
       where c.tenant_id = ${tenantId} and c.id = ${connectorId}
         and c.protocol = 'mcp' and c.deleted_at is null
    `
    if (!connector) throw notFound('目标不是 MCP Connector')
    const profile = await this.readEnableProfile(sql, connectorId)
    if (!profile) throw notFound('MCP Connector 缺少治理配置')
    return toEnableConfigSnapshot(connector, profile)
  }

  /** 成功后的比对事务：固定顺序锁 connector、profile、凭据记录，再逐项核对固定值。 */
  private async lockEnableConfig(
    transaction: DatabaseTransaction,
    connectorId: string,
  ): Promise<EnableConfigSnapshot> {
    const [connector] = await transaction<EnableConnectorRow[]>`
      select c.name as "connectorName", c.status as "connectorStatus", c.endpoint, c.auth_type as "authType",
             c.updated_at as "connectorUpdatedAt", c.credential_ref_id as "credentialRefId",
             cr.backend as "credentialBackend", cr.status as "credentialStatus",
             cs.version as "credentialVersion"
        from connectors c
        left join credential_refs cr on cr.tenant_id = c.tenant_id and cr.id = c.credential_ref_id
        left join credential_secrets cs on cs.tenant_id = c.tenant_id and cs.credential_ref_id = c.credential_ref_id
       where c.tenant_id = ${tenantId} and c.id = ${connectorId}
         and c.protocol = 'mcp' and c.deleted_at is null
       for update of c
    `
    if (!connector) throw stateConflict(CONFIG_CHANGED_MESSAGE)
    const profile = await this.readEnableProfile(transaction, connectorId, true)
    if (!profile) throw stateConflict(CONFIG_CHANGED_MESSAGE)
    if (!connector.credentialRefId) return toEnableConfigSnapshot(connector, profile)
    const [credentialRef] = await transaction<{ backend: string; status: string }[]>`
      select backend, status from credential_refs
       where tenant_id = ${tenantId} and id = ${connector.credentialRefId}
       for update
    `
    const [credentialSecret] = await transaction<{ version: number }[]>`
      select version from credential_secrets
       where tenant_id = ${tenantId} and credential_ref_id = ${connector.credentialRefId}
       for update
    `
    return toEnableConfigSnapshot(connector, profile, {
      backend: credentialRef?.backend ?? null,
      status: credentialRef?.status ?? null,
      version: credentialSecret?.version ?? null,
    })
  }

  private async readEnableProfile(
    sql: DatabaseClient | DatabaseTransaction,
    connectorId: string,
    lock = false,
  ): Promise<EnableProfileRow | undefined> {
    const [profile] = await sql<EnableProfileRow[]>`
      select p.server_name as "serverName",
             p.approval_status as "approvalStatus", p.capability_digest as "capabilityDigest",
             p.approved_digest as "approvedDigest", p.capability_snapshot as "capabilitySnapshot",
             p.approved_snapshot as "approvedSnapshot", p.updated_at as "profileUpdatedAt"
        from mcp_connector_profiles p
       where p.tenant_id = ${tenantId} and p.connector_id = ${connectorId}
       ${lock ? sql`for update of p` : sql``}
    `
    return profile
  }

  /** 探测失败：保持连接器状态不变，写 offline 健康记录与失败审计，再返回脱敏 503。 */
  private async recordEnableProbeFailure(
    connectorId: string,
    connectorName: string,
    discovery: ConnectorDiscovery,
    actorId: string,
  ): Promise<never> {
    const category = enableProbeFailureCategory(discovery.message)
    const detail = `MCP Connector「${connectorName}」启用探测失败（${category}），连接器保持停用`
    await this.database.begin(async transaction => {
      const [connector] = await transaction<{ id: string }[]>`
        select id from connectors
         where tenant_id = ${tenantId} and id = ${connectorId}
           and protocol = 'mcp' and deleted_at is null
         for update
      `
      if (!connector) return
      await this.insertHealthCheck(transaction, connectorId, 'offline', discovery.latencyMs, detail, actorId)
    })
    await this.audit(actorId, 'connector.mcp.enable', connectorId, 'failed', detail)
    throw new RequestError(503, 'MCP_CONNECTOR_ENABLE_PROBE_FAILED', detail)
  }

  private async resolveRuntimeConnection(
    connectorId: string,
    expected?: McpConnectionSnapshot,
  ): Promise<McpRuntimeConnection> {
    const [row] = await this.loadRuntimeRows([connectorId])
    if (!row) throw notFound(`MCP Connector 不存在：${connectorId}`)
    if (expected && (!isUsable(row) || !sameSnapshot(toSnapshot(row), expected))) {
      throw authorizationDenied(`MCP Connector 当前配置与 Attempt 快照不一致：${connectorId}`)
    }
    const headers: Record<string, string> = {}
    if (row.authType === 'bearer') {
      assertRuntimeCredential(row)
      if (!this.credentialSecrets) throw mcpCredentialStoreUnavailable()
      headers['Authorization'] = `Bearer ${await this.credentialSecrets.readBearerToken(tenantId, row.credentialRefId!)}`
    }
    return {
      snapshot: expected ?? { ...toSnapshot(row), capability_digest: row.approvedDigest ?? '0'.repeat(64) },
      headers,
      ...(expected ? { capabilities: row.approvedSnapshot } : {}),
    }
  }

  private async inspectRegistrationInput(
    input: Pick<TestMcpConnectionInput, 'name' | 'endpoint' | 'authType' | 'bearerToken'>,
    connectorId = `connector-mcp-test-${randomUUID()}`,
  ): Promise<{ endpoint: string; serverName: string; latencyMs: number; capabilities: McpCapability[] }> {
    const name = input.name.trim()
    if (!name) throw invalidMcpConnectionInput('连接器名称不能为空')
    const endpoint = requireMcpEndpoint(input.endpoint)
    if (!['none', 'bearer'].includes(input.authType)) throw invalidMcpConnectionInput('MCP 仅支持 none 或 bearer 认证')
    if (input.authType === 'bearer' && !input.bearerToken) throw invalidMcpConnectionInput('Bearer MCP 必须提供 Token')
    if (input.authType === 'none' && input.bearerToken) throw invalidMcpConnectionInput('无认证 MCP 不能提交 Bearer Token')
    if (input.authType === 'bearer' && !this.credentialSecrets) throw mcpCredentialStoreUnavailable()
    if (!this.runtime?.inspectMcpConnection) {
      throw new RequestError(503, 'MCP_DISCOVERY_UNAVAILABLE', '当前 DSH Runtime 未接入 MCP 检查能力')
    }
    const serverName = createMcpServerName(name, connectorId)
    let bearerToken: string | undefined
    try { bearerToken = input.authType === 'bearer' ? normalizeBearerToken(input.bearerToken!) : undefined }
    catch (cause) { throw invalidMcpConnectionInput(cause instanceof Error ? cause.message : 'Bearer Token 无效') }
    try {
      const inspected = await this.runtime.inspectMcpConnection({
        snapshot: {
          connector_id: connectorId,
          server_name: serverName,
          transport: 'streamable-http',
          endpoint,
          auth_type: input.authType,
          capability_digest: '0'.repeat(64),
        },
        headers: bearerToken ? { Authorization: `Bearer ${bearerToken}` } : {},
      })
      const capabilities = normalizeMcpCapabilities(inspected.capabilities)
      if (!capabilities.length) throw invalidRequest('MCP Server 未发现任何 Tool；Resources 与 Prompts 当前不受支持')
      return { endpoint, serverName, latencyMs: inspected.latencyMs, capabilities }
    } catch (cause) {
      if (isTypedServiceError(cause)) throw cause
      throw new RequestError(503, 'MCP_CONNECTION_TEST_FAILED', cause instanceof Error ? cause.message : 'MCP 连通测试失败')
    }
  }

  private async readCredentialRevision(sql: DatabaseClient | DatabaseTransaction, connectorId: string): Promise<CredentialRevision> {
    const [row] = await sql<CredentialRevision[]>`
      select c.credential_ref_id as "credentialRefId", cr.backend as "credentialBackend", cs.version as "credentialVersion"
        from connectors c
        left join credential_refs cr on cr.tenant_id = c.tenant_id and cr.id = c.credential_ref_id
        left join credential_secrets cs on cs.tenant_id = c.tenant_id and cs.credential_ref_id = c.credential_ref_id
       where c.tenant_id = ${tenantId} and c.id = ${connectorId} and c.protocol = 'mcp' and c.deleted_at is null
    `
    if (!row) throw notFound(`MCP Connector 不存在：${connectorId}`)
    return row
  }

  private async insertHealthCheck(
    transaction: DatabaseTransaction, connectorId: string, status: string, latencyMs: number, message: string, actorId: string,
  ) {
    await transaction`
      insert into connector_health_checks (id, tenant_id, connector_id, status, latency_ms, message, checked_by)
      values (${`connector-check-${randomUUID()}`}, ${tenantId}, ${connectorId}, ${status}, ${latencyMs}, ${message}, ${actorId})
    `
  }

  async requireConnector(connectorId: string): Promise<ConnectorDefinition> {
    const connector = (await this.getMcpConnectors()).find(item => item.id === connectorId)
    if (!connector) throw notFound(`MCP Connector 不存在：${connectorId}`)
    return connector
  }

  private audit(actorId: string, action: string, objectId: string, result: 'success' | 'failed', detail: string) {
    return this.operations?.appendAudit(actorId, action, objectId, result, `trace-tool-${randomUUID()}`, detail)
      ?? Promise.resolve()
  }
}

function isUsable(row: RuntimeConnectionRow) {
  // 员工个人授权的 Connector 没有能力清单（UA5），只要求已启用。
  if (isPersonalMcpAuthType(row.authType)) return row.connectorStatus === 'healthy'
  return row.connectorStatus === 'healthy' && row.approvedDigest !== null && row.approvedSnapshot.length > 0
}

function assertRuntimeCredential(row: RuntimeConnectionRow) {
  if (row.authType !== 'bearer') return
  if (row.credentialStatus !== 'configured' || !row.credentialRefId
    || row.credentialBackend !== 'postgres-encrypted' || row.credentialVersion === null) {
    throw stateConflict(`MCP Connector 的 Bearer 凭据不可用，请在管理端重新录入 Token：${row.connectorId}`)
  }
}

function toSnapshot(row: RuntimeConnectionRow): McpConnectionSnapshot {
  return {
    connector_id: row.connectorId,
    server_name: row.serverName,
    transport: 'streamable-http',
    endpoint: row.endpoint,
    auth_type: row.authType,
    capability_digest: row.approvedDigest ?? '0'.repeat(64),
  }
}

/** 启用前的输入/历史数据边界校验；不静默降级为停用。 */
function assertEnablePreconditions(pin: EnableConfigSnapshot) {
  if (pin.authType !== 'bearer') return
  if (pin.credentialRefId && pin.credentialStatus !== 'configured') {
    throw stateConflict(`MCP Connector「${pin.connectorName}」的 Bearer 凭据不可用，请重新录入 Token 后再启用`)
  }
  if (pin.credentialBackend !== 'postgres-encrypted' || pin.credentialVersion === null) {
    throw stateConflict('旧版 MCP Bearer 凭据需要先重新录入 Token，不能启用')
  }
}

function toEnableConfigSnapshot(
  connector: EnableConnectorRow,
  profile: EnableProfileRow,
  credential?: { backend: string | null; status: string | null; version: number | null },
): EnableConfigSnapshot {
  const capabilitySnapshot = profile.capabilitySnapshot
  const approvedSnapshot = profile.approvedSnapshot
  return {
    connectorName: connector.connectorName,
    connectorStatus: connector.connectorStatus,
    endpoint: connector.endpoint,
    authType: connector.authType,
    connectorUpdatedAt: connector.connectorUpdatedAt.getTime(),
    credentialRefId: connector.credentialRefId,
    credentialBackend: credential ? credential.backend : connector.credentialBackend,
    credentialStatus: credential ? credential.status : connector.credentialStatus,
    credentialVersion: credential ? credential.version : connector.credentialVersion,
    profileServerName: profile.serverName,
    approvalStatus: profile.approvalStatus,
    capabilityDigest: profile.capabilityDigest,
    approvedDigest: profile.approvedDigest,
    capabilitySnapshot,
    approvedSnapshot,
    capabilitySnapshotDigest: mcpCapabilityDigest(capabilitySnapshot),
    approvedSnapshotDigest: mcpCapabilityDigest(approvedSnapshot),
    profileUpdatedAt: profile.profileUpdatedAt.getTime(),
  }
}

function sameEnableConfig(left: EnableConfigSnapshot, right: EnableConfigSnapshot) {
  return left.connectorStatus === right.connectorStatus
    && left.endpoint === right.endpoint
    && left.authType === right.authType
    && left.connectorUpdatedAt === right.connectorUpdatedAt
    && left.credentialRefId === right.credentialRefId
    && left.credentialBackend === right.credentialBackend
    && left.credentialStatus === right.credentialStatus
    && left.credentialVersion === right.credentialVersion
    && left.profileServerName === right.profileServerName
    && left.approvalStatus === right.approvalStatus
    && left.capabilityDigest === right.capabilityDigest
    && left.approvedDigest === right.approvedDigest
    && left.capabilitySnapshotDigest === right.capabilitySnapshotDigest
    && left.approvedSnapshotDigest === right.approvedSnapshotDigest
    && left.profileUpdatedAt === right.profileUpdatedAt
}

/** 启用成功的前提：批准清单当前生效，且本次探测清单与批准摘要逐字节一致。 */
function capabilitiesMatchApproval(current: EnableConfigSnapshot, discovered: readonly McpCapability[]) {
  return current.approvalStatus === 'approved'
    && current.approvedDigest !== null
    && current.approvedSnapshot.length > 0
    && current.capabilityDigest === current.approvedDigest
    && current.approvedSnapshotDigest === current.approvedDigest
    && mcpCapabilityDigest(discovered) === current.approvedDigest
}

/** 固定失败类别：只回传枚举值，不把远端响应、URL 查询或凭据带入 HTTP/审计/健康记录。 */
function enableProbeFailureCategory(message: string): string {
  if (message.includes('未接入 MCP 检查能力')) return 'discovery_unavailable'
  if (/认证失败|authentication/i.test(message)) return 'authentication_failed'
  if (/超时|timeout|timed out/i.test(message)) return 'timeout'
  if (/ECONNREFUSED|ENOTFOUND|ECONNRESET|EAI_AGAIN|fetch failed|不可达|连接失败/i.test(message)) return 'unreachable'
  return 'discovery_failed'
}

function sameSnapshot(left: McpConnectionSnapshot, right: McpConnectionSnapshot) {
  return left.connector_id === right.connector_id
    && left.server_name === right.server_name
    && left.transport === right.transport
    && left.endpoint === right.endpoint
    && left.auth_type === right.auth_type
    // 个人授权的快照没有能力清单（5.4），只比较服务地址与认证方式。
    && (isPersonalMcpAuthType(left.auth_type) || left.capability_digest === right.capability_digest)
}

function sameCredentialRevision(left: CredentialRevision, right: CredentialRevision) {
  return left.credentialRefId === right.credentialRefId
    && left.credentialBackend === right.credentialBackend
    && left.credentialVersion === right.credentialVersion
}

function toConnectorDefinition(row: McpConnectorRow, oauthCallbackUrl: string | undefined, oauthAllowInternalHttp: boolean): ConnectorDefinition {
  return {
    id: row.id,
    name: row.name,
    system: 'MCP',
    status: row.status,
    toolCount: row.approvedSnapshot.length,
    protocol: 'mcp',
    endpoint: row.endpoint,
    authType: row.authType,
    credentialRef: row.authType === 'bearer'
      ? row.credentialBackend === 'postgres-encrypted' ? 'Bearer Token 已加密存储' : 'Bearer Token 需要重新录入'
      : isPersonalMcpAuthType(row.authType) ? '员工各自授权' : '无独立凭据',
    scopeDescription: row.scopeDescription,
    createdAt: row.createdAt.toISOString(),
    createdBy: row.createdBy,
    updatedAt: row.updatedAt.toISOString(),
    latency: row.latencyMs === null ? '未检查' : `${row.latencyMs} ms`,
    lastCheckedAt: formatRelative(row.lastCheckedAt),
    ...(healthMessage(row) ? { lastHealthMessage: healthMessage(row)! } : {}),
    mcp: {
      serverName: row.serverName,
      transport: 'streamable-http',
      approvalStatus: row.approvalStatus,
      capabilityDigest: row.capabilityDigest,
      approvedDigest: row.approvedDigest,
      capabilityCount: row.approvedSnapshot.length,
      capabilities: row.approvedSnapshot,
      pendingCapabilities: pendingMcpCapabilities(row.approvedSnapshot, row.capabilitySnapshot),
      discoveredAt: row.discoveredAt?.toISOString() ?? null,
      reviewedAt: row.reviewedAt?.toISOString() ?? null,
      reviewedBy: row.reviewedBy,
      ...(isPersonalMcpAuthType(row.authType)
        ? { authorizedUserCount: row.authorizedUserCount }
        : {}),
      ...(row.authType === 'user_token' ? { tokenInstructions: row.tokenInstructions } : {}),
      ...(row.oauth ? {
        oauth: {
          registration: row.oauth.registration, clientId: row.oauth.clientId, scopes: row.oauth.scopes, redirectUri: row.oauth.redirectUri,
          ...(oauthCallbackUrl && oauthCallbackUrl !== row.oauth.redirectUri ? { nextRedirectUri: oauthCallbackUrl } : {}),
          ...(row.oauth.addresses.some(isNonLoopbackHttp) ? { httpAuthorization: oauthAllowInternalHttp ? 'allowed' as const : 'blocked' as const } : {}),
        },
      } : {}),
    },
  }
}

/** 回环 HTTP 原本就允许，不标注。 */
function isNonLoopbackHttp(value: string | null): boolean {
  if (!value) return false
  try {
    const url = new URL(value)
    if (url.protocol !== 'http:') return false
    const host = url.hostname.replace(/^\[|\]$/g, '')
    return !(host === 'localhost' || (isIP(host) > 0 && addressScope(host) === 'loopback'))
  } catch {
    return false
  }
}

const tokenInstructionsMaxLength = 2000

function normalizeTokenInstructions(value: unknown) {
  if (typeof value !== 'string') throw invalidMcpConnectionInput('获取 Token 的方法必须是文本')
  const text = value.trim()
  if (text.length > tokenInstructionsMaxLength) {
    throw invalidMcpConnectionInput(`获取 Token 的方法不能超过 ${tokenInstructionsMaxLength} 字`)
  }
  return text
}

export function mcpCredentialStoreUnavailable() {
  return Object.assign(
    new Error('MCP 加密凭据存储不可用：请配置 DSH_CREDENTIAL_MASTER_KEY 并重启服务'),
    { status: 503 as const, code: 'MCP_CREDENTIAL_STORE_UNAVAILABLE' },
  )
}

function isTypedServiceError(error: unknown): error is Error & { status: number; code: string } {
  if (!(error instanceof Error)) return false
  const candidate = error as Error & { status?: unknown; code?: unknown }
  return typeof candidate.status === 'number' && typeof candidate.code === 'string'
}

const asJson = (value: unknown) => JSON.parse(JSON.stringify(value))

function formatRelative(value: Date | null) {
  if (!value) return '未检查'
  const seconds = Math.max(0, Math.round((Date.now() - value.getTime()) / 1000))
  if (seconds < 60) return '刚刚'
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分钟前`
  return `${Math.floor(seconds / 3600)} 小时前`
}

/** 确认清单不是连通性检查：只在连接正常且确认晚于最近一次检查时替换说明，故障原因保持可见。 */
function healthMessage(row: McpConnectorRow): string | null {
  const confirmedAfterCheck = row.approvalStatus === 'approved' && row.status === 'healthy' && row.reviewedAt !== null
    && row.lastHealthCheckedAt !== null && row.reviewedAt > row.lastHealthCheckedAt
  return confirmedAfterCheck ? `已确认 MCP 能力清单，共 ${row.approvedSnapshot.length} 个 Tool 生效` : row.lastHealthMessage
}
