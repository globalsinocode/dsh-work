import { useRouter } from 'vue-router'

import type { AgentRecommendation } from '@/types/domain'
import { navigateWithPrefill, recommendationPrefillState } from '@/utils/recommendation-prefill'

/**
 * 直接进入与某位 AI 同事的单聊。不经旧地址重定向，以免历史状态在重定向中丢失。问题经历史状态预填，不进入地址栏；为空时明确不预填，
 * 也不用同事的示例问题补位。
 */
export function useOpenAgentChat() {
  const router = useRouter()
  return (agentId: string, prompt = '') => {
    const open = () => router.push({ name: 'collab-agent-chat', params: { agentId }, state: recommendationPrefillState(prompt) })
    return prompt ? navigateWithPrefill(agentId, open) : open()
  }
}

/** 推荐卡片“去聊天”（功能规则 2.4）：进入与被推荐同事的新对话，预填推荐的问题。 */
export function useOpenRecommendedAgent() {
  const openAgentChat = useOpenAgentChat()
  return (recommendation: AgentRecommendation, prompt: string) => openAgentChat(recommendation.agentId, prompt)
}
