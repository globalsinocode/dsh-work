import { RequestError, notFound, stateConflict } from '../../domain/request-errors.ts'
import type { ConnectorDefinition, McpOAuthInspection, RegisterMcpOAuthConnectorInput } from '../../domain/types.ts'
import type { McpOAuthClientStore } from '../../http/admin/mcp-oauth-client-routes.ts'
import { requireClientId, requireClientSecret, selectScopes } from '../../modules/tool/mcp-oauth-client-service.ts'
import { requireMcpEndpoint, requirePersonalMcpConnector } from '../../modules/tool/mcp-personal-connector.ts'
import type { SmokeRepository } from './smoke-repository.ts'

const CALLBACK_URL = 'https://work.example.invalid/oauth/mcp/callback'

const SCOPES = ['content:read', 'content:write', 'comments:write']

/**
 * P0 冒烟：按地址决定结果（含 `no-oauth` 的没有授权信息，含 `manual` 的不支持自动注册，含 `rejects` 的声明支持但拒绝注册）；
 * 不连接任何服务，不保留密钥。输入与客户端类型的校验同正式服务。
 */
export class MemoryMcpOAuthClientStore implements McpOAuthClientStore {
  private readonly repository: SmokeRepository
  private registrations = 0

  constructor(repository: SmokeRepository) {
    this.repository = repository
  }

  async inspect(input: { endpoint: unknown }): Promise<McpOAuthInspection> {
    const endpoint = requireMcpEndpoint(input.endpoint)
    if (endpoint.includes('no-oauth')) throw new RequestError(422, 'MCP_OAUTH_UNSUPPORTED', '服务没有提供 OAuth 授权信息')
    return {
      registration: endpoint.includes('manual') ? 'manual' : 'dynamic',
      scopes: SCOPES, callbackUrl: CALLBACK_URL,
    }
  }

  async register(input: RegisterMcpOAuthConnectorInput): Promise<ConnectorDefinition> {
    const now = new Date().toISOString()
    const { id, name, endpoint, scopeDescription } = requirePersonalMcpConnector(input)
    const manual = input.registration === 'manual'
    const manualClientId = manual ? requireClientId(input.clientId) : undefined
    if (manual) requireClientSecret(input.clientSecret)
    const inspection = await this.inspect({ endpoint })
    if (!manual && inspection.registration !== 'dynamic') {
      throw new RequestError(409, 'MCP_OAUTH_DISCOVERY_CHANGED', '服务的授权方式已改变，请重新检查')
    }
    const scopes = selectScopes(input.scopes, inspection.scopes)
    if (!manual && endpoint.includes('rejects')) {
      throw new RequestError(422, 'MCP_OAUTH_REGISTRATION_REJECTED', '授权服务器拒绝了自动注册')
    }
    return this.repository.addConnector({
      id, name, system: 'MCP', status: 'healthy', toolCount: 0, protocol: 'mcp', endpoint,
      authType: 'user_oauth', credentialRef: '员工各自授权', scopeDescription, latency: '未检查', lastCheckedAt: '未检查',
      createdAt: now, createdBy: input.actor, updatedAt: now,
      mcp: {
        serverName: `oauth_${id.slice(-8)}`, transport: 'streamable-http', approvalStatus: 'approved', capabilityDigest: null, approvedDigest: null,
        capabilityCount: 0, capabilities: [], pendingCapabilities: [], discoveredAt: null, reviewedAt: now, reviewedBy: input.actor,
        authorizedUserCount: 0,
        oauth: {
          registration: manual ? 'manual' : 'dynamic', clientId: manualClientId ?? this.nextClientId(), scopes, redirectUri: CALLBACK_URL,
        },
      },
    })
  }

  async replaceClientSecret(input: { connectorId: string; clientSecret: unknown }) {
    requireClientSecret(input.clientSecret)
    return this.change(input.connectorId, 'manual', '自动注册的客户端没有可更换的 Client Secret，请重新注册', {})
  }

  async reregister(input: { connectorId: string }) {
    return this.change(input.connectorId, 'dynamic', '手工填写的客户端不能重新注册', { clientId: this.nextClientId(), redirectUri: CALLBACK_URL }, 0)
  }

  async updateRedirectUri(input: { connectorId: string }) {
    return this.change(input.connectorId, 'manual', '自动注册的客户端需要重新注册才能更新回调地址', { redirectUri: CALLBACK_URL })
  }

  private nextClientId() {
    this.registrations += 1
    return `auto-client-${this.registrations}`
  }

  private async change(
    connectorId: string, registration: 'dynamic' | 'manual', conflict: string,
    patch: Partial<NonNullable<NonNullable<ConnectorDefinition['mcp']>['oauth']>>, authorizedUserCount?: number,
  ): Promise<ConnectorDefinition> {
    const mcp = (await this.repository.read('connectors')).find(item => item.id === connectorId)?.mcp
    if (!mcp?.oauth) throw notFound('目标不是员工 OAuth 的 MCP Connector')
    if (mcp.oauth.registration !== registration) throw stateConflict(conflict)
    const { nextRedirectUri, ...oauth } = { ...mcp.oauth, ...patch }
    return this.repository.updateConnector(connectorId, {
      mcp: {
        ...mcp,
        ...(authorizedUserCount === undefined ? {} : { authorizedUserCount }),
        oauth: { ...oauth, ...(nextRedirectUri && !patch.redirectUri ? { nextRedirectUri } : {}) },
      },
    })
  }
}
