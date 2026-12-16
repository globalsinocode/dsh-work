import { randomUUID } from 'node:crypto'

import type { AuditTrail } from '../../domain/audit-trail.ts'
import { tenantId } from '../../domain/tenant.ts'
import type { McpSkipReason } from '../../domain/types.ts'
import type { DatabaseClient, DatabaseTransaction } from '../../infrastructure/postgres/database.ts'
import { probeMcpAuthentication, type McpProbeFetch } from './mcp-authentication-probe.ts'
import { McpOAuthProtocol, type McpOAuthClient, type McpOAuthTokenAuthMethod, type McpOAuthTokenGrant, type McpOAuthTransport } from './mcp-oauth-protocol.ts'
import type { McpOAuthNetworkOverrides, McpOAuthNetworkScope } from './mcp-oauth-transport.ts'
import type { McpOAuthTokens, PostgresEncryptedCredentialStore } from './postgres-encrypted-credential-store.ts'

/** 剩余有效期不足时在运行启动前刷新（UA8）。 */
const REFRESH_WINDOW_MS = 15 * 60_000
/** 一次运行启动最多为刷新（含等待其他运行刷新）多等这么久（5.4）。 */
const REFRESH_WAIT_MS = 5_000
/**
 * 刷新请求自身的时限，长于运行等待的时限：提供方轮换刷新令牌时，放弃已经发出的请求会丢失新令牌，员工只能重新授权。
 * 运行不再等待后请求继续，拿到新令牌仍写回。占用须覆盖请求、写回的重试与最后一次写回的等锁时间，否则另一次运行会重复使用旧的刷新令牌。
 */
const REFRESH_REQUEST_TIMEOUT_MS = 20_000
const REFRESH_CLAIM_MS = 120_000
const REFRESH_POLL_MS = 100
/** 写回失败时在占用期内重试：新令牌已签发、旧的已作废，丢掉它员工就要重新授权。 */
const WRITE_BACK_RETRY_DELAYS_MS = [200, 1_000, 3_000]
const WRITE_BACK_RETRY_WINDOW_MS = 45_000

/** 回调页等待换取令牌的时限。 */
const EXCHANGE_TIMEOUT_MS = 15_000
const REVOKE_TIMEOUT_MS = 5_000
const REVOKE_CONCURRENCY = 4

export interface McpOAuthFailure {
  code: 'MCP_OAUTH_CLIENT_REJECTED' | 'MCP_OAUTH_REFRESH_REJECTED' | 'MCP_OAUTH_INSUFFICIENT_SCOPE'
  message: string
  userId: string
  runId: string
}

export interface McpOAuthServiceOptions {
  audit?: Pick<AuditTrail, 'appendAudit'>
  /** 需要管理员处理的失败写入错误记录（5.3“刷新”、5.4）。 */
  reportFailure?: (failure: McpOAuthFailure) => void
  /** 内网 HTTP 开关（UA22），按启动配置；关闭后已保存的 HTTP 地址按连不上处理。 */
  allowInternalHttp?: boolean
  /** 以下只有测试替换。 */
  probe?: { fetch?: McpProbeFetch; timeoutMs?: number }
  transport?: McpOAuthTransport
  refreshWaitMs?: number
  network?: McpOAuthNetworkOverrides
}

export interface McpOAuthAuthorization {
  credentialRefId: string
  tokenExpiresAt: Date | null
}

/** 断开、删除 Connector 与停用员工时，删除前取出的令牌；提交后用来在提供方撤销。 */
export interface McpOAuthGrantToRevoke {
  connectorId: string
  networkScope: McpOAuthNetworkScope
  client: McpOAuthClient
  tokens: McpOAuthTokens
}

/** 用授权码换取并校验的结果；没有保存时调用方用 `revoke` 撤销。 */
export type McpOAuthExchangeResult =
  | { status: 'ok'; grant: McpOAuthTokenGrant; revoke: () => void }
  | { status: 'wrong_account' | 'rejected' | 'client_rejected' | 'unreachable' | 'token_too_large' | 'insufficient_scope' | 'connector_changed' }

