import { randomUUID } from 'node:crypto'

import type { AuditTrail } from '../../domain/audit-trail.ts'
import { RequestError, notFound, stateConflict } from '../../domain/request-errors.ts'
import { tenantId } from '../../domain/tenant.ts'
import type { McpSkipView, McpUserConnection } from '../../domain/types.ts'
import type { DatabaseClient } from '../../infrastructure/postgres/database.ts'
import { probeMcpAuthentication, type McpProbeFetch } from './mcp-authentication-probe.ts'
import type { PostgresMcpOAuthService } from './mcp-oauth-service.ts'
import type { PostgresEncryptedCredentialStore } from './postgres-encrypted-credential-store.ts'
import { writeMcpUserAuthorization } from './mcp-user-authorization-writer.ts'
import { mcpCredentialStoreUnavailable } from './postgres-mcp-connector-service.ts'

const MAX_TOKEN_LENGTH = 8192

/** Agent 模块提供：员工的运行可能用到哪些 Connector（MCP 模块不读取 Agent 表）。 */
export type McpUsageReader = (userId: string) => Promise<Array<{ name: string; connectorIds: string[] }>>

/** 用户中心 › 已连接的应用。只操作当前登录员工自己的授权。 */
export interface McpUserConnectionStore {
  list(userId: string): Promise<McpUserConnection[]>
  save(userId: string, connectorId: string, token: unknown): Promise<McpUserConnection[]>
  disconnect(userId: string, connectorId: string): Promise<McpUserConnection[]>
}

interface ConnectionRow {
  connectorId: string
  name: string
  endpoint: string
  authType: McpUserConnection['authType']
  connectorStatus: string
  tokenInstructions: string
  status: 'active' | 'needs_reauth' | null
  authorizedAt: Date | null
  lastUsedAt: Date | null
  revocable: boolean
}

/** MCP 员工个人授权方案 5.2：员工保存、更换与断开个人 Token，以及回答下方的跳过列表。 */
export class PostgresMcpUserConnectionService implements McpUserConnectionStore {
  private readonly database: DatabaseClient
  private readonly usage: McpUsageReader
  private readonly credentialSecrets?: PostgresEncryptedCredentialStore
  private readonly operations?: AuditTrail
  private readonly probeOptions: { fetch?: McpProbeFetch; timeoutMs?: number }
  private readonly oauth?: PostgresMcpOAuthService

  constructor(
    database: DatabaseClient,
    usage: McpUsageReader,
    credentialSecrets?: PostgresEncryptedCredentialStore,
    operations?: AuditTrail,
    /** 认证判定（5.4）的请求实现与超时；只有测试替换。 */
    probeOptions: { fetch?: McpProbeFetch; timeoutMs?: number } = {},
    oauth?: PostgresMcpOAuthService,
  ) {
    this.database = database
    this.usage = usage
    this.credentialSecrets = credentialSecrets
    this.operations = operations
    this.probeOptions = probeOptions
    this.oauth = oauth
  }

  /** 可用 Agent 用到的已启用 Connector；已经授权过的始终列出，Connector 停用或不再使用时仍可断开。 */
  async list(userId: string): Promise<McpUserConnection[]> {
    return (await this.load(userId)).map(({ row, agents }) => ({
      connectorId: row.connectorId,
      name: row.name,
      authType: row.authType,
      agents,
      status: row.status ?? 'not_authorized',
      enabled: row.connectorStatus !== 'disabled',
      authorizedAt: row.authorizedAt?.toISOString() ?? null,
      lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
      tokenInstructions: row.tokenInstructions,
      revocable: row.revocable,
    }))
  }

