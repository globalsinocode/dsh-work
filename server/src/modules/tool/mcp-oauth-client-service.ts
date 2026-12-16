import { randomUUID } from 'node:crypto'

import type { ConnectorDefinition, McpOAuthInspection, RegisterMcpOAuthConnectorInput } from '../../domain/types.ts'
import { RequestError, notFound, stateConflict } from '../../domain/request-errors.ts'
import { tenantId } from '../../domain/tenant.ts'
import type { DatabaseClient, DatabaseTransaction } from '../../infrastructure/postgres/database.ts'
import type { AuditTrail } from '../../domain/audit-trail.ts'
import { requireAdminModuleActor, requirePlatformAdminOnly } from '../authorization/admin-actor.ts'
import {
  McpOAuthDiscoveryError, McpOAuthProtocol,
  type McpOAuthClientCredentials, type McpOAuthDiscovery, type McpOAuthTokenAuthMethod, type McpOAuthTransport,
} from './mcp-oauth-protocol.ts'
import type { McpOAuthGrantToRevoke, PostgresMcpOAuthService } from './mcp-oauth-service.ts'
import type { McpOAuthNetworkOverrides, McpOAuthNetworkScope } from './mcp-oauth-transport.ts'
import { insertPersonalMcpConnector, invalidMcpConnectionInput, requireMcpEndpoint, requirePersonalMcpConnector } from './mcp-personal-connector.ts'
import { normalizeBearerToken, type PostgresEncryptedCredentialStore } from './postgres-encrypted-credential-store.ts'
import { mcpCredentialStoreUnavailable, type PostgresMcpConnectorService } from './postgres-mcp-connector-service.ts'

export interface McpOAuthClientServiceOptions {
  /** 登记客户端所用的回调地址（UA18）。 */
  callbackUrl: string
  credentialSecrets?: PostgresEncryptedCredentialStore
  oauth?: PostgresMcpOAuthService
  audit?: Pick<AuditTrail, 'appendAudit'>
  /** 内网 HTTP 开关（UA22），按启动配置。 */
  allowInternalHttp?: boolean
  /** 以下只有测试替换。 */
  transport?: McpOAuthTransport
  timeoutMs?: number
  network?: McpOAuthNetworkOverrides
}

interface RegisteredClientRow {
  registration: 'dynamic' | 'manual'
  clientId: string
  clientSecretRefId: string | null
  tokenAuthMethod: McpOAuthTokenAuthMethod
  registrationEndpoint: string | null
  networkScope: McpOAuthNetworkScope
  scopes: string[]
  offlineAccess: boolean
  redirectUri: string
}

const CLIENT_NAME = 'dsh-work'

/**
 * MCP 员工个人授权方案 5.5：员工 OAuth 的 Connector 在管理端的检查、登记与客户端维护。改动客户端时先锁住
 * Connector，与员工授权的保存、刷新写回互斥（它们以 `for share` 锁它）。
 */
export class PostgresMcpOAuthClientService {
  private readonly database: DatabaseClient
  private readonly connectors: Pick<PostgresMcpConnectorService, 'requireConnector'>
  private readonly options: McpOAuthClientServiceOptions

  constructor(
    database: DatabaseClient, connectors: Pick<PostgresMcpConnectorService, 'requireConnector'>, options: McpOAuthClientServiceOptions,
  ) {
    this.database = database
    this.connectors = connectors
    this.options = options
  }

  /** 检查授权方式：只读取授权信息，不注册客户端，也不保存。 */
  async inspect(input: { endpoint: unknown; actor: string }): Promise<McpOAuthInspection> {
    await requireAdminModuleActor(this.database, input.actor, 'connector', 'write')
    const discovery = await this.discover(requireMcpEndpoint(input.endpoint))
    return { registration: registrationOf(discovery), scopes: discovery.scopes, callbackUrl: this.options.callbackUrl }
  }

