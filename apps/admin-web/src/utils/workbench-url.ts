/** 员工端地址：优先使用构建配置，否则与管理端同主机、约定端口。 */
export function workbenchBaseUrl() {
  const configured = import.meta.env.VITE_WORKBENCH_URL as string | undefined
  if (configured) return configured.replace(/\/$/, '')
  const url = new URL(window.location.href)
  url.port = '4174'
  return url.origin
}

/** 员工端与某个 Agent 开始对话的地址。 */
export function workbenchAgentUrl(agentId: string) {
  return `${workbenchBaseUrl()}/workbench?agent=${encodeURIComponent(agentId)}`
}

/** 员工端“用户中心 › 已连接的应用”：授权自己的个人 Token。 */
export function workbenchConnectionsUrl() {
  return `${workbenchBaseUrl()}/settings?section=connections`
}
