import { EventEmitter } from 'node:events'

/**
 * 进程内的 Run 事件唤醒信号（单进程部署）：事件落库提交后按 runId 发信号，正在等待的
 * SSE 连接立即读库。信号只负责唤醒，事件仍从 run_events 读取，所以 Last-Event-ID 续传、
 * 迟到事件过滤与逐批授权复核都不变；漏掉的信号（例如别的写入路径或另一个进程）由调用方
 * 的低频兜底轮询补上。
 */
const emitter = new EventEmitter()
// 每个打开的运行流挂一个监听；数量随在线流增长，不设上限告警。
emitter.setMaxListeners(0)

export function notifyRunEvent(runId: string): void {
  emitter.emit(runId)
}

/**
 * 在读库之前挂上监听：读库与开始等待之间落库的事件也会被记住，下一次 `wait` 立即返回，
 * 不必干等兜底轮询。每轮读库前调用 `reset()`；流结束时 `dispose()` 摘除监听。
 */
export function armRunEventWaiter(runId: string, signal?: AbortSignal) {
  let signaled = false
  let wake: (() => void) | undefined
  const onEvent = () => {
    signaled = true
    wake?.()
  }
  emitter.on(runId, onEvent)
  return {
    reset() { signaled = false },
    wait(timeoutMs: number): Promise<void> {
      return new Promise(resolve => {
        if (signaled || signal?.aborted) return resolve()
        const done = () => {
          clearTimeout(timer)
          wake = undefined
          signal?.removeEventListener('abort', done)
          resolve()
        }
        const timer = setTimeout(done, timeoutMs)
        wake = done
        signal?.addEventListener('abort', done, { once: true })
      })
    },
    dispose() {
      emitter.off(runId, onEvent)
      wake?.()
    },
  }
}

/** 测试用：当前等待中的监听数。 */
export function runEventWaiterCount(runId: string): number {
  return emitter.listenerCount(runId)
}
