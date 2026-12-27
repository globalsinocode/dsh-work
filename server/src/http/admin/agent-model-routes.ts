import type { ModelGovernanceService } from '../../modules/model/model-governance-service.ts'
import type { PostgresAuthorizationService } from '../../modules/authorization/postgres-authorization-service.ts'
import { envelope, readJsonBody, requireRequestIdentity, routeValidationFailed, type Router } from '../router.ts'

const path = '/api/admin/v1/agents/:agentId/model'

/**
 * Agent 指定模型：属于 Agent 而非版本，修改立即对新运行生效。按“Agent”模块授权（路径在 agents 下），
 * 候选模型只返回选择所需字段，不含服务地址与凭据。冒烟服务没有数据库，不传入 authorization。
 */
export function registerAgentModelRoutes(
  router: Router,
  service: Pick<ModelGovernanceService, 'getAgentModel' | 'setAgentModel'>,
  authorization?: Pick<PostgresAuthorizationService, 'requireAdminModule'>,
) {
  router.get(path, async (_request, context) => {
    requireRequestIdentity(context, 'admin')
    return envelope('admin', await service.getAgentModel(context.params.agentId ?? ''))
  })
  router.patch(path, async (request, context) => {
    const actor = requireRequestIdentity(context, 'admin').userId
    await authorization?.requireAdminModule(actor, 'agent', 'write')
    const input = await readJsonBody<{ modelId?: unknown }>(request)
    // null 表示跟随平台默认；缺少字段不当作“改回默认”。
    if (input?.modelId !== null && (typeof input?.modelId !== 'string' || !input.modelId.trim())) {
      throw routeValidationFailed('请指定模型，或以 null 表示跟随平台默认')
    }
    return envelope('admin', await service.setAgentModel({ agentId: context.params.agentId ?? '', modelId: input.modelId, actor }))
  })
}
