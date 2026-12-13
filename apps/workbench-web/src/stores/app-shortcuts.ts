import { computed, ref } from 'vue'
import { defineStore } from 'pinia'

import { workbenchApi } from '../api/client'
import type { AppShortcutItem } from '../types/domain'

/** 预置应用开发专家标识（功能规则 5.7）。 */
export const APP_DEVELOPER_AGENT_ID = 'agent-app-developer'

/**
 * 个人应用目录（功能规则 5.7）：本人通过应用开发专家发布到 Ferry 后自动收录的快捷书签。
 * 无记录时隐藏入口；读取失败时保留已有列表（首次失败按空处理，不阻塞壳层）。
 */
export const useAppShortcutsStore = defineStore('workbench-app-shortcuts', () => {
  const items = ref<AppShortcutItem[]>([])
  const loaded = ref(false)
  const loading = ref(false)
  const error = ref('')
  const hasItems = computed(() => items.value.length > 0)

  let generation = 0
  let pending: Promise<void> | null = null

  function reset() {
    generation++
    items.value = []
    loaded.value = false
    loading.value = false
    error.value = ''
    pending = null
  }

  async function refresh() {
    const current = generation
    loading.value = true
    error.value = ''
    try {
      const response = await workbenchApi.listAppShortcuts()
      if (current !== generation) return
      items.value = response.items
    } catch (cause) {
      if (current !== generation) return
      error.value = cause instanceof Error ? cause.message : '应用列表加载失败'
    } finally {
      if (current === generation) {
        loaded.value = true
        loading.value = false
      }
    }
  }

  function load() {
    if (loaded.value) return Promise.resolve()
    pending ??= refresh().finally(() => { pending = null })
    return pending
  }

  function ensureLoaded() {
    return load()
  }

  async function remove(id: string) {
    const current = generation
    await workbenchApi.deleteAppShortcut(id)
    if (current !== generation) return
    items.value = items.value.filter(item => item.id !== id)
  }

  return {
    items,
    loaded,
    loading,
    error,
    hasItems,
    load,
    ensureLoaded,
    refresh,
    remove,
    reset,
  }
})
