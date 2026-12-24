import { expect, test, type Page, type WebSocketRoute } from '@playwright/test'

/**
 * 员工端语音输入（e2e/catalog/workbench.md SPEECH-E2E-01～05，P0 浏览器冒烟）。
 * 只覆盖前端旅程：浏览器里换掉麦克风（播放静音的振荡器）并模拟语音 WebSocket，不连真实百炼。
 * 服务端的来源校验、鉴权与会话管理由 server/src/http/workbench/speech-ws.test.ts 覆盖；
 * 冒烟服务的语音设置为内存数据（server/src/testing/p0-smoke/memory-speech.ts），用例前重置。
 */

const adminUrl = `http://localhost:${process.env.DSH_WORK_ADMIN_PORT ?? 4180}`
const chat = '/c/chats/agent/dsh-work-assistant'

test.beforeEach(async ({ page }) => {
  await page.request.post('/api/testing/p0/reset')
  // 已授权的麦克风：一段几乎无声的振荡器，足以让采集管线产生 PCM 帧。
  await page.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = async () => {
      const context = new AudioContext()
      const oscillator = context.createOscillator()
      const gain = context.createGain()
      gain.gain.value = 0.01
      const destination = context.createMediaStreamDestination()
      oscillator.connect(gain).connect(destination)
      oscillator.start()
      return destination.stream
    }
    const query = navigator.permissions.query.bind(navigator.permissions)
    navigator.permissions.query = (descriptor: PermissionDescriptor) => {
      if (descriptor.name !== ('microphone' as PermissionName)) return query(descriptor)
      // 页面预查授权后才记为已授权；用例等这个标记，避免首次按下只申请权限。
      ;(window as unknown as { __micChecked?: boolean }).__micChecked = true
      return Promise.resolve({ state: 'granted' } as PermissionStatus)
    }
  })
})

interface SpeechStream {
  connections: number
  started: Array<{ languageHints?: string[] }>
  /** 上游就绪前收到的音频字节（应为 0：就绪前音频留在浏览器）。 */
  bytesBeforeReady: number
  bytes: number
  controls: string[]
}

/** 等语音入口出现且页面已预查麦克风授权（首次按下才会直接录音）。 */
async function voiceReady(page: Page, entry: ReturnType<Page['getByRole']>) {
  await expect(entry).toBeVisible()
  await page.waitForFunction(() => (window as unknown as { __micChecked?: boolean }).__micChecked === true)
}

/**
 * 模拟语音流：收到 start 后稍等再就绪、给出中间结果；收到 stop 时下发终稿。
 * 就绪晚于 500ms：用例看到中间结果再点结束时，离按下一定已超过短按门槛（桌面两次点击不足 500ms 按取消）。
 */
async function mockSpeechStream(page: Page, finalText: string, readyDelayMs = 600): Promise<SpeechStream> {
  const stream: SpeechStream = { connections: 0, started: [], bytesBeforeReady: 0, bytes: 0, controls: [] }
  await page.routeWebSocket(/\/api\/workbench\/v1\/speech\/stream$/, (ws: WebSocketRoute) => {
    stream.connections += 1
    let ready = false
    ws.onMessage(message => {
      if (typeof message !== 'string') {
        if (ready) stream.bytes += message.length
        else stream.bytesBeforeReady += message.length
        return
      }
      const parsed = JSON.parse(message) as { type: string; languageHints?: string[] }
      if (parsed.type === 'start') {
        stream.started.push(parsed)
        setTimeout(() => {
          ready = true
          ws.send(JSON.stringify({ type: 'ready' }))
          ws.send(JSON.stringify({ type: 'partial', text: finalText.slice(0, 3) }))
        }, readyDelayMs)
        return
      }
      stream.controls.push(parsed.type)
      if (parsed.type === 'stop') {
        ws.send(JSON.stringify({ type: 'final', text: finalText, committedText: finalText }))
        ws.send(JSON.stringify({ type: 'completed', text: finalText, reason: 'user_stop' }))
        ws.close({ code: 1000 })
      } else if (parsed.type === 'cancel') {
        ws.close({ code: 1000 })
      }
    })
  })
  return stream
}

