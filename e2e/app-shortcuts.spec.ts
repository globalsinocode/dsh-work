import { expect, test } from '@playwright/test'

/**
 * 个人应用目录（e2e/catalog/agents.md：APD-02，P0 浏览器冒烟）。
 * P0 冒烟后端为默认员工预置 2 条应用入口（team-signup 与 device-ledger），支持查询与移除。
 */

test.beforeEach(async ({ page }) => {
  await page.request.post('/api/testing/p0/reset')
})

test('APD-02: 宽屏显示应用入口、安全外链打开、移除最后一条后隐藏入口并自动回退', async ({ page }) => {
  await page.goto('/c/chats')
  const navigation = page.getByRole('navigation', { name: '协作模式主导航' })
  await expect(navigation.getByRole('button', { name: '应用' })).toBeVisible()

  await navigation.getByRole('button', { name: '应用' }).click()
  await expect(page).toHaveURL(/\/apps$/)
  await expect(page).toHaveTitle(/应用 · dsh-work/)
  await expect(page.getByRole('heading', { name: '应用', exact: true, level: 1 })).toBeVisible()

  const teamCard = page.locator('article[data-app-key="team-signup"]')
  const deviceCard = page.locator('article[data-app-key="device-ledger"]')
  await expect(teamCard).toBeVisible()
  await expect(deviceCard).toBeVisible()

  // 打开按钮必须为带安全属性的新标签页外链。
  const teamLink = teamCard.getByRole('link', { name: /^打开 / })
  await expect(teamLink).toHaveAttribute('target', '_blank')
  await expect(teamLink).toHaveAttribute('rel', 'noopener noreferrer')
  await expect(teamLink).toHaveAttribute('href', /^https?:\/\//)

  // 移除第一条：弹出确认框且说明不影响 Ferry 上的应用，移除后保留第二条。
  await teamCard.getByRole('button', { name: /^移除 / }).click()
  const confirmDialog = page.getByRole('dialog')
  await expect(confirmDialog).toContainText('不影响 Ferry 上的应用')
  await confirmDialog.getByRole('button', { name: '移除', exact: true }).click()
  await expect(teamCard).toHaveCount(0)
  await expect(deviceCard).toBeVisible()
  await expect(navigation.getByRole('button', { name: '应用' })).toBeVisible()

  // 移除最后一条：立即隐藏导航入口并自动回退到 /c/chats。
  await deviceCard.getByRole('button', { name: /^移除 / }).click()
  await page.getByRole('dialog').getByRole('button', { name: '移除', exact: true }).click()
  await expect(page).toHaveURL(/\/c\/chats$/)
  await expect(navigation.getByRole('button', { name: '应用' })).toHaveCount(0)

  // 无记录时直接访问 /apps 自动回退到宽屏 /c/chats。
  await page.goto('/apps')
  await expect(page).toHaveURL(/\/c\/chats$/)
})

test('APD-02: 窄屏“我的”页常用分组顶部显示应用入口，无记录直访 /apps 回退到“我的”', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 760 })
  await page.goto('/c/me')
  const navigation = page.getByRole('navigation', { name: '协作模式主导航' })
  await expect(navigation.getByRole('button')).toHaveText(['对话', '通讯录', '知识库', /我的/])

  const commonNav = page.getByRole('navigation', { name: '常用' })
  await expect(commonNav.getByRole('link').first()).toHaveAccessibleName('应用')
  await commonNav.getByRole('link', { name: '应用', exact: true }).click()
  await expect(page).toHaveURL(/\/apps$/)
  await expect(navigation.getByRole('button', { name: /^我的/ })).toHaveAttribute('aria-current', 'page')
  await expect(page.locator('article[data-app-key="team-signup"]')).toBeVisible()

  // 通过接口移除全部记录后，直接访问 /apps 自动回退到窄屏 /c/me 且隐藏入口。
  const list = await page.request.get('/api/workbench/v1/app-shortcuts')
  const body = await list.json() as { data?: { items: Array<{ id: string }> }; items?: Array<{ id: string }> }
  const items = body.data?.items ?? body.items ?? []
  for (const item of items) {
    const removed = await page.request.delete(`/api/workbench/v1/app-shortcuts/${encodeURIComponent(item.id)}`)
    expect(removed.ok()).toBeTruthy()
  }

  await page.goto('/apps')
  await expect(page).toHaveURL(/\/c\/me$/)
  await expect(page.getByRole('navigation', { name: '常用' }).getByRole('link', { name: '应用', exact: true })).toHaveCount(0)
})