  /** 保存或更换 Token。先校验（UA11）：无效与连不上都不保存，原 Token 保留。 */
  async save(userId: string, connectorId: string, value: unknown): Promise<McpUserConnection[]> {
    const token = normalizePersonalToken(value)
    const row = await this.requireAuthorizable(userId, connectorId)
    if (row.authType !== 'user_token') throw new RequestError(422, 'MCP_AUTH_TYPE_MISMATCH', `${row.name} 不使用 Token 授权`, '刷新页面后重新授权。')
    const credentialSecrets = this.credentialSecrets
    if (!credentialSecrets) throw mcpCredentialStoreUnavailable()

    const probe = await probeMcpAuthentication(row.endpoint, { Authorization: `Bearer ${token}` }, this.probeOptions)
    if (probe === 'invalid') {
      await this.audit(userId, 'connector.mcp.user_authorize', connectorId, 'failed', '服务拒绝了员工的个人 Token，没有保存')
      throw new RequestError(422, 'MCP_TOKEN_REJECTED', `${row.name} 拒绝了这个 Token，请确认后重新粘贴。`, '确认 Token 没有过期、权限足够后重新粘贴。')
    }
    if (probe === 'unreachable') {
      await this.audit(userId, 'connector.mcp.user_authorize', connectorId, 'failed', '服务连不上，员工的个人 Token 没有保存')
      throw new RequestError(503, 'MCP_SERVICE_UNREACHABLE', `${row.name} 暂时连不上，Token 没有保存。请稍后重试，一直连不上请联系管理员。`, '稍后重试；一直连不上请联系管理员。')
    }

    const written = await this.database.begin(transaction => writeMcpUserAuthorization(transaction, {
      userId, connectorId, authType: 'user_token', endpoint: row.endpoint,
      writeSecret: (tx, credentialRefId) => credentialSecrets.create(tx, { tenantId, credentialRefId, bearerToken: token, actorId: userId }),
    }))
    if (written === 'user_inactive') throw stateConflict('账号已停用，不能授权')
    if (written === 'connector_changed') throw stateConflict(`${row.name} 的设置刚刚被管理员修改，请重试`)
    await this.audit(userId, 'connector.mcp.user_authorize', connectorId, 'success', written === 'replaced' ? '员工更换了个人 Token' : '员工授权了个人 Token')
    return this.list(userId)
  }

  /** 员工能授权的 Connector：已启用，且有本人能用的 Agent 在使用。 */
  async requireAuthorizable(userId: string, connectorId: string): Promise<Pick<ConnectionRow, 'connectorId' | 'name' | 'endpoint' | 'authType'>> {
    const target = (await this.load(userId)).find(item => item.row.connectorId === connectorId)
    if (!target || !target.agents.length) throw notFound('这个应用不存在，或没有你能用的 AI 同事在使用它')
    if (target.row.connectorStatus === 'disabled') throw stateConflict(`${target.row.name} 已被管理员停用，暂时不能授权`)
    return target.row
  }

  /** 断开：删除凭据引用，级联删除密文与授权；OAuth 的令牌随后尽力在提供方撤销。没有授权时不报错。 */
  async disconnect(userId: string, connectorId: string): Promise<McpUserConnection[]> {
    const { deleted, grants } = await this.database.begin(async transaction => {
      // 与保存先锁同一行：两者对授权与凭据引用的加锁顺序相反，不先排队会死锁。
      await transaction`select 1 from users where tenant_id = ${tenantId} and id = ${userId} for no key update`
      const collected = await this.oauth?.collectGrants(transaction, { connectorId, userId }) ?? []
      const rows = await transaction<{ id: string }[]>`
        delete from credential_refs cr
         using mcp_user_authorizations a
         where a.tenant_id = cr.tenant_id and a.credential_ref_id = cr.id
           and a.tenant_id = ${tenantId} and a.connector_id = ${connectorId} and a.user_id = ${userId}
        returning cr.id
      `
      return { deleted: rows, grants: collected }
    })
    void this.oauth?.revokeGrants(grants, userId)
    if (deleted.length) await this.audit(userId, 'connector.mcp.user_disconnect', connectorId, 'success', '员工断开授权，已删除保存的凭据')
    return this.list(userId)
  }

