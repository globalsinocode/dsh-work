import { createHash, randomBytes, randomUUID } from 'node:crypto'

import type { AuditTrail } from '../../domain/audit-trail.ts'
import { RequestError, notFound } from '../../domain/request-errors.ts'
import { tenantId } from '../../domain/tenant.ts'
import type { McpAuthorizationFailure, McpAuthorizationOutcome, McpAuthorizationStatus } from '../../domain/types.ts'
import type { DatabaseClient, DatabaseTransaction } from '../../infrastructure/postgres/database.ts'
import { buildAuthorizationUrl, createPkce, requestedScope } from './mcp-oauth-protocol.ts'
import { checkAuthorizationPageUrl, oauthNetworkPolicy, type McpOAuthNetworkScope } from './mcp-oauth-transport.ts'
import type { PostgresMcpOAuthService } from './mcp-oauth-service.ts'
import type { PostgresMcpUserConnectionService } from './mcp-user-connection-service.ts'
import { writeMcpUserAuthorization } from './mcp-user-authorization-writer.ts'
import type { PostgresEncryptedCredentialStore } from './postgres-encrypted-credential-store.ts'
import { mcpCredentialStoreUnavailable } from './postgres-mcp-connector-service.ts'

/** 员工端页面的固定路径；回调地址登记在提供方，改动会让已登记的客户端全部失效。 */
const MCP_OAUTH_START_PATH = '/oauth/mcp/start'
const MCP_OAUTH_CALLBACK_PATH = '/oauth/mcp/callback'

const REQUEST_TTL_MS = 10 * 60_000
/** 回调在过期前一刻到达时，换取与校验可能跨过过期时间：这段时间内仍算进行中，不提前告诉原页面超时。 */
const CALLBACK_GRACE_MS = 60_000

/** UA18：员工端默认入口下的回调地址。 */
export function mcpOAuthCallbackUrl(workbenchOrigin: string): string {
  return `${workbenchOrigin}${MCP_OAUTH_CALLBACK_PATH}`
}

export interface McpAuthorizationRequest {
  id: string
  /** 回调所用入口下的发起地址；原页面可能在另一个入口。 */
  startUrl: string
}

/** 提供方带回回调页的参数。 */
export interface McpOAuthCallbackParameters {
  state?: unknown
  code?: unknown
  error?: unknown
  iss?: unknown
}

export interface McpAuthorizationStore {
  create(userId: string, connectorId: string): Promise<McpAuthorizationRequest>
  status(userId: string, requestId: string): Promise<{ status: McpAuthorizationStatus }>
  start(userId: string, requestId: string): Promise<McpAuthorizationOutcome>
  callback(userId: string, parameters: McpOAuthCallbackParameters): Promise<McpAuthorizationOutcome>
}

interface RequestRow {
  id: string
  connectorId: string
  userId: string
  clientId: string
  codeVerifier: string | null
  consumed: boolean
  expired: boolean
  result: 'authorized' | McpAuthorizationFailure | null
  name: string
  endpoint: string
  /** Connector 仍可授权，且客户端与回调地址仍是创建请求时的。 */
  current: boolean
  authorizationEndpoint: string | null
  resource: string | null
  issuer: string | null
  issParameterSupported: boolean | null
  scopes: string[] | null
  offlineAccess: boolean | null
  networkScope: McpOAuthNetworkScope | null
}

/** 员工自己看不到停用后的结果：对外同 `connector_changed`，只在审计中区分。 */
type SaveResult = 'authorized' | McpAuthorizationFailure | 'user_inactive'

const AUDIT_DETAILS: Record<Exclude<SaveResult, 'authorized'>, string> = {
  denied: '员工在授权页拒绝了授权',
  wrong_account: '完成授权的不是发起授权的员工，没有保存',
  rejected: '提供方没有通过员工的 OAuth 授权，没有保存',
  insufficient_scope: '服务要求更多权限，员工的 OAuth 授权没有保存',
  unreachable: '提供方连不上，员工的 OAuth 授权没有保存',
  client_rejected: '授权服务器拒绝了平台的 OAuth 客户端，员工的授权没有保存',
  token_too_large: '提供方签发的令牌超过保存上限，员工的授权没有保存',
  connector_changed: 'Connector 在授权期间被修改、停用或删除，员工的授权没有保存',
  user_inactive: '员工账号在授权期间被停用，授权没有保存',
}

