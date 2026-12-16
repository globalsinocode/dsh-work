import { EventEmitter } from 'node:events'

/**
 * 进程内的团队空间活动唤醒信号（单进程部署）：会话创建/归档、消息写入、Run 状态更新、
 * 或空间授权修订号变更提交后按 workspaceId 发信号，正在等待的团队空间 SSE 连接立即读库，
 * 避免每 2 秒空轮询；漏掉的信号（外部写库等）由调用方的低频兜底轮询补上。
 */
const emitter = new EventEmitter()
emitter.setMaxListeners(0)

const globalListeners = new Set<(workspaceId: string) => void>()

export function notifyWorkspaceActivity(workspaceId: string | null | undefined): void {
  if (!workspaceId) return
  for (const listener of globalListeners) listener(workspaceId)
  emitter.emit(workspaceId)
}

/** 订阅任意空间的活动信号（用于清理共享活动快照缓存）。返回取消订阅函数。 */
export function onWorkspaceActivity(listener: (workspaceId: string) => void): () => void {
  globalListeners.add(listener)
  return () => {
    globalListeners.delete(listener)
  }
}

/**
 * 在读库之前挂上监听：读库与开始等待之间提交的活动变更也会被记住，下一次 `wait` 立即返回。
 * 返回值 `wait(timeoutMs)` 返回 true 表示被信号唤醒，false 表示兜底超时。
 */
export function armWorkspaceActivityWaiter(workspaceId: string, signal?: AbortSignal) {
  let signaled = false
  let wake: ((wokenBySignal: boolean) => void) | undefined
  const onEvent = () => {
    signaled = true
    wake?.(true)
  }
  emitter.on(workspaceId, onEvent)
  return {
    reset() { signaled = false },
    wait(timeoutMs: number): Promise<boolean> {
      return new Promise(resolve => {
        if (signaled) return resolve(true)
        if (signal?.aborted) return resolve(false)
        const done = (wokenBySignal: boolean) => {
          clearTimeout(timer)
          wake = undefined
          signal?.removeEventListener('abort', onAbort)
          resolve(wokenBySignal)
        }
        const onAbort = () => done(false)
        const timer = setTimeout(() => done(false), timeoutMs)
        wake = done
        signal?.addEventListener('abort', onAbort, { once: true })
      })
    },
    dispose() {
      emitter.off(workspaceId, onEvent)
      wake?.(false)
    },
  }
}

/** 测试用：当前等待中的监听数。 */
export function workspaceActivityWaiterCount(workspaceId: string): number {
  return emitter.listenerCount(workspaceId)
}