  /**
   * 登记：授权信息由服务端重新读取，不采用页面提交的；支持自动注册的在本地校验都通过后才注册客户端。
   * 声明支持自动注册的服务也可能拒绝注册，因此只要它接受 Client Secret，就允许手工填写。
   */
  async register(input: RegisterMcpOAuthConnectorInput): Promise<ConnectorDefinition> {
    const actor = await requireAdminModuleActor(this.database, input.actor, 'connector', 'write')
    const { credentialSecrets } = this.options
    if (!credentialSecrets) throw mcpCredentialStoreUnavailable()
    const connector = requirePersonalMcpConnector(input)
    const manual = input.registration === 'manual'
      ? { clientId: requireClientId(input.clientId), clientSecret: requireClientSecret(input.clientSecret) }
      : undefined
    const discovery = await this.discover(connector.endpoint)
    if (manual ? !confidentialMethod(discovery) : registrationOf(discovery) !== 'dynamic') {
      throw new RequestError(409, 'MCP_OAUTH_DISCOVERY_CHANGED', '服务的授权方式已改变，请重新检查')
    }
    const scopes = selectScopes(input.scopes, discovery.scopes)
    const client: McpOAuthClientCredentials = manual
      ? { ...manual, tokenAuthMethod: confidentialMethod(discovery)! }
      : await this.registerClient(discovery.networkScope, discovery, scopes)
    await this.database.begin(async transaction => {
      await insertPersonalMcpConnector(transaction, connector, { authType: 'user_oauth', actorId: actor.id })
      const secretRefId = await this.insertSecret(transaction, credentialSecrets, client.clientSecret, actor.id)
      await transaction`
        insert into mcp_oauth_clients (
          tenant_id, connector_id, registration, client_id, client_secret_ref_id, token_auth_method, redirect_uri, resource, issuer,
          authorization_endpoint, token_endpoint, registration_endpoint, revocation_endpoint, userinfo_endpoint, network_scope, iss_parameter_supported,
          scopes, offline_access, created_by, updated_by
        ) values (
          ${tenantId}, ${connector.id}, ${input.registration}, ${client.clientId}, ${secretRefId}, ${client.tokenAuthMethod},
          ${this.options.callbackUrl}, ${discovery.resource}, ${discovery.issuer},
          ${discovery.authorizationEndpoint}, ${discovery.tokenEndpoint}, ${discovery.registrationEndpoint}, ${discovery.revocationEndpoint}, ${discovery.userinfoEndpoint ?? null},
          ${discovery.networkScope}, ${discovery.issParameterSupported},
          ${scopes}, ${discovery.offlineAccess}, ${actor.id}, ${actor.id}
        )
      `
    })
    await this.audit(actor.id, 'connector.mcp.register', connector.id,
      `登记员工 OAuth 的 MCP Connector（${manual ? '手工填写客户端' : '自动注册客户端'}）；员工各自授权后开放其全部工具`)
    return this.connectors.requireConnector(connector.id)
  }

  async bindVerifiedSubject(input: { connectorId: string; userId: unknown; subject: unknown; actor: string }): Promise<void> {
    const actor = await requirePlatformAdminOnly(this.database, input.actor)
    const { userId, subject } = input
    if (typeof userId !== 'string' || !userId || typeof subject !== 'string' || !subject ||
        subject !== subject.trim() || subject.length > 512) throw invalidMcpConnectionInput('用户与外部 subject 必须有效')
    await this.database.begin(async transaction => {
      await this.lockClient(transaction, input.connectorId)
      const [eligible] = await transaction<{ ok: boolean }[]>`
        select o.userinfo_endpoint is not null and exists (
          select 1 from users u where u.tenant_id = o.tenant_id and u.id = ${userId}
            and u.status = 'active' and u.business_user
        ) as ok
        from mcp_oauth_clients o where o.tenant_id = ${tenantId} and o.connector_id = ${input.connectorId}
      `
      if (!eligible?.ok) throw invalidMcpConnectionInput('目标用户或 OAuth 连接器不支持预置身份')
      const [bound] = await transaction<{ userId: string; subject: string }[]>`
        select user_id as "userId", subject from mcp_oauth_subject_bindings
         where tenant_id = ${tenantId} and connector_id = ${input.connectorId} and (user_id = ${userId} or subject = ${subject})
      `
      if (bound && (bound.userId !== userId || bound.subject !== subject)) throw stateConflict('该员工或外部身份已绑定')
      if (!bound) await transaction`
        insert into mcp_oauth_subject_bindings (tenant_id, connector_id, user_id, subject)
        values (${tenantId}, ${input.connectorId}, ${userId}, ${subject})
      `
    })
    await this.audit(actor.id, 'connector.mcp.oauth_subject_bind', input.connectorId, '预置员工外部身份')
  }

