import type { PostgresSpeechAdminService } from '../../modules/speech/speech-admin-service.ts'
import { envelope, readJsonBody, requireRequestIdentity, routeValidationFailed, type Router } from '../router.ts'

const basePath = '/api/admin/v1/speech'

type SpeechAdminStore = Pick<PostgresSpeechAdminService, 'overview' | 'usage' | 'update'>

/**
 * 管理端「模型治理 → 语音识别」（语音输入方案 4.2）。路由按“模型”模块判定查看与修改；
 * 服务商、上游地址与 API Key 由服务层再要求平台管理员，单次最长时长由平台配置服务复核“平台配置”修改权限。
 */
export function registerSpeechAdminRoutes(
  router: Router,
  speech: SpeechAdminStore,
  adapter: 'postgres' | 'prototype-memory' = 'postgres',
) {
  const actor = (context: Parameters<typeof requireRequestIdentity>[0]) => requireRequestIdentity(context, 'admin').userId
  const ok = <T>(data: T) => envelope('admin', data, adapter)

  router.get(`${basePath}/settings`, async () => ok(await speech.overview()))

  router.get(`${basePath}/usage`, async () => ok(await speech.usage()))

  router.put(`${basePath}/settings`, async (request, context) => {
    const body = await readJsonBody<Record<string, unknown>>(request)
    const optionalString = (key: string) => {
      const value = body[key]
      if (value === undefined) return undefined
      if (typeof value !== 'string') throw routeValidationFailed(`${key} 必须为字符串`)
      return value
    }
    if (body.enabled !== undefined && typeof body.enabled !== 'boolean') throw routeValidationFailed('enabled 必须为布尔值')
    const maxDuration = body.maxDuration
    if (maxDuration !== undefined && (typeof maxDuration !== 'object' || maxDuration === null)) {
      throw routeValidationFailed('maxDuration 必须为包含 value 与 revision 的对象')
    }
    const provider = optionalString('provider')
    const model = optionalString('model')
    const wsUrl = optionalString('wsUrl')
    const apiKey = optionalString('apiKey')
    return ok(await speech.update(actor(context), {
      ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
      ...(provider !== undefined ? { provider } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(wsUrl !== undefined ? { wsUrl } : {}),
      ...(apiKey ? { apiKey } : {}),
      ...(maxDuration ? { maxDuration: { value: (maxDuration as { value?: unknown }).value, revision: (maxDuration as { revision?: unknown }).revision } } : {}),
    }))
  })
}
