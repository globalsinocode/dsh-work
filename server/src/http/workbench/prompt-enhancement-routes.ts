import type { PostgresAuthorizationService } from '../../modules/authorization/postgres-authorization-service.ts'
import { dependencyUnavailable, stateConflict } from '../../domain/request-errors.ts'
import { personalWorkspaceIdFor } from '../../modules/workbench/application/postgres-workspace-service.ts'
import type { PromptEnhancementService } from '../../modules/prompt-enhancement/postgres-prompt-enhancement-service.ts'
import type { PromptEnhancementEntry } from '../../modules/run/orchestration/prompt-enhancement-entry.ts'
import { envelope, httpResult, readJsonBody, requireRequestIdentity, routeValidationFailed, sessionAuthorizationContext, type Router } from '../router.ts'

const basePath = '/api/workbench/v1'

/** 增强与预测只允许本人访问，预测上下文由服务端读取。 */
export function registerPromptEnhancementRoutes(
  router: Router,
  service: PromptEnhancementService | undefined,
  entry: PromptEnhancementEntry | undefined,
  authorization?: Pick<PostgresAuthorizationService, 'authorizeWorkbench'>,
  cancelRun?: (runId: string, userId: string) => Promise<unknown>,
) {
  const contextOf = async (context: Parameters<Parameters<Router['get']>[1]>[1]) => {
    const identity = requireRequestIdentity(context, 'workbench')
    await authorization?.authorizeWorkbench({ userId: identity.userId, ...sessionAuthorizationContext(identity) })
    return { userId: identity.userId, workspaceId: personalWorkspaceIdFor(identity.userId) }
  }

  // 浏览器只传已完成的 Run 编号。每次读取都复核当前会话权限和消息版本。
  router.post(`${basePath}/prompt-predictions`, async (request, context) => {
    if (!entry) throw dependencyUnavailable('提示词预测暂不可用')
    const identity = await contextOf(context)
    const body = await readJsonBody<{ runId?: unknown } | null>(request)
    if (typeof body?.runId !== 'string' || !body.runId.trim() || body.runId.length > 160 || Object.keys(body).length !== 1) {
      throw routeValidationFailed('只接受当前回复的 runId')
    }
    return httpResult(202, envelope('workbench', await entry.predict({ ...identity, sourceRunId: body.runId, create: true })))
  })

  router.get(`${basePath}/prompt-predictions/:runId`, async (_request, context) => {
    if (!entry) throw dependencyUnavailable('提示词预测暂不可用')
    const identity = await contextOf(context)
    return envelope('workbench', await entry.predict({ ...identity, sourceRunId: context.params['runId'] ?? '', create: false }))
  })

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
    if (current.runId) {
      if (!cancelRun) throw stateConflict('提示词增强暂不能取消')
      await cancelRun(current.runId, identity.userId)
    }
    return envelope('workbench', await service.cancel({ userId: identity.userId, workspaceId: identity.workspaceId, id: current.id }))
  })
}
