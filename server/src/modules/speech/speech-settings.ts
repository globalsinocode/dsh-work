import { invalidRequest } from '../../domain/request-errors.ts'
import { tenantId } from '../../domain/tenant.ts'
import type { DatabaseClient } from '../../infrastructure/postgres/database.ts'
import type { PostgresEncryptedCredentialStore } from '../tool/postgres-encrypted-credential-store.ts'

/** 一期只接阿里云百炼实时语音识别（语音输入方案 4.2）；服务商与模型在应用层按固定列表校验。 */
export const SPEECH_PROVIDERS = ['dashscope'] as const
export type SpeechProvider = typeof SPEECH_PROVIDERS[number]
export const SPEECH_MODELS = ['paraformer-realtime-v2', 'fun-asr-realtime'] as const
export const DEFAULT_SPEECH_MODEL = 'paraformer-realtime-v2'
export const DEFAULT_SPEECH_WS_URL = 'wss://dashscope.aliyuncs.com/api-ws/v1/inference'
/** 百炼实时语音识别的 WebSocket 路径；对话接口的 `/compatible-mode/v1` 等路径连上去是 404。 */
export const SPEECH_WS_PATH = '/api-ws/v1/inference'
export const speechCredentialRefId = 'credential-speech-api-key'

/** 部署配置（DSH_WORK_SPEECH_*）提供的初始连接；管理员在管理端保存 API Key 后不再使用其中的 Key。 */
export interface SpeechBootstrap {
  apiKey: string
  model?: string
  wsUrl?: string
}

export interface SpeechSettingsRow {
  enabled: boolean
  provider: SpeechProvider
  model: string
  wsUrl: string
  credentialRef: string | null
  credentialHint: string | null
  updatedBy: string
  updatedAt: Date
}

/** 上游可用时的完整连接；只在服务端内使用，API Key 不出进程。 */
export interface SpeechUpstream {
  provider: SpeechProvider
  model: string
  wsUrl: string
  apiKey: string
}

/**
 * 语音识别连接（语音输入方案 4.2，PR 1）：管理端保存的开关、模型、上游地址与加密 API Key 是唯一来源，
 * 语音会话每次建连前读取，保存后立即生效。开关关闭、未配置 Key 或 Key 读不出时语音不可用，员工端隐藏入口。
 */
export class PostgresSpeechSettings {
  private readonly database: DatabaseClient
  private readonly credentials: PostgresEncryptedCredentialStore | undefined
  /** 校验通过的部署配置；任何一项不合法时整组不用，部署配置的 Key 不会发往任何地址。 */
  private readonly bootstrap: Required<SpeechBootstrap> | undefined

  constructor(database: DatabaseClient, options: { credentials?: PostgresEncryptedCredentialStore; bootstrap?: SpeechBootstrap } = {}) {
    this.database = database
    this.credentials = options.credentials
    this.bootstrap = options.bootstrap ? validBootstrap(options.bootstrap) : undefined
  }

  /** 部署配置提供了可用的 Key（且通过校验）。 */
  hasDeploymentKey(): boolean {
    return Boolean(this.bootstrap)
  }

  /**
   * 启动时按部署配置写入：还没有设置时新建（总开关默认开启，模型取部署配置）。Key 仍来自部署配置（管理员没有保存过 Key）时，
   * 地址始终跟随部署配置，保证部署配置的 Key 只发往部署配置的地址；开关与模型以管理端为准。管理员保存过 Key 后部署配置不再覆盖。
   */
  async ensureBootstrap(): Promise<void> {
    if (!this.bootstrap) return
    const { wsUrl, model, apiKey } = this.bootstrap
    await this.database`
      insert into speech_settings (tenant_id, model, ws_url, credential_hint, updated_by)
      values (${tenantId}, ${model}, ${wsUrl}, ${credentialHint(apiKey)}, 'deployment-config')
      on conflict (tenant_id) do update
         set ws_url = excluded.ws_url, credential_hint = excluded.credential_hint, updated_at = now()
       where speech_settings.credential_ref_id is null
         and (speech_settings.ws_url is distinct from excluded.ws_url
              or speech_settings.credential_hint is distinct from excluded.credential_hint)
    `
  }

  async row(): Promise<SpeechSettingsRow | undefined> {
    const [row] = await this.database<SpeechSettingsRow[]>`
      select enabled, provider, model, ws_url as "wsUrl", credential_ref_id as "credentialRef",
             credential_hint as "credentialHint", updated_by as "updatedBy", updated_at as "updatedAt"
        from speech_settings where tenant_id = ${tenantId}
    `
    return row
  }

  /** 可用的上游连接；开关关闭、未配置或 Key 读不出时为 null（员工端据此隐藏语音入口）。 */
  async upstream(): Promise<SpeechUpstream | null> {
    const row = await this.row()
    if (!row || !row.enabled || !validStoredWsUrl(row.wsUrl)) return null
    const apiKey = await this.apiKey(row)
    if (!apiKey) return null
    return { provider: row.provider, model: row.model, wsUrl: row.wsUrl, apiKey }
  }

