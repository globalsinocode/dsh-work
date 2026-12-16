import type { RegisterMcpOAuthConnectorInput } from '../../domain/types.ts'
import type { PostgresMcpOAuthClientService } from '../../modules/tool/mcp-oauth-client-service.ts'
import { envelope, readJsonBody, requireRequestIdentity, type Router } from '../router.ts'

const basePath = '/api/admin/v1/connectors/mcp/oauth'

export type McpOAuthClientStore = Pick<
  PostgresMcpOAuthClientService, 'inspect' | 'register' | 'replaceClientSecret' | 'reregister' | 'updateRedirectUri'
> & Partial<Pick<PostgresMcpOAuthClientService, 'bindVerifiedSubject' | 'probeVerifiedIdentity'>>

/** 员工 OAuth 的 MCP Connector：检查授权方式、登记与客户端维护（MCP 员工个人授权方案 5.5）。响应不含密钥。 */
export function registerMcpOAuthClientRoutes(
  router: Router, clients: McpOAuthClientStore, adapter: 'postgres' | 'prototype-memory' = 'postgres',
) {
  router.post(`${basePath}/inspect`, async (request, context) => {
    const actor = requireRequestIdentity(context, 'admin').userId
    const body = await readJsonBody<{ endpoint?: unknown } | null>(request)
    return envelope('admin', await clients.inspect({ endpoint: body?.endpoint, actor }), adapter)
  })
  router.post(basePath, async (request, context) => {
    const actor = requireRequestIdentity(context, 'admin').userId
    const body = await readJsonBody<Omit<RegisterMcpOAuthConnectorInput, 'actor'>>(request)
    return envelope('admin', await clients.register({ ...body, actor }), adapter)
  })
  if (clients.bindVerifiedSubject) router.put(`${basePath}/:connectorId/subject-binding`, async (request, context) => {
    const actor = requireRequestIdentity(context, 'admin').userId
    const body = await readJsonBody<{ userId?: unknown; subject?: unknown } | null>(request)
    await clients.bindVerifiedSubject!({ connectorId: context.params.connectorId ?? '', actor, userId: body?.userId, subject: body?.subject })
    return envelope('admin', { bound: true }, adapter)
  })
  if (clients.probeVerifiedIdentity) router.post(`${basePath}/:connectorId/identity-probe`, async (_request, context) =>
    envelope('admin', await clients.probeVerifiedIdentity!({
      connectorId: context.params.connectorId ?? '', actor: requireRequestIdentity(context, 'admin').userId,
    }), adapter))
  router.put(`${basePath}/:connectorId/client-secret`, async (request, context) => {
    const actor = requireRequestIdentity(context, 'admin').userId
    const body = await readJsonBody<{ clientSecret?: unknown } | null>(request)
    return envelope('admin', await clients.replaceClientSecret({
      connectorId: context.params['connectorId'] ?? '', clientSecret: body?.clientSecret, actor,
    }), adapter)
  })
  router.post(`${basePath}/:connectorId/reregister`, async (_request, context) => envelope('admin', await clients.reregister({
    connectorId: context.params['connectorId'] ?? '', actor: requireRequestIdentity(context, 'admin').userId,
  }), adapter))
  router.post(`${basePath}/:connectorId/redirect-uri`, async (_request, context) => envelope('admin', await clients.updateRedirectUri({
    connectorId: context.params['connectorId'] ?? '', actor: requireRequestIdentity(context, 'admin').userId,
  }), adapter))
}
