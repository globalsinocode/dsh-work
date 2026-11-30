import type { DatabaseClient } from '../../infrastructure/postgres/database.ts'
import { dependencyUnavailable, invalidRequest } from '../../domain/request-errors.ts'
import { requireAdminModuleActor } from '../authorization/admin-actor.ts'
import type { PostgresEncryptedCredentialStore } from '../tool/postgres-encrypted-credential-store.ts'
import { OpenAiSpeechTranscription, speechTranscriptionEndpoint } from './openai-speech-transcription.ts'
import { MAX_SPEECH_AUDIO_BYTES } from './speech-transcription-port.ts'
import { validateSpeechAudio } from './speech-audio.ts'
import type { SpeechTranscriptionLimiter } from './speech-transcription-limiter.ts'

const tenantId = 'tenant-dsh-work'
export const speechCredentialRefId = 'credential-speech-asr-api-key'
export const maxSpeechAudioBytes = MAX_SPEECH_AUDIO_BYTES
export const maxSpeechSeconds = 60

export interface SpeechTranscriptionAdminView {
  configured: boolean
  displayName: string
  baseUrl: string | null
  model: string | null
  enabled: boolean
  credentialHint: string | null
  credentialReadable: boolean
  approvedHost: string | null
  dataRegion: string | null
  retentionPolicy: string | null
  trainingUse: string | null
  approvalRef: string | null
  lastCheckAt: string | null
  lastCheckOk: boolean | null
  lastCheckReason: string | null
}

interface SettingsRow {
  displayName: string
  baseUrl: string
  model: string
  credentialRefId: string | null
  credentialHint: string | null
  status: string
  approvedHost: string | null
  dataRegion: string | null
  retentionPolicy: string | null
  trainingUse: string | null
  approvalRef: string | null
  lastCheckAt: Date | null
  lastCheckOk: boolean | null
  lastCheckReason: string | null
}

/**
 * 语音转写配置与员工转写服务（功能规则第 2.5 节）。管理员保存后立即生效；
 * 未配置、停用或凭据不可读时员工端明确不可用，不降级到浏览器 Web Speech。
 */
export class PostgresSpeechTranscriptionSettings {
  private readonly database: DatabaseClient
  private readonly credentials: PostgresEncryptedCredentialStore | undefined
  private readonly limiter: SpeechTranscriptionLimiter | undefined

  constructor(database: DatabaseClient, credentials?: PostgresEncryptedCredentialStore, limiter?: SpeechTranscriptionLimiter) {
    this.database = database
    this.credentials = credentials
    this.limiter = limiter
  }

  async adminView(actorId: string): Promise<SpeechTranscriptionAdminView> {
    await requireAdminModuleActor(this.database, actorId, 'model', 'read')
    return this.view(await this.row())
  }

  async status(): Promise<{ enabled: boolean; maxSeconds: number; maxBytes: number; supportedFormats: string[] }> {
    const row = await this.row()
    const readable = row ? await this.readable(row) : false
    return {
      enabled: Boolean(row?.status === 'enabled' && readable),
      maxSeconds: maxSpeechSeconds,
      maxBytes: maxSpeechAudioBytes,
      supportedFormats: ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/mp4'],
    }
  }

  async save(actorId: string, input: {
    displayName?: string
    baseUrl: string
    model: string
    apiKey?: string
    enabled: boolean
    approvedHost?: string
    dataRegion?: string
    retentionPolicy?: string
    trainingUse?: string
    approvalRef?: string
  }): Promise<SpeechTranscriptionAdminView> {
    await requireAdminModuleActor(this.database, actorId, 'model', 'write')
    const baseUrl = input.baseUrl.trim().replace(/\/+$/, '')
    speechTranscriptionEndpoint(baseUrl)
    const model = input.model.trim()
    if (!model || model.length > 120) throw invalidRequest('请填写 ASR 模型名称（1～120 字）')
    if (input.displayName && input.displayName.trim().length > 60) throw invalidRequest('显示名称不能超过 60 个字')
    if (input.enabled) {
      const existing = await this.row()
      if (!input.apiKey && !existing?.credentialRefId) throw invalidRequest('启用语音转写前必须填写 API Key')
    }
    if (input.apiKey && !this.credentials) throw dependencyUnavailable('未配置凭据主密钥，不能保存 API Key')
    await this.database.begin(async transaction => {
      let credentialRefId = (await this.row())?.credentialRefId ?? null
      let hint: string | null = null
      if (input.apiKey) {
        await transaction`
          insert into credential_refs (id, tenant_id, backend, external_ref, status, updated_by)
          values (${speechCredentialRefId}, ${tenantId}, 'postgres-encrypted', ${speechCredentialRefId}, 'configured', ${actorId})
          on conflict (tenant_id, id) do nothing
        `
        const [secret] = await transaction<{ id: string }[]>`
          select credential_ref_id as id from credential_secrets where tenant_id = ${tenantId} and credential_ref_id = ${speechCredentialRefId}
        `
        if (secret) await this.credentials!.rotate(transaction, { tenantId, credentialRefId: speechCredentialRefId, bearerToken: input.apiKey, actorId })
        else await this.credentials!.create(transaction, { tenantId, credentialRefId: speechCredentialRefId, bearerToken: input.apiKey, actorId })
        credentialRefId = speechCredentialRefId
        hint = input.apiKey.length > 8 ? input.apiKey.slice(-4) : null
      }
      await transaction`
        insert into speech_transcription_settings (
          tenant_id, display_name, base_url, model, credential_ref_id, credential_hint, status,
          approved_host, data_region, retention_policy, training_use, approval_ref, updated_by, updated_at
        ) values (
          ${tenantId}, ${input.displayName?.trim() ?? ''}, ${baseUrl}, ${model}, ${credentialRefId}, ${hint}, ${input.enabled ? 'enabled' : 'disabled'},
          ${input.approvedHost?.trim() || new URL(baseUrl).hostname}, ${input.dataRegion?.trim() || null},
          ${input.retentionPolicy?.trim() || null}, ${input.trainingUse?.trim() || null}, ${input.approvalRef?.trim() || null}, ${actorId}, now()
        )
        on conflict (tenant_id) do update set
          display_name = excluded.display_name, base_url = excluded.base_url, model = excluded.model,
          credential_ref_id = coalesce(excluded.credential_ref_id, speech_transcription_settings.credential_ref_id),
          credential_hint = coalesce(excluded.credential_hint, speech_transcription_settings.credential_hint),
          status = excluded.status, approved_host = excluded.approved_host, data_region = excluded.data_region,
          retention_policy = excluded.retention_policy, training_use = excluded.training_use,
          approval_ref = excluded.approval_ref, updated_by = excluded.updated_by, updated_at = now()
      `
      if (hint !== null) await transaction`update credential_refs set last_verified_at = now(), updated_by = ${actorId}, updated_at = now() where tenant_id = ${tenantId} and id = ${credentialRefId}`
    })
    return this.view(await this.row())
  }

