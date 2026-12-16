import type { ErrorOccurrence, ErrorOccurrencePart } from '../../domain/error-records.ts'

/**
 * 一条错误记录对应的错误码与说明键（EL7）：服务端样本的错误码优先，其次浏览器样本带的错误码，
 * 再次失败类型（`failure:<类型>`），都没有时按类型（`kind:<类型>`）。错误码从入库时拼好的消息中取。
 */
export function occurrenceExplanation(
  occurrence: Pick<ErrorOccurrence, 'kind' | 'failure'>,
  parts: ReadonlyArray<Pick<ErrorOccurrencePart, 'side' | 'kind' | 'message' | 'failure'>>,
): { key: string; code: string | null } {
  const server = parts.find(part => part.side === 'server' && part.kind === 'http')
  const serverCode = server ? /^\d{3} ([A-Za-z0-9_]{1,80})：/.exec(server.message)?.[1] : undefined
  if (serverCode) return { key: serverCode, code: serverCode }
  for (const part of parts) {
    if (part.side !== 'browser') continue
    const code = part.kind === 'api' ? /\(([A-Za-z0-9_]{1,80})\)$/.exec(part.message)?.[1]
      : part.kind === 'notice' ? /（([A-Za-z0-9_]{1,80})）$/.exec(part.message)?.[1] : undefined
    if (code) return { key: code, code }
  }
  const failure = parts.find(part => part.failure && part.failure !== 'http')?.failure ?? (occurrence.failure !== 'http' ? occurrence.failure : null)
  if (failure) return { key: `failure:${failure}`, code: null }
  const scriptNotice = parts.some(part => part.kind === 'notice' && /（脚本异常/.test(part.message))
  return { key: `kind:${scriptNotice ? 'script' : occurrence.kind}`, code: null }
}
