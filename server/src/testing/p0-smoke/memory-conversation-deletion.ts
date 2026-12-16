import { authorizationDenied } from '../../domain/authorization-errors.ts'
import { notFound } from '../../domain/request-errors.ts'
import type { ConversationDeletionStore, RemovedRoundResult } from '../../modules/workbench/application/conversation-deletion.ts'
import { envelope, requireRequestIdentity, type Router } from '../../http/router.ts'
import { agentIdOf, type MemoryConversationTargetStore } from './memory-conversation-targets.ts'
import type { SmokeRepository } from './smoke-repository.ts'

/**
 * P0 冒烟用的对话删除（CD-S1）：夹具里一轮即一个 Run，删除一轮、移除对话与删除 AI 同事全部对话都是
 * 从内存夹具去掉相应 Run，任务列表与对话列表随之变化。单一测试身份不做创建者校验；
 * 锁序、修订号与读取过滤由 PostgreSQL 实现与 CHAT-DELETE 集成测试保证。
 */
export class MemoryConversationDeletionStore implements ConversationDeletionStore {
  private readonly repository: SmokeRepository
  private readonly targets: MemoryConversationTargetStore
  /** 已删除的消息（进程内），再删同一轮按幂等成功。 */
  private readonly removedMessageIds = new Set<string>()

  constructor(repository: SmokeRepository, targets: MemoryConversationTargetStore) {
    this.repository = repository
    this.targets = targets
  }

  async removeRound(input: { sessionId: string; messageId: string }): Promise<RemovedRoundResult> {
    const tasks = await this.repository.read('tasks')
    const session = tasks.filter(task => task.sessionId === input.sessionId)
    if (!session.length) return { sessionId: input.sessionId, runId: null, removedMessageIds: [], title: '', sessionArchived: true }
    const personal = new Set((await this.repository.read('workspaces')).filter(item => item.type === 'personal').map(item => item.id))
    if (!personal.has(session[0]!.workspaceId)) throw authorizationDenied('群组里的对话不能删除单轮')
    const round = session.find(task => task.messages.some(message => message.id === input.messageId))
    if (!round) {
      if (!this.removedMessageIds.has(input.messageId)) throw notFound('消息不存在')
      return { sessionId: input.sessionId, runId: null, removedMessageIds: [], title: session.at(-1)!.title, sessionArchived: false }
    }
    await this.repository.removeTasks(task => task.id === round.id)
    for (const message of round.messages) this.removedMessageIds.add(message.id)
    // 夹具按最近在前排列，剩下最早的一轮在末尾。
    const remaining = session.filter(task => task.id !== round.id)
    return {
      sessionId: input.sessionId,
      runId: round.id,
      removedMessageIds: round.messages.map(message => message.id),
      title: remaining.at(-1)?.title ?? round.title,
      sessionArchived: remaining.length === 0,
    }
  }

  async archiveSession(sessionId: string) {
    const tasks = await this.repository.read('tasks')
    const title = tasks.find(task => task.sessionId === sessionId)?.title ?? ''
    await this.repository.removeTasks(task => task.sessionId === sessionId)
    return { sessionId, title, archived: true as const, removedFromHistory: true as const, physicalDeletion: false as const }
  }

  async removeAgentConversations(input: { agentId: string }) {
    const personal = new Set((await this.repository.read('workspaces')).filter(item => item.type === 'personal').map(item => item.id))
    const removed = await this.repository.removeTasks(task =>
      personal.has(task.workspaceId) && agentIdOf(task.agentVersion) === input.agentId)
    return { agentId: input.agentId, archivedCount: new Set(removed.map(task => task.sessionId)).size }
  }

  hideGroup(input: { workspaceId: string }) {
    return this.targets.hideGroup(input)
  }

  unhideGroup(input: { workspaceId: string }) {
    return this.targets.unhideGroup(input)
  }
}

/** 冒烟里的“移除对话”（既有 DELETE /sessions/:id）：同样从内存夹具去掉这段对话的 Run。 */
export function registerMemorySessionArchiveRoute(router: Router, store: MemoryConversationDeletionStore) {
  router.delete('/api/workbench/v1/sessions/:sessionId', async (_request, context) => {
    requireRequestIdentity(context, 'workbench')
    return envelope('workbench', await store.archiveSession(context.params['sessionId'] ?? ''), 'prototype-memory')
  })
}
