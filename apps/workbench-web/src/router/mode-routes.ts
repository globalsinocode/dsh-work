import type { LocationQuery, RouteLocationNormalized, RouteLocationRaw, RouteRecordNameGeneric } from 'vue-router'

/**
 * 旧工作模式（A）地址到协作模式（B）对应页的映射（项目空间方案 12.5；2026-12 第 7 步 A 下线）。
 *
 * A 已下线，但站内通知、复制的链接与旧书签仍可能使用 A 的地址（`/workbench`、`/conversations/:id`、
 * `/workspaces/:id/...`、`/agents`）。这些地址只保留为跳转，按这里的规则换到 B 的对应页。
 * 映射只换地址，不做权限判断：落地页照常经服务端授权。
 */

/** 跳转记录收到的目标路由满足这一形状。 */
type LegacyRoute = Pick<RouteLocationNormalized, 'path' | 'params' | 'query'> & { name?: RouteRecordNameGeneric | null }

/** A 页签 → B 群组页签；A 的“对话”页签在 B 中是“对话”（chat），其余同名。 */
const groupTabsFromWork: Record<string, string> = {
  conversation: 'chat',
  tasks: 'tasks',
  files: 'files',
  artifacts: 'artifacts',
}

/** 旧 A 地址在 B 中的对应页。 */
export function legacyToCollab(route: LegacyRoute): RouteLocationRaw {
  const params = route.params
  const query = route.query
  switch (route.name) {
    case 'workbench': {
      const agentId = first(query.agent)
      const rest = omit(query, ['agent', 'new'])
      return agentId
        ? { name: 'collab-agent-chat', params: { agentId }, query: rest }
        : { name: 'collab-chats', query: rest }
    }
    case 'conversation':
      return { name: 'collab-chats', query: { conversation: first(params.id) } }
    case 'workspaces':
      return { name: 'collab-groups' }
    case 'agents':
      return { name: 'collab-agents' }
    case 'workspace-detail': {
      const tab = groupTabsFromWork[first(query.tab) ?? '']
      return { name: 'collab-group-chat', params: { id: first(params.id) }, query: tab ? { tab } : {} }
    }
    // 群组子路由与 A 同构（S5d）：执行详情、任务详情与任务对话按同名参数一一对应。
    case 'workspace-conversation':
      return { name: 'collab-group-conversation', params: { id: first(params.id), conversationId: first(params.conversationId) } }
    case 'workspace-task':
      return { name: 'collab-group-task', params: { id: first(params.id), taskId: first(params.taskId) } }
    case 'workspace-task-thread':
      return {
        name: 'collab-group-task-thread',
        params: { id: first(params.id), taskId: first(params.taskId), conversationId: first(params.conversationId) },
      }
    default:
      return { name: 'collab-chats' }
  }
}

function first(value: LocationQuery[string] | string | string[] | undefined): string | undefined {
  const item = Array.isArray(value) ? value[0] : value
  return typeof item === 'string' && item !== '' ? item : undefined
}

function omit(query: LocationQuery, keys: string[]): LocationQuery {
  return Object.fromEntries(Object.entries(query).filter(([key]) => !keys.includes(key)))
}
