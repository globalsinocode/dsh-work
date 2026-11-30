import type { PostgresAuthorizationService } from '../../modules/authorization/postgres-authorization-service.ts'
import { dependencyUnavailable, stateConflict } from '../../domain/request-errors.ts'
import { personalWorkspaceIdFor } from '../../modules/workbench/application/postgres-workspace-service.ts'
import type { PromptEnhancementService } from '../../modules/prompt-enhancement/postgres-prompt-enhancement-service.ts'
import type { PromptEnhancementEntry } from '../../modules/run/orchestration/prompt-enhancement-entry.ts'
import { envelope, httpResult, readJsonBody, requireRequestIdentity, routeValidationFailed, sessionAuthorizationContext, type Router } from '../router.ts'

const basePath = '/api/workbench/v1'

/** 提示词增强三条接口（方案 6.8）：只允许本人；原文不进入本接口的记录表。 */
export function registerPromptEnhancementRoutes(
  router: Router,
  service: PromptEnhancementService | undefined,
  entry: PromptEnhancementEntry | undefined,
  authorization?: Pick<PostgresAuthorizationService, 'authorizeWorkbench'>,
) {
  const contextOf = async (context: Parameters<Parameters<Router['get']>[1]>[1]) => {
    const identity = requireRequestIdentity(context, 'workbench')
    await authorization?.authorizeWorkbench({ userId: identity.userId, ...sessionAuthorizationContext(identity) })
    return { userId: identity.userId, workspaceId: personalWorkspaceIdFor(identity.userId) }
  }

  router.post(`${basePath}/prompt-enhancements`, async (request, context) => {
    if (!service || !entry) throw dependencyUnavailable('提示词增强暂不可用')
    const body = await readJsonBody<{ requestId?: unknown; draft?: unknown }>(request)
    if (typeof body.requestId !== 'string' || typeof body.draft !== 'string') throw routeValidationFailed('requestId 与 draft 必须为字符串')
    const identity = await contextOf(context)
    const created = await service.create({ userId: identity.userId, workspaceId: identity.workspaceId, requestId: body.requestId, draft: body.draft })
    if (created.status === 'pending') {
      try {
        await entry.start({ enhancementId: created.id, userId: identity.userId, workspaceId: identity.workspaceId, draft: body.draft })
      } catch {
        await service.fail({ id: created.id, code: 'PROMPT_ENHANCEMENT_START_FAILED' })
      }
    }
    return httpResult(202, envelope('workbench', await service.get({ userId: identity.userId, workspaceId: identity.workspaceId, id: created.id })))
  })

  router.get(`${basePath}/prompt-enhancements/:id`, async (_request, context) => {
    if (!service) throw dependencyUnavailable('提示词增强暂不可用')
    const identity = await contextOf(context)
    return envelope('workbench', await service.get({ userId: identity.userId, workspaceId: identity.workspaceId, id: context.params['id'] ?? '' }))
  })

  router.post(`${basePath}/prompt-enhancements/:id/cancel`, async (_request, context) => {
    if (!service) throw dependencyUnavailable('提示词增强暂不可用')
    const identity = await contextOf(context)
    const current = await service.get({ userId: identity.userId, workspaceId: identity.workspaceId, id: context.params['id'] ?? '' })
    if (current.runId && entry) {
      // 已绑定 Run：Run cancellation 由既有入口处理；迟到终态仍由业务记录 CAS 收敛。
      await authorization?.authorizeWorkbench({ userId: identity.userId, ...sessionAuthorizationContext(requireRequestIdentity(context, 'workbench')) })
      throw stateConflict('增强已在执行，请稍后再试或等待结果')
    }
    return envelope('workbench', await service.cancel({ userId: identity.userId, workspaceId: identity.workspaceId, id: current.id }))
  })
}