type CheckResult = { token: string } | { skip: McpSkipReason }
interface UsableAuthorization { status: 'usable'; authorization: McpOAuthAuthorization; tokens: McpOAuthTokens }
type AuthorizationResult =
  | UsableAuthorization
  | { status: McpSkipReason }

interface CheckContext {
  connectorId: string
  endpoint: string
  userId: string
  runId: string
}

interface ClientRow {
  connectorName: string
  networkScope: McpOAuthNetworkScope
  clientId: string
  clientSecretRefId: string | null
  tokenAuthMethod: McpOAuthTokenAuthMethod
  resource: string
  tokenEndpoint: string
  revocationEndpoint: string | null
  userinfoEndpoint: string | null
}

/** MCP 员工个人授权方案 5.3、5.4：员工 OAuth 令牌在运行启动前的刷新与检查，以及作废时的撤销。 */
export class PostgresMcpOAuthService {
  private readonly database: DatabaseClient
  private readonly credentialSecrets: PostgresEncryptedCredentialStore
  private readonly options: McpOAuthServiceOptions

  constructor(database: DatabaseClient, credentialSecrets: PostgresEncryptedCredentialStore, options: McpOAuthServiceOptions = {}) {
    this.database = database
    this.credentialSecrets = credentialSecrets
    this.options = options
  }

  /** 5.4 启动前检查：需要时刷新，再用访问令牌做认证判定。一次启动最多刷新一次。 */
  async checkAuthorization(context: CheckContext, initial: McpOAuthAuthorization): Promise<CheckResult> {
    const start = await this.usable(context, initial)
    if (start.status !== 'usable') return { skip: start.status }
    let { authorization, tokens } = start
    let refreshed = false
    let rotated = false
    const remaining = authorization.tokenExpiresAt ? authorization.tokenExpiresAt.getTime() - Date.now() : Infinity
    if (remaining < REFRESH_WINDOW_MS) {
      if (tokens.refreshToken) {
        refreshed = true
        const result = await this.refresh(context, authorization, tokens)
        rotated = result.status === 'usable'
        if (result.status === 'usable') ({ authorization, tokens } = result)
        // 提供方暂时不可用时，仍有效的访问令牌照常使用。
        else if (result.status !== 'unavailable' || !isValid(authorization)) return { skip: result.status }
      } else if (!isValid(authorization)) {
        await this.markNeedsReauth(context, authorization)
        return { skip: 'needs_reauth' }
      }
    }
    let probe = await this.probe(context.endpoint, tokens)
    if (probe === 'invalid' && tokens.refreshToken && !refreshed) {
      const result = await this.refresh(context, authorization, tokens)
      if (result.status !== 'usable') return { skip: result.status }
      ;({ authorization, tokens } = result)
      probe = await this.probe(context.endpoint, tokens)
    } else if (probe === 'invalid' && refreshed && !rotated) {
      // 没等到刷新结果，原访问令牌又被拒：刷新可能刚在这期间完成，有新令牌就用新的；
      // 否则不知道授权是否还有效，不要求员工重新授权。
      const latest = await this.latest(context)
      if (latest.status !== 'usable') return { skip: latest.status }
      if (latest.authorization.credentialRefId === authorization.credentialRefId) return { skip: 'unavailable' }
      ;({ authorization, tokens } = latest)
      probe = await this.probe(context.endpoint, tokens)
    }
    if (probe === 'valid') return { token: tokens.accessToken }
    if (probe === 'invalid') {
      await this.markNeedsReauth(context, authorization)
      return { skip: 'needs_reauth' }
    }
    if (probe === 'insufficient_scope') {
      this.report(context, 'MCP_OAUTH_INSUFFICIENT_SCOPE', `${await this.connectorName(context.connectorId)} 要求更多权限，员工的授权不够用`)
    }
    return { skip: 'unavailable' }
  }

