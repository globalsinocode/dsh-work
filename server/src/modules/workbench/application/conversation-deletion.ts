/**
 * 对话删除（docs/design/chat-delete-plan.md，CD-S1）：按轮删除、删除与某位 AI 同事的全部对话、
 * 把群组从本人对话列表移除与恢复。PostgreSQL 实现与 P0 冒烟内存实现共用同一组路由。
 */
export interface RemovedRoundResult {
  sessionId: string
  /** 这一轮的 Run；数据防护拦下、没有 Run 的提问为 null。 */
  runId: string | null
  /** 本次标记删除的消息；为空表示这一轮此前已删除或对话已归档（幂等）。 */
  removedMessageIds: string[]
  /** 删除后的对话标题（删的是标题来源那一轮时换成剩下最早一轮的提问）。 */
  title: string
  /** 一轮不剩时对话随之归档。 */
  sessionArchived: boolean
}

export interface ConversationDeletionStore {
  removeRound(input: { userId: string; sessionId: string; messageId: string }): Promise<RemovedRoundResult>
  removeAgentConversations(input: { userId: string; agentId: string }): Promise<{ agentId: string; archivedCount: number }>
  hideGroup(input: { userId: string; workspaceId: string }): Promise<{ workspaceId: string; hidden: true }>
  unhideGroup(input: { userId: string; workspaceId: string }): Promise<{ workspaceId: string; hidden: false }>
}
