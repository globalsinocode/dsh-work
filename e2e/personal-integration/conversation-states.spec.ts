import { expect, test } from '@playwright/test'
import { nextRunId, openAgentChat, segment, send } from './agent-chat'

// EX-STATE-01（P1）：个人对话中停止、失败的轮次留有记录；执行中显示真实 AI 同事名称；
// 本轮失败说明完整可见。真实 PostgreSQL 与 HTTP 接口，合成 Runtime（不调用模型）：
// `P1-保持运行` 保持运行直到停止，`P1-执行失败` 确定性失败。夹具的个人对话由 dsh-work 助手回答。
const agentName = 'dsh-work 助手'

test('P1: stopped and failed rounds keep a note after later rounds, and the failure is not hidden', async ({ page }) => {
  const suffix = crypto.randomUUID().slice(0, 8)
  const first = `第一轮-${suffix}`
  const stopped = `P1-保持运行-${suffix}`
  const failed = `P1-执行失败-${suffix}`
  const last = `P1-执行失败-再试-${suffix}`

  await openAgentChat(page, { newSession: true })
  await send(page, first)
  const chat = segment(page, first)
  const firstReply = chat.getByRole('article').filter({ hasText: /受控测试运行已完成/ })
  await expect(firstReply).toContainText(agentName)
  // 个人对话只有本人发起，不标“由某人发起”；底部不再出现“自动”占位。
  await expect(firstReply).not.toContainText('发起')
  await expect(firstReply).not.toContainText('自动')
  // EX-STYLE-01：一对一对话中员工自己的消息只有气泡，没有名字，仍有可访问名称；标题栏显示正在对话的 AI 同事。
  const ownMessage = chat.getByRole('article', { name: /^我的消息，/ }).filter({ hasText: first })
  await expect(ownMessage).toBeVisible()
  await expect(ownMessage).not.toContainText('林岚')
  await expect(page.locator('header').getByText(agentName, { exact: true })).toBeVisible()

  // 执行中的名称与完成后回复的名称一致。
  await send(page, stopped)
  const working = page.getByTestId('run-progress-card')
  await expect(working).toContainText(agentName)
  await page.getByRole('button', { name: '停止本轮执行' }).click()
  await page.getByRole('dialog', { name: '停止本轮执行？' }).getByRole('button', { name: '停止本轮执行' }).click()
  await expect(page.getByTestId('run-stopped-by')).toBeVisible()
  // 主动停止只留一行，不再另有“目标未达成”的警示。
  await expect(page.getByTestId('run-result-not-achieved')).toHaveCount(0)

  // 较早一轮被停止且没有回复：在其问题下留有说明，不随新一轮消失。
  await send(page, failed)
  const notice = chat.getByTestId('run-error-notice')
  await expect(notice).toBeVisible()
  // 失败说明不出现内部用语；运行编号与错误码收在默认收起的技术详情里。
  await expect(notice).not.toContainText(/Attempt|Worker|DSH/)
  await expect(notice.getByText('RUNTIME_EXECUTION_FAILED')).toBeHidden()
  await notice.getByText('技术详情', { exact: true }).click()
  await expect(notice.getByText('RUNTIME_EXECUTION_FAILED')).toBeVisible()
  await expect(chat.getByTestId('past-run-note')).toHaveText([/^已停止（.+），没有生成回复$/])

  await send(page, last)
  await expect(chat.getByTestId('past-run-note')).toHaveText([
    /^已停止（.+），没有生成回复$/,
    '这一轮没有完成，没有生成回复',
  ])
  // 失败说明在状态变化之后才到达时也跟随到底部，不被输入框遮挡。
  await expect(chat.getByTestId('run-error-notice').getByRole('button', { name: '重新执行本轮' })).toBeInViewport()

  await page.reload()
  await expect(chat.getByTestId('past-run-note')).toHaveText([
    /^已停止（.+），没有生成回复$/,
    '这一轮没有完成，没有生成回复',
  ])
})

test('P1: a round that ends while the progress stream is refused with 502 does not stay running', async ({ page }) => {
  const prompt = `P1-保持运行-断线-${crypto.randomUUID().slice(0, 8)}`
  let down = true
  let refused = 0
  await page.route('**/api/workbench/v1/runs/*/events', async (route) => {
    if (!down) return route.continue()
    refused += 1
    await route.fulfill({ status: 502, body: 'Bad Gateway' })
  })
  await openAgentChat(page, { newSession: true })
  const runId = nextRunId(page)
  await send(page, prompt)
  await expect(page.getByTestId('run-progress-card')).toBeVisible()
  await expect.poll(() => refused).toBeGreaterThan(0)

  // 不经过页面结束这一轮：只有重新连上才会知道。
  expect((await page.request.post(`/api/workbench/v1/runs/${await runId}/cancel`)).ok()).toBeTruthy()
  down = false
  await expect(page.getByTestId('run-stopped-by')).toBeVisible({ timeout: 20_000 })
  await expect(page.getByTestId('run-progress-card')).toHaveCount(0)
})