/** MCP 员工个人授权方案 5.3“发起”“回调”“原页面更新”：一次员工 OAuth 授权从创建请求到保存令牌。 */
export class PostgresMcpOAuthAuthorizationService implements McpAuthorizationStore {
  private readonly database: DatabaseClient
  private readonly connections: PostgresMcpUserConnectionService
  private readonly workbenchOrigin: string
  private readonly credentialSecrets?: PostgresEncryptedCredentialStore
  private readonly oauth?: PostgresMcpOAuthService
  private readonly operations?: Pick<AuditTrail, 'appendAudit'>
  private readonly allowInternalHttp: boolean

  constructor(
    database: DatabaseClient,
    connections: PostgresMcpUserConnectionService,
    options: {
      /** UA18：员工端默认入口。 */
      workbenchOrigin: string
      credentialSecrets?: PostgresEncryptedCredentialStore
      oauth?: PostgresMcpOAuthService
      operations?: Pick<AuditTrail, 'appendAudit'>
      /** 内网 HTTP 开关（UA22），按启动配置。 */
      allowInternalHttp?: boolean
    },
  ) {
    this.database = database
    this.connections = connections
    this.workbenchOrigin = options.workbenchOrigin
    this.credentialSecrets = options.credentialSecrets
    this.oauth = options.oauth
    this.operations = options.operations
    this.allowInternalHttp = options.allowInternalHttp === true
  }

  async create(userId: string, connectorId: string): Promise<McpAuthorizationRequest> {
    const connector = await this.connections.requireAuthorizable(userId, connectorId)
    if (!this.oauth || !this.credentialSecrets) throw mcpCredentialStoreUnavailable()
    const [client] = connector.authType === 'user_oauth' ? await this.database<{ clientId: string; redirectUri: string }[]>`
      select client_id as "clientId", redirect_uri as "redirectUri" from mcp_oauth_clients
       where tenant_id = ${tenantId} and connector_id = ${connectorId}
    ` : []
    if (!client) throw new RequestError(422, 'MCP_AUTH_TYPE_MISMATCH', `${connector.name} 不使用 OAuth 授权`, '刷新页面后重新授权。')
    if (client.redirectUri !== mcpOAuthCallbackUrl(this.workbenchOrigin)) {
      throw new RequestError(409, 'MCP_OAUTH_REDIRECT_CHANGED', `平台地址已改变，暂时不能授权 ${connector.name}。请联系管理员更新回调地址。`, '请联系管理员更新回调地址。')
    }
    const id = `mcp-authorization-${randomUUID()}`
    await this.database`
      insert into mcp_oauth_authorization_requests (id, tenant_id, connector_id, user_id, client_id, expires_at)
      values (${id}, ${tenantId}, ${connectorId}, ${userId}, ${client.clientId}, now() + ${REQUEST_TTL_MS} * interval '1 millisecond')
    `
    const startUrl = new URL(MCP_OAUTH_START_PATH, this.workbenchOrigin)
    startUrl.searchParams.set('request', id)
    return { id, startUrl: startUrl.toString() }
  }

  /** 只有创建请求的员工能查。 */
  async status(userId: string, requestId: string): Promise<{ status: McpAuthorizationStatus }> {
    const [row] = await this.database<Array<{ result: RequestRow['result']; pending: boolean }>>`
      select result,
             (expires_at > now() or coalesce(consumed_at > now() - ${CALLBACK_GRACE_MS} * interval '1 millisecond', false)) as pending
        from mcp_oauth_authorization_requests
       where tenant_id = ${tenantId} and id = ${requestId} and user_id = ${userId}
    `
    if (!row) throw notFound('授权请求不存在')
    return { status: row.result ?? (row.pending ? 'pending' : 'expired') }
  }

