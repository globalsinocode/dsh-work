/**
 * 进入与某位 AI 同事的新对话时的预填问题（功能规则 2.4）：经浏览器历史状态传给目标对话页，不进入地址栏。
 * 目标页读取一次后从历史状态中删除，刷新或前进后退都不会再次预填。空字符串表示明确不预填
 * （Skill 广场“创建 Skill”，功能规则 5.6），目标页也不用同事的示例问题补位。
 */
const STATE_KEY = 'agentRecommendationPrefill'

export function recommendationPrefillState(prompt: string): Record<string, string> {
  return { [STATE_KEY]: prompt }
}

let prefilledAgentId: string | null = null

/** 正带着预填的问题进入这位同事的单聊。Android App 的原生单聊接收不了预填，路由守卫据此留在网页里打开（GC-S4）。 */
export function opensWithPrefill(agentId: string) {
  return prefilledAgentId === agentId
}

export async function navigateWithPrefill<T>(agentId: string, navigate: () => Promise<T>): Promise<T> {
  prefilledAgentId = agentId
  try {
    return await navigate()
  } finally {
    prefilledAgentId = null
  }
}

/** 读取并清除预填问题；没有传入时为 null。 */
export function takeRecommendationPrefill(): string | null {
  const state = (window.history.state ?? {}) as Record<string, unknown>
  const value = typeof state[STATE_KEY] === 'string' ? state[STATE_KEY] : null
  if (value !== null) {
    const rest = { ...state }
    delete rest[STATE_KEY]
    window.history.replaceState(rest, '')
  }
  return value
}
