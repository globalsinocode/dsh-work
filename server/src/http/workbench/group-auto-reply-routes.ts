import { autoReplyModes, type AutoReplyMode } from '../../domain/group-auto-reply.ts'
import { projectAllRoles, projectOwnerRoles, type ProjectTeamRole } from '../../domain/project-roles.ts'
import type { PostgresAuthorizationService } from '../../modules/authorization/postgres-authorization-service.ts'
import type { PostgresAutoReplySettingsService } from '../../modules/workbench/application/postgres-auto-reply-settings-service.ts'
import type { PostgresGroupAutoReplyService } from '../../modules/workbench/application/postgres-group-auto-reply-service.ts'
import { envelope, readJsonBody, requireRequestIdentity, routeValidationFailed, type RouteContext, type Router } from '../router.ts'
import { requireNonEmptyString, requireTeamActor } from './workspace-member-routes.ts'

const basePath = '/api/workbench/v1/workspaces/:workspaceId'

/** 群助手自动回复（群聊协作方案 8.3～8.6，GC-S5）：设置任一现任成员可读、只有创建人可改；“请协助”只限提问者。 */
export function registerGroupAutoReplyRoutes(
  router: Router,
  settings: Pick<PostgresAutoReplySettingsService, 'get' | 'update'>,
  replies: Pick<PostgresGroupAutoReplyService, 'askHelper'>,
  authorization?: PostgresAuthorizationService,
  adapter: 'postgres' | 'prototype-memory' = 'postgres',
) {
  const actorOf = async (context: RouteContext, roles: ProjectTeamRole[], options: { allowArchived?: boolean } = {}) => {
    const identity = requireRequestIdentity(context, 'workbench')
    const workspaceId = context.params['workspaceId'] ?? ''
    if (authorization) await requireTeamActor(authorization, identity, workspaceId, roles, options)
    return { userId: identity.userId, workspaceId }
  }

  router.get(`${basePath}/auto-reply`, async (_request, context) => {
    const { workspaceId } = await actorOf(context, projectAllRoles, { allowArchived: true })
    return envelope('workbench', await settings.get(workspaceId), adapter)
  })

  router.put(`${basePath}/auto-reply`, async (request, context) => {
    const { userId, workspaceId } = await actorOf(context, projectOwnerRoles)
    const body = await readJsonBody<{ mode?: unknown; helperUserId?: unknown } | null>(request)
    if (body?.mode !== undefined && !autoReplyModes.includes(body.mode as AutoReplyMode)) throw routeValidationFailed('mode 必须是 off、idle 或 now')
    return envelope('workbench', await settings.update(workspaceId, userId, {
      ...(body?.mode !== undefined ? { mode: body.mode as AutoReplyMode } : {}),
      ...(body?.helperUserId !== undefined ? { helperUserId: requireNonEmptyString(body.helperUserId, 'helperUserId') } : {}),
    }), adapter)
  })

  router.post(`${basePath}/auto-replies/:autoReplyId/ask-helper`, async (_request, context) => {
    const { userId, workspaceId } = await actorOf(context, projectAllRoles)
    await replies.askHelper(workspaceId, context.params['autoReplyId'] ?? '', userId)
    return envelope('workbench', { asked: true }, adapter)
  })
}
