import { agentCapabilityDescriptors } from '../../domain/agent-capabilities.ts'
import { AGENT_SPEC_BOUNDS } from '../../modules/agent/agent-spec.ts'
import { AGENT_RELEASE_LIMITS } from '../../modules/agent/agent-release-limits.ts'
import type { PostgresAgentService } from '../../modules/agent/postgres-agent-service.ts'
import type { PostgresAgentAccessService, UpdateAgentAccessInput } from '../../modules/agent/agent-access-service.ts'
import { envelope, httpResult, readJsonBody, requireRequestIdentity, routeValidationFailed, type Router } from '../router.ts'
import { notFound } from '../../domain/request-errors.ts'
import type { CreateAgentDraftInput, PublishStatus, UpdateAgentDraftInput } from '../../domain/types.ts'

const basePath = '/api/admin/v1'

export function registerAgentRoutes(router: Router, service: PostgresAgentService, access: PostgresAgentAccessService) {
  // 列表只返回列表字段；完整定义经 GET /agents/:agentId 读取。
  router.get(`${basePath}/agents`, async () => envelope('admin', await service.listAgentSummaries(), 'postgres'))
  // 能力开关注册表（agent-capabilities.ts）：管理端能力页按此渲染开关列表。
  router.get(`${basePath}/agent-capabilities`, async () => envelope('admin', agentCapabilityDescriptors(), 'postgres'))
  // 定义字段边界与验证输入上限：管理端表单校验与服务端共用一份，不再各写一份。
  router.get(`${basePath}/agent-limits`, async () => envelope('admin', { spec: AGENT_SPEC_BOUNDS, release: AGENT_RELEASE_LIMITS }, 'postgres'))
  router.get(`${basePath}/agents/:agentId/versions/:version`, async (_request, context) => {
    const record = await service.getAgentVersionByNumber(context.params.agentId!, context.params.version!)
    if (!record) throw notFound(`Agent Version 不存在：${context.params.agentId}@${context.params.version}`)
    return envelope('admin', record, 'postgres')
  })
  router.post(`${basePath}/agents`, async (request, context) => {
    const input = await readJsonBody<Omit<CreateAgentDraftInput, 'actor'>>(request)
    return httpResult(201, envelope('admin', await service.createAgent({
      ...input,
      actor: requireRequestIdentity(context, 'admin').userId,
    }), 'postgres'))
  })
  router.patch(`${basePath}/agents/:agentId/draft`, async (request, context) => {
    const { expectedRevision, ...input } = await readJsonBody<Omit<UpdateAgentDraftInput, 'actor' | 'agentId'>>(request)
    if (typeof expectedRevision !== 'string' || !expectedRevision.trim()) {
      throw routeValidationFailed('缺少草稿修订，请刷新 Agent 后重新编辑')
    }
    // 访问授权（可见范围、能力批准）不属于草稿，只能经 /agents/:agentId/access 修改。
    return envelope('admin', await service.updateAgent({
      ...input,
      agentId: context.params.agentId ?? '',
      actor: requireRequestIdentity(context, 'admin').userId,
    }, expectedRevision), 'postgres')
  })
  // 启停与回滚带上读取时的修订号（expectedRevision）时，Agent 已被他人修改则返回 409。
  router.patch(`${basePath}/agents/:agentId/status`, async (request, context) => {
    const input = await readJsonBody<{ status: Extract<PublishStatus, 'published' | 'disabled'>; expectedRevision?: unknown }>(request)
    return envelope('admin', await service.setStatus({
      status: input?.status,
      agentId: context.params.agentId ?? '',
      actor: requireRequestIdentity(context, 'admin').userId,
    }, readRevision(input?.expectedRevision)), 'postgres')
  })
  // 回滚只移动当前版本指针到任一曾发布的版本。
  router.post(`${basePath}/agents/:agentId/rollback`, async (request, context) => {
    const input = await readJsonBody<{ version: string; expectedRevision?: unknown }>(request)
    return envelope('admin', await service.rollback({
      version: input?.version,
      agentId: context.params.agentId ?? '',
      actor: requireRequestIdentity(context, 'admin').userId,
    }, readRevision(input?.expectedRevision)), 'postgres')
  })
  // 平台治理开关（convergence §1）。
  router.patch(`${basePath}/agents/:agentId`, async (request, context) => {
    const input = await readJsonBody<{ allowWorkspaceJoin: boolean }>(request)
    return envelope('admin', {
      agent: await service.setAgentWorkspaceJoin({
        agentId: context.params.agentId ?? '',
        allowWorkspaceJoin: input.allowWorkspaceJoin,
        actor: requireRequestIdentity(context, 'admin').userId,
      }),
    }, 'postgres')
  })
  router.get(`${basePath}/agents/:agentId/workspaces`, async (_request, context) =>
    envelope('admin', {
      items: await service.listAgentJoinedWorkspaces(context.params.agentId ?? ''),
    }, 'postgres'))
  // 权限（RO-S2、RO-S3）：可见范围与能力批准属于 Agent，修改立即生效并记审计。
  router.get(`${basePath}/agents/:agentId/access`, async (_request, context) =>
    envelope('admin', await access.getAccess(context.params.agentId ?? ''), 'postgres'))
  router.patch(`${basePath}/agents/:agentId/access`, async (request, context) => {
    const input = await readJsonBody<Omit<UpdateAgentAccessInput, 'agentId' | 'actor'>>(request)
    if (typeof input?.expectedRevision !== 'number') {
      throw routeValidationFailed('缺少权限修订号，请刷新后重试')
    }
    return envelope('admin', await access.updateAccess({
      ...input,
      agentId: context.params.agentId ?? '',
      actor: requireRequestIdentity(context, 'admin').userId,
    }), 'postgres')
  })
}

function readRevision(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string' || !value.trim()) throw routeValidationFailed('修订号格式无效，请刷新后重试')
  return value
}