  async probeVerifiedIdentity(input: { connectorId: string; actor: string }): Promise<{ verified: true }> {
    const actor = await requireAdminModuleActor(this.database, input.actor, 'connector', 'write')
    if (!this.options.oauth) throw mcpCredentialStoreUnavailable()
    if (!await this.options.oauth.verifyOperatorIdentity(input.connectorId, actor.id)) {
      throw new RequestError(403, 'MCP_OAUTH_PROBE_IDENTITY', '管理端探活未通过本人外部身份核对')
    }
    return { verified: true }
  }

  /** UA16：手工填写的客户端更换 Client Secret；已有授权不受影响。 */
  async replaceClientSecret(input: { connectorId: string; clientSecret: unknown; actor: string }): Promise<ConnectorDefinition> {
    const actor = await requireAdminModuleActor(this.database, input.actor, 'connector', 'write')
    const { credentialSecrets } = this.options
    if (!credentialSecrets) throw mcpCredentialStoreUnavailable()
    const clientSecret = requireClientSecret(input.clientSecret)
    await this.database.begin(async transaction => {
      const client = await this.lockClient(transaction, input.connectorId)
      if (client.registration !== 'manual' || !client.clientSecretRefId) throw stateConflict('自动注册的客户端没有可更换的 Client Secret，请重新注册')
      await credentialSecrets.rotate(transaction, { tenantId, credentialRefId: client.clientSecretRefId, bearerToken: clientSecret, actorId: actor.id })
      await transaction`
        update credential_refs set last_verified_at = now(), updated_by = ${actor.id}, updated_at = now()
         where tenant_id = ${tenantId} and id = ${client.clientSecretRefId}
      `
      await this.touch(transaction, input.connectorId, actor.id)
    })
    await this.audit(actor.id, 'connector.mcp.oauth_secret_replace', input.connectorId, '更换 Client Secret；员工的授权不受影响')
    return this.connectors.requireConnector(input.connectorId)
  }

  /**
   * 自动注册的客户端重新注册：先在提供方注册成功，再作废原客户端的全部授权。沿用登记时保存的授权服务器信息与地址范围，
   * 不重新按域名判断（5.3）。
   */
  async reregister(input: { connectorId: string; actor: string }): Promise<ConnectorDefinition> {
    const actor = await requireAdminModuleActor(this.database, input.actor, 'connector', 'write')
    const { credentialSecrets, oauth } = this.options
    if (!credentialSecrets || !oauth) throw mcpCredentialStoreUnavailable()
    const current = await this.loadClient(this.database, input.connectorId)
    if (current.registration !== 'dynamic') throw stateConflict('手工填写的客户端不能重新注册')
    const client = await this.registerClient(current.networkScope, {
      registrationEndpoint: current.registrationEndpoint, tokenAuthMethods: [current.tokenAuthMethod], offlineAccess: current.offlineAccess,
    }, current.scopes)
    let grants: McpOAuthGrantToRevoke[] = []
    let authorizations = 0
    await this.database.begin(async transaction => {
      const locked = await this.lockClient(transaction, input.connectorId)
      if (locked.clientId !== current.clientId) throw stateConflict('客户端刚被重新注册过，请刷新后查看')
      // 换掉客户端之前取出：要用原客户端在提供方撤销。
      grants = await oauth.collectGrants(transaction, { connectorId: input.connectorId })
      authorizations = (await transaction<{ id: string }[]>`
        delete from credential_refs cr
         using mcp_user_authorizations a
         where a.tenant_id = cr.tenant_id and a.credential_ref_id = cr.id
           and a.tenant_id = ${tenantId} and a.connector_id = ${input.connectorId}
        returning cr.id
      `).length
      const secretRefId = await this.insertSecret(transaction, credentialSecrets, client.clientSecret, actor.id)
      // 进行中的授权请求不删除：客户端已不同，员工会看到“连接器已改变”。
      await transaction`
        update mcp_oauth_clients
           set client_id = ${client.clientId}, client_secret_ref_id = ${secretRefId}, token_auth_method = ${client.tokenAuthMethod},
               redirect_uri = ${this.options.callbackUrl}
         where tenant_id = ${tenantId} and connector_id = ${input.connectorId}
      `
      if (locked.clientSecretRefId) await transaction`delete from credential_refs where tenant_id = ${tenantId} and id = ${locked.clientSecretRefId}`
      await this.touch(transaction, input.connectorId, actor.id)
    })
    void oauth.revokeGrants(grants, actor.id)
    await this.audit(actor.id, 'connector.mcp.oauth_reregister', input.connectorId, `重新注册 OAuth 客户端；已作废 ${authorizations} 名员工的授权`)
    return this.connectors.requireConnector(input.connectorId)
  }

