import { randomUUID } from 'node:crypto'

import type { DatabaseClient } from '../../infrastructure/postgres/database.ts'
import { RequestError } from '../../domain/request-errors.ts'

const tenantId = 'tenant-dsh-work'

export interface SpeechTranscriptionLimiterOptions {
  perUserPerMinute?: number
  perIpPerMinute?: number
  perUserDailySeconds?: number
}

const rateLimited = (message: string) => new RequestError(429, 'speech_rate_limited', message)

/**
 * 语音转写限流（功能规则第 2.5 节）：每用户 6 次/分钟、每 IP 30 次/分钟、每用户 24 小时 30 分钟；
 * 单用户在途槽位 1 个。音频秒数未知时按 60 秒保守计量，防止无限占用。
 */
export class SpeechTranscriptionLimiter {
  private readonly database: DatabaseClient
  private readonly perUserPerMinute: number
  private readonly perIpPerMinute: number
  private readonly perUserDailySeconds: number

  constructor(database: DatabaseClient, options: SpeechTranscriptionLimiterOptions = {}) {
    this.database = database
    this.perUserPerMinute = options.perUserPerMinute ?? 6
    this.perIpPerMinute = options.perIpPerMinute ?? 30
    this.perUserDailySeconds = options.perUserDailySeconds ?? 1800
  }

  async acquire(input: { userId: string; ipKey: string; bytes: number }): Promise<string> {
    return this.database.begin(async transaction => {
      await transaction`select pg_advisory_xact_lock(hashtext(${`speech:${input.userId}`}))`
      const [userCount] = await transaction<{ count: number }[]>`
        select count(*)::int as count from speech_transcription_attempts
         where tenant_id = ${tenantId} and user_id = ${input.userId} and created_at > now() - interval '1 minute'
      `
      if ((userCount?.count ?? 0) >= this.perUserPerMinute) throw rateLimited('语音转写请求过于频繁，请稍后再试')
      const [ipCount] = await transaction<{ count: number }[]>`
        select count(*)::int as count from speech_transcription_attempts
         where tenant_id = ${tenantId} and ip_key = ${input.ipKey} and created_at > now() - interval '1 minute'
      `
      if ((ipCount?.count ?? 0) >= this.perIpPerMinute) throw rateLimited('当前网络语音转写请求过多，请稍后再试')
      const [seconds] = await transaction<{ total: number }[]>`
        select coalesce(sum(seconds), 0)::int as total from speech_transcription_attempts
         where tenant_id = ${tenantId} and user_id = ${input.userId} and created_at > now() - interval '24 hours'
      `
      if ((seconds?.total ?? 0) >= this.perUserDailySeconds) throw rateLimited('今日语音转写时长已用完，请明天再试')
      const id = `speech-attempt-${randomUUID()}`
      await transaction`
        insert into speech_transcription_attempts (id, tenant_id, user_id, ip_key, bytes, status)
        values (${id}, ${tenantId}, ${input.userId}, ${input.ipKey}, ${input.bytes}, 'pending')
      `
      const [slot] = await transaction<{ attemptId: string }[]>`
        insert into speech_transcription_slots (tenant_id, user_id, attempt_id, lease_expires_at)
        values (${tenantId}, ${input.userId}, ${id}, now() + interval '120 seconds')
        on conflict (tenant_id, user_id) do update
          set attempt_id = excluded.attempt_id, lease_expires_at = excluded.lease_expires_at, updated_at = now()
          where speech_transcription_slots.lease_expires_at < now()
        returning attempt_id as "attemptId"
      `
      if (!slot) throw rateLimited('已有语音转写正在进行，请稍后再试')
      return id
    })
  }

  async complete(input: { attemptId: string; userId: string; seconds?: number; errorCode?: string }): Promise<void> {
    await this.database.begin(async transaction => {
      await transaction`
        update speech_transcription_attempts
           set status = ${input.errorCode ? 'failed' : 'succeeded'}, seconds = ${input.seconds ?? 60}, error_code = ${input.errorCode ?? null}
         where tenant_id = ${tenantId} and id = ${input.attemptId}
      `
      await transaction`delete from speech_transcription_slots where tenant_id = ${tenantId} and user_id = ${input.userId}`
    })
  }

  /** 仅测试/恢复使用：清理过期槽位，避免进程退出后长期占用。 */
  async releaseExpired(): Promise<number> {
    const result = await this.database`
      delete from speech_transcription_slots where tenant_id = ${tenantId} and lease_expires_at < now()
    `
    return result.count
  }
}
