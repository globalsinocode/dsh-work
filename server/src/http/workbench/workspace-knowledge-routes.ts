import { projectAllRoles } from '../../domain/project-roles.ts'
import type { PostgresAuthorizationService } from '../../modules/authorization/postgres-authorization-service.ts'
import type { WorkspaceKnowledgeService } from '../../modules/knowledge/postgres-workspace-knowledge-service.ts'
import { envelope, httpResult, readJsonBody, requireRequestIdentity, type RouteContext, type Router } from '../router.ts'
import { requireNonEmptyString, requireTeamActor } from './workspace-member-routes.ts'

const basePath = '/api/workbench/v1/workspaces/:workspaceId/knowledge-bases'

/**
 * 群知识库（群聊协作方案 8.7，GC-S4）：任一现任成员可读写，归档的群只读。逐个添加和移除，不整表替换，
 * 避免误删自己看不到的。
 */
export function registerWorkspaceKnowledgeRoutes(
  router: Router,
  knowledge: WorkspaceKnowledgeService,
  authorization?: PostgresAuthorizationService,
  adapter: 'postgres' | 'prototype-memory' = 'postgres',
) {
  const memberOf = async (context: RouteContext, options: { allowArchived?: boolean } = {}) => {
    const identity = requireRequestIdentity(context, 'workbench')
    const workspaceId = context.params['workspaceId'] ?? ''
    if (authorization) await requireTeamActor(authorization, identity, workspaceId, projectAllRoles, options)
    return { userId: identity.userId, workspaceId }
  }
  const ok = <T>(data: T) => envelope('workbench', data, adapter)

  router.get(basePath, async (_request, context) => {
    const { userId, workspaceId } = await memberOf(context, { allowArchived: true })
    return ok(await knowledge.list(userId, workspaceId))
  })

  router.get(`${basePath}/candidates`, async (_request, context) => {
    const { userId, workspaceId } = await memberOf(context)
    return ok(await knowledge.candidates(userId, workspaceId))
  })

  // 添加成员前查看哪些知识库会因此暂停检索；`userId` 可重复。
  router.get(`${basePath}/pause-preview`, async (_request, context) => {
    const { workspaceId } = await memberOf(context)
    return ok({ names: await knowledge.pausedByJoining(workspaceId, context.url.searchParams.getAll('userId').slice(0, 100)) })
  })

  router.post(basePath, async (request, context) => {
    const { userId, workspaceId } = await memberOf(context)
    const body = await readJsonBody<{ knowledgeBaseId?: unknown } | null>(request)
    return httpResult(201, ok(await knowledge.add(userId, workspaceId, requireNonEmptyString(body?.knowledgeBaseId, 'knowledgeBaseId'))))
  })

  router.delete(`${basePath}/:knowledgeBaseId`, async (_request, context) => {
    const { userId, workspaceId } = await memberOf(context)
    return ok(await knowledge.remove(userId, workspaceId, context.params['knowledgeBaseId'] ?? ''))
  })
}
