import { expect, test } from '@playwright/test'
import { mockTasks } from '../server/src/testing/p0-smoke/data.ts'

// P2-28：每个 P0 用例从同一份内存夹具开始，避免可变状态跨用例泄漏。
test.beforeEach(async ({ page }) => {
  await page.request.post('/api/testing/p0/reset')
})

test('DT-EMP-P0: 用户中心有“钉钉”分区，未绑定时说明如何绑定', async ({ page }) => {
  await page.goto('/settings?section=dingtalk')
  const section = page.getByRole('region', { name: '钉钉' })
  await expect(section).toBeVisible()
  await expect(section).toContainText('未绑定')
  await expect(section.getByRole('heading', { name: '如何绑定' })).toBeVisible()
  await expect(section).toContainText('用你的 dsh-work 账号和密码登录一次')
  await expect(section.getByRole('button', { name: '解除绑定' })).toHaveCount(0)
})

test('UA-EMP-P0: 在“已连接的应用”授权、更换与断开个人 Token，回答下方就地授权', async ({ page }) => {
  // 冒烟授权状态保存在服务进程内，先恢复为未授权。
  await page.request.delete('/api/workbench/v1/me/mcp-connections/connector-mcp-jira')
  await page.goto('/settings?section=connections')
  const row = page.getByRole('region', { name: '已连接的应用' }).getByRole('listitem', { name: 'Jira' })
  await expect(row).toContainText('未授权')
  await row.getByRole('button', { name: '授权' }).click()
  const dialog = page.getByRole('dialog', { name: '授权 Jira' })
  await expect(dialog).toContainText('个人访问令牌')
  await expect(dialog).toContainText('能以你的身份做你在 Jira 中能做的事')
  await dialog.getByLabel('Token').fill('rejected-token')
  await dialog.getByRole('button', { name: '授权' }).click()
  await expect(dialog.getByRole('alert')).toHaveText('Jira 拒绝了这个 Token，请确认后重新粘贴。')
  await dialog.getByLabel('Token').fill('smoke-token')
  await dialog.getByRole('button', { name: '授权' }).click()
  await expect(dialog).toBeHidden()
  await expect(row).toContainText('已授权')
  await expect(row.getByRole('button', { name: '更换 Token' })).toBeVisible()
  await row.getByRole('button', { name: '断开' }).click()
  const confirm = page.getByRole('dialog', { name: '断开 Jira？' })
  await confirm.getByRole('button', { name: '断开' }).click()
  await expect(row).toContainText('未授权')

  // 回答下方：未授权的给入口并就地授权，连不上的只说明。
  const run = mockTasks.find(item => item.id === 'run-260827-002')!
  const skip = { runId: run.id, authType: 'user_token', skippedAt: new Date().toISOString(), authorized: false, authorizable: true, scheduled: false }
  await page.route(`**/api/workbench/v1/runs/${run.id}`, route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({
    data: {
      ...run, workspaceType: 'personal', requestedBy: 'U00001',
      messages: run.messages.map(message => ({ ...message, runId: run.id })),
      mcpSkips: [
        { ...skip, connectorId: 'connector-mcp-jira', name: 'Jira', reason: 'not_authorized' },
        { ...skip, connectorId: 'connector-mcp-wiki', name: '内部 Wiki', reason: 'unavailable' },
      ],
    },
    meta: { api: 'workbench', adapter: 'prototype', timestamp: new Date().toISOString() },
  }) }))
  await page.goto(`/conversations/${run.id}`)
  const skips = page.getByRole('list', { name: '本次没有使用的应用' })
  await expect(skips).toContainText('Jira 未授权，本次没有使用')
  await expect(skips).toContainText('内部 Wiki 暂时连不上，本次没有使用')
  await expect(skips.getByRole('button')).toHaveCount(1)
  await skips.getByRole('button', { name: '去授权' }).click()
  await dialog.getByLabel('Token').fill('smoke-token')
  await dialog.getByRole('button', { name: '授权' }).click()
  await expect(skips).toContainText('Jira 已授权，下次提问时使用')
  await expect(skips.getByRole('button')).toHaveCount(0)
  await page.request.delete('/api/workbench/v1/me/mcp-connections/connector-mcp-jira')
})

