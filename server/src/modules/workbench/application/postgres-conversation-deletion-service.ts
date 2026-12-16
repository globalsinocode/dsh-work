import type { ConversationDeletionStore, RemovedRoundResult } from './conversation-deletion.ts'
import type { PostgresConversationRepository } from './postgres-conversation-repository.ts'
import type { PostgresConversationTargetService } from './postgres-conversation-target-service.ts'

/** 对话删除的 PostgreSQL 实现：按轮删除与删除全部对话在会话仓储里加锁完成，群组移除只写本人的已读记录。 */
export class PostgresConversationDeletionService implements ConversationDeletionStore {
  private readonly conversations: Pick<PostgresConversationRepository, 'removeRound' | 'archiveAgentSessions'>
  private readonly targets: Pick<PostgresConversationTargetService, 'hideGroup' | 'unhideGroup'>

  constructor(
    conversations: Pick<PostgresConversationRepository, 'removeRound' | 'archiveAgentSessions'>,
    targets: Pick<PostgresConversationTargetService, 'hideGroup' | 'unhideGroup'>,
  ) {
    this.conversations = conversations
    this.targets = targets
  }

  async removeRound(input: { userId: string; sessionId: string; messageId: string }): Promise<RemovedRoundResult> {
    const { sessionId, runId, removedMessageIds, title, sessionArchived } = await this.conversations.removeRound(input)
    return { sessionId, runId, removedMessageIds, title, sessionArchived }
  }

  async removeAgentConversations(input: { userId: string; agentId: string }) {
    const { archivedCount } = await this.conversations.archiveAgentSessions(input)
    return { agentId: input.agentId, archivedCount }
  }

  hideGroup(input: { userId: string; workspaceId: string }) {
    return this.targets.hideGroup(input)
  }

  unhideGroup(input: { userId: string; workspaceId: string }) {
    return this.targets.unhideGroup(input)
  }
}
