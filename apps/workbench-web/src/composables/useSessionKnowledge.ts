import { computed, onMounted, ref, watch, type Ref } from 'vue'

import { workbenchApi } from '@/api/client'
import { useKnowledgeStore } from '@/stores/knowledge'
import type { SessionKnowledgeBase } from '@/types/knowledge'
import { notifyActionFailure } from '@/utils/feedback'

/**
 * 当前对话选用的企业知识库（功能规则第 11 节）：企业知识库启用且 `eligible` 时读取与修改，
 * 添加、移除只影响之后的提问。
 */
export function useSessionKnowledge(options: { sessionId: Ref<string | null>; eligible: Ref<boolean> }) {
  const knowledge = useKnowledgeStore()
  const sessionKnowledge = ref<SessionKnowledgeBase[]>([])
  const showKnowledge = computed(() => knowledge.enabled && options.eligible.value)
  let knowledgeToken = 0
  watch([options.sessionId, showKnowledge], async ([sessionId, show]) => {
    const token = ++knowledgeToken
    sessionKnowledge.value = []
    if (!sessionId || !show) return
    try {
      const items = await workbenchApi.getSessionKnowledgeBases(sessionId)
      if (token === knowledgeToken) sessionKnowledge.value = items
    } catch {
      // 读取失败时不显示标签；执行时仍按服务端保存的选择检索。
    }
  }, { immediate: true })

  async function saveSessionKnowledge(items: SessionKnowledgeBase[]) {
    const sessionId = options.sessionId.value
    if (!sessionId) return
    try {
      sessionKnowledge.value = await workbenchApi.setSessionKnowledgeBases(sessionId, items.map(item => item.id))
    } catch (cause) {
      notifyActionFailure('更新知识库', '当前对话', cause, '请稍后重试。')
    }
  }

  function removeSessionKnowledge(id: string) {
    void saveSessionKnowledge(sessionKnowledge.value.filter(item => item.id !== id))
  }

  onMounted(() => { void knowledge.ensureLoaded() })

  return { sessionKnowledge, showKnowledge, saveSessionKnowledge, removeSessionKnowledge }
}