  /** 手工填写的客户端：管理员已在提供方改好回调地址，平台改用当前的；已有授权保留。自动注册的用 `reregister`。 */
  async updateRedirectUri(input: { connectorId: string; actor: string }): Promise<ConnectorDefinition> {
    const actor = await requireAdminModuleActor(this.database, input.actor, 'connector', 'write')
    await this.database.begin(async transaction => {
      const client = await this.lockClient(transaction, input.connectorId)
      if (client.registration !== 'manual') throw stateConflict('自动注册的客户端需要重新注册才能更新回调地址')
      await transaction`
        update mcp_oauth_clients set redirect_uri = ${this.options.callbackUrl}
         where tenant_id = ${tenantId} and connector_id = ${input.connectorId}
      `
      await this.touch(transaction, input.connectorId, actor.id)
    })
    await this.audit(actor.id, 'connector.mcp.oauth_redirect_update', input.connectorId, `回调地址更新为 ${this.options.callbackUrl}`)
    return this.connectors.requireConnector(input.connectorId)
  }

  private async discover(endpoint: string): Promise<McpOAuthDiscovery> {
    try {
      const discovery = await McpOAuthProtocol.discover(endpoint, this.protocolOptions())
      if (!discovery.registrationEndpoint && !confidentialMethod(discovery)) {
        throw new McpOAuthDiscoveryError('unsupported', '授权服务器不支持自动注册，也不接受 Client Secret')
      }
      return discovery
    } catch (cause) {
      throw discoveryFailure(cause)
    }
  }

  private async registerClient(
    networkScope: McpOAuthNetworkScope,
    server: Pick<McpOAuthDiscovery, 'registrationEndpoint' | 'tokenAuthMethods' | 'offlineAccess'>,
    scopes: string[],
  ): Promise<McpOAuthClientCredentials> {
    try {
      const client = await new McpOAuthProtocol(networkScope, this.protocolOptions()).register(server, {
        clientName: CLIENT_NAME, redirectUri: this.options.callbackUrl, scopes,
      })
      if (client.clientSecret !== null && !isStorableSecret(client.clientSecret)) {
        throw new McpOAuthDiscoveryError('unsupported', '授权服务器返回的 Client Secret 无法保存')
      }
      return client
    } catch (cause) {
      // 服务接受 Client Secret 的用单独的错误码，管理员可改为手工填写。
      if (cause instanceof McpOAuthDiscoveryError && cause.kind === 'unsupported' && confidentialMethod(server)) {
        throw new RequestError(422, 'MCP_OAUTH_REGISTRATION_REJECTED', cause.message)
      }
      throw discoveryFailure(cause)
    }
  }

  private protocolOptions() {
    const { transport, timeoutMs, network, allowInternalHttp } = this.options
    return {
      ...(transport ? { transport } : {}), ...(timeoutMs ? { timeoutMs } : {}), ...(network ? { network } : {}),
      allowInternalHttp: allowInternalHttp === true,
    }
  }

  private async insertSecret(
    transaction: DatabaseTransaction, secrets: PostgresEncryptedCredentialStore, clientSecret: string | null, actorId: string,
  ): Promise<string | null> {
    if (clientSecret === null) return null
    const id = `credential-mcp-oauth-client-${randomUUID()}`
    await transaction`
      insert into credential_refs (id, tenant_id, backend, external_ref, status, last_verified_at, updated_by)
      values (${id}, ${tenantId}, 'postgres-encrypted', ${id}, 'configured', now(), ${actorId})
    `
    await secrets.create(transaction, { tenantId, credentialRefId: id, bearerToken: clientSecret, actorId })
    return id
  }