  /** 5.3“回调”：换取令牌并用认证判定校验；没有通过或不能保存的令牌随即撤销。 */
  async exchangeCode(
    target: { connectorId: string; endpoint: string; clientId: string; userId: string },
    input: { code: string; codeVerifier: string; redirectUri: string },
  ): Promise<McpOAuthExchangeResult> {
    const row = await this.loadClient(target.connectorId)
    if (!row || row.clientId !== target.clientId) return { status: 'connector_changed' }
    const client = await this.toClient(row)
    if (!client) return { status: 'client_rejected' }
    const bound = row.userinfoEndpoint ? await this.boundSubject(target.connectorId, target.userId) : null
    if (row.userinfoEndpoint && !bound) return { status: 'wrong_account' }
    const protocol = this.protocol(row.networkScope, EXCHANGE_TIMEOUT_MS)
    const result = await protocol.exchange(client, input)
    const revokeTokens = (tokens: McpOAuthTokens) =>
      void this.revokeGrants([{ connectorId: target.connectorId, networkScope: row.networkScope, client, tokens }], target.userId)
    if (result.status !== 'ok') {
      if (result.unsaved) revokeTokens(result.unsaved)
      return { status: result.status === 'invalid_grant' ? 'rejected' : result.status === 'invalid_client' ? 'client_rejected' : result.status }
    }
    const { grant } = result
    const revoke = () => revokeTokens(grant)
    if (row.userinfoEndpoint && await protocol.readSubject(row.userinfoEndpoint, grant.accessToken) !== bound) {
      await this.revokeGrants([{ connectorId: target.connectorId, networkScope: row.networkScope, client, tokens: grant }], target.userId)
      return { status: 'wrong_account' }
    }
    const probe = await this.probe(target.endpoint, grant)
    if (probe === 'valid') return { status: 'ok', grant, revoke }
    revoke()
    return { status: probe === 'invalid' ? 'rejected' : probe }
  }

  /** 管理探活仅使用同时登录了管理端和员工端的同一操作人的现有授权；不签发或保存探活令牌。 */
  async verifyOperatorIdentity(connectorId: string, userId: string): Promise<boolean> {
    const [row] = await this.database<Array<{
      subject: string; userinfoEndpoint: string; networkScope: McpOAuthNetworkScope
      credentialRefId: string; tokenExpiresAt: Date | null; endpoint: string
    }>>`
      select b.subject, o.userinfo_endpoint as "userinfoEndpoint", o.network_scope as "networkScope",
             a.credential_ref_id as "credentialRefId", a.token_expires_at as "tokenExpiresAt", c.endpoint
        from mcp_oauth_subject_bindings b
        join mcp_oauth_clients o using (tenant_id, connector_id)
        join connectors c on c.tenant_id = b.tenant_id and c.id = b.connector_id
        join users u on u.tenant_id = b.tenant_id and u.id = b.user_id and u.status = 'active'
        join mcp_user_authorizations a on a.tenant_id = b.tenant_id and a.connector_id = b.connector_id and a.user_id = b.user_id
       where b.tenant_id = ${tenantId} and b.connector_id = ${connectorId} and b.user_id = ${userId}
         and a.status = 'active' and o.userinfo_endpoint is not null and c.deleted_at is null and c.status <> 'disabled'
    `
    const tokens = row && (!row.tokenExpiresAt || row.tokenExpiresAt > new Date()) ? await this.readTokens(row) : null
    const verified = Boolean(row && tokens &&
      await this.protocol(row.networkScope, REVOKE_TIMEOUT_MS).readSubject(row.userinfoEndpoint, tokens.accessToken) === row.subject &&
      await this.probe(row.endpoint, tokens) === 'valid')
    await this.options.audit?.appendAudit(userId, 'connector.mcp.oauth_identity_probe', connectorId,
      verified ? 'success' : 'failed', `trace-tool-${randomUUID()}`, verified ? '操作员本人外部身份与 MCP 探活核对通过' : '操作员外部身份或 MCP 探活核对失败')
    return verified
  }

  private async boundSubject(connectorId: string, userId: string): Promise<string | null> {
    const [binding] = await this.database<{ subject: string }[]>`
      select subject from mcp_oauth_subject_bindings where tenant_id = ${tenantId} and connector_id = ${connectorId} and user_id = ${userId}
    `
    return binding?.subject ?? null
  }

