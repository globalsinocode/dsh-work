import type { IncomingMessage } from 'node:http'
import { createHash } from 'node:crypto'

import type { PostgresAuthorizationService } from '../../modules/authorization/postgres-authorization-service.ts'
import type { PostgresSpeechTranscriptionSettings } from '../../modules/speech/postgres-speech-transcription-settings.ts'
import { maxSpeechAudioBytes } from '../../modules/speech/postgres-speech-transcription-settings.ts'
import { clientAddress } from '../../modules/observability/client-error-report.ts'
import { envelope, httpResult, requireRequestIdentity, routeValidationFailed, sessionAuthorizationContext, type Router } from '../router.ts'

const basePath = '/api/workbench/v1'

/** 员工端语音转写（功能规则第 2.5 节）：只上传音频，返回文字；不创建 Run/Attempt。 */
export function registerSpeechRoutes(
  router: Router,
  speech: PostgresSpeechTranscriptionSettings,
  authorization?: Pick<PostgresAuthorizationService, 'authorizeWorkbench'>,
) {
  const identityOf = async (context: Parameters<Parameters<Router['get']>[1]>[1]) => {
    const identity = requireRequestIdentity(context, 'workbench')
    await authorization?.authorizeWorkbench({ userId: identity.userId, ...sessionAuthorizationContext(identity) })
    return identity.userId
  }
  const ok = <T>(data: T) => envelope('workbench', data)

  router.get(`${basePath}/speech-transcription/status`, async (_request, context) => {
    await identityOf(context)
    return ok(await speech.status())
  })

  router.post(`${basePath}/speech-transcriptions`, async (request, context) => {
    const userId = await identityOf(context)
    const mimeType = headerValue(request, 'content-type')?.split(';')[0]?.trim() ?? ''
    const audio = await readAudio(request)
    const ipKey = createHash('sha256').update(clientAddress(request)).digest('hex')
    return httpResult(200, ok(await speech.transcribe({ userId, ipKey, audio, mimeType })))
  })
}

function headerValue(request: IncomingMessage, name: string) {
  const header = request.headers[name]
  return Array.isArray(header) ? header[0] : header
}

async function readAudio(request: IncomingMessage): Promise<Uint8Array> {
  const chunks: Buffer[] = []
  let length = 0
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    length += bytes.length
    if (length > maxSpeechAudioBytes) throw routeValidationFailed('音频超过 10 MB 限制')
    chunks.push(bytes)
  }
  if (!length) throw routeValidationFailed('音频不能为空')
  return Buffer.concat(chunks)
}
