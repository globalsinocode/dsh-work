/** This release implements logical removal only. Null is NOT a purge deadline.
 * No retention duration is invented on behalf of the enterprise. A later approved
 * purge needs a separate migration, reference analysis and explicit rollout. */
export const personalContentPolicy = Object.freeze({
  version: 'logical-retention-v1',
  conversationRemoval: 'hide-history-retain-files',
  fileRemoval: 'deny-new-use-retain-evidence',
  accountDeactivation: 'revoke-access-retain-content-no-transfer',
  restoreRemovedConversation: false,
  physicalDeletion: false,
  retentionDays: null,
  notice: '移除的对话不再显示，其中的文件仍在“我的文件”或群组中；移除的文件不能再下载或使用。移除后不能恢复。账号停用后无法访问，内容不自动转交。',
})
