import type { ConnectorDefinition, RegisterMcpConnectorInput, TestMcpConnectionInput } from '../../domain/types.ts'
import type { PostgresMcpConnectorService } from '../../modules/tool/postgres-mcp-connector-service.ts'
import type { BuiltinToolStatus } from '../../modules/runtime/builtin-tools.ts'
import { envelope, readJsonBody, requireRequestIdentity, type Router } from '../router.ts'

const basePath = '/api/admin/v1'

/** MCP Connector 管理与内置工具只读展示；内置工具本身由代码注册表管理。 */
export function registerToolRoutes(router: Router, mcp: PostgresMcpConnectorService, builtinToolStatus: () => Promise<BuiltinToolStatus>) {
  router.get(`${basePath}/runtimes/builtin-tools`, async (_request, context) => {
    const status = await builtinToolStatus()
    // 选择器视图只返回工具清单与停用项，不含目录检查与执行容器状态（功能规则第 13 节）。
    return envelope('admin', context.adminView === 'selector'
      ? { tools: status.tools, disabledTools: status.disabledTools, catalog: null, executionContainer: { status: status.executionContainer.status } }
      : status, 'postgres')
  })
  router.get(`${basePath}/connectors`, async (_request, context) => {
    const connectors = await mcp.getMcpConnectors()
    // 只凭 Agent 修改权限读取时（功能规则第 13 节）不返回地址、凭据引用与待确认能力。
    return envelope('admin', context.adminView === 'selector' ? connectors.map(connectorSelectorView) : connectors, 'postgres')
  })
  router.get(`${basePath}/connectors/mcp/invocations`, async (_request, context) => envelope(
    'admin',
    await mcp.listMcpInvocationAudits(context.url.searchParams.get('connector_id') ?? ''),
    'postgres',
  ))
  router.get(`${basePath}/connectors/mcp/invocations/reconciliation`, async (_request, context) => envelope(
    'admin',
    await mcp.listMcpInvocationReconciliation({
      status: (context.url.searchParams.get('status') ?? 'pending') as 'pending' | 'resolved',
      connectorId: context.url.searchParams.get('connector_id') ?? undefined,
    }),
    'postgres',
  ))
  router.post(`${basePath}/connectors/mcp/invocations/:auditId/resolve`, async (request, context) => {
    const input = await readJsonBody<{ result: 'success' | 'failed'; note: string }>(request)
    await mcp.resolveMcpInvocationAudit({
      auditId: context.params['auditId'] ?? '', result: input.result, note: input.note,
      actor: requireRequestIdentity(context, 'admin').userId,
    })
    return envelope('admin', { resolved: true }, 'postgres')
  })
  router.post(`${basePath}/connectors/mcp/test`, async (request, context) => {
    const input = await readJsonBody<Omit<TestMcpConnectionInput, 'actor'>>(request)
    return envelope('admin', await mcp.testMcpConnection({
      ...input,
      actor: requireRequestIdentity(context, 'admin').userId,
    }), 'postgres')
  })
  router.post(`${basePath}/connectors/mcp`, async (request, context) => {
    const input = await readJsonBody<Omit<RegisterMcpConnectorInput, 'actor'>>(request)
    return envelope('admin', await mcp.registerMcpConnector({
      ...input,
      actor: requireRequestIdentity(context, 'admin').userId,
    }), 'postgres')
  })
  router.delete(`${basePath}/connectors/mcp/:connectorId`, async (_request, context) => envelope(
    'admin',
    await mcp.deleteMcpConnector({
      connectorId: context.params['connectorId'] ?? '',
      actor: requireRequestIdentity(context, 'admin').userId,
    }),
    'postgres',
  ))
  router.patch(`${basePath}/connectors/mcp/credential`, async (request, context) => {
    const input = await readJsonBody<{ connectorId: string; bearerToken: string }>(request)
    return envelope('admin', await mcp.rotateMcpCredential({
      ...input,
      actor: requireRequestIdentity(context, 'admin').userId,
    }), 'postgres')
  })
  router.patch(`${basePath}/connectors/mcp/token-instructions`, async (request, context) => {
    const input = await readJsonBody<{ connectorId: string; tokenInstructions: string }>(request)
    return envelope('admin', await mcp.updateMcpTokenInstructions({
      ...input,
      actor: requireRequestIdentity(context, 'admin').userId,
    }), 'postgres')
  })
  router.post(`${basePath}/connectors/check`, async (request, context) => {
    const input = await readJsonBody<{ connectorId: string }>(request)
    return envelope('admin', await mcp.checkMcpConnector({
      ...input,
      actor: requireRequestIdentity(context, 'admin').userId,
    }), 'postgres')
  })
  router.post(`${basePath}/connectors/mcp/capabilities/approve`, async (request, context) => {
    const input = await readJsonBody<{ connectorId: string; capabilityDigest: string }>(request)
    return envelope('admin', await mcp.approveMcpCapabilities({
      ...input,
      actor: requireRequestIdentity(context, 'admin').userId,
    }), 'postgres')
  })
  router.patch(`${basePath}/connectors/mcp/status`, async (request, context) => {
    const input = await readJsonBody<{ connectorId: string; status: 'enabled' | 'disabled' }>(request)
    return envelope('admin', await mcp.setMcpConnectorStatus({
      ...input,
      actor: requireRequestIdentity(context, 'admin').userId,
    }), 'postgres')
  })
  // 动态路径必须排在 `/connectors/mcp/credential`、`/token-instructions`、`/status` 等静态 PATCH 之后，否则会遮蔽它们。
  router.patch(`${basePath}/connectors/mcp/:connectorId`, async (request, context) => {
    const input = await readJsonBody<Record<string, unknown>>(request)
    return envelope('admin', await mcp.updateMcpConnector({
      connectorId: context.params['connectorId'] ?? '',
      changes: input,
      actor: requireRequestIdentity(context, 'admin').userId,
    }), 'postgres')
  })
}

function connectorSelectorView(connector: ConnectorDefinition) {
  const { id, name, system, status, toolCount, protocol, authType, scopeDescription, mcp } = connector
  return {
    id, name, system, status, toolCount, protocol, authType, scopeDescription,
    ...(mcp ? { mcp: { serverName: mcp.serverName, approvalStatus: mcp.approvalStatus, capabilityCount: mcp.capabilityCount, capabilities: mcp.capabilities } } : {}),
  }
}
