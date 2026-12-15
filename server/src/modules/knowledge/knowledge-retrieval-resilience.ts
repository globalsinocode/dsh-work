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

  private readonly active = new WeakMap<RetrievalBudget, { generation: number; halfOpen: boolean }>()

  /** The success boundary includes both search and required document metadata. */
  async round<T>(budget: RetrievalBudget, signal: AbortSignal | undefined, operation: () => Promise<T>): Promise<T> {
    if (this.active.has(budget)) return operation()
    this.checkBudget(budget, signal)
    const halfOpen = this.openUntil > 0 && Date.now() >= this.openUntil && !this.probing
    if (this.openUntil > Date.now() || this.probing) throw this.rejectOpen()
    if (halfOpen) this.probing = true
    const generation = this.generation
    this.active.set(budget, { generation, halfOpen })
    try {
      const value = await operation()
      if (generation === this.generation) { this.failures = 0; this.openUntil = 0 }
      return value
    } catch (error) {
      signal?.throwIfAborted()
      if (error instanceof WeKnoraUnavailableError && ['network', 'server', 'timeout'].includes(error.reason)
        && generation === this.generation) {
        this.failures++
        if (halfOpen || this.failures >= 3) { this.openUntil = Date.now() + 30_000; this.generation++ }
      }
      throw error
    } finally {
      this.active.delete(budget)
      if (halfOpen) this.probing = false
    }
  }

  async run<T>(budget: RetrievalBudget, signal: AbortSignal | undefined, operation: () => Promise<T>): Promise<T> {
    return this.round(budget, signal, async () => {
      this.checkBudget(budget, signal)
      const ticket = this.active.get(budget)!
      if (ticket.generation !== this.generation) throw this.rejectOpen()
      try { this.requests++; return await operation() }
      catch (error) {
        signal?.throwIfAborted()
        if (!(error instanceof WeKnoraUnavailableError) || !error.retryable || budget.retried || ticket.halfOpen) throw error
        const waitMs = 250 + Math.floor(Math.random() * 251)
        if (budget.deadline - Date.now() <= waitMs) throw error
        budget.retried = true
        await delay(waitMs, undefined, { signal })
        this.checkBudget(budget, signal)
        if (ticket.generation !== this.generation) throw this.rejectOpen()
        this.retries++; this.requests++
        return operation()
      }
    })
  }

  private checkBudget(budget: RetrievalBudget, signal: AbortSignal | undefined) {
    signal?.throwIfAborted()
    if (Date.now() >= budget.deadline) throw new WeKnoraUnavailableError('timeout', 'WeKnora 检索已超出本次时限')
  }

  private rejectOpen() {
    this.rejected++
    return new WeKnoraUnavailableError('circuit_open', 'WeKnora 检索熔断中，请稍后重试')
  }
}