  async check(actorId: string): Promise<SpeechTranscriptionAdminView> {
    await requireAdminModuleActor(this.database, actorId, 'model', 'write')
    const row = await this.row()
    let ok = false
    let reason: string | null = null
    if (!row) reason = 'not_configured'
    else {
      try {
        const client = await this.client(row)
        ok = Boolean(client)
        if (!ok) reason = 'credential_unreadable'
      } catch {
        reason = 'credential_unreadable'
      }
    }
    await this.database`
      update speech_transcription_settings
         set last_check_at = now(), last_check_ok = ${ok}, last_check_reason = ${reason}, updated_at = now()
       where tenant_id = ${tenantId}
    `
    return this.view(await this.row())
  }

  /** 员工转写：只调用配置好的 OpenAI 兼容服务，不创建 Run/Attempt。 */
  async transcribe(input: { userId: string; ipKey: string; audio: Uint8Array; mimeType: string }): Promise<{ text: string }> {
    const row = await this.row()
    if (!row || row.status !== 'enabled') throw dependencyUnavailable('语音转写尚未配置或已停用')
    if (!(input.mimeType.startsWith('audio/'))) throw invalidRequest('只接受音频请求体')
    validateSpeechAudio(input.audio, input.mimeType)
    const client = await this.client(row)
    if (!client) throw dependencyUnavailable('语音转写凭据不可读，暂不可用')
    const attemptId = await this.limiter?.acquire({ userId: input.userId, ipKey: input.ipKey, bytes: input.audio.byteLength })
    try {
      const result = await client.transcribe(input)
      if (attemptId) await this.limiter?.complete({ attemptId, userId: input.userId })
      return result
    } catch (error) {
      if (attemptId) await this.limiter?.complete({ attemptId, userId: input.userId, errorCode: 'SPEECH_TRANSCRIPTION_FAILED' }).catch(() => undefined)
      throw error
    }
  }

  private async client(row: SettingsRow): Promise<OpenAiSpeechTranscription | null> {
    if (!row.credentialRefId || !this.credentials) return null
    const apiKey = await this.credentials.readBearerToken(tenantId, row.credentialRefId).catch(() => null)
    if (!apiKey) return null
    return new OpenAiSpeechTranscription({ baseUrl: row.baseUrl, apiKey, model: row.model })
  }

  private async readable(row: SettingsRow): Promise<boolean> {
    if (!row.credentialRefId || !this.credentials) return false
    return Boolean(await this.credentials.readBearerToken(tenantId, row.credentialRefId).catch(() => null))
  }

  private async row(): Promise<SettingsRow | undefined> {
    const [row] = await this.database<SettingsRow[]>`
      select display_name as "displayName", base_url as "baseUrl", model, credential_ref_id as "credentialRefId",
             credential_hint as "credentialHint",
             status, approved_host as "approvedHost", data_region as "dataRegion", retention_policy as "retentionPolicy",
             training_use as "trainingUse", approval_ref as "approvalRef", last_check_at as "lastCheckAt",
             last_check_ok as "lastCheckOk", last_check_reason as "lastCheckReason"
        from speech_transcription_settings where tenant_id = ${tenantId}
    `
    return row
  }

  private async view(row: SettingsRow | undefined): Promise<SpeechTranscriptionAdminView> {
    return {
      configured: Boolean(row?.baseUrl && row?.model),
      displayName: row?.displayName ?? '',
      baseUrl: row?.baseUrl ?? null,
      model: row?.model ?? null,
      enabled: row?.status === 'enabled',
      credentialHint: row?.credentialHint ?? null,
      credentialReadable: row ? await this.readable(row) : false,
      approvedHost: row?.approvedHost ?? null,
      dataRegion: row?.dataRegion ?? null,
      retentionPolicy: row?.retentionPolicy ?? null,
      trainingUse: row?.trainingUse ?? null,
      approvalRef: row?.approvalRef ?? null,
      lastCheckAt: row?.lastCheckAt?.toISOString() ?? null,
      lastCheckOk: row?.lastCheckOk ?? null,
      lastCheckReason: row?.lastCheckReason ?? null,
    }
  }
}
