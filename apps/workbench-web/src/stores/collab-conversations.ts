import { computed, ref } from 'vue'
import { defineStore } from 'pinia'

import { workbenchApi } from '../api/client'
import type { ConversationTarget } from '../types/domain'
import { useNotificationStore } from './notifications'

/**
 * 协作模式对话列表（S5c，D24）：本人的单聊（按 AI 同事聚合）与群组，按最近活动排序、服务端
 * 分页与搜索。聊天区发送消息或执行结束后调用 `refresh` 更新预览与排序；迟到的旧请求不覆盖新结果。
 * 未读（S5e）：服务端按本人已读位置计数；打开的对话对象经 `markRead` 前进已读位置。
 * @ 提醒（D38）与 Agent 执行结果通知（GC-S2）：群组带 `mentioned`、`agentNotice`，打开群组时随已读一并清除，并同步站内通知；`hasMention` 供主导航显示提醒圆点。
 */
export const useCollabConversationStore = defineStore('workbench-collab-conversations', () => {
  const targets = ref<ConversationTarget[]>([])
  const nextCursor = ref<string | null>(null)
  const query = ref('')
  const loading = ref(false)
  const loadingMore = ref(false)
  const error = ref('')
  const loaded = ref(false)
  let generation = 0
  const hasMention = computed(() => targets.value.some(item => item.mentioned))

  async function load(nextQuery = query.value) {
    const current = ++generation
    query.value = nextQuery
    loading.value = true
    error.value = ''
    try {
      const page = await workbenchApi.listConversationTargets({ query: nextQuery.trim() || undefined })
      if (current !== generation) return
      targets.value = page.items
      nextCursor.value = page.nextCursor
      loaded.value = true
    } catch (cause) {
      if (current !== generation) return
      error.value = cause instanceof Error ? cause.message : '对话列表加载失败'
    } finally {
      if (current === generation) loading.value = false
    }
  }

  async function loadMore() {
    if (!nextCursor.value || loadingMore.value) return
    const current = generation
    loadingMore.value = true
    try {
      const page = await workbenchApi.listConversationTargets({ query: query.value.trim() || undefined, cursor: nextCursor.value })
      if (current !== generation) return
      const known = new Set(targets.value.map(item => `${item.type}:${item.id}`))
      targets.value = [...targets.value, ...page.items.filter(item => !known.has(`${item.type}:${item.id}`))]
      nextCursor.value = page.nextCursor
    } catch (cause) {
      if (current === generation) error.value = cause instanceof Error ? cause.message : '对话列表加载失败'
    } finally {
      loadingMore.value = false
    }
  }

  /** 重新取第一页（保持当前搜索）：发送消息、执行结束后调用。 */
  function refresh() {
    return load(query.value)
  }

  /**
   * 打开的对话对象有未读时标记已读：只读到列表中最后一条消息的时间，之后到达的消息在下次
   * 刷新时仍算未读（再由打开中的页面标记）。本地先清零，失败时由下次刷新纠正。
   */
  async function markRead(type: ConversationTarget['type'], id: string) {
    const target = targets.value.find(item => item.type === type && item.id === id)
    if (!target || (target.unreadCount <= 0 && !target.mentioned && !target.agentNotice)) return
    const hadNotice = target.mentioned || target.agentNotice
    target.unreadCount = 0
    target.mentioned = false
    target.agentNotice = false
    try {
      await workbenchApi.markConversationTargetRead(type, id, target.lastMessage?.sentAt)
      // 服务端已把该群的这些通知一并标为已读：铃铛与通知面板随之更新，不等下一次轮询。
      if (type === 'group' && hadNotice) await useNotificationStore().markWorkspaceNoticesRead(id)
    } catch {
      // 已读位置写入失败不打扰用户：下次刷新会重新显示未读并再次尝试。
    }
  }

  function reset() {
    generation++
    targets.value = []
    nextCursor.value = null
    query.value = ''
    loading.value = false
    loadingMore.value = false
    error.value = ''
    loaded.value = false
  }

  /** 对话删除：删除与 AI 同事的全部对话，或把群组从本人列表移除；成功后从列表去掉这一行并刷新。 */
  async function removeTarget(type: ConversationTarget['type'], id: string) {
    if (type === 'agent') await workbenchApi.removeAgentConversations(id)
    else await workbenchApi.setGroupHidden(id, true)
    targets.value = targets.value.filter(item => !(item.type === type && item.id === id))
    void refresh()
  }

  /** 打开不在列表里的群组时让它回到列表（CD6）；已在列表或没有移除记录时服务端不做改动。 */
  /**
   * 只核对一位 AI 同事是否仍有运行在途：按名称查出这一行，只更新这一行的 hasActiveRun，不替换已加载的
   * 列表、不改加载与错误状态。运行结束事件可能先于状态落库，仍在运行时稍后再核对一次。失败时保持原样。
   */
  async function recheckActiveRun(agentId: string, retryDelayMs = 1500) {
    const current = generation
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (attempt) await new Promise(resolve => setTimeout(resolve, retryDelayMs))
      const row = targets.value.find(item => item.type === 'agent' && item.id === agentId)
      if (!row?.hasActiveRun || current !== generation) return
      let fresh: ConversationTarget | undefined
      try {
        const page = await workbenchApi.listConversationTargets({ query: row.name })
        fresh = page.items.find(item => item.type === 'agent' && item.id === agentId)
      } catch {
        return
      }
      if (current !== generation || !fresh) return
      targets.value = targets.value.map(item => item.type === 'agent' && item.id === agentId
        ? { ...item, hasActiveRun: fresh.hasActiveRun }
        : item)
      if (!fresh.hasActiveRun) return
    }
  }

  async function restoreGroup(id: string) {
    await workbenchApi.setGroupHidden(id, false)
    void refresh()
  }

  return { targets, nextCursor, query, loading, loadingMore, error, loaded, hasMention, load, loadMore, refresh, markRead, reset, removeTarget, restoreGroup, recheckActiveRun }
})
