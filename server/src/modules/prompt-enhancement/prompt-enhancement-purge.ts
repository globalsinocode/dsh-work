import type { PromptEnhancementService } from './postgres-prompt-enhancement-service.ts'

/**
 * 提示词增强 7 天清理（功能规则第 2.5 节）：启动时执行一次，之后每 24 小时执行；
 * 互斥防重入，每批最多 5,000 行；失败只记录脱敏错误，等待下次重试。
 */
export class PromptEnhancementPurge {
  private readonly service: PromptEnhancementService
  private readonly intervalMs: number
  private running = false
  private timer: ReturnType<typeof setInterval> | undefined

  constructor(service: PromptEnhancementService, intervalMs = 24 * 60 * 60 * 1000) {
    this.service = service
    this.intervalMs = intervalMs
  }

  start(): void {
    if (this.timer) return
    void this.run()
    this.timer = setInterval(() => { void this.run() }, this.intervalMs)
    this.timer.unref?.()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
  }

  async run(): Promise<number> {
    if (this.running) return 0
    this.running = true
    try {
      return await this.service.purgeExpired()
    } catch (error) {
      console.warn('prompt enhancement purge failed', error instanceof Error ? error.message : 'unknown')
      return 0
    } finally {
      this.running = false
    }
  }
}
