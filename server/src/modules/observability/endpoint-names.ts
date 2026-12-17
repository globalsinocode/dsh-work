/**
 * 接口模板 → 中文名（错误记录定位优化方案 6.2 EL1）。错误记录列表显示“发起运行 · 网络失败”这样的说明；
 * 未登记的接口显示模板本身。第一批只登记员工端主要接口，单元测试检查这里的模板都存在于路由表。
 */
export const ENDPOINT_NAMES: Readonly<Record<string, string>> = {
  'POST /api/workbench/v1/sessions': '新建对话',
  'GET /api/workbench/v1/sessions': '对话列表',
  'GET /api/workbench/v1/sessions/:sessionId': '打开对话',
  'DELETE /api/workbench/v1/sessions/:sessionId': '删除对话',
  'DELETE /api/workbench/v1/sessions/:sessionId/messages/:messageId': '删除一轮对话',
  'DELETE /api/workbench/v1/me/conversation-targets/agent/:agentId/sessions': '删除 AI 同事全部对话',
  'GET /api/workbench/v1/workspaces/:workspaceId/sessions': '项目空间对话列表',
  'POST /api/workbench/v1/sessions/:sessionId/messages': '发送消息',
  'POST /api/workbench/v1/sessions/:sessionId/runs': '发起运行',
  'GET /api/workbench/v1/runs/:runId': '查看运行',
  'GET /api/workbench/v1/runs/:runId/result': '运行结果',
  'POST /api/workbench/v1/runs/:runId/cancel': '取消运行',
  'POST /api/workbench/v1/runs/:runId/retry': '重试运行',
  'GET /api/workbench/v1/runs/:runId/events': '运行进度实时流',
  'GET /api/workbench/v1/workspaces/:workspaceId/session-events': '项目空间实时流',
  'GET /api/workbench/v1/files': '我的文件',
  'GET /api/workbench/v1/workspaces/:workspaceId/files': '项目空间文件列表',
  'POST /api/workbench/v1/workspaces/:workspaceId/files': '上传项目空间文件',
  'POST /api/workbench/v1/sessions/:sessionId/files': '上传对话文件',
}

export function endpointName(endpoint: string | null | undefined): string | null {
  return endpoint ? ENDPOINT_NAMES[endpoint] ?? null : null
}

/** 按中文名前缀找接口模板（错误记录搜索）。 */
export function endpointsNamed(prefix: string): string[] {
  const value = prefix.trim()
  if (!value) return []
  return Object.entries(ENDPOINT_NAMES).filter(([, name]) => name.startsWith(value)).map(([endpoint]) => endpoint)
}