  /** 删除授权的事务内、删除之前调用；调用方已锁住员工或 Connector，期间刷新不会写回。解不开的不撤销。 */
  async collectGrants(transaction: DatabaseTransaction, filter: { connectorId?: string; userId?: string }): Promise<McpOAuthGrantToRevoke[]> {
    const rows = await transaction<Array<ClientRow & { connectorId: string; credentialRefId: string }>>`
      select c.id as "connectorId", c.name as "connectorName", a.credential_ref_id as "credentialRefId",
             ${clientColumns(transaction)}
        from mcp_user_authorizations a
        join connectors c on c.tenant_id = a.tenant_id and c.id = a.connector_id
        join mcp_oauth_clients o on o.tenant_id = a.tenant_id and o.connector_id = a.connector_id
       where a.tenant_id = ${tenantId} and o.revocation_endpoint is not null
         ${filter.connectorId === undefined ? transaction`` : transaction`and a.connector_id = ${filter.connectorId}`}
         ${filter.userId === undefined ? transaction`` : transaction`and a.user_id = ${filter.userId}`}
    `
    const grants: McpOAuthGrantToRevoke[] = []
    for (const row of rows) {
      const tokens = await this.readTokens(row, transaction)
      const client = tokens && await this.toClient(row, transaction)
      if (client) grants.push({ connectorId: row.connectorId, networkScope: row.networkScope, client, tokens })
    }
    return grants
  }

  /** 提交后调用，不需要等待：撤销失败只写审计（5.3“断开与撤销”）。从不抛错。 */
  async revokeGrants(grants: McpOAuthGrantToRevoke[], actorId: string): Promise<void> {
    const failed = new Map<string, number>()
    const queue = [...grants]
    await Promise.all(Array.from({ length: Math.min(REVOKE_CONCURRENCY, queue.length) }, async () => {
      for (let grant = queue.shift(); grant; grant = queue.shift()) {
        const revoked = await this.protocol(grant.networkScope, REVOKE_TIMEOUT_MS).revoke(grant.client, grant.tokens).catch(() => false)
        if (!revoked) failed.set(grant.connectorId, (failed.get(grant.connectorId) ?? 0) + 1)
      }
    }))
    for (const [connectorId, count] of failed) {
      await this.options.audit?.appendAudit(actorId, 'connector.mcp.oauth_revoke', connectorId, 'failed', `trace-tool-${randomUUID()}`,
        `已删除平台保存的 OAuth 令牌，但有 ${count} 份没能在提供方撤销`)
        .catch(error => console.warn('MCP OAuth revoke audit failed:', error instanceof Error ? error.message : 'unknown'))
    }
  }

  private async refresh(context: CheckContext, authorization: McpOAuthAuthorization, tokens: McpOAuthTokens): Promise<AuthorizationResult> {
    const deadline = Date.now() + (this.options.refreshWaitMs ?? REFRESH_WAIT_MS)
    const claimId = randomUUID()
    // 只有授权仍指向本次检查所用的凭据时才能占用：其他运行刚刷新完的，直接用新令牌，不再用已轮换的刷新令牌。
    while (!await this.claim(context, authorization, claimId)) {
      const latest = await this.latest(context)
      if (latest.status !== 'usable' || latest.authorization.credentialRefId !== authorization.credentialRefId) return latest
      if (Date.now() >= deadline) return { status: 'unavailable' }
      await new Promise(resolve => setTimeout(resolve, REFRESH_POLL_MS))
    }
    const work = this.refreshClaimed(context, authorization, tokens, claimId)
    let timer: NodeJS.Timeout | undefined
    const waited = new Promise<AuthorizationResult>(resolve => {
      timer = setTimeout(() => resolve({ status: 'unavailable' }), Math.max(0, deadline - Date.now()))
    })
    // 运行不再等待之后的失败没有人接：只写日志，占用到期自动失效。
    work.catch(error => console.warn('MCP OAuth refresh failed:', error instanceof Error ? error.message : 'unknown'))
    return Promise.race([work, waited]).finally(() => clearTimeout(timer))
  }

