import { setTimeout as delay } from 'node:timers/promises'
import { WeKnoraUnavailableError } from './weknora-errors.ts'

/** Shared by initial search, optional fallback and metadata; never reset between requests. */
export interface RetrievalBudget { deadline: number; retried: boolean }
export interface RetrievalHealth {
  state: 'closed' | 'open' | 'half_open'
  consecutiveFailures: number
  nextProbeAt: string | null
  requests: number
  retries: number
  rejected: number
  startedAt: string
}

/** Process-local protection for one saved connection revision. No content or credentials. */
export class KnowledgeRetrievalResilience {
  private failures = 0
  private openUntil = 0
  private probing = false
  private generation = 0
  private requests = 0
  private retries = 0
  private rejected = 0
  private readonly startedAt = new Date().toISOString()

  snapshot(): RetrievalHealth {
    return {
      state: this.probing ? 'half_open' : this.openUntil ? 'open' : 'closed',
      consecutiveFailures: this.failures,
      nextProbeAt: this.openUntil ? new Date(this.openUntil).toISOString() : null,
      requests: this.requests, retries: this.retries, rejected: this.rejected, startedAt: this.startedAt,
    }
  }

  async run<T>(budget: RetrievalBudget, signal: AbortSignal | undefined, operation: () => Promise<T>): Promise<T> {
    signal?.throwIfAborted()
    if (Date.now() >= budget.deadline) throw new WeKnoraUnavailableError('timeout', 'WeKnora 检索已超出本次时限')
    const halfOpen = this.openUntil > 0 && Date.now() >= this.openUntil && !this.probing
    if ((this.openUntil > Date.now()) || this.probing) {
      this.rejected++
      throw new WeKnoraUnavailableError('circuit_open', 'WeKnora 检索熔断中，请稍后重试')
    }
    if (halfOpen) this.probing = true
    const generation = this.generation
    try {
      let value: T
      try {
        this.requests++
        value = await operation()
      } catch (error) {
        signal?.throwIfAborted()
        if (!(error instanceof WeKnoraUnavailableError) || !error.retryable || budget.retried || halfOpen) throw error
        const waitMs = 250 + Math.floor(Math.random() * 251)
        if (budget.deadline - Date.now() <= waitMs) throw error
        budget.retried = true
        await delay(waitMs, undefined, { signal })
        signal?.throwIfAborted()
        if (Date.now() >= budget.deadline) throw new WeKnoraUnavailableError('timeout', 'WeKnora 检索已超出本次时限')
        // Another in-flight failure may have opened the circuit during backoff.
        if (this.generation !== generation) {
          this.rejected++
          throw new WeKnoraUnavailableError('circuit_open', 'WeKnora 检索熔断中，请稍后重试')
        }
        this.retries++
        this.requests++
        value = await operation()
      }
      if (generation === this.generation) {
        this.failures = 0
        this.openUntil = 0
      }
      return value
    } catch (error) {
      signal?.throwIfAborted()
      if (!signal?.aborted && error instanceof WeKnoraUnavailableError
        && ['network', 'server', 'timeout'].includes(error.reason) && generation === this.generation) {
        this.failures++
        if (halfOpen || this.failures >= 3) {
          this.openUntil = Date.now() + 30_000
          this.generation++
        }
      }
      throw error
    } finally {
      if (halfOpen) this.probing = false
    }
  }
}
