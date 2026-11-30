import type { AdminSkillInstallationService } from '../../modules/skill/admin-skill-installation-service.ts'
import type { AdminAssistantService } from '../../modules/admin/application/admin-assistant-service.ts'
import { envelope, httpResult, readJsonBody, requireRequestIdentity, routeValidationFailed, type Router } from '../router.ts'
import { RequestError } from '../../domain/request-errors.ts'

type AssistantService = AdminSkillInstallationService | AdminAssistantService

export function registerAssistantRoutes(router: Router, service?: AssistantService) {
  const base = '/api/admin/v1/assistant'
  const available = () => {
    if (!service) throw new RequestError(503, 'assistant_unavailable', '安装助手不可用：请配置 PostgreSQL 和 DSH Runtime')
    return service
  }
  router.get(`${base}/sessions`, async (_request, context) => envelope('admin', await available().list(requireRequestIdentity(context, 'admin').userId), 'postgres'))
  router.get(`${base}/sessions/:id`, async (_request, context) => envelope('admin', await available().detail(requireRequestIdentity(context, 'admin').userId, context.params['id']!), 'postgres'))
  router.post(`${base}/messages`, async (request, context) => {
    const input = await readJsonBody<{ sessionId: string; message: string; requestId: string; installationCategory?: unknown }>(request)
    if (input.installationCategory !== undefined && typeof input.installationCategory !== 'string') {
      throw routeValidationFailed('installationCategory 必须为字符串')
    }
    return httpResult(202, envelope('admin', await available().send(requireRequestIdentity(context, 'admin').userId, {
      sessionId: input.sessionId, message: input.message, requestId: input.requestId,
      ...(typeof input.installationCategory === 'string' ? { installationCategory: input.installationCategory } : {}),
    }), 'postgres'))
  })
  router.post(`${base}/runs/:id/confirm`, async (request, context) => {
    const input = await readJsonBody<{ planSha256: string }>(request)
    const assistant = available()
    const result = 'confirmInstallation' in assistant
      ? await assistant.confirmInstallation(requireRequestIdentity(context, 'admin').userId, context.params['id']!, input?.planSha256)
      : await assistant.confirm(requireRequestIdentity(context, 'admin').userId, context.params['id']!, input?.planSha256)
    return envelope('admin', result, 'postgres')
  })
  router.post(`${base}/task-proposals/:id/confirm`, async (request, context) => {
    const input = await readJsonBody<{ proposalSha256: string }>(request)
    return envelope('admin', await general().confirmProposal(requireRequestIdentity(context, 'admin').userId, context.params['id']!, input?.proposalSha256), 'postgres')
  })
  router.post(`${base}/task-proposals/:id/cancel`, async (_request, context) =>
    envelope('admin', await general().cancelProposal(requireRequestIdentity(context, 'admin').userId, context.params['id']!), 'postgres'))
  router.post(`${base}/action-plans/:id/confirm`, async (request, context) => {
    const input = await readJsonBody<{ planSha256: string }>(request)
    return envelope('admin', await general().confirmAction(requireRequestIdentity(context, 'admin').userId, context.params['id']!, input?.planSha256), 'postgres')
  })
  router.post(`${base}/action-plans/:id/cancel`, async (_request, context) =>
    envelope('admin', await general().cancelAction(requireRequestIdentity(context, 'admin').userId, context.params['id']!), 'postgres'))
  router.post(`${base}/runs/:id/cancel`, async (_request, context) => envelope('admin', await available().cancel(requireRequestIdentity(context, 'admin').userId, context.params['id']!), 'postgres'))
  router.post(`${base}/runs/:id/retry`, async (_request, context) => envelope('admin', await available().retry(requireRequestIdentity(context, 'admin').userId, context.params['id']!), 'postgres'))

  function general() {
    const assistant = available()
    if (!('confirmProposal' in assistant)) throw new RequestError(503, 'assistant_unavailable', '通用管理助手尚未配置')
    return assistant
  }
}
