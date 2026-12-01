import type { PromptEnhancementService } from './postgres-prompt-enhancement-service.ts'

/**
 * 提示词增强维护（功能规则第 2.5 节）：启动时执行一次，之后周期执行；
 * 每轮先收敛超时/崩溃在途记录并释放槽位，再清理 7 天前终态。互斥防重入；失败等待下轮。
 */
export class PromptEnhancementPurge {
  private readonly service: PromptEnhancementService
  private readonly intervalMs: number
  private readonly retentionIntervalMs: number
  private running = false
  private currentRun: Promise<number> | undefined
  private timer: ReturnType<typeof setInterval> | undefined
  private retentionTimer: ReturnType<typeof setInterval> | undefined

  constructor(service: PromptEnhancementService, intervalMs = 30_000, retentionIntervalMs = 24 * 60 * 60 * 1000) {
    this.service = service
    this.intervalMs = intervalMs
    this.retentionIntervalMs = retentionIntervalMs
  }

  start(): void {
    if (this.timer || this.retentionTimer) return
    void this.run()
    this.timer = setInterval(() => { void this.reconcile() }, this.intervalMs)
    this.retentionTimer = setInterval(() => { void this.purge() }, this.retentionIntervalMs)
    this.timer.unref?.()
    this.retentionTimer.unref?.()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    if (this.retentionTimer) clearInterval(this.retentionTimer)
    this.timer = undefined
    this.retentionTimer = undefined
  }

  async close(): Promise<void> {
    this.stop()
    await this.currentRun
  }

  async run(): Promise<number> {
    return this.exclusive(async () => {
      await this.service.reconcileActive()
      return this.service.purgeExpired()
    })
  }

  private async reconcile(): Promise<number> {
    return this.exclusive(async () => {
      const result = await this.service.reconcileActive()
      return result.queueTimedOut + result.attemptTimedOut + result.runTerminated
    })
  }

  private async purge(): Promise<number> {
    return this.exclusive(() => this.service.purgeExpired())
  }

  private async exclusive(work: () => Promise<number>): Promise<number> {
    if (this.running) return 0
    this.running = true
    const current = (async () => {
      try {
        return await work()
      } catch (error) {
        console.warn('prompt enhancement maintenance failed', error instanceof Error ? error.message : 'unknown')
        return 0
      } finally {
        this.running = false
      }
    })()
    this.currentRun = current
    try {
      return await current
    } finally {
      if (this.currentRun === current) this.currentRun = undefined
    }
  }
}
