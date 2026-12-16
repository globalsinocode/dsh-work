import { expect, type Page } from '@playwright/test'

/**
 * 个人对话在单聊中进行（2026-12 工作模式下线）：打开员工可见的第一位 AI 同事（夹具中的 dsh-work 助手）。
 * `newSession` 先把最近一段会话改为固定在旧版本，下一条消息因此开启新会话（同一夹具上的其他旅程不受影响）。
 */
export async function openAgentChat(page: Page, options: { newSession?: boolean } = {}) {
  const agents = (await (await page.request.get('/api/workbench/v1/agents')).json()).data as Array<{ id: string; name: string }>
  const agent = agents[0]!
  if (options.newSession) {
    const stale = await page.request.post(`/api/workbench/v1/test/collab/agents/${agent.id}/stale-latest-session`)
    expect(stale.ok()).toBeTruthy()
  }
  await page.goto(`/c/chats/agent/${agent.id}`)
  await expect(page.getByRole('heading', { name: agent.name, level: 1 })).toBeVisible()
  return agent
}

/** 下一次发送创建的执行（Run ID）。 */
export function nextRunId(page: Page): Promise<string> {
  return page.waitForResponse(response => response.request().method() === 'POST'
    && /^\/api\/workbench\/v1\/sessions\/[^/]+\/runs$/.test(new URL(response.url()).pathname))
    .then(async response => (await response.json()).data.id as string)
}

export async function send(page: Page, prompt: string) {
  // 单聊加载完成或上一轮结束时输入区可能重建（带入预填、刷新最新一段）而清空输入：内容被清掉时重新填写再发送。
  const input = page.getByLabel('对话输入')
  const button = page.getByRole('button', { name: '发送消息', exact: true })
  await expect(async () => {
    if (await input.inputValue() !== prompt) await input.fill(prompt)
    await button.click({ timeout: 1_000 })
  }).toPass()
}

/** 单聊中以 `title`（该会话的第一条消息）为话题的一段会话。 */
export function segment(page: Page, title: string) {
  return page.locator('.collab-segment').filter({ has: page.locator('.collab-segment__divider', { hasText: title }) })
}
