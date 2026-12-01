import type { PostgresSpeechTranscriptionSettings } from '../../modules/speech/postgres-speech-transcription-settings.ts'
import { envelope, readJsonBody, requireRequestIdentity, routeValidationFailed, type Router } from '../router.ts'

const basePath = '/api/admin/v1'

/** 管理端语音转写配置（功能规则第 2.5 节，admin:model read/write）。 */
export function registerSpeechAdminRoutes(router: Router, speech: PostgresSpeechTranscriptionSettings) {
  const actor = (context: Parameters<Parameters<Router['get']>[1]>[1]) => requireRequestIdentity(context, 'admin').userId

  router.get(`${basePath}/speech-transcription`, async (_request, context) => envelope('admin', await speech.adminView(actor(context))))

  router.put(`${basePath}/speech-transcription`, async (request, context) => {
    const body = await readJsonBody<Record<string, unknown>>(request)
    if (typeof body.baseUrl !== 'string' || typeof body.model !== 'string' || typeof body.enabled !== 'boolean') {
      throw routeValidationFailed('baseUrl、model 与 enabled 必须填写')
    }
    for (const key of ['displayName', 'apiKey', 'approvedHost', 'dataRegion', 'retentionPolicy', 'trainingUse', 'subprocessors', 'approvalRef']) {
      if (body[key] !== undefined && typeof body[key] !== 'string') throw routeValidationFailed(`${key} 必须为字符串`)
    }
    if (body.zeroRetentionVerified !== undefined && typeof body.zeroRetentionVerified !== 'boolean') {
      throw routeValidationFailed('zeroRetentionVerified 必须为布尔值')
    }
    return envelope('admin', await speech.save(actor(context), {
      baseUrl: body.baseUrl,
      model: body.model,
      enabled: body.enabled,
      ...(typeof body.displayName === 'string' ? { displayName: body.displayName } : {}),
      ...(typeof body.apiKey === 'string' ? { apiKey: body.apiKey } : {}),
      ...(typeof body.approvedHost === 'string' ? { approvedHost: body.approvedHost } : {}),
      ...(typeof body.dataRegion === 'string' ? { dataRegion: body.dataRegion } : {}),
      ...(typeof body.retentionPolicy === 'string' ? { retentionPolicy: body.retentionPolicy } : {}),
      ...(typeof body.trainingUse === 'string' ? { trainingUse: body.trainingUse } : {}),
      ...(typeof body.subprocessors === 'string' ? { subprocessors: body.subprocessors } : {}),
      ...(typeof body.zeroRetentionVerified === 'boolean' ? { zeroRetentionVerified: body.zeroRetentionVerified } : {}),
      ...(typeof body.approvalRef === 'string' ? { approvalRef: body.approvalRef } : {}),
    }))
  })

  router.post(`${basePath}/speech-transcription/check`, async (_request, context) => envelope('admin', await speech.check(actor(context))))
}