  /** 会话详情：各 Run 当前 Attempt 没有加载的个人授权 Connector，只给发起员工本人看。 */
  async loadForRuns(runIds: string[], viewerUserId: string): Promise<McpSkipView[]> {
    if (!runIds.length) return []
    const rows = await this.database<Array<Omit<McpSkipView, 'skippedAt'> & { skippedAt: Date }>>`
      select r.id as "runId", s.connector_id as "connectorId", c.name, c.auth_type as "authType", s.reason, s.created_at as "skippedAt",
             -- 只认这次跳过之后的授权：凭据解不开时授权仍为有效，但下次同样用不上，须重新授权。
             coalesce(a.status = 'active' and a.authorized_at > s.created_at, false) as authorized,
             (c.deleted_at is null and c.status <> 'disabled') as authorizable,
             coalesce(t.source_type = 'automation', false) as scheduled
        from runs r
        join mcp_attempt_skips s on s.tenant_id = r.tenant_id and s.attempt_id = r.current_attempt_id
        join connectors c on c.tenant_id = s.tenant_id and c.id = s.connector_id
        left join tasks t on t.tenant_id = r.tenant_id and t.id = r.task_id
        left join mcp_user_authorizations a
          on a.tenant_id = s.tenant_id and a.connector_id = s.connector_id and a.user_id = r.requested_by
       where r.tenant_id = ${tenantId} and r.id = any(${runIds}) and r.requested_by = ${viewerUserId}
       order by r.created_at, c.name, c.id
    `
    return rows.map(row => ({ ...row, skippedAt: row.skippedAt.toISOString() }))
  }

  private async load(userId: string): Promise<Array<{ row: ConnectionRow; agents: string[] }>> {
    const agentsByConnector = new Map<string, string[]>()
    for (const agent of await this.usage(userId)) {
      for (const id of agent.connectorIds) agentsByConnector.set(id, [...(agentsByConnector.get(id) ?? []), agent.name])
    }
    const rows = await this.database<ConnectionRow[]>`
      select c.id as "connectorId", c.name, c.endpoint, c.auth_type as "authType", c.status as "connectorStatus",
             p.token_instructions as "tokenInstructions",
             a.status, a.authorized_at as "authorizedAt", a.last_used_at as "lastUsedAt",
             (c.auth_type = 'user_oauth' and o.revocation_endpoint is not null) as revocable
        from connectors c
        join mcp_connector_profiles p on p.tenant_id = c.tenant_id and p.connector_id = c.id
        left join mcp_oauth_clients o on o.tenant_id = c.tenant_id and o.connector_id = c.id
        left join mcp_user_authorizations a
          on a.tenant_id = c.tenant_id and a.connector_id = c.id and a.user_id = ${userId}
       where c.tenant_id = ${tenantId} and c.protocol = 'mcp' and c.auth_type in ('user_token', 'user_oauth') and c.deleted_at is null
         and (o.userinfo_endpoint is null or exists (
           select 1 from mcp_oauth_subject_bindings b where b.tenant_id = c.tenant_id and b.connector_id = c.id and b.user_id = ${userId}
         ))
         and (a.user_id is not null or (c.status <> 'disabled' and c.id = any(${[...agentsByConnector.keys()]}::text[])))
       order by c.name, c.id
    `
    return rows.map(row => ({ row, agents: agentsByConnector.get(row.connectorId) ?? [] }))
  }

  private audit(actorId: string, action: string, objectId: string, result: 'success' | 'failed', detail: string) {
    return this.operations?.appendAudit(actorId, action, objectId, result, `trace-tool-${randomUUID()}`, detail)
      ?? Promise.resolve()
  }
}

/** 去掉粘贴带进的首尾空白；只接受可见 ASCII 字符，其他字符不能放进请求头，会被误判为连不上。 */
export function normalizePersonalToken(value: unknown): string {
  const token = typeof value === 'string' ? value.trim() : ''
  if (!token) throw invalidToken('请粘贴 Token')
  if (token.length > MAX_TOKEN_LENGTH) throw invalidToken(`Token 不能超过 ${MAX_TOKEN_LENGTH} 个字符`)
  if (!/^[\x21-\x7e]+$/.test(token)) throw invalidToken('Token 不能包含空格、换行或中文等字符，请确认后重新粘贴')
  return token
}

function invalidToken(message: string) {
  return new RequestError(422, 'MCP_TOKEN_INVALID', message)
}
