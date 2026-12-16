import { expect, test, type Page } from '@playwright/test'
import { openAgentChat } from './agent-chat'

// EX-ARTIFACT-02（P1）：单聊多轮对话中各轮成果留在各自的回复下。真实 PostgreSQL 与 HTTP 接口，
// 合成 Runtime（不调用模型）；`P1-成果达成` 由启动脚本钩子登记文本成果，正文含该轮 prompt。

function reply(page: Page, prompt: string) {
  // 每条消息是一个 article；助手回复紧跟在对应的员工消息之后。
  return page.getByRole('article').filter({ has: page.getByText(prompt, { exact: true }) })
    .locator('xpath=following-sibling::article[1]')
}

async function send(page: Page, prompt: string) {
  await page.getByLabel('对话输入').fill(prompt)
  await page.getByRole('button', { name: '发送消息', exact: true }).click()
  await expect(reply(page, prompt).getByText(/成果已登记/)).toBeVisible()
}

test('P1: each round keeps its artifact under its own reply and previews it in the side panel', async ({ page }) => {
  await openAgentChat(page)
  const tag = crypto.randomUUID().slice(0, 8)
  const first = `P1-成果达成-第一轮-${tag}`
  const second = `P1-成果达成-第二轮-${tag}`
  await send(page, first)
  await send(page, second)

  await page.reload()
  const earlier = reply(page, first)
  const latest = reply(page, second)
  await expect(earlier.getByRole('button', { name: '下载成果 P1-登记成果.txt' })).toBeVisible()
  await expect(latest.getByRole('button', { name: '下载成果 P1-登记成果.txt' })).toBeVisible()
  // 「继续修改」只在最新一轮的成果上。
  await expect(earlier.getByRole('button', { name: '继续修改' })).toHaveCount(0)
  await expect(latest.getByRole('button', { name: '继续修改' })).toBeVisible()

  // 较早一轮的正文对应该轮输入，在右栏显示，可关闭。
  await earlier.getByRole('button', { name: '预览成果 P1-登记成果.txt' }).click()
  const panel = page.getByRole('complementary', { name: '成果预览：P1-登记成果.txt' })
  await expect(panel.getByText(`P1 registered artifact, not a real DSH output: ${first}`)).toBeVisible()
  await expect(earlier.getByRole('button', { name: '预览成果 P1-登记成果.txt' })).toHaveAttribute('aria-pressed', 'true')
  await panel.getByRole('button', { name: '关闭成果预览' }).click()
  await expect(panel).toHaveCount(0)

  // 读取失败时在右栏提示；重试后显示该轮正文。
  let failNext = true
  await page.route('**/artifacts/*/versions/*/download', route => {
    if (!failNext) return route.continue()
    failNext = false
    return route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: { code: 'unavailable', message: '暂不可用' } }) })
  })
  await latest.getByRole('button', { name: '预览成果 P1-登记成果.txt' }).click()
  await expect(panel.getByText('成果内容加载失败')).toBeVisible()
  // 失败只在右栏提示，不弹通知（通知会挡住“重试”）。
  await expect(page.locator('.el-notification')).toHaveCount(0)
  await panel.getByRole('button', { name: '重试' }).click()
  await expect(panel.getByText(`P1 registered artifact, not a real DSH output: ${second}`)).toBeVisible()
  await expect(panel.getByText('成果内容加载失败')).toHaveCount(0)

  // 同一单聊中追问时右栏保留。
  await send(page, `P1-成果达成-第三轮-${tag}`)
  await expect(panel.getByText(`P1 registered artifact, not a real DSH output: ${second}`)).toBeVisible()
})