  /** 已占用刷新：请求提供方期间不持有事务，之后按结果写回、标记或释放占用。 */
  private async refreshClaimed(
    context: CheckContext, authorization: McpOAuthAuthorization, tokens: McpOAuthTokens, claimId: string,
  ): Promise<AuthorizationResult> {
    let keepClaim = false
    try {
      const row = await this.loadClient(context.connectorId)
      const client = row && await this.toClient(row)
      if (!client) {
        this.report(context, 'MCP_OAUTH_CLIENT_REJECTED', `${await this.connectorName(context.connectorId)} 的 OAuth 客户端信息不可用，员工的令牌无法刷新`)
        return { status: 'unavailable' }
      }
      const result = await this.protocol(row.networkScope, REFRESH_REQUEST_TIMEOUT_MS).refresh(client, tokens.refreshToken!)
      if (result.status === 'ok') {
        const written = await this.writeBackWithRetry(context, authorization, result.grant)
        if (written === 'unknown') return { status: 'unavailable' }
        if (written) {
          keepClaim = true
          return { status: 'usable', authorization: written, tokens: result.grant }
        }
        // 期间已断开、停用或重新授权，或确认没有写入：撤销刚取得的令牌。
        void this.revokeGrants([{
          connectorId: context.connectorId, networkScope: row.networkScope, client, tokens: result.grant,
        }], context.userId)
        const latest = await this.latest(context)
        return latest.status === 'usable' && latest.authorization.credentialRefId === authorization.credentialRefId
          ? { status: 'unavailable' } : latest
      }
      if (result.status === 'invalid_grant') {
        await this.markNeedsReauth(context, authorization)
        return { status: 'needs_reauth' }
      }
      if (result.status === 'invalid_client') {
        this.report(context, 'MCP_OAUTH_CLIENT_REJECTED', `${row.connectorName} 的授权服务器拒绝了平台的 OAuth 客户端（${result.error}），员工的令牌无法刷新`)
      } else if (result.status !== 'unreachable') {
        this.report(context, 'MCP_OAUTH_REFRESH_REJECTED', `${row.connectorName} 的授权服务器拒绝刷新员工的令牌（${result.error}）`)
      }
      return { status: 'unavailable' }
    } finally {
      if (!keepClaim) {
        await this.database`
          update mcp_user_authorizations set refresh_claim_id = null, refresh_claim_until = null
           where tenant_id = ${tenantId} and connector_id = ${context.connectorId} and user_id = ${context.userId}
             and refresh_claim_id = ${claimId}
        `.catch(error => console.warn('MCP OAuth refresh claim release failed:', error instanceof Error ? error.message : 'unknown'))
      }
    }
  }

  private async claim(context: CheckContext, authorization: McpOAuthAuthorization, claimId: string): Promise<boolean> {
    const rows = await this.database<{ id: string }[]>`
      update mcp_user_authorizations
         set refresh_claim_id = ${claimId}, refresh_claim_until = clock_timestamp() + ${REFRESH_CLAIM_MS} * interval '1 millisecond'
       where tenant_id = ${tenantId} and connector_id = ${context.connectorId} and user_id = ${context.userId}
         and status = 'active' and credential_ref_id = ${authorization.credentialRefId}
         and (refresh_claim_until is null or refresh_claim_until < clock_timestamp())
      returning user_id as id
    `
    return rows.length > 0
  }

  /**
   * 写回遇到数据库错误（锁等待超时、连接中断）时重试，不让运行失败。各次用同一个凭据引用：提交成功但连接中断的，
   * 重试时能认出已经写入。仍失败时，确认没有写入返回空（调用方撤销新令牌）；连这也查不到返回 `unknown`，不撤销。
   */
  private async writeBackWithRetry(
    context: CheckContext, authorization: McpOAuthAuthorization, grant: McpOAuthTokenGrant,
  ): Promise<McpOAuthAuthorization | 'unknown' | undefined> {
    const credentialRefId = `credential-mcp-user-${randomUUID()}`
    const startedAt = Date.now()
    for (const delay of [...WRITE_BACK_RETRY_DELAYS_MS, null]) {
      try {
        return await this.writeBack(context, authorization, grant, credentialRefId)
      } catch (error) {
        console.warn('MCP OAuth token write-back failed:', error instanceof Error ? error.message : 'unknown')
        if (delay === null || Date.now() - startedAt > WRITE_BACK_RETRY_WINDOW_MS) break
        await new Promise(resolve => setTimeout(resolve, delay))
      }
    }
    try {
      return await this.isCurrent(this.database, context, credentialRefId) ? { credentialRefId, tokenExpiresAt: grant.expiresAt } : undefined
    } catch {
      return 'unknown'
    }
  }