test('UA-EMP-OAUTH-P0: 员工 OAuth 在新标签页授权，原页面自动更新；拒绝时说明并可重试，断开后恢复', async ({ page, context }) => {
  await page.request.delete('/api/workbench/v1/me/mcp-connections/connector-mcp-github')
  const origin = new URL((await page.request.get('/api/workbench/v1/me/mcp-connections')).url()).origin
  // 假的提供方授权页：同意与拒绝分别带回授权码与错误。
  await context.route('https://github.example.invalid/**', route => {
    const callback = `${origin}/oauth/mcp/callback?state=${new URL(route.request().url()).searchParams.get('state')}`
    return route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<a href="${callback}&code=smoke-code">同意</a> <a href="${callback}&error=access_denied">拒绝</a>` })
  })
  await page.goto('/settings?section=connections')
  const row = page.getByRole('region', { name: '已连接的应用' }).getByRole('listitem', { name: 'GitHub' })
  await expect(row).toContainText('未授权')
  await row.getByRole('button', { name: '授权' }).click()
  const dialog = page.getByRole('dialog', { name: '授权 GitHub' })
  await expect(dialog).toContainText('能以你的身份做你在 GitHub 中能做的事')

  const openProvider = async () => {
    const [tab] = await Promise.all([context.waitForEvent('page'), dialog.getByRole('button', { name: '前往 GitHub 授权' }).click()])
    await expect(dialog.getByRole('status')).toHaveText('请在新标签页中完成授权。')
    return tab
  }
  const denied = await openProvider()
  await denied.getByRole('link', { name: '拒绝' }).click()
  await expect(denied.getByRole('heading')).toHaveText('没有授权 GitHub')
  await expect(dialog.getByRole('alert')).toHaveText('你在 GitHub 拒绝了授权。')
  await expect(row).toContainText('未授权')

  // 停在提供方页面时登录过期：先登录，回来后接着完成；授权码不随登录地址传递。
  let loginUrl = ''
  await context.route('**/me/mcp-authorizations/callback', route => route.fulfill({ status: 401, json: { error: { code: 'authentication_required', message: '请先登录' } } }), { times: 1 })
  await context.route('**/auth/workbench/login?*', route => {
    loginUrl = route.request().url()
    return route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<a href="${new URL(loginUrl).searchParams.get('return_to')}">登录</a>` })
  })
  const tab = await openProvider()
  await tab.getByRole('link', { name: '同意' }).click()
  await tab.getByRole('link', { name: '登录' }).click()
  expect(loginUrl).not.toContain('smoke-code')
  await expect(tab.getByRole('heading')).toHaveText('已授权 GitHub')
  // 授权码不留在地址栏。
  expect(new URL(tab.url()).search).toBe('')
  await expect(dialog).toBeHidden()
  await expect(row).toContainText('已授权')
  await expect(row.getByRole('button')).toHaveText(['断开'])
  // 标签页在点击处理中就已关闭，点击本身可能报“页面已关闭”。
  await Promise.all([tab.waitForEvent('close'), tab.getByRole('button', { name: '关闭此页' }).click().catch(() => undefined)])

  await row.getByRole('button', { name: '断开' }).click()
  const confirm = page.getByRole('dialog', { name: '断开 GitHub？' })
  await expect(confirm).toContainText('平台删除你的授权，之后的对话不再使用 GitHub。如需彻底撤销，请到 GitHub 的设置中操作。')
  await confirm.getByRole('button', { name: '断开' }).click()
  await expect(row).toContainText('未授权')
})

