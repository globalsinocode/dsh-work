import { randomUUID } from 'node:crypto'

import type { DatabaseClient } from '../../infrastructure/postgres/database.ts'
import { RequestError } from '../../domain/request-errors.ts'

const tenantId = 'tenant-dsh-work'

export interface SpeechTranscriptionLimiterOptions {
  perUserPerMinute?: number
  perIpPerMinute?: number
  perUserDailySeconds?: number
  attemptRetentionDays?: number
  cleanupBatchSize?: number
  leaseSeconds?: number
  maxUploadSeconds?: number
}

const rateLimited = (message: string) => new RequestError(429, 'speech_rate_limited', message)

/**
 * 语音转写限流（功能规则第 2.5 节）：每用户 6 次/分钟、每 IP 30 次/分钟、每用户 24 小时 30 分钟；
 * 单用户在途槽位 1 个。读取请求体前登记尝试，解析出真实时长后再原子预留 24 小时额度。
 */
export class SpeechTranscriptionLimiter {
  private readonly database: DatabaseClient
  private readonly perUserPerMinute: number
  private readonly perIpPerMinute: number
  private readonly perUserDailySeconds: number
  private readonly attemptRetentionDays: number
  private readonly cleanupBatchSize: number
  private readonly leaseSeconds: number
  private readonly maxUploadSeconds: number

  constructor(database: DatabaseClient, options: SpeechTranscriptionLimiterOptions = {}) {
    this.database = database
    this.perUserPerMinute = options.perUserPerMinute ?? 6
    this.perIpPerMinute = options.perIpPerMinute ?? 30
    this.perUserDailySeconds = options.perUserDailySeconds ?? 1800
    this.attemptRetentionDays = options.attemptRetentionDays ?? 2
    this.cleanupBatchSize = options.cleanupBatchSize ?? 5000
    this.leaseSeconds = options.leaseSeconds ?? 30
    this.maxUploadSeconds = options.maxUploadSeconds ?? 120
  }

  async acquire(input: { userId: string; ipKey: string; bytes?: number }): Promise<string> {
    const result = await this.database.begin(async transaction => {
      const lockKeys = [`speech-ip:${input.ipKey}`, `speech-user:${input.userId}`].sort()
      for (const key of lockKeys) await transaction`select pg_advisory_xact_lock(hashtext(${key}))`
      const id = `speech-attempt-${randomUUID()}`
      await transaction`
        insert into speech_transcription_attempts (id, tenant_id, user_id, ip_key, bytes, status)
        values (${id}, ${tenantId}, ${input.userId}, ${input.ipKey}, ${input.bytes ?? 0}, 'pending')
      `
      const fail = async (errorCode: string, message: string) => {
        await transaction`
          update speech_transcription_attempts set status = 'failed', seconds = 0, error_code = ${errorCode}
           where tenant_id = ${tenantId} and id = ${id}
        `
        return { id, message, accepted: false as const }
      }
      const [userCount] = await transaction<{ count: number }[]>`
        select count(*)::int as count from speech_transcription_attempts
         where tenant_id = ${tenantId} and user_id = ${input.userId} and created_at > now() - interval '1 minute'
      `
      if ((userCount?.count ?? 0) > this.perUserPerMinute) {
        return fail('SPEECH_USER_RATE_LIMITED', '语音转写请求过于频繁，请稍后再试')
      }
      const [ipCount] = await transaction<{ count: number }[]>`
        select count(*)::int as count from speech_transcription_attempts
         where tenant_id = ${tenantId} and ip_key = ${input.ipKey} and created_at > now() - interval '1 minute'
      `
      if ((ipCount?.count ?? 0) > this.perIpPerMinute) {
        return fail('SPEECH_IP_RATE_LIMITED', '当前网络语音转写请求过多，请稍后再试')
      }
      const [seconds] = await transaction<{ total: number }[]>`
        select coalesce(sum(seconds), 0)::int as total from speech_transcription_attempts
         where tenant_id = ${tenantId} and user_id = ${input.userId} and created_at > now() - interval '24 hours'
      `
      if ((seconds?.total ?? 0) >= this.perUserDailySeconds) {
        return fail('SPEECH_DAILY_LIMIT_EXCEEDED', '今日语音转写时长已用完，请明天再试')
      }
      const [slot] = await transaction<{ attemptId: string }[]>`
        insert into speech_transcription_slots (tenant_id, user_id, attempt_id, lease_expires_at)
        values (${tenantId}, ${input.userId}, ${id}, now() + make_interval(secs => ${this.leaseSeconds}))
        on conflict (tenant_id, user_id) do update
          set attempt_id = excluded.attempt_id, lease_expires_at = excluded.lease_expires_at, updated_at = now()
          where speech_transcription_slots.lease_expires_at < now()
        returning attempt_id as "attemptId"
      `
      if (!slot) return fail('SPEECH_SLOT_CONFLICT', '已有语音转写正在进行，请稍后再试')
      return { id, accepted: true as const }
    })
    if (!result.accepted) throw rateLimited(result.message)
    return result.id
  }