  private async lockClient(transaction: DatabaseTransaction, connectorId: string): Promise<RegisteredClientRow> {
    await transaction`select 1 from connectors where tenant_id = ${tenantId} and id = ${connectorId} for update`
    return this.loadClient(transaction, connectorId)
  }

  private async loadClient(sql: DatabaseClient | DatabaseTransaction, connectorId: string): Promise<RegisteredClientRow> {
    const [client] = await sql<RegisteredClientRow[]>`
      select o.registration, o.client_id as "clientId", o.client_secret_ref_id as "clientSecretRefId", o.token_auth_method as "tokenAuthMethod",
             o.registration_endpoint as "registrationEndpoint", o.network_scope as "networkScope", o.scopes,
             o.offline_access as "offlineAccess", o.redirect_uri as "redirectUri"
        from mcp_oauth_clients o
        join connectors c on c.tenant_id = o.tenant_id and c.id = o.connector_id and c.deleted_at is null
       where o.tenant_id = ${tenantId} and o.connector_id = ${connectorId}
    `
    if (!client) throw notFound('目标不是员工 OAuth 的 MCP Connector')
    return client
  }

  private async touch(transaction: DatabaseTransaction, connectorId: string, actorId: string) {
    await transaction`
      update mcp_oauth_clients set updated_by = ${actorId}, updated_at = now() where tenant_id = ${tenantId} and connector_id = ${connectorId}
    `
    await transaction`update connectors set updated_at = now() where tenant_id = ${tenantId} and id = ${connectorId}`
  }

  private audit(actorId: string, action: string, objectId: string, detail: string) {
    return this.options.audit?.appendAudit(actorId, action, objectId, 'success', `trace-tool-${randomUUID()}`, detail) ?? Promise.resolve()
  }
}

function registrationOf(discovery: McpOAuthDiscovery): 'dynamic' | 'manual' {
  return discovery.registrationEndpoint ? 'dynamic' : 'manual'
}

/** 手工填写的客户端一律使用 Client Secret（UA6）。 */
function confidentialMethod(discovery: Pick<McpOAuthDiscovery, 'tokenAuthMethods'>): McpOAuthTokenAuthMethod | undefined {
  return discovery.tokenAuthMethods.find(method => method !== 'none')
}

/** UA15：只能从服务列出的权限中选，至少一项；服务没有列出时不指定。 */
export function selectScopes(selected: unknown, listed: string[]): string[] {
  const values = Array.isArray(selected) ? selected : []
  const scopes = listed.filter(scope => values.includes(scope))
  if (values.some(value => !listed.includes(value as string))) {
    throw new RequestError(409, 'MCP_OAUTH_DISCOVERY_CHANGED', '服务列出的权限已改变，请重新检查')
  }
  if (listed.length && !scopes.length) throw invalidMcpConnectionInput('至少选择一项向员工请求的权限')
  return scopes
}

export function requireClientId(value: unknown): string {
  const clientId = typeof value === 'string' ? value.trim() : ''
  if (!clientId || clientId.length > 2048) throw invalidMcpConnectionInput('请填写 Client ID')
  return clientId
}

export function requireClientSecret(value: unknown): string {
  const clientSecret = typeof value === 'string' ? value.trim() : ''
  if (!clientSecret) throw invalidMcpConnectionInput('请填写 Client Secret')
  if (!isStorableSecret(clientSecret)) throw invalidMcpConnectionInput('Client Secret 过长或包含空白字符')
  return clientSecret
}

function isStorableSecret(value: string) {
  try { return Boolean(normalizeBearerToken(value)) } catch { return false }
}

function discoveryFailure(cause: unknown): unknown {
  if (!(cause instanceof McpOAuthDiscoveryError)) return cause
  // UA22：只因内网 HTTP 开关未开启，单独的错误码，不提示改选个人 Token 或手工填写客户端。
  if (cause.kind === 'blocked_http') return new RequestError(422, 'MCP_OAUTH_HTTP_BLOCKED', cause.message)
  return cause.kind === 'unreachable'
    ? new RequestError(503, 'MCP_OAUTH_UNREACHABLE', cause.message)
    : new RequestError(422, 'MCP_OAUTH_UNSUPPORTED', cause.message)
}