  private async isCurrent(sql: DatabaseClient | DatabaseTransaction, context: CheckContext, credentialRefId: string) {
    const rows = await sql<{ id: string }[]>`
      select user_id as id from mcp_user_authorizations
       where tenant_id = ${tenantId} and connector_id = ${context.connectorId} and user_id = ${context.userId}
         and credential_ref_id = ${credentialRefId}
    `
    return rows.length > 0
  }

  /** 写入新的凭据引用，授权时间不变。加锁顺序同个人 Token 的保存：员工、Connector、授权。 */
  private async writeBack(
    context: CheckContext, authorization: McpOAuthAuthorization, grant: McpOAuthTokenGrant, credentialRefId: string,
  ): Promise<McpOAuthAuthorization | undefined> {
    return this.database.begin(async transaction => {
      if (await this.isCurrent(transaction, context, credentialRefId)) return { credentialRefId, tokenExpiresAt: grant.expiresAt }
      const [user] = await transaction<{ status: string }[]>`
        select status from users where tenant_id = ${tenantId} and id = ${context.userId} for no key update
      `
      if (user?.status !== 'active') return undefined
      const [connector] = await transaction<{ id: string }[]>`
        select id from connectors
         where tenant_id = ${tenantId} and id = ${context.connectorId} and auth_type = 'user_oauth'
           and deleted_at is null and status <> 'disabled' and endpoint = ${context.endpoint}
         for share
      `
      if (!connector) return undefined
      const [current] = await transaction<{ id: string }[]>`
        select user_id as id from mcp_user_authorizations
         where tenant_id = ${tenantId} and connector_id = ${context.connectorId} and user_id = ${context.userId}
           and status = 'active' and credential_ref_id = ${authorization.credentialRefId}
         for update
      `
      if (!current) return undefined
      await transaction`
        insert into credential_refs (id, tenant_id, backend, external_ref, status, last_verified_at, updated_by)
        values (${credentialRefId}, ${tenantId}, 'postgres-encrypted', ${credentialRefId}, 'configured', now(), ${context.userId})
      `
      await this.credentialSecrets.createOAuthTokens(transaction, { tenantId, credentialRefId, tokens: grant, actorId: context.userId })
      await transaction`
        update mcp_user_authorizations
           set credential_ref_id = ${credentialRefId}, token_expires_at = ${grant.expiresAt},
               refresh_claim_id = null, refresh_claim_until = null, updated_at = now()
         where tenant_id = ${tenantId} and connector_id = ${context.connectorId} and user_id = ${context.userId}
      `
      // 授权已指向新引用后再删旧引用，否则级联会连授权一起删除。
      await transaction`delete from credential_refs where tenant_id = ${tenantId} and id = ${authorization.credentialRefId}`
      return { credentialRefId, tokenExpiresAt: grant.expiresAt }
    })
  }

  /** 只标记本次检查所用的那份凭据：期间重新授权或其他运行刷新过的保持不变。 */
  private async markNeedsReauth(context: CheckContext, authorization: McpOAuthAuthorization) {
    await this.database`
      update mcp_user_authorizations set status = 'needs_reauth', updated_at = now()
       where tenant_id = ${tenantId} and connector_id = ${context.connectorId} and user_id = ${context.userId}
         and credential_ref_id = ${authorization.credentialRefId}
    `
  }

  /** 读出授权的令牌；读不到时先看授权是否刚被其他运行刷新或员工重新授权（原凭据已删除）。 */
  private async usable(context: CheckContext, authorization: McpOAuthAuthorization): Promise<AuthorizationResult> {
    const tokens = await this.readTokens(authorization)
    return tokens ? { status: 'usable', authorization, tokens } : this.latest(context, authorization.credentialRefId)
  }

