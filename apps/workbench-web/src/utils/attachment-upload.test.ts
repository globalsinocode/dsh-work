import { ApiError, REQUEST_TIMEOUT_CODE } from '@dsh-work/ui-core'
import { describe, expect, it } from 'vitest'

import { AttachmentUploadError } from './attachment-upload'

const timeout = new ApiError({ code: REQUEST_TIMEOUT_CODE, message: '请求超时', suggestion: '请检查网络，刷新页面确认没有成功后再重试。' }, 0, '', '')
const refused = new ApiError({ code: 'PDF_ENCRYPTED', message: '需要密码', suggestion: '请上传没有密码的版本。' }, 422, '', '')

describe('附件上传失败汇总', () => {
  it('超时写明原因并建议重新发送', () => {
    const error = new AttachmentUploadError([{ name: 'a.pdf', cause: timeout }], [])
    expect(error.message).toBe('文件上传失败：a.pdf（请求超时）')
    expect(error.suggestion).toBe('请检查网络后重新发送。')
    expect(error.code).toBe(REQUEST_TIMEOUT_CODE)
  })

  it('同时有文件被拒绝时优先给文件的建议', () => {
    const error = new AttachmentUploadError([{ name: 'a.pdf', cause: timeout }, { name: 'b.pdf', cause: refused }], [])
    expect(error.suggestion).toBe('请上传没有密码的版本。')
    expect(error.status).toBe(422)
  })
})
