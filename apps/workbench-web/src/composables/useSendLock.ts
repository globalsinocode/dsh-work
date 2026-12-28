import { defineStore } from 'pinia'
import { computed, reactive } from 'vue'

const useSendLockStore = defineStore('workbench-send-lock', () => ({ active: reactive(new Set<string>()) }))

/**
 * 发送防重：附件上传与解析期间（可能数十秒）同一对话只提交一次。
 * 状态按对话保存在 store：切换对话会重建组件，回到仍在发送的对话时依旧禁用发送，也不影响其他对话。
 */
export function useSendLock(target: () => string) {
  const { active } = useSendLockStore()
  const sending = computed(() => active.has(target()))

  async function sendOnce(send: () => Promise<unknown>) {
    const key = target()
    if (active.has(key)) return
    active.add(key)
    try {
      await send()
    } finally {
      active.delete(key)
    }
  }

  return { sending, sendOnce }
}
