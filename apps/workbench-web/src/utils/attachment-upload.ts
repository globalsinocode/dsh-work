import { ApiError, REQUEST_TIMEOUT_CODE } from '@dsh-work/ui-core'

/** 每条消息最多同时上传的附件数：解析容器数量有限，一次全部上传会占满排队，影响其他人。 */
export const SESSION_UPLOAD_CONCURRENCY = 2

export interface AttachmentFailure {
  name: string
  cause: unknown
}

/**
 * 发送消息时附件没有全部上传成功：此时还没有创建 Run。保留服务端给出的原因与建议（如内容过大，
 * 原样重发仍会失败），并带上错误码、链路编号与接口供错误记录定位。
 */
export class AttachmentUploadError extends Error {
  readonly uploadedFileIds: string[]
  readonly suggestion: string
  readonly code?: string
  readonly status?: number
  readonly traceId?: string
  readonly endpoint?: ApiError['endpoint']

  constructor(failures: AttachmentFailure[], uploadedFileIds: string[]) {
    super(`文件上传失败：${failures.map(describeFailure).join('；')}`)
    this.name = 'AttachmentUploadError'
    this.uploadedFileIds = uploadedFileIds
    // 文件本身不被接受时优先给它的建议：其余文件重试能成功，这个不会。
    const causes = failures.map(failure => failure.cause).filter(cause => cause instanceof ApiError)
    const primary = causes.find(cause => cause.status >= 400 && cause.status < 500) ?? causes[0]
    this.suggestion = primary && primary.code !== REQUEST_TIMEOUT_CODE ? primary.suggestion : '请检查网络后重新发送。'
    if (primary) {
      this.code = primary.code
      this.status = primary.status
      this.traceId = primary.traceId
      this.endpoint = primary.endpoint
    }
  }
}

function describeFailure({ name, cause }: AttachmentFailure) {
  // 网络中断等没有服务端原因的失败只给文件名，不显示浏览器的英文报错。
  return cause instanceof ApiError ? `${name}（${cause.message}）` : name
}

/** 新对话的首条消息确定没有发出、对话里不会有任何内容；结果不明的失败（如创建 Run 时断网）不算。 */
export function leavesEmptySession(cause: unknown) {
  return cause instanceof AttachmentUploadError || (cause as { code?: string } | null)?.code === 'DATA_POLICY_BLOCKED'
}
