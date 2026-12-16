import { randomUUID } from 'node:crypto'

import { RequestError, invalidRequest } from '../../domain/request-errors.ts'
import { tenantId } from '../../domain/tenant.ts'
import type { DatabaseTransaction } from '../../infrastructure/postgres/database.ts'

/** 登记 Connector 的共用校验，以及员工个人授权的 Connector（个人 Token 与 OAuth）的写入。 */

export function invalidMcpConnectionInput(message: string) {
  return new RequestError(422, 'MCP_CONNECTION_INVALID', message)
}

export function createMcpServerName(name: string, connectorId: string) {
  const slug = name.trim().toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 20) || 'mcp'
  const suffix = connectorId.replace(/[^a-f0-9]/gi, '').slice(-8).toLowerCase()
  return `${slug}_${suffix}`
}

export function requireMcpEndpoint(value: unknown): string {
  try { return normalizeMcpEndpoint(typeof value === 'string' ? value : '') }
  catch (cause) { throw invalidMcpConnectionInput(cause instanceof Error ? cause.message : 'MCP 服务地址无效') }
}

function normalizeMcpEndpoint(value: string) {
  let endpoint: URL
  try { endpoint = new URL(value.trim()) }
  catch { throw invalidRequest('MCP 服务地址必须是有效的 HTTP(S) URL') }
  if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.hash || endpoint.search) {
    throw invalidRequest('MCP 服务地址只能使用 HTTP(S)，且不得包含账号、密码、查询参数或片段')
  }
  return endpoint.toString()
}

export interface PersonalMcpConnector {
  id: string
  name: string
  endpoint: string
  scopeDescription: string
}

export function requirePersonalMcpConnector(input: { name: unknown; endpoint: unknown; scopeDescription: unknown }): PersonalMcpConnector {
  const name = typeof input.name === 'string' ? input.name.trim() : ''
  if (!name) throw invalidMcpConnectionInput('连接器名称不能为空')
  const scopeDescription = typeof input.scopeDescription === 'string' ? input.scopeDescription.trim() : ''
  if (!scopeDescription) throw invalidMcpConnectionInput('上游权限说明不能为空')
  return { id: `connector-mcp-${randomUUID()}`, name, endpoint: requireMcpEndpoint(input.endpoint), scopeDescription }
}

/**
 * 登记即为已启用（方案 5.5）：不发现工具。员工授权后，服务向该员工列出的全部工具都开放给 Agent（UA5），
 * 因此没有能力清单，也不写健康记录。
 */
export async function insertPersonalMcpConnector(
  transaction: DatabaseTransaction,
  connector: PersonalMcpConnector,
  input: { authType: 'user_token' | 'user_oauth'; tokenInstructions?: string; actorId: string },
): Promise<void> {
  const serverName = createMcpServerName(connector.name, connector.id)
  await transaction`
    insert into connectors (
      id, tenant_id, key, name, connector_type, credential_ref_id, status, created_by,
      system, protocol, endpoint, auth_type, scope_description, updated_at
    ) values (
      ${connector.id}, ${tenantId}, ${serverName}, ${connector.name}, 'mcp', null, 'healthy', ${input.actorId},
      'MCP', 'mcp', ${connector.endpoint}, ${input.authType}, ${connector.scopeDescription}, now()
    )
  `
  await transaction`
    insert into mcp_connector_profiles (
      tenant_id, connector_id, server_name, approval_status, token_instructions,
      reviewed_by, reviewed_at, updated_at
    ) values (
      ${tenantId}, ${connector.id}, ${serverName}, 'approved', ${input.tokenInstructions ?? ''},
      ${input.actorId}, now(), now()
    )
  `
}
