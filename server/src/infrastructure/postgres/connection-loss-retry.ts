import { setTimeout as sleep } from 'node:timers/promises'

/**
 * 连接中断，或数据库正在重启、暂时连不上。连接池已由本进程关闭（CONNECTION_ENDED、
 * CONNECTION_DESTROYED）不算：再试也不会成功。
 */
const connectionLossCodes = new Set([
  'CONNECTION_CLOSED', 'CONNECT_TIMEOUT', 'ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'ETIMEDOUT',
  '57P01', '57P02', '57P03',
])

export function isConnectionLoss(error: unknown): boolean {
  const code = (error as { code?: unknown } | null | undefined)?.code
  // 08P01 是协议错误，重试也不会成功。
  return typeof code === 'string' && (connectionLossCodes.has(code) || (code.startsWith('08') && code !== '08P01'))
}

/**
 * 数据库断线时重做一段写入，直到成功或停机。没有次数上限：放弃等于丢掉这次状态变化，而数据库恢复前
 * 也没有别处可写。`work` 会整段重做，必须可重复执行；断线以外的错误原样抛出。
 */
export class ConnectionLossRetry {
  private readonly stopping = new AbortController()
  private unavailable: unknown

  async run<T>(label: string, work: () => Promise<T>): Promise<T> {
    for (let delayMs = 100; ; delayMs = Math.min(delayMs * 2, 5_000)) {
      // 停机时数据库已经连不上：其余写入不再逐条等连接超时。
      if (this.unavailable) throw this.unavailable
      try {
        return await work()
      } catch (error) {
        if (!isConnectionLoss(error)) throw error
        if (delayMs === 100) console.warn(`${label}：数据库连接中断，恢复后重试`, (error as { code: string }).code)
        await sleep(delayMs, undefined, { signal: this.stopping.signal }).catch(() => undefined)
        if (!this.stopping.signal.aborted) continue
        this.unavailable = error
        throw error
      }
    }
  }

  /** 停机：不再重试，正在等待的立即放弃；没写完的状态由下次启动时的恢复收敛。 */
  stop(): void {
    this.stopping.abort()
  }
}
