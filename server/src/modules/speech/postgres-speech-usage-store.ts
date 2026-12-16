import { randomUUID } from 'node:crypto'

import { tenantId } from '../../domain/tenant.ts'
import type { DatabaseClient } from '../../infrastructure/postgres/database.ts'

export type SpeechSessionOutcome = 'completed' | 'canceled' | 'error'

export interface SpeechUsageSummary {
  calls: number
  audioSeconds: number
  failures: number
  /** 失败次数 / 调用次数，0～1；没有调用时为 0。取消不算失败。 */
  failureRate: number
}

/**
 * 语音用量（语音输入方案 4.3）：每次会话结束写一行，只有时长与结束原因，不存音频或识别文字。
 * 记录按平台配置 `speech_sessions.retention_days` 每天清理，汇总即保留期内的全部记录。
 */
export class PostgresSpeechUsageStore {
  private readonly database: DatabaseClient

  constructor(database: DatabaseClient) {
    this.database = database
  }

  async record(input: { userId: string; provider: string; model: string; audioSeconds: number; outcome: SpeechSessionOutcome }): Promise<void> {
    const seconds = Math.max(0, Math.round(input.audioSeconds * 10) / 10)
    await this.database`
      insert into speech_sessions (id, tenant_id, user_id, provider, model, audio_seconds, outcome)
      values (${`speech-${randomUUID()}`}, ${tenantId}, ${input.userId}, ${input.provider}, ${input.model}, ${seconds}, ${input.outcome})
    `
  }

  async summary(): Promise<SpeechUsageSummary> {
    const [row] = await this.database<{ calls: number; audioSeconds: string; failures: number }[]>`
      select count(*)::int as calls,
             coalesce(sum(audio_seconds), 0)::text as "audioSeconds",
             count(*) filter (where outcome = 'error')::int as failures
        from speech_sessions where tenant_id = ${tenantId}
    `
    const calls = row?.calls ?? 0
    const failures = row?.failures ?? 0
    return { calls, audioSeconds: Number(row?.audioSeconds ?? 0), failures, failureRate: calls ? failures / calls : 0 }
  }
}
