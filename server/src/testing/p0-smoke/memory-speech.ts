import type { SpeechAdminSettings, SpeechAdminUpdate } from '../../modules/speech/speech-admin-service.ts'
import type { SpeechUsageSummary } from '../../modules/speech/postgres-speech-usage-store.ts'
import { DEFAULT_SPEECH_MODEL, DEFAULT_SPEECH_WS_URL, SPEECH_MODELS } from '../../modules/speech/speech-settings.ts'

/**
 * P0 冒烟的语音设置（测试专用，内存）：已保存 Key、开关开启，供管理端标签页与员工端能力接口联动。
 * 不做权限与地址校验（由 PostgreSQL 实现与其集成测试覆盖），也没有语音流：E2E 在浏览器里模拟 WebSocket。
 */
export class MemorySpeechSettings {
  private enabled = true
  private model = DEFAULT_SPEECH_MODEL
  private maxDurationSeconds = 60
  private revision = 1

  available() {
    return this.enabled
  }

  maxDuration() {
    return this.maxDurationSeconds
  }

  async overview(): Promise<SpeechAdminSettings> {
    return {
      enabled: this.enabled,
      provider: 'dashscope',
      model: this.model,
      models: [...SPEECH_MODELS],
      wsUrl: DEFAULT_SPEECH_WS_URL,
      credentialHint: 'sk-…1234',
      credentialSource: 'admin',
      available: this.enabled,
      maxDuration: { value: this.maxDurationSeconds, revision: this.revision, min: 10, max: 120 },
    }
  }

  async usage(): Promise<SpeechUsageSummary> {
    return { calls: 0, audioSeconds: 0, failures: 0, failureRate: 0 }
  }

  async update(_actor: string, input: SpeechAdminUpdate): Promise<SpeechAdminSettings> {
    if (input.enabled !== undefined) this.enabled = input.enabled
    if (input.model !== undefined) this.model = input.model
    if (input.maxDuration && typeof input.maxDuration.value === 'number') {
      this.maxDurationSeconds = input.maxDuration.value
      this.revision += 1
    }
    return this.overview()
  }
}
