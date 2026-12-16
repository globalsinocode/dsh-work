import { onBeforeUnmount, ref } from 'vue'

export const POLL_INTERVAL_MS = 2000
export const MAX_POLL_FAILURES = 3

/**
 * 验证案例在后台并行运行，运行中时定时读取进度：
 * - `shouldPoll()` 为 false（验证已结束）时停止，并调用 `onFinished` 刷新概览；
 * - 页面不可见（切到其他标签页）时暂停，回到页面后立即读取一次再继续；
 * - 连续失败到上限后暂停自动刷新，由页面提供重试。
 */
export function useValidationPolling(options: {
  refresh: () => Promise<void>
  shouldPoll: () => boolean
  onFinished: () => Promise<void> | void
  intervalMs?: number
}) {
  const error = ref('')
  const interval = options.intervalMs ?? POLL_INTERVAL_MS
  let failures = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let epoch = 0
  let enabled = true

  function hidden() {
    return typeof document !== 'undefined' && document.visibilityState === 'hidden'
  }

  function stop() {
    epoch += 1
    if (timer) clearTimeout(timer)
    timer = undefined
  }

  /** 读取一次进度；返回是否成功。失败累计到上限后暂停自动刷新。 */
  async function poll(): Promise<boolean> {
    try {
      await options.refresh()
      error.value = ''
      failures = 0
      return true
    } catch (cause) {
      // 轮询失败不连续弹全局错误；累计到上限后暂停自动刷新，页面内提供重试。
      failures += 1
      error.value = cause instanceof Error ? cause.message : '验证进度读取失败'
      if (failures >= MAX_POLL_FAILURES) {
        stop()
        error.value = `${error.value}（已暂停自动刷新）`
      }
      return false
    }
  }

  function schedule() {
    stop()
    if (!enabled || !options.shouldPoll() || hidden()) return
    const current = epoch
    timer = setTimeout(async () => {
      timer = undefined
      if (current !== epoch) return
      const ok = await poll()
      if (current !== epoch) return
      if (!ok && failures >= MAX_POLL_FAILURES) return
      if (options.shouldPoll()) schedule()
      else await options.onFinished()
    }, interval)
  }

  /** 手动重试读取验证进度；成功后恢复轮询。 */
  async function retry() {
    failures = 0
    error.value = ''
    if (await poll()) {
      if (options.shouldPoll()) schedule()
      else await options.onFinished()
    } else if (failures < MAX_POLL_FAILURES) {
      // 单次失败按正常间隔继续，连续失败到上限后才暂停。
      schedule()
    }
  }

  /** 面板隐藏时暂停（不再自动恢复），重新显示时恢复。 */
  function setEnabled(value: boolean) {
    enabled = value
    if (value) schedule()
    else stop()
  }

  function onVisibilityChange() {
    if (hidden()) { stop(); return }
    // 回到页面：先读一次最新进度，再按状态继续或结束。
    if (enabled && options.shouldPoll() && !timer) void retry()
  }

  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibilityChange)
  onBeforeUnmount(() => {
    stop()
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibilityChange)
  })

  return { error, schedule, stop, retry, setEnabled, isScheduled: () => Boolean(timer) }
}