const isCreate = (request: { method(): string; url(): string }) => request.method() === 'POST' && /\/api\/workbench\/v1\/sessions$/.test(request.url())

function watchVoiceDraft(page: Page) {
  let creates = 0
  page.on('request', request => { if (isCreate(request)) creates += 1 })
  return async (transcript: string, edited: string) => {
    const input = page.getByLabel('对话输入')
    await expect(input).toBeEditable()
    await expect(input).toHaveValue(transcript)
    await input.fill(edited)
    expect(creates).toBe(0)
    const created = page.waitForRequest(isCreate)
    await page.getByRole('button', { name: '发送消息', exact: true }).click()
    expect((await created).postDataJSON()).toMatchObject({ agentId: 'dsh-work-assistant', title: edited })
    expect(creates).toBe(1)
  }
}

test('SPEECH-E2E-01: desktop click to talk, live text in the overlay, review and edit before sending', async ({ page }) => {
  const stream = await mockSpeechStream(page, '帮我查一下上周的订单。')
  await page.goto(chat)
  const mic = page.getByRole('button', { name: '语音输入', exact: true })
  await voiceReady(page, mic)
  await mic.click()

  const overlay = page.getByTestId('voice-overlay')
  await expect(overlay).toBeVisible()
  await expect(overlay).toContainText(/\d{2}:\d{2} \/ 01:00/)
  await expect(overlay).toContainText('帮我查')
  // 员工端不显示服务商或模型名。
  await expect(page.getByText(/paraformer|fun-asr|百炼|DashScope|阿里云/)).toHaveCount(0)
  await expect.poll(() => stream.bytes).toBeGreaterThan(0)

  const review = watchVoiceDraft(page)
  await page.getByRole('button', { name: '结束语音输入' }).click()
  await review('帮我查一下上周的订单。', '只查上周已完成的订单')
  await expect(overlay).toBeHidden()
  expect(stream.started).toEqual([{ type: 'start', languageHints: ['zh', 'en'] }])
  expect(stream.bytesBeforeReady).toBe(0)
  expect(stream.controls).toEqual(['stop'])
})

test('SPEECH-E2E-02: with a draft the text is appended and not sent; Esc cancels a recording', async ({ page }) => {
  const stream = await mockSpeechStream(page, '再查一下库存')
  await page.goto(chat)
  await voiceReady(page, page.getByRole('button', { name: '语音输入', exact: true }))
  const input = page.getByLabel('对话输入')
  await input.fill('先看订单')
  let sent = false
  page.on('request', request => { if (isCreate(request)) sent = true })

  await page.getByRole('button', { name: '语音输入', exact: true }).click()
  await expect(page.getByTestId('voice-overlay')).toContainText('再查一')
  await page.getByRole('button', { name: '结束语音输入' }).click()
  await expect(input).toHaveValue('先看订单 再查一下库存')
  await expect(page.getByText('已追加到输入框')).toBeVisible()
  expect(sent).toBe(false)

  await page.getByRole('button', { name: '语音输入', exact: true }).click()
  // 等连接就绪（出现中间结果）再按 Esc：连接打开后取消才会通知服务端。
  await expect(page.getByTestId('voice-overlay')).toContainText('再查一')
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('voice-overlay')).toBeHidden()
  await expect.poll(() => stream.controls).toEqual(['stop', 'cancel'])
  await expect(input).toHaveValue('先看订单 再查一下库存')
  expect(sent).toBe(false)
})

