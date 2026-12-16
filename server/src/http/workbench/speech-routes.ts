import type { PostgresAuthorizationService } from '../../modules/authorization/postgres-authorization-service.ts'
import { SPEECH_SAMPLE_RATE } from '../../modules/speech/speech-session-manager.ts'
import { envelope, requireRequestIdentity, sessionAuthorizationContext, type Router } from '../router.ts'

type WorkbenchAccess = Pick<PostgresAuthorizationService, 'authorizeWorkbench'>

export interface SpeechConfigSource {
  /** 开关开启且 Key 能读出。 */
  available(): Promise<boolean>
  maxDurationSeconds(): number
}

/**
 * 员工端语音输入配置（语音输入方案 3.1）：只返回是否可用、单次最长时长与采样率，
 * 不返回服务商、地址、模型或 Key。员工端据此决定是否显示语音入口。
 */
export function registerSpeechRoutes(
  router: Router,
  speech: SpeechConfigSource,
  authorization?: WorkbenchAccess,
  adapter: 'postgres' | 'prototype-memory' = 'postgres',
) {
  router.get('/api/workbench/v1/speech/config', async (_request, context) => {
    const identity = requireRequestIdentity(context, 'workbench')
    await authorization?.authorizeWorkbench({ userId: identity.userId, ...sessionAuthorizationContext(identity) })
    return envelope('workbench', {
      enabled: await speech.available(),
      maxDurationSeconds: speech.maxDurationSeconds(),
      sampleRate: SPEECH_SAMPLE_RATE,
    }, adapter)
  })
}
