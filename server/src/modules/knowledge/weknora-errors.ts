/** not_configured：连接已停用、未配置或 API Key 读不出（功能规则第 11 节），不是 WeKnora 自身故障。 */
export type WeKnoraFailureReason = 'timeout' | 'network' | 'auth' | 'rate_limited' | 'server' | 'protocol' | 'not_configured' | 'circuit_open'

export class WeKnoraUnavailableError extends Error {
  readonly reason: WeKnoraFailureReason
  readonly rerankOutcome: string | null
  readonly retryable: boolean

  constructor(reason: WeKnoraFailureReason, message: string, rerankOutcome: string | null = null, retryable = false) {
    super(message)
    this.name = 'WeKnoraUnavailableError'
    this.reason = reason
    this.rerankOutcome = rerankOutcome
    this.retryable = retryable
  }
}

/** Request-level rejections (400/404/409) that are not an outage. */
export class WeKnoraRequestError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.name = 'WeKnoraRequestError'
    this.status = status
  }
}