test('NC-03: the bell lists notifications newest first, filters unread and jumps to the group', async ({ page }) => {
  await page.goto('/c/chats')
  const bell = page.getByRole('button', { name: '通知，2 条未读' })
  await expect(bell).toBeVisible()

  await bell.click()
  const panel = page.getByRole('dialog', { name: '通知' })
  await expect(panel).toBeVisible()
  const list = panel.getByRole('list', { name: '通知列表' })
  // 按时间倒序：最新的 @ 我在最前，已不可见的最早一条在最后。
  const items = list.getByRole('button')
  await expect(items).toHaveCount(5)
  await expect(items.nth(0)).toHaveAccessibleName(/^未读：周敏 在 「供应链经营分析」 中 @ 了你，/)
  await expect(items.nth(1)).toHaveAccessibleName(/^未读：周敏 把你加入了项目/)
  await expect(items.nth(2)).toHaveAccessibleName(/^周敏 把任务 「核对华东安全库存」 指派给你/)
  await expect(items.nth(3)).toHaveAccessibleName(/^dsh-work Assistant 在 「供应链经营分析」 中回复了你/)
  await expect(items.nth(4)).toHaveAccessibleName(/^一条通知（该内容已不可见）/)
  await panel.getByRole('tab', { name: '未读 2' }).click()
  await expect(list.getByRole('button')).toHaveCount(2)
  await panel.getByRole('tab', { name: '全部' }).click()

  // 已不可见的通知点了不跳转，就地提示。
  await list.getByRole('button', { name: '一条通知（该内容已不可见）' }).click()
  await expect(page.getByText('该内容已不可见', { exact: true })).toBeVisible()
  await expect(page).toHaveURL(/\/c\/chats$/)

  await list.getByRole('button', { name: /把你加入了项目/ }).click()
  await expect(panel).toBeHidden()
  await expect(page).toHaveURL(/\/c\/chats\/group\/ws-supply$/)
  await expect(page.getByRole('button', { name: '通知，1 条未读' })).toBeVisible()

  await page.getByRole('button', { name: '通知，1 条未读' }).click()
  await panel.getByRole('button', { name: '全部标为已读' }).click()
  await expect(page.getByRole('button', { name: '通知', exact: true })).toBeVisible()
  await panel.getByRole('tab', { name: '未读' }).click()
  await expect(panel.getByText('暂时没有未读通知')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(panel).toBeHidden()
})

test('EX-ENHANCE-01 P0: enhance prompt applies to the composer and can be undone', async ({ page }) => {
  await page.goto('/c/chats/agent/dsh-work-assistant')
  const input = page.getByLabel('对话输入', { exact: true })
  await input.fill('帮我写一份周报')
  await page.getByRole('button', { name: '增强提问' }).click()
  await expect(input).toHaveValue(/请补充目标、约束和期望的交付格式/)
  await page.getByRole('button', { name: '撤销增强' }).click()
  await expect(input).toHaveValue('帮我写一份周报')
})

test('P0: legacy personal links redirect after the server authorizes the workspace', async ({ page }) => {
  const spaces = await page.request.get('/api/workbench/v1/workspaces')
  const personal = (await spaces.json()).data.find((row: { type: string }) => row.type === 'personal')
  expect(personal).toBeTruthy()
  await page.goto(`/workspaces/${personal.id}?tab=files`)
  await expect(page).toHaveURL(/\/files\?source=material$/)
  await expect(page.getByRole('heading', { name: '我的文件', exact: true })).toBeVisible()
  // P0 has no persistence; a clear capability error is intentional, never a fake successful file list.
  await expect(page.getByRole('alert').filter({ hasText: '不可用' })).toBeVisible()
  await page.goto('/workspaces/ws-personal-nonexistent')
  await expect(page.getByText('工作空间不存在或你没有访问权限', { exact: true })).toBeVisible()
  await expect(page).toHaveURL(/\/c\/chats\/group\/ws-personal-nonexistent$/)
})
