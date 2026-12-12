import { randomUUID } from 'node:crypto'

import { RequestError, notFound } from '../../domain/request-errors.ts'
import type { McpAuthorizationOutcome, McpAuthorizationStatus, McpUserConnection } from '../../domain/types.ts'
import type { McpAuthorizationStore, McpOAuthCallbackParameters } from '../../modules/tool/mcp-oauth-authorization-service.ts'
import { normalizePersonalToken, type McpUserConnectionStore } from '../../modules/tool/mcp-user-connection-service.ts'

const JIRA = 'connector-mcp-jira'
const GITHUB = 'connector-mcp-github'

function unauthorized(connectorId: string, name: string, authType: McpUserConnection['authType'], tokenInstructions: string): McpUserConnection {
  return {
    connectorId, name, authType, agents: ['dsh-work 通用助手'], status: 'not_authorized', enabled: true,
    authorizedAt: null, lastUsedAt: null, tokenInstructions, revocable: false,
  }
}

/**
 * P0 冒烟：未授权的 Jira（个人 Token）与 GitHub（OAuth）。`rejected-` 开头的 Token 视为被服务拒绝，其余通过；
 * 不连接任何服务，也不保留 Token。GitHub 的授权页地址不存在，由浏览器测试拦截。
 */
export class MemoryMcpConnectionStore implements McpUserConnectionStore, McpAuthorizationStore {
  private readonly connections = new Map<string, McpUserConnection>([
    [GITHUB, unauthorized(GITHUB, 'GitHub', 'user_oauth', '')],
    [JIRA, unauthorized(JIRA, 'Jira', 'user_token', '在 Jira 打开 个人设置 › 安全 › 个人访问令牌，\n新建一个令牌后复制到这里。')],
  ])
  /** 以请求标识兼作 state。 */
  private readonly requests = new Map<string, McpAuthorizationStatus>()

  async list(): Promise<McpUserConnection[]> {
    return [...this.connections.values()].map(connection => ({ ...connection }))
  }

  async save(_userId: string, connectorId: string, value: unknown): Promise<McpUserConnection[]> {
    const token = normalizePersonalToken(value)
    if (connectorId !== JIRA) throw notFound('这个应用不存在，或没有你能用的 AI 同事在使用它')
    if (token.startsWith('rejected-')) throw new RequestError(422, 'MCP_TOKEN_REJECTED', 'Jira 拒绝了这个 Token，请确认后重新粘贴。')
    this.setStatus(JIRA, 'active')
    return this.list()
  }

  async disconnect(_userId: string, connectorId: string): Promise<McpUserConnection[]> {
    this.setStatus(connectorId, 'not_authorized')
    return this.list()
  }

  async create(_userId: string, connectorId: string) {
    if (connectorId !== GITHUB) throw notFound('这个应用不存在，或没有你能用的 AI 同事在使用它')
    const id = `mcp-authorization-${randomUUID()}`
    this.requests.set(id, 'pending')
    return { id, startUrl: `/oauth/mcp/start?request=${id}` }
  }

  async status(_userId: string, requestId: string) {
    const status = this.requests.get(requestId)
    if (!status) throw notFound('授权请求不存在')
    return { status }
  }

  async start(_userId: string, requestId: string): Promise<McpAuthorizationOutcome> {
    if (this.requests.get(requestId) !== 'pending') return { status: 'invalid', name: null }
    return { status: 'redirect', name: 'GitHub', url: `https://github.example.invalid/authorize?state=${requestId}` }
  }

  async callback(_userId: string, parameters: McpOAuthCallbackParameters): Promise<McpAuthorizationOutcome> {
    const state = typeof parameters.state === 'string' ? parameters.state : ''
    if (this.requests.get(state) !== 'pending') return { status: 'invalid', name: null }
    const status = parameters.error === undefined ? 'authorized' : 'denied'
    this.requests.set(state, status)
    if (status === 'authorized') this.setStatus(GITHUB, 'active')
    return { status, name: 'GitHub' }
  }

  private setStatus(connectorId: string, status: McpUserConnection['status']) {
    const connection = this.connections.get(connectorId)
    if (!connection) return
    this.connections.set(connectorId, {
      ...connection, status, authorizedAt: status === 'active' ? new Date().toISOString() : null, lastUsedAt: null,
    })
  }
}
