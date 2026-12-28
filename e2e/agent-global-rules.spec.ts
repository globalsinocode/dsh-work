import { expect, test, type APIRequestContext } from '@playwright/test'

// GR-P0（e2e/catalog/agents.md）：全局规则的新建、停用、排序与删除。P0 冒烟为内存数据，不证明执行会带上规则。
const adminUrl = `http://localhost:${process.env.DSH_WORK_ADMIN_PORT ?? 4180}`
const api = `${adminUrl}/api/admin/v1/agent-global-rules`

async function clear(request: APIRequestContext) {
  const { data } = await (await request.get(api)).json() as { data: { rules: Array<{ id: string }> } }
  for (const rule of data.rules) expect((await request.delete(`${api}/${rule.id}`)).ok()).toBe(true)
}

test.beforeEach(async ({ request }) => { await clear(request) })
test.afterEach(async ({ request }) => { await clear(request) })

test('平台管理员新建、停用、排序和删除全局规则', async ({ page }) => {
  await page.goto(`${adminUrl}/agents`)
  await page.getByRole('navigation', { name: '管理后台主导航' }).getByText('全局规则', { exact: true }).click()
  await expect(page).toHaveURL(/\/global-rules$/)
  await expect(page.getByText('暂无规则')).toBeVisible()

  for (const [name, content] of [['应用统一发布', '做应用交给应用开发专家。'], ['对外称呼', '第一次提到公司用全称。']]) {
    await page.getByRole('button', { name: '新建规则' }).click()
    const drawer = page.getByRole('dialog', { name: '新建规则' })
    await drawer.getByLabel('名称').fill(name!)
    await drawer.getByLabel('内容').fill(content!)
    await drawer.getByRole('button', { name: '保存' }).click()
    await expect(drawer).toBeHidden()
  }
  const rows = page.getByRole('region', { name: '全局规则' }).getByRole('listitem')
  await expect(rows).toHaveCount(2)
  await expect(page.getByLabel('已启用规则合计字数')).toHaveText('23 / 4000')

  await rows.nth(1).dragTo(rows.nth(0))
  await expect(rows.nth(0)).toContainText('对外称呼')
  // 移动后焦点留在手柄上，可以接着按方向键。
  await rows.nth(1).getByRole('button', { name: /^移动/ }).press('ArrowUp')
  await expect(rows.nth(0)).toContainText('应用统一发布')
  await expect(rows.nth(0).getByRole('button', { name: /^移动/ })).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(rows.nth(0)).toContainText('对外称呼')
  await rows.nth(0).getByRole('switch').locator('..').click()
  await expect(page.getByLabel('已启用规则合计字数')).toHaveText('12 / 4000')
  await page.reload()
  await expect(rows.nth(0)).toContainText('对外称呼')
  await expect(rows.nth(0).getByRole('switch')).not.toBeChecked()

  await rows.nth(0).getByText('对外称呼').click()
  await page.getByRole('dialog', { name: '编辑规则' }).getByRole('button', { name: '删除' }).click()
  await page.getByRole('dialog', { name: '删除“对外称呼”？' }).getByRole('button', { name: '删除' }).click()
  await expect(rows).toHaveCount(1)
})
