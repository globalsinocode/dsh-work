import { expect, test } from '@playwright/test'

// VOICE-INPUT-01 P1：真实语音状态/上传路由（假 ASR）+ 可控假 MediaRecorder。
// 本套件不调用真实语音识别服务，不以固定转写文本宣称真实 ASR。
test('VOICE-INPUT-01 P1: recording uploads audio and inserts the transcript', async ({ page }) => {
  await page.context().grantPermissions(['microphone'])
  await page.addInitScript(() => {
    class FakeMediaRecorder {
      static isTypeSupported() { return true }
      state = 'inactive'
      mimeType = 'audio/webm;codecs=opus'
      ondataavailable: ((event: { data: Blob }) => void) | null = null
      onstop: (() => void) | null = null
      constructor(_stream: unknown, options?: { mimeType?: string }) { if (options?.mimeType) this.mimeType = options.mimeType }
      start() {
        this.state = 'recording'
        setTimeout(() => this.ondataavailable?.({ data: new Blob(['audio'], { type: this.mimeType }) }), 10)
      }
      stop() {
        this.state = 'inactive'
        setTimeout(() => this.onstop?.(), 0)
      }
    }
    Object.defineProperty(window, 'MediaRecorder', { value: FakeMediaRecorder, configurable: true })
    const stream = { getTracks: () => [{ stop: () => undefined }] }
    try {
      Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { value: async () => stream, configurable: true })
    } catch {
      Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia: async () => stream }, configurable: true })
    }
  })
  await page.goto('/workbench')
  const status = await page.request.get('/api/workbench/v1/speech-transcription/status')
  expect((await status.json()).data.enabled).toBe(true)
  const input = page.getByLabel('对话输入')
  await input.fill('会议记录：')
  await page.getByRole('button', { name: '语音输入' }).click()
  await expect(page.getByRole('button', { name: '停止录音' })).toBeVisible()
  await page.getByRole('button', { name: '停止录音' }).click()
  await expect(input).toHaveValue(/P1 语音转写结果/)
})
