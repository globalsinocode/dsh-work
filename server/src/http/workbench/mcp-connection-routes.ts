import type { McpAuthorizationStore, McpOAuthCallbackParameters } from '../../modules/tool/mcp-oauth-authorization-service.ts'
import type { McpUserConnectionStore } from '../../modules/tool/mcp-user-connection-service.ts'
import { envelope, readJsonBody, requireRequestIdentity, type Router } from '../router.ts'

const basePath = '/api/workbench/v1/me/mcp-connections'
const authorizationPath = '/api/workbench/v1/me/mcp-authorizations'

/** 用户中心 › 已连接的应用（MCP 员工个人授权方案 5.2、5.3）。只操作当前登录账号；响应不含 Token。 */
export function registerMcpConnectionRoutes(
  router: Router,
  connections: McpUserConnectionStore,
  authorizations: McpAuthorizationStore,
  adapter: 'postgres' | 'prototype-memory' = 'postgres',
) {
  router.get(basePath, async (_request, context) =>
    envelope('workbench', await connections.list(requireRequestIdentity(context, 'workbench').userId), adapter))
  router.put(`${basePath}/:connectorId`, async (request, context) => {
    const { userId } = requireRequestIdentity(context, 'workbench')
    const body = await readJsonBody<{ token?: unknown } | null>(request)
    return envelope('workbench', await connections.save(userId, context.params.connectorId ?? '', body?.token), adapter)
  })
  router.delete(`${basePath}/:connectorId`, async (_request, context) =>
    envelope('workbench', await connections.disconnect(requireRequestIdentity(context, 'workbench').userId, context.params.connectorId ?? ''), adapter))

  // 员工 OAuth：原页面创建请求并轮询结果，新标签页依次打开发起页与回调页。
  router.post(`${basePath}/:connectorId/authorizations`, async (_request, context) =>
    envelope('workbench', await authorizations.create(requireRequestIdentity(context, 'workbench').userId, context.params.connectorId ?? ''), adapter))
  router.post(`${authorizationPath}/callback`, async (request, context) => {
    const { userId } = requireRequestIdentity(context, 'workbench')
    const body = await readJsonBody<McpOAuthCallbackParameters | null>(request)
    return envelope('workbench', await authorizations.callback(userId, body ?? {}), adapter)
  })
  router.get(`${authorizationPath}/:requestId`, async (_request, context) =>
    envelope('workbench', await authorizations.status(requireRequestIdentity(context, 'workbench').userId, context.params.requestId ?? ''), adapter))
  router.post(`${authorizationPath}/:requestId/start`, async (_request, context) =>
    envelope('workbench', await authorizations.start(requireRequestIdentity(context, 'workbench').userId, context.params.requestId ?? ''), adapter))
}