  /** 员工端此刻能否使用：开关开启、已保存的地址仍通过校验且 Key 能读出。 */
  async available(row: SpeechSettingsRow | undefined): Promise<boolean> {
    return Boolean(row?.enabled) && validStoredWsUrl(row!.wsUrl) && await this.credentialReadable(row!)
  }

  /** 已配置的 Key 能否读出（不返回 Key 本身）。 */
  async credentialReadable(row: SpeechSettingsRow): Promise<boolean> {
    return Boolean(await this.apiKey(row))
  }

  private async apiKey(row: SpeechSettingsRow): Promise<string | undefined> {
    if (!row.credentialRef) return this.bootstrap?.apiKey
    if (!this.credentials) return undefined
    try {
      return await this.credentials.readBearerToken(tenantId, row.credentialRef)
    } catch {
      // 凭据缺失或无法解密时按未配置处理，员工端隐藏入口，不把错误细节带到语音链路。
      console.warn('Speech API Key cannot be read from the credential store')
      return undefined
    }
  }
}

/** 校验收紧前保存的地址（如对话接口路径）不再可用：员工端隐藏入口，管理员改正后恢复。 */
function validStoredWsUrl(value: string) {
  try {
    return normalizeSpeechWsUrl(value) === value
  } catch {
    return false
  }
}

function validBootstrap(input: SpeechBootstrap): Required<SpeechBootstrap> | undefined {
  try {
    const apiKey = normalizeSpeechApiKey(input.apiKey)
    if (!apiKey) return undefined
    return {
      apiKey,
      wsUrl: normalizeSpeechWsUrl(input.wsUrl ?? DEFAULT_SPEECH_WS_URL),
      model: normalizeSpeechModel(input.model ?? DEFAULT_SPEECH_MODEL),
    }
  } catch (error) {
    console.warn(`DSH_WORK_SPEECH_* is invalid and ignored; speech input stays unavailable until fixed or a key is saved in the admin console: ${(error as Error).message}`)
    return undefined
  }
}

/**
 * 上游地址（语音输入方案 2.3 第 4 条）：服务端会带着已保存的 API Key 连接这个地址，所以只接受 `wss://`，
 * 主机必须为 `dashscope.aliyuncs.com` 或 `*.aliyuncs.com`，且不能带账号、查询参数或锚点。
 */
export function normalizeSpeechWsUrl(value: string): string {
  let url: URL
  try {
    url = new URL(value.trim())
  } catch {
    throw invalidRequest('上游地址无效')
  }
  if (url.protocol !== 'wss:') throw invalidRequest('上游地址必须以 wss:// 开头')
  if (url.username || url.password) throw invalidRequest('上游地址不能包含账号或密码')
  if (url.search || url.hash) throw invalidRequest('上游地址不能包含查询参数或锚点')
  const host = url.hostname.toLowerCase()
  if (host !== 'dashscope.aliyuncs.com' && !(host.endsWith('.aliyuncs.com') && host.length > '.aliyuncs.com'.length)) {
    throw invalidRequest('上游地址的主机必须为 dashscope.aliyuncs.com 或 *.aliyuncs.com')
  }
  if (url.port) throw invalidRequest('上游地址不能指定端口')
  if (url.pathname !== SPEECH_WS_PATH) throw invalidRequest(`上游地址的路径必须为 ${SPEECH_WS_PATH}`)
  return url.toString()
}

export function normalizeSpeechModel(value: string): string {
  const model = value.trim()
  if (!(SPEECH_MODELS as readonly string[]).includes(model)) throw invalidRequest(`识别模型只能是 ${SPEECH_MODELS.join('、')}`)
  return model
}

export function normalizeSpeechProvider(value: string): SpeechProvider {
  const provider = value.trim()
  if (!(SPEECH_PROVIDERS as readonly string[]).includes(provider)) throw invalidRequest('服务商只能是阿里云百炼（dashscope）')
  return provider as SpeechProvider
}

/** API Key 去掉首尾空白；中间含空白或超长时视为填写错误（HTTP 头不能携带），返回 400。 */
export function normalizeSpeechApiKey(value: string | undefined): string | undefined {
  const apiKey = value?.trim() || undefined
  if (apiKey && /\s/.test(apiKey)) throw invalidRequest('API Key 不能包含空格或换行')
  if (apiKey && apiKey.length > 512) throw invalidRequest('API Key 不能超过 512 个字符')
  return apiKey
}

/** 只展示末四位；太短的 Key 不展示任何字符。 */
export function credentialHint(apiKey: string): string | null {
  return apiKey.length > 8 ? apiKey.slice(-4) : null
}