test.describe('narrow capsule', () => {
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 760 })
  })

  async function holdBar(page: Page) {
    await page.goto(chat)
    await page.getByRole('button', { name: '切换到语音输入' }).click()
    const hold = page.getByRole('button', { name: '按住说话' })
    await voiceReady(page, hold)
    const box = (await hold.boundingBox())!
    return { hold, x: box.x + box.width / 2, y: box.y + box.height / 2 }
  }

  test('SPEECH-E2E-03: hold to talk, release to review; the choice is remembered', async ({ page }) => {
    const stream = await mockSpeechStream(page, '帮我看看今天的待办。')
    const { hold, x, y } = await holdBar(page)
    await page.mouse.move(x, y)
    await page.mouse.down()
    await expect(hold).toHaveText('正在说话')
    // 按下即采集，按住满 500ms 才建连。
    expect(stream.connections).toBe(0)
    await expect.poll(() => stream.connections).toBe(1)
    await expect(page.getByTestId('voice-overlay')).toContainText('帮我看')
    const review = watchVoiceDraft(page)
    await page.mouse.up()
    await review('帮我看看今天的待办。', '帮我看看明天的待办。')
    expect(stream.connections).toBe(1)

    await page.reload()
    await expect(page.getByRole('button', { name: '按住说话' })).toBeVisible()
  })

  test('SPEECH-E2E-04: a short press never connects; sliding up cancels', async ({ page }) => {
    const stream = await mockSpeechStream(page, '不要发送')
    let sent = false
    page.on('request', request => { if (isCreate(request)) sent = true })
    const { hold, x, y } = await holdBar(page)

    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.up()
    await expect(page.getByText('说话时间太短')).toBeVisible()

    await page.mouse.down()
    await expect(page.getByTestId('voice-overlay')).toContainText('不要发')
    await page.mouse.move(x, y - 90, { steps: 5 })
    await expect(hold).toHaveText('松开取消')
    await page.mouse.up()
    await expect(page.getByTestId('voice-overlay')).toBeHidden()
    await expect.poll(() => stream.controls).toEqual(['cancel'])
    // 只有按住的那次建过连接：短按没有建连。
    expect(stream.connections).toBe(1)
    expect(sent).toBe(false)
  })
})

test('SPEECH-E2E-05: switching voice off in model governance hides the employee entry; switching it on shows it again', async ({ page }) => {
  await page.goto(chat)
  await expect(page.getByRole('button', { name: '语音输入', exact: true })).toBeVisible()

  const admin = await page.context().newPage()
  const save = async () => {
    const saved = admin.waitForResponse(response => response.url().endsWith('/api/admin/v1/speech/settings') && response.request().method() === 'PUT')
    await admin.getByRole('button', { name: '保存', exact: true }).click()
    expect((await saved).ok()).toBe(true)
  }
  await admin.goto(`${adminUrl}/model-governance`)
  await admin.getByRole('tab', { name: '语音识别' }).click()
  const toggle = admin.getByRole('switch', { name: '启用员工端语音输入' })
  // Element Plus 把真实开关输入框视觉隐藏：点击可见的开关本体，状态仍按可访问的 switch 断言。
  const switchBody = admin.locator('.el-switch').filter({ has: toggle })
  await expect(toggle).toBeChecked()
  await switchBody.click()
  await expect(toggle).not.toBeChecked()
  await save()

  // 等员工端拿到语音能力再断言：刷新后配置返回前入口本来就是隐藏的。
  const config = page.waitForResponse(response => response.url().endsWith('/api/workbench/v1/speech/config'))
  await page.reload()
  expect(((await (await config).json()) as { data: { enabled: boolean } }).data.enabled).toBe(false)
  await expect(page.getByLabel('对话输入')).toBeVisible()
  await expect(page.getByRole('button', { name: '语音输入', exact: true })).toHaveCount(0)

  await switchBody.click()
  await expect(toggle).toBeChecked()
  await save()
  await page.reload()
  await expect(page.getByRole('button', { name: '语音输入', exact: true })).toBeVisible()
  await admin.close()
})