  /** 新标签页的发起地址：核对登录的员工后生成 state 与 PKCE 校验值。刷新页面会重新生成，之前的随即失效。 */
  async start(userId: string, requestId: string): Promise<McpAuthorizationOutcome> {
    return this.database.begin(async transaction => {
      const row = await this.lockRequest(transaction, { id: requestId })
      if (!row) return { status: 'invalid', name: null }
      if (row.userId !== userId) {
        if (!row.result && !row.consumed && !row.expired) await this.finish(transaction, row.id, 'wrong_account')
        return { status: 'wrong_account', name: null }
      }
      if (row.result || row.consumed) return { status: 'invalid', name: row.name }
      if (row.expired) return { status: 'expired', name: row.name }
      if (!row.current || !row.authorizationEndpoint || !row.resource || !row.networkScope) {
        await this.finish(transaction, row.id, 'connector_changed')
        return { status: 'connector_changed', name: row.name }
      }
      // UA22：跳转前按当前开关复查授权页地址。开关关闭后，员工不会再在 HTTP 登录页输入账号密码。
      const policy = oauthNetworkPolicy(row.networkScope, this.allowInternalHttp)
      if (checkAuthorizationPageUrl(row.authorizationEndpoint, policy, new URL(row.endpoint).hostname) !== 'ok') {
        await this.finish(transaction, row.id, 'unreachable')
        return { status: 'unreachable', name: row.name }
      }
      const state = randomBytes(32).toString('base64url')
      const { verifier, challenge } = createPkce()
      await transaction`
        update mcp_oauth_authorization_requests
           set state_digest = ${digest(state)}, code_verifier = ${verifier}, started_at = now(),
               expires_at = now() + ${REQUEST_TTL_MS} * interval '1 millisecond'
         where tenant_id = ${tenantId} and id = ${row.id}
      `
      return {
        status: 'redirect',
        name: row.name,
        url: buildAuthorizationUrl({
          authorizationEndpoint: row.authorizationEndpoint,
          clientId: row.clientId,
          redirectUri: mcpOAuthCallbackUrl(this.workbenchOrigin),
          resource: row.resource,
          scope: requestedScope(row.scopes ?? [], row.offlineAccess ?? false),
          state,
          codeChallenge: challenge,
        }),
      }
    })
  }

  /** 回调：先用掉 state 再换取令牌，之后无论成败都不能重用；校验通过才保存。 */
  async callback(userId: string, parameters: McpOAuthCallbackParameters): Promise<McpAuthorizationOutcome> {
    const state = text(parameters.state)
    if (!state) return { status: 'invalid', name: null }
    const consumed = await this.database.begin(async transaction => {
      const row = await this.lockRequest(transaction, { stateDigest: digest(state) })
      if (!row || row.consumed || row.result) return { status: 'invalid' as const, name: null }
      if (row.expired) return { status: 'expired' as const, name: row.userId === userId ? row.name : null }
      const failure = refusal(row, userId, parameters)
      await transaction`
        update mcp_oauth_authorization_requests set consumed_at = now(), code_verifier = null
         where tenant_id = ${tenantId} and id = ${row.id}
      `
      if (failure) await this.finish(transaction, row.id, failure)
      return { status: 'consumed' as const, row, failure }
    })
    if (consumed.status !== 'consumed') return consumed
    const { row } = consumed
    if (consumed.failure) {
      await this.audit(userId, row.connectorId, consumed.failure)
      return { status: consumed.failure, name: consumed.failure === 'wrong_account' ? null : row.name }
    }
    const result = await this.exchangeAndSave(row, text(parameters.code)!)
    await this.audit(userId, row.connectorId, result)
    return { status: result === 'user_inactive' ? 'connector_changed' : result, name: row.name }
  }

  private async exchangeAndSave(row: RequestRow, code: string): Promise<SaveResult> {
    const { credentialSecrets, oauth } = this
    let revoke: (() => void) | undefined
    try {
      if (!oauth || !credentialSecrets) throw mcpCredentialStoreUnavailable()
      const exchanged = await oauth.exchangeCode(
        { connectorId: row.connectorId, endpoint: row.endpoint, clientId: row.clientId, userId: row.userId },
        { code, codeVerifier: row.codeVerifier ?? '', redirectUri: mcpOAuthCallbackUrl(this.workbenchOrigin) },
      )
      if (exchanged.status !== 'ok') {
        await this.finish(this.database, row.id, exchanged.status)
        return exchanged.status
      }
      const { grant } = exchanged
      revoke = exchanged.revoke
      // 结果与授权在同一事务写入：提交后连接中断时，凭结果就能确认已经保存。
      const result = await this.database.begin(async transaction => {
        // 被替换的旧令牌不在提供方撤销：有的提供方会连同一员工刚取得的新令牌一起作废。
        const written = await writeMcpUserAuthorization(transaction, {
          userId: row.userId, connectorId: row.connectorId, authType: 'user_oauth', endpoint: row.endpoint,
          clientId: row.clientId, tokenExpiresAt: grant.expiresAt,
          writeSecret: (tx, credentialRefId) =>
            credentialSecrets.createOAuthTokens(tx, { tenantId, credentialRefId, tokens: grant, actorId: row.userId }),
        })
        const saved = written === 'created' || written === 'replaced' ? 'authorized' : written
        await this.finish(transaction, row.id, saved === 'user_inactive' ? 'connector_changed' : saved)
        return saved
      })
      if (result !== 'authorized') revoke()
      return result
    } catch (cause) {
      const current = await this.settle(row.id)
      if (current === 'authorized') return current
      // 查不到结果时不撤销：令牌可能已经保存。
      if (current !== 'unknown') revoke?.()
      throw cause
    }
  }

