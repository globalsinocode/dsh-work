import type { IncomingMessage } from 'node:http'
import { createHash } from 'node:crypto'

import type { PostgresAuthorizationService } from '../../modules/authorization/postgres-authorization-service.ts'
import type { PostgresSpeechTranscriptionSettings } from '../../modules/speech/postgres-speech-transcription-settings.ts'
import { maxSpeechAudioBytes } from '../../modules/speech/postgres-speech-transcription-settings.ts'
import { clientAddress } from '../../modules/observability/client-error-report.ts'
import { envelope, httpResult, requireRequestIdentity, routeValidationFailed, sessionAuthorizationContext, type Router } from '../router.ts'

const basePath = '/api/workbench/v1'
const speechLeaseRenewIntervalMs = 10_000
const speechUploadTimeoutMs = 120_000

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
    const mimeType = headerValue(request, 'content-type')?.trim() ?? ''
    await speech.assertAvailable()
    const ipKey = createHash('sha256').update(clientAddress(request)).digest('hex')
    const attemptId = await speech.acquire({ userId, ipKey })
    if (!attemptId) throw new Error('语音转写限流器未配置')
    try {
      rejectKnownOversize(request)
      const audio = await readAudio(request, () => speech.renew({ attemptId, userId }), speechLeaseRenewIntervalMs, speechUploadTimeoutMs)
      return httpResult(200, ok(await speech.transcribe({ userId, ipKey, audio, mimeType, attemptId })))
    } catch (error) {
      if (attemptId) await speech.release({ attemptId, userId, errorCode: 'SPEECH_UPLOAD_FAILED' }).catch(() => undefined)
      throw error
    }
  })
}

function headerValue(request: IncomingMessage, name: string) {
  const header = request.headers[name]
  return Array.isArray(header) ? header[0] : header
}

function rejectKnownOversize(request: IncomingMessage) {
  const value = headerValue(request, 'content-length')
  if (value !== undefined && Number(value) > maxSpeechAudioBytes) throw routeValidationFailed('音频超过 10 MB 限制')
}

export async function readAudio(
  request: IncomingMessage,
  renew?: () => Promise<void>,
  renewIntervalMs = speechLeaseRenewIntervalMs,
  uploadTimeoutMs = speechUploadTimeoutMs,
): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let length = 0
    let settled = false
    let renewal = Promise.resolve()
    const renewalTimer = renew ? setInterval(() => {
      renewal = renewal.then(renew).catch(fail)
    }, renewIntervalMs) : undefined
    renewalTimer?.unref?.()
    const uploadTimer = setTimeout(() => {
      request.resume()
      fail(routeValidationFailed('音频上传超时，请重试'))
    }, uploadTimeoutMs)
    uploadTimer.unref?.()
    const cleanup = () => {
      clearTimeout(uploadTimer)
      if (renewalTimer) clearInterval(renewalTimer)
      request.off('data', onData)
      request.off('end', onEnd)
      request.off('aborted', onAborted)
      request.off('error', onError)
    }
    const fail = (error: unknown) => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    }
    const onData = (chunk: Buffer | string) => {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      length += bytes.length
      if (length > maxSpeechAudioBytes) {
        request.resume()
        fail(routeValidationFailed('音频超过 10 MB 限制'))
        return
      }
      chunks.push(bytes)
    }
    const onEnd = () => {
      void renewal.then(() => {
        if (settled) return
        settled = true
        cleanup()
        if (!length) reject(routeValidationFailed('音频不能为空'))
        else resolve(Buffer.concat(chunks))
      }, fail)
    }
    const onAborted = () => fail(routeValidationFailed('音频上传已中断，请重试'))
    const onError = () => fail(routeValidationFailed('音频上传失败，请重试'))
    request.on('data', onData)
    request.on('end', onEnd)
    request.on('aborted', onAborted)
    request.on('error', onError)
    if (request.aborted || request.destroyed) onAborted()
  })
}
