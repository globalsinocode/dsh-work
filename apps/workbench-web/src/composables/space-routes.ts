import type { RouteLocationNormalizedLoaded } from 'vue-router'

/**
 * 群组（项目空间）内页面的地址：任务列表、任务详情、任务对话与执行详情。组件只经这里取地址。
 * 路由用 `meta.spaceView` 标注页面类型，组件据此判断，不依赖路由名称。
 */
export const spaceRoutes = {
  /** 群组首页（群聊）。 */
  home: (id: string) => `/c/chats/group/${id}`,
  /** 对话视图“返回”的去处（群聊）。 */
  conversations: (id: string) => `/c/chats/group/${id}`,
  tasks: (id: string) => `/c/chats/group/${id}?tab=tasks`,
  task: (id: string, taskId: string) => `/c/chats/group/${id}/tasks/${taskId}`,
  taskThread: (id: string, taskId: string, conversationId: string) => `/c/chats/group/${id}/tasks/${taskId}/thread/${conversationId}`,
  /** 群组内的对话或执行详情（Run ID 或 Session ID）。 */
  conversation: (id: string, conversationId: string) => `/c/chats/group/${id}/conversations/${conversationId}`,
}

export type SpaceView = 'conversation' | 'task' | 'task-thread'

const viewsByRouteName: Record<string, SpaceView> = {
  'collab-group-conversation': 'conversation',
  'collab-group-task': 'task',
  'collab-group-task-thread': 'task-thread',
}

export function spaceView(route: Partial<Pick<RouteLocationNormalizedLoaded, 'meta' | 'name'>>): SpaceView | undefined {
  const value = route.meta?.spaceView
  if (value === 'conversation' || value === 'task' || value === 'task-thread') return value
  return typeof route.name === 'string' ? viewsByRouteName[route.name] : undefined
}