  /**
   * 保存出错后确定结果。连接中断时提交可能还在进行：先写入失败结果，会等它放开请求所在的行，
   * 写不进去说明已经提交，以提交的结果为准。
   */
  private async settle(requestId: string): Promise<RequestRow['result'] | 'unknown' | undefined> {
    try {
      await this.finish(this.database, requestId, 'unreachable')
      const [current] = await this.database<{ result: RequestRow['result'] }[]>`
        select result from mcp_oauth_authorization_requests where tenant_id = ${tenantId} and id = ${requestId}
      `
      return current?.result
    } catch (error) {
      console.warn('MCP OAuth authorization result unknown:', error instanceof Error ? error.message : 'unknown')
      return 'unknown'
    }
  }

  private async lockRequest(transaction: DatabaseTransaction, key: { id: string } | { stateDigest: string }): Promise<RequestRow | undefined> {
    const [row] = await transaction<RequestRow[]>`
      select q.id, q.connector_id as "connectorId", q.user_id as "userId", q.client_id as "clientId", q.code_verifier as "codeVerifier",
             q.consumed_at is not null as consumed, q.expires_at <= now() as expired, q.result, c.name, c.endpoint,
             coalesce(c.deleted_at is null and c.status <> 'disabled' and c.auth_type = 'user_oauth'
               and o.client_id = q.client_id and o.redirect_uri = ${mcpOAuthCallbackUrl(this.workbenchOrigin)}, false) as current,
             o.authorization_endpoint as "authorizationEndpoint", o.resource, o.issuer,
             o.iss_parameter_supported as "issParameterSupported", o.scopes, o.offline_access as "offlineAccess",
             o.network_scope as "networkScope"
        from mcp_oauth_authorization_requests q
        join connectors c on c.tenant_id = q.tenant_id and c.id = q.connector_id
        left join mcp_oauth_clients o on o.tenant_id = q.tenant_id and o.connector_id = q.connector_id
       where q.tenant_id = ${tenantId}
         and ${'id' in key ? transaction`q.id = ${key.id}` : transaction`q.state_digest = ${key.stateDigest}`}
       for update of q
    `
    return row
  }

  private async finish(sql: DatabaseClient | DatabaseTransaction, requestId: string, result: 'authorized' | McpAuthorizationFailure) {
    await sql`
      update mcp_oauth_authorization_requests set result = ${result}, finished_at = now()
       where tenant_id = ${tenantId} and id = ${requestId} and result is null
    `
  }

  private async audit(actorId: string, connectorId: string, result: SaveResult) {
    await this.operations?.appendAudit(actorId, 'connector.mcp.user_authorize', connectorId, result === 'authorized' ? 'success' : 'failed',
      `trace-tool-${randomUUID()}`, result === 'authorized' ? '员工完成了 OAuth 授权' : AUDIT_DETAILS[result])
  }
}

/** 不需要换取令牌就能确定的结果。先核对员工与签发者（RFC 9207），再看提供方返回了什么。 */
function refusal(row: RequestRow, userId: string, parameters: McpOAuthCallbackParameters): McpAuthorizationFailure | null {
  if (row.userId !== userId) return 'wrong_account'
  if (!row.current) return 'connector_changed'
  const issuer = text(parameters.iss)
  if (issuer === undefined ? row.issParameterSupported : issuer !== row.issuer) return 'rejected'
  const error = text(parameters.error)
  if (error === 'access_denied') return 'denied'
  if (error === 'temporarily_unavailable' || error === 'server_error') return 'unreachable'
  if (error === 'unauthorized_client') return 'client_rejected'
  return error !== undefined || text(parameters.code) === undefined ? 'rejected' : null
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined
}

function digest(state: string) {
  return createHash('sha256').update(state).digest('hex')
}
