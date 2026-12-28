import { workbenchApi } from '@/api/client'

/** 添加这些同事后哪些知识库会暂停检索（GC-S4）；没有或查不到时为空，不妨碍添加。 */
export async function knowledgePauseNotice(workspaceId: string, userIds: string[]): Promise<string> {
  if (!userIds.length) return ''
  try {
    const { names } = await workbenchApi.previewKnowledgePause(workspaceId, userIds)
    return names.length ? `${names.map(name => `「${name}」`).join('')}因部分成员无权访问，加入后将暂停检索` : ''
  } catch {
    return ''
  }
}
