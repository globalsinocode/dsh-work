import { expect, test, type APIRequestContext } from '@playwright/test'

import { nextRunId, openAgentChat, send } from '../personal-integration/agent-chat.ts'

interface EnhancementRecord {
  id: string
  status: 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled'
  enhancedText: string | null
  failureCode: string | null
}

test('EX-PREDICT-01 P1: 用服务端本轮问答生成候选，其他用户不能查询', async ({ page }) => {
  await openAgentChat(page)
  const run = nextRunId(page)
  await send(page, '核对华南仓的批次差异')
  const runId = await run
  await expect(page.getByText(/受控测试运行已完成/).first()).toBeVisible()
  const input = page.getByLabel('对话输入', { exact: true })
  await input.focus()
  const suggestion = page.locator('.composer__suffix')
  await expect(input).toHaveAttribute('placeholder', '请列出华南仓需要复核的批次。', { timeout: 15_000 })
  await input.fill('请列出')
  await expect(suggestion).toContainText('华南仓需要复核的批次。')
  await input.press('Tab')
  await expect(input).toHaveValue('请列出华南仓需要复核的批次。')
  const other = await page.request.get(`/api/workbench/v1/prompt-predictions/${runId}`, { headers: { 'x-test-user-id': 'U00002' } })
  expect([403, 404]).toContain(other.status())
  expect(await other.text()).not.toContain('华南仓')
})

async function createEnhancement(request: APIRequestContext, draft: string, options: { userId?: string; requestId?: string } = {}) {
  const response = await request.post('/api/workbench/v1/prompt-enhancements', {
    headers: options.userId ? { 'x-test-user-id': options.userId } : undefined,
    data: { requestId: options.requestId ?? crypto.randomUUID(), draft },
  })
  return { response, body: await response.json() as { data?: EnhancementRecord; error?: { message?: string } } }
}

async function waitForTerminal(request: APIRequestContext, id: string, headers?: Record<string, string>) {
  await expect.poll(async () => {
    const response = await request.get(`/api/workbench/v1/prompt-enhancements/${id}`, { headers })
    if (!response.ok()) return `http-${response.status()}`
    return ((await response.json()) as { data: EnhancementRecord }).data.status
  }, { timeout: 20_000 }).toMatch(/^(succeeded|failed|cancelled)$/)
}

// EX-ENHANCE-01/02 P1：一次性 PostgreSQL + 合成 Runtime + 真实增强 HTTP/系统 Run。
// 合成 Runtime 不是 DSH/模型，不以本套件宣称真实改写质量。
test('EX-ENHANCE-01 P1: enhancement runs through the system Run and applies', async ({ page }) => {
  await openAgentChat(page)
  const input = page.getByLabel('对话输入', { exact: true })
  await input.fill('帮我写一份周报')
  await page.getByRole('button', { name: '增强提问' }).click()
  await expect(input).toHaveValue(/受控测试运行已完成/, { timeout: 20_000 })
})

test('EX-ENHANCE-02 P1: failure and quota rejection keep the draft unchanged', async ({ page, request }) => {
  const userId = 'U00003'
  for (let index = 0; index < 20; index += 1) {
    const created = await createEnhancement(request, `配额预置 ${index}`, { userId })
    expect(created.response.status()).toBe(202)
    await waitForTerminal(request, created.body.data!.id, { 'x-test-user-id': userId })
  }
  await page.setExtraHTTPHeaders({ 'x-test-user-id': userId })
  await openAgentChat(page)
  const input = page.getByLabel('对话输入', { exact: true })
  await input.fill('达到限流也不能覆盖')
  await page.getByRole('button', { name: '增强提问' }).click()
  await expect(page.getByText('提示词增强请求过于频繁，请稍后再试')).toBeVisible()
  await expect(input).toHaveValue('达到限流也不能覆盖')
})

test('EX-ENHANCE-02 P1: a failed synthetic Run keeps the draft unchanged', async ({ page }) => {
  await page.setExtraHTTPHeaders({ 'x-test-user-id': 'U00005' })
  await openAgentChat(page)
  const input = page.getByLabel('对话输入', { exact: true })
  await input.fill('P1-执行失败 保留这份草稿')
  await page.getByRole('button', { name: '增强提问' }).click()
  await expect(page.getByText('增强失败，请稍后重试')).toBeVisible({ timeout: 20_000 })
  await expect(input).toHaveValue('P1-执行失败 保留这份草稿')
})

test('EX-ENHANCE-02 P1: cancellation is terminal and a late result cannot overwrite a new draft', async ({ page }) => {
  const userId = 'U00004'
  await page.setExtraHTTPHeaders({ 'x-test-user-id': userId })
  await openAgentChat(page)
  const input = page.getByLabel('对话输入', { exact: true })
  await input.fill('P1-保持运行 原草稿')
  await page.getByRole('button', { name: '增强提问' }).click()
  await expect(page.getByRole('button', { name: '取消增强' })).toBeVisible()
  let record: EnhancementRecord | undefined
  await expect.poll(async () => {
    const response = await page.request.get('/api/workbench/v1/testing/conversation-input/latest-enhancement')
    record = ((await response.json()) as { data?: EnhancementRecord }).data
    return record?.status ?? 'missing'
  }).toBe('running')

  await page.getByRole('button', { name: '取消增强' }).click()
  await input.fill('取消后的新草稿')
  expect(record).toBeDefined()
  await expect.poll(async () => {
    const response = await page.request.get('/api/workbench/v1/testing/conversation-input/latest-enhancement')
    return ((await response.json()) as { data?: EnhancementRecord }).data?.status ?? 'missing'
  }).toBe('cancelled')
  await page.request.post(`/api/workbench/v1/testing/conversation-input/enhancements/${record!.id}/late-success`)
  await expect(input).toHaveValue('取消后的新草稿')
  await expect(page.getByRole('button', { name: '应用到输入框' })).toHaveCount(0)
})

test('EX-ENHANCE-02 P1: another employee cannot read or cancel an enhancement', async ({ request }) => {
  const created = await createEnhancement(request, 'P1-保持运行 私密草稿')
  expect(created.response.status()).toBe(202)
  const id = created.body.data!.id
  const other = { 'x-test-user-id': 'U00002' }

  const read = await request.get(`/api/workbench/v1/prompt-enhancements/${id}`, { headers: other })
  expect(read.status()).toBe(404)
  expect(JSON.stringify(await read.json())).not.toContain('私密草稿')
  const cancel = await request.post(`/api/workbench/v1/prompt-enhancements/${id}/cancel`, { headers: other })
  expect(cancel.status()).toBe(404)

  const ownCancel = await request.post(`/api/workbench/v1/prompt-enhancements/${id}/cancel`)
  expect(ownCancel.ok()).toBe(true)
  await waitForTerminal(request, id)
})
