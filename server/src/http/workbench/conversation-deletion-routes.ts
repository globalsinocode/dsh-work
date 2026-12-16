import type { ConversationDeletionStore } from '../../modules/workbench/application/conversation-deletion.ts'
import type { PostgresAuthorizationService } from '../../modules/authorization/postgres-authorization-service.ts'
import { envelope, requireRequestIdentity, routeValidationFailed, sessionAuthorizationContext, type Router } from '../router.ts'

const basePath = '/api/workbench/v1'

type WorkbenchAccess = Pick<PostgresAuthorizationService, 'authorizeWorkbench'>

/** 审计写入（PostgresOperationsService.appendAudit 的子集）；冒烟后端不传。 */
export type ConversationDeletionAudit = (
  actorId: string,
  action: string,
  objectId: string,
  result: 'success',
  traceId: string,
  detail: string,
  objectType: string,
) => Promise<unknown>

/**
 * 对话删除（CD-S1，docs/design/chat-delete-plan.md 4.3）：均按当前登录账号本人、幂等。
 * 按轮删除只用于本人的个人对话；群组只是从本人列表移除，不改变任何共享数据。
 */
export function registerConversationDeletionRoutes(
  router: Router,
  store: ConversationDeletionStore,
  options: {
    authorization?: WorkbenchAccess
    audit?: ConversationDeletionAudit
    adapter?: 'postgres' | 'prototype-memory'
  } = {},
) {
  const adapter = options.adapter ?? 'postgres'
  const authorize = async (identity: ReturnType<typeof requireRequestIdentity>) => {
    await options.authorization?.authorizeWorkbench({ userId: identity.userId, ...sessionAuthorizationContext(identity) })
  }
  const audit = (userId: string, action: string, objectId: string, detail: string, objectType: string) =>
    options.audit?.(userId, action, objectId, 'success', `trace-${action}-${crypto.randomUUID()}`, detail, objectType)
      .catch((error: unknown) => console.error(`${action} audit failed`, error))
  const param = (value: string | undefined, label: string) => {
    const id = (value ?? '').trim()
    if (!id || id.length > 200) throw routeValidationFailed(`${label}无效`)
    return id
  }

  router.delete(`${basePath}/sessions/:sessionId/messages/:messageId`, async (_request, context) => {
    const identity = requireRequestIdentity(context, 'workbench')
    await authorize(identity)
    const sessionId = param(context.params['sessionId'], '对话标识')
    const messageId = param(context.params['messageId'], '消息标识')
    const result = await store.removeRound({ userId: identity.userId, sessionId, messageId })
    if (result.removedMessageIds.length) {
      await audit(identity.userId, 'session.round.remove', sessionId,
        `员工删除对话中的一轮（${result.runId ? `Run ${result.runId}` : `消息 ${messageId}`}，${result.removedMessageIds.length} 条消息）${result.sessionArchived ? '，对话随之移除' : ''}；逻辑删除，排障记录保留`,
        'session')
    }
    return envelope('workbench', result, adapter)
  })

  router.delete(`${basePath}/me/conversation-targets/agent/:agentId/sessions`, async (_request, context) => {
    const identity = requireRequestIdentity(context, 'workbench')
    await authorize(identity)
    const agentId = param(context.params['agentId'], 'AI 同事标识')
    const result = await store.removeAgentConversations({ userId: identity.userId, agentId })
    if (result.archivedCount) {
      await audit(identity.userId, 'session.archive_by_agent', agentId,
        `员工删除与该 AI 同事的全部对话（${result.archivedCount} 段）；文件独立保留，不作物理删除`, 'agent')
    }
    return envelope('workbench', result, adapter)
  })

  router.post(`${basePath}/me/conversation-targets/group/:workspaceId/hide`, async (_request, context) => {
    const identity = requireRequestIdentity(context, 'workbench')
    await authorize(identity)
    const workspaceId = param(context.params['workspaceId'], '群组标识')
    const result = await store.hideGroup({ userId: identity.userId, workspaceId })
    await audit(identity.userId, 'conversation_target.hide', workspaceId, '员工把群组从自己的对话列表移除', 'workspace')
    return envelope('workbench', result, adapter)
  })

  router.delete(`${basePath}/me/conversation-targets/group/:workspaceId/hide`, async (_request, context) => {
    const identity = requireRequestIdentity(context, 'workbench')
    await authorize(identity)
    const workspaceId = param(context.params['workspaceId'], '群组标识')
    return envelope('workbench', await store.unhideGroup({ userId: identity.userId, workspaceId }), adapter)
  })
}