  async renew(input: { attemptId: string; userId: string }): Promise<void> {
    const [renewed] = await this.database<{ attemptId: string }[]>`
      update speech_transcription_slots s
         set lease_expires_at = least(
               now() + make_interval(secs => ${this.leaseSeconds}),
               a.created_at + make_interval(secs => ${this.maxUploadSeconds})
             ),
             updated_at = now()
        from speech_transcription_attempts a
       where s.tenant_id = ${tenantId} and s.user_id = ${input.userId} and s.attempt_id = ${input.attemptId}
         and s.lease_expires_at >= now()
         and a.tenant_id = s.tenant_id and a.id = s.attempt_id and a.status = 'pending'
         and a.created_at + make_interval(secs => ${this.maxUploadSeconds}) > now()
      returning s.attempt_id as "attemptId"
    `
    if (!renewed) {
      await this.complete({ ...input, errorCode: 'SPEECH_UPLOAD_TIMEOUT' })
      throw new RequestError(409, 'speech_attempt_expired', '语音上传超时或尝试已失效，请重试')
    }
  }

  async reserve(input: { attemptId: string; userId: string; seconds: number; bytes: number }): Promise<void> {
    const reserved = await this.database.begin(async transaction => {
      await transaction`select pg_advisory_xact_lock(hashtext(${`speech-user:${input.userId}`}))`
      const [active] = await transaction<{ attemptId: string }[]>`
        select s.attempt_id as "attemptId" from speech_transcription_slots s
        join speech_transcription_attempts a on a.tenant_id = s.tenant_id and a.id = s.attempt_id
       where s.tenant_id = ${tenantId} and s.user_id = ${input.userId} and s.attempt_id = ${input.attemptId}
         and s.lease_expires_at >= now() and a.status = 'pending'
       for update of s, a
      `
      if (!active) throw new RequestError(409, 'speech_attempt_expired', '语音转写尝试不再活动或已失效，请重试')
      const [usage] = await transaction<{ total: number }[]>`
        select coalesce(sum(seconds), 0)::int as total from speech_transcription_attempts
         where tenant_id = ${tenantId} and user_id = ${input.userId}
           and id <> ${input.attemptId} and created_at > now() - interval '24 hours'
      `
      if ((usage?.total ?? 0) + input.seconds > this.perUserDailySeconds) {
        await transaction`
          update speech_transcription_attempts
             set status = 'failed', seconds = 0, bytes = ${input.bytes}, error_code = 'SPEECH_DAILY_LIMIT_EXCEEDED'
           where tenant_id = ${tenantId} and id = ${input.attemptId} and status = 'pending'
        `
        await transaction`
          delete from speech_transcription_slots
           where tenant_id = ${tenantId} and user_id = ${input.userId} and attempt_id = ${input.attemptId}
        `
        return false
      }
      await transaction`
        update speech_transcription_attempts set seconds = ${input.seconds}, bytes = ${input.bytes}
         where tenant_id = ${tenantId} and id = ${input.attemptId} and user_id = ${input.userId} and status = 'pending'
      `
      return true
    })
    if (!reserved) throw rateLimited('今日语音转写时长已用完，请明天再试')
  }

  async complete(input: { attemptId: string; userId: string; seconds?: number; bytes?: number; errorCode?: string }): Promise<void> {
    await this.database.begin(async transaction => {
      await transaction`
        update speech_transcription_attempts
           set status = ${input.errorCode ? 'failed' : 'succeeded'}, seconds = coalesce(${input.seconds ?? null}, seconds, 0),
               bytes = coalesce(${input.bytes ?? null}, bytes), error_code = ${input.errorCode ?? null}
         where tenant_id = ${tenantId} and id = ${input.attemptId} and status = 'pending'
      `
      await transaction`
        delete from speech_transcription_slots
         where tenant_id = ${tenantId} and user_id = ${input.userId} and attempt_id = ${input.attemptId}
      `
    })
  }

  /** 启动及每日周期维护：先清理过期槽，再批量删除 48 小时前尝试（24 小时计量窗口外再保留 24 小时）。 */
  async purgeExpired(): Promise<{ attempts: number; slots: number }> {
    return this.database.begin(async transaction => {
      const slots = await transaction`
        delete from speech_transcription_slots where tenant_id = ${tenantId} and lease_expires_at < now()
      `
      const attempts = await transaction`
        delete from speech_transcription_attempts
         where (tenant_id, id) in (
           select tenant_id, id from speech_transcription_attempts
            where tenant_id = ${tenantId}
              and created_at < now() - make_interval(days => ${this.attemptRetentionDays})
            order by created_at
            limit ${this.cleanupBatchSize}
         )
      `
      return { attempts: attempts.count, slots: slots.count }
    })
  }

  async releaseExpired(): Promise<number> {
    return (await this.purgeExpired()).slots
  }
}