  /**
   * 授权当前指向的令牌。读授权与读令牌之间又被替换时重读；凭据没变却读不出（用当前主密钥解不开）的，
   * 员工重新授权即写入新凭据。
   */
  private async latest(context: CheckContext, unreadable?: string): Promise<AuthorizationResult> {
    const [current] = await this.database<Array<McpOAuthAuthorization & { status: 'active' | 'needs_reauth' }>>`
      select status, credential_ref_id as "credentialRefId", token_expires_at as "tokenExpiresAt" from mcp_user_authorizations
       where tenant_id = ${tenantId} and connector_id = ${context.connectorId} and user_id = ${context.userId}
    `
    if (!current) return { status: 'not_authorized' }
    if (current.status !== 'active' || current.credentialRefId === unreadable) return { status: 'needs_reauth' }
    const authorization = { credentialRefId: current.credentialRefId, tokenExpiresAt: current.tokenExpiresAt }
    const tokens = await this.readTokens(authorization)
    return tokens ? { status: 'usable', authorization, tokens } : this.latest(context, current.credentialRefId)
  }

  private async loadClient(connectorId: string): Promise<ClientRow | undefined> {
    const [row] = await this.database<ClientRow[]>`
      select c.name as "connectorName", ${clientColumns(this.database)}
        from mcp_oauth_clients o
        join connectors c on c.tenant_id = o.tenant_id and c.id = o.connector_id
       where o.tenant_id = ${tenantId} and o.connector_id = ${connectorId}
    `
    return row
  }

  /** Client Secret 解不开时返回空。 */
  private async toClient(row: ClientRow, sql: DatabaseClient | DatabaseTransaction = this.database): Promise<McpOAuthClient | undefined> {
    try {
      return {
        clientId: row.clientId,
        clientSecret: row.clientSecretRefId ? await this.credentialSecrets.readBearerToken(tenantId, row.clientSecretRefId, sql) : null,
        tokenAuthMethod: row.tokenAuthMethod,
        resource: row.resource,
        tokenEndpoint: row.tokenEndpoint,
        revocationEndpoint: row.revocationEndpoint,
        userinfoEndpoint: row.userinfoEndpoint,
      }
    } catch {
      return undefined
    }
  }

  private async readTokens(
    authorization: Pick<McpOAuthAuthorization, 'credentialRefId'>, sql: DatabaseClient | DatabaseTransaction = this.database,
  ): Promise<McpOAuthTokens | undefined> {
    try {
      return await this.credentialSecrets.readOAuthTokens(tenantId, authorization.credentialRefId, sql)
    } catch {
      return undefined
    }
  }

  private async connectorName(connectorId: string) {
    const [row] = await this.database<{ name: string }[]>`select name from connectors where tenant_id = ${tenantId} and id = ${connectorId}`
    return row?.name ?? connectorId
  }

  private probe(endpoint: string, tokens: McpOAuthTokens) {
    return probeMcpAuthentication(endpoint, { Authorization: `Bearer ${tokens.accessToken}` }, {
      ...this.options.probe, detectInsufficientScope: true,
    })
  }

  private protocol(networkScope: McpOAuthNetworkScope, timeoutMs: number) {
    return new McpOAuthProtocol(networkScope, {
      timeoutMs, allowInternalHttp: this.options.allowInternalHttp === true,
      ...(this.options.transport ? { transport: this.options.transport } : {}),
      ...(this.options.network ? { network: this.options.network } : {}),
    })
  }

  private report(context: CheckContext, code: McpOAuthFailure['code'], message: string) {
    this.options.reportFailure?.({ code, message, userId: context.userId, runId: context.runId })
  }
}

function isValid(authorization: McpOAuthAuthorization) {
  return authorization.tokenExpiresAt === null || authorization.tokenExpiresAt.getTime() > Date.now()
}

function clientColumns(sql: DatabaseClient | DatabaseTransaction) {
  return sql`
    o.network_scope as "networkScope", o.client_id as "clientId", o.client_secret_ref_id as "clientSecretRefId", o.token_auth_method as "tokenAuthMethod",
    o.resource, o.token_endpoint as "tokenEndpoint", o.revocation_endpoint as "revocationEndpoint", o.userinfo_endpoint as "userinfoEndpoint"
  `
}
