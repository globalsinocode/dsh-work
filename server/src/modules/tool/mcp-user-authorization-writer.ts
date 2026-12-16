import { randomUUID } from 'node:crypto'

import { tenantId } from '../../domain/tenant.ts'
import type { DatabaseTransaction } from '../../infrastructure/postgres/database.ts'

export interface McpUserAuthorizationWrite {
  userId: string
  connectorId: string
  authType: 'user_token' | 'user_oauth'
  /** 校验过凭据的地址：期间被改过的不保存。 */
  endpoint: string
  /** 员工 OAuth：换取令牌所用的客户端，期间重新注册过的不保存。 */
  clientId?: string
  tokenExpiresAt?: Date | null
  writeSecret: (transaction: DatabaseTransaction, credentialRefId: string) => Promise<void>
}

/**
 * 保存员工校验通过的凭据（个人 Token 与 OAuth 共用）。加锁顺序：员工、Connector、授权。
 * 锁住员工：同一员工的保存依次进行，并与停用账号（删除其全部授权）互斥；`no key update` 不挡外键检查。
 */
export async function writeMcpUserAuthorization(
  transaction: DatabaseTransaction, input: McpUserAuthorizationWrite,
): Promise<'created' | 'replaced' | 'user_inactive' | 'connector_changed'> {
  const { userId, connectorId } = input
  const [user] = await transaction<{ status: string }[]>`
    select status from users where tenant_id = ${tenantId} and id = ${userId} for no key update
  `
  if (user?.status !== 'active') return 'user_inactive'
  // 校验期间 Connector 可能被删除、停用或改地址：凭据只对校验过的地址有效。
  const [connector] = await transaction<{ id: string }[]>`
    select id from connectors
     where tenant_id = ${tenantId} and id = ${connectorId} and protocol = 'mcp' and auth_type = ${input.authType}
       and deleted_at is null and status <> 'disabled' and endpoint = ${input.endpoint}
     for share
  `
  if (!connector) return 'connector_changed'
  if (input.clientId !== undefined) {
    const [client] = await transaction<{ clientId: string }[]>`
      select client_id as "clientId" from mcp_oauth_clients where tenant_id = ${tenantId} and connector_id = ${connectorId}
    `
    if (client?.clientId !== input.clientId) return 'connector_changed'
  }
  const [previous] = await transaction<{ credentialRefId: string }[]>`
    select credential_ref_id as "credentialRefId" from mcp_user_authorizations
     where tenant_id = ${tenantId} and connector_id = ${connectorId} and user_id = ${userId}
     for update
  `
  // 写入新的凭据引用，不在原引用上轮换：运行启动时按引用标记“需要重新授权”，正在用旧凭据检查的运行不会标记新凭据。
  const credentialRefId = `credential-mcp-user-${randomUUID()}`
  await transaction`
    insert into credential_refs (id, tenant_id, backend, external_ref, status, last_verified_at, updated_by)
    values (${credentialRefId}, ${tenantId}, 'postgres-encrypted', ${credentialRefId}, 'configured', now(), ${userId})
  `
  await input.writeSecret(transaction, credentialRefId)
  await transaction`
    insert into mcp_user_authorizations (tenant_id, connector_id, user_id, status, credential_ref_id, token_expires_at)
    values (${tenantId}, ${connectorId}, ${userId}, 'active', ${credentialRefId}, ${input.tokenExpiresAt ?? null})
    on conflict (tenant_id, connector_id, user_id) do update
      set status = 'active', credential_ref_id = excluded.credential_ref_id, token_expires_at = excluded.token_expires_at,
          refresh_claim_id = null, refresh_claim_until = null, authorized_at = now(), updated_at = now()
  `
  // 授权已指向新引用后再删旧引用，否则级联会连授权一起删除。
  if (previous) await transaction`delete from credential_refs where tenant_id = ${tenantId} and id = ${previous.credentialRefId}`
  return previous ? 'replaced' : 'created'
}
