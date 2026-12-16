import { expect, test, type Page } from '@playwright/test'

// UO-E2E-02、UO-E2E-03（e2e/catalog/admin-platform.md，取代 OBS-E2E-04 的页面部分）：精简后的运营概览与“运行治理 › 员工使用”。
// P0 冒烟数据为确定性内存数据（server/src/testing/p0-smoke/usage-analytics-service.ts），不代表真实统计口径。
const adminUrl = `http://localhost:${process.env.DSH_WORK_ADMIN_PORT ?? 4180}`
const workbenchUrl = `http://localhost:${process.env.DSH_WORK_WORKBENCH_PORT ?? 4174}`

async function pickDepartment(page: Page, name: string) {
  await page.getByRole('combobox', { name: '筛选部门' }).press('Enter')
  await page.getByRole('option', { name }).click()
}

test('administrator reads the slimmed usage overview with terminals', async ({ page }) => {
  await page.goto(`${adminUrl}/overview`)
  const metrics = page.getByRole('region', { name: '核心指标' })
  await expect(metrics.getByText('共 105 个账号，覆盖 76%')).toBeVisible()
  for (const label of ['活跃员工', '日均活跃', '新建对话', '运行成功率']) await expect(metrics.getByText(label, { exact: true })).toBeVisible()
  await expect(metrics.getByText(/^用过钉钉 \d+ 人$/)).toBeVisible()
  await expect(metrics.getByText('Token 消耗')).toHaveCount(0)
  await expect(page.getByText('运行失败原因')).toHaveCount(0)
  await expect(page.getByRole('region', { name: '员工明细' })).toHaveCount(0)

  const trend = page.getByRole('region', { name: '每日趋势' })
  const chart = trend.getByRole('img', { name: /^每日活跃员工与运行数，.+共 30 天/ })
  await expect(chart).toBeVisible()
  await expect(trend.getByText('活跃员工（人，左轴）')).toBeVisible()
  await expect(trend.getByText('运行数（次，右轴）')).toBeVisible()
  await expect(trend.getByText(/^\d{4}-\d{2}-\d{2}$/).first()).toBeVisible()
  await chart.hover()
  const tooltip = trend.getByRole('status')
  await expect(tooltip).toContainText(/\d{4}-\d{2}-\d{2}/)
  await expect(tooltip).toContainText(/活跃员工 \d+ 人/)
  await expect(tooltip).toContainText(/运行数 \d+ 次/)
  await expect(trend.getByText(/定时任务 \d+%/)).toBeVisible()

  await page.getByRole('radio', { name: '近 7 天' }).check({ force: true })
  await expect(trend.getByRole('img', { name: /共 7 天/ })).toBeVisible()

  await expect(page.getByRole('region', { name: 'AI 同事使用排行' }).getByText('合同审阅助手')).toBeVisible()
  await expect(page.getByRole('region', { name: '部门覆盖' }).getByText('行政部')).toBeVisible()
  const terminals = page.getByRole('region', { name: '终端分布' })
  for (const name of ['电脑浏览器', '钉钉电脑端', '钉钉手机端', '手机浏览器', '安卓 App']) await expect(terminals.getByRole('listitem', { name: new RegExp(`^${name}：`) })).toBeVisible()
  await expect(terminals.getByText(/按计划自动执行的项目任务共 [\d,]+ 次运行不来自终端/)).toBeVisible()

  const more = page.getByRole('region', { name: '更多统计' })
  await expect(more.getByText('页面访问排行', { exact: true }).last()).toBeHidden()
  await more.getByRole('button', { name: /更多统计/ }).click()
  await expect(more.getByRole('button', { name: /更多统计/ })).toHaveAttribute('aria-expanded', 'true')
  await expect(more.getByText('项目空间')).toBeVisible()

  await metrics.getByRole('link', { name: /^运行成功率 .*在错误记录中查看运行问题$/ }).click()
  await expect(page).toHaveURL(`${adminUrl}/error-records?view=runs&range=7d`)
  await expect(page.getByRole('radio', { name: '近 7 天' })).toBeChecked()
})

test('administrator reviews people in employee usage and jumps to their sessions', async ({ page }) => {
  await page.goto(`${adminUrl}/overview`)
  await page.getByRole('navigation', { name: '管理后台主导航' }).getByRole('button', { name: '员工使用' }).click()
  await expect(page).toHaveURL(`${adminUrl}/employee-usage`)
  const people = page.getByRole('region', { name: '员工列表' })
  for (const column of ['员工', '部门', '最近活跃', '活跃天数', '对话', '运行（成功率）', '常用 AI 同事']) await expect(people.getByRole('columnheader', { name: column, exact: true })).toBeVisible()
  await expect(people.getByRole('columnheader', { name: 'Token' })).toHaveCount(0)
  await page.getByRole('radio', { name: '近 7 天' }).check({ force: true })
  await expect(page.getByRole('radio', { name: '近 7 天' })).toBeChecked()
  await expect(people.getByRole('button', { name: '查看 林岚 的使用详情' })).toBeVisible()
  await page.getByRole('radio', { name: '近 30 天' }).check({ force: true })

  await pickDepartment(page, '财务部')
  await expect(people.getByRole('button', { name: '查看 周航 的使用详情' })).toBeVisible()
  await expect(people.getByRole('button', { name: '查看 林岚 的使用详情' })).toHaveCount(0)
  await people.getByRole('tab', { name: /期间内未使用/ }).click()
  await expect(people.getByRole('cell', { name: '吴婷' })).toBeVisible()
  await expect(people.getByRole('cell', { name: '从未使用' })).toBeVisible()
  await people.getByRole('tab', { name: /期间活跃/ }).click()

  await pickDepartment(page, '华东销售部')
  await people.getByRole('textbox', { name: '按姓名搜索员工' }).fill('马')
  await expect(people.getByRole('button', { name: '查看 林岚 的使用详情' })).toHaveCount(0)
  await expect(people.getByRole('button', { name: '查看 马骏 的使用详情' })).toBeVisible()
  await people.getByRole('textbox', { name: '按姓名搜索员工' }).fill('林')
  await people.getByRole('button', { name: '查看 林岚 的使用详情' }).click()

  const drawer = page.getByRole('dialog', { name: '员工使用详情' })
  await expect(drawer.getByText('华东销售部 · 最近活跃')).toBeVisible()
  await expect(drawer.getByText('Token', { exact: true })).toBeVisible()
  await expect(drawer.getByText('常访问页面', { exact: true })).toBeVisible()
  const terminalUse = drawer.getByRole('region', { name: '终端使用' })
  await expect(terminalUse.getByText('电脑浏览器')).toBeVisible()
  await expect(terminalUse.getByText(/\d+ 次 · \d+%/).first()).toBeVisible()
  const daily = drawer.getByRole('region', { name: '每日运行' })
  await expect(daily.getByRole('img', { name: /该员工每日运行与失败次数.+共 30 天/ })).toBeVisible()
  await expect(daily.getByText('其中失败')).toBeVisible()
  await expect(drawer.getByRole('region', { name: '功能分布' }).getByText('个人对话')).toBeVisible()

  await drawer.getByRole('link', { name: /在 Session 列表查看 林岚 的会话/ }).click()
  await expect(page).toHaveURL(`${adminUrl}/sessions?user=U10086`)
  await expect(page.getByText('员工：林岚')).toBeVisible()
  await page.getByRole('button', { name: '清除员工筛选：林岚' }).click()
  await expect(page).toHaveURL(`${adminUrl}/sessions`)
  await expect(page.getByText('员工：林岚')).toHaveCount(0)
})

test('an administrator without ops access neither sees nor opens employee usage', async ({ page }) => {
  await page.context().addCookies([{ name: 'dsh_test_admin_identity', value: 'knowledge-admin', url: adminUrl }])
  await page.goto(`${adminUrl}/knowledge`)
  await expect(page.getByRole('navigation', { name: '管理后台主导航' }).getByRole('button', { name: '员工使用', exact: true })).toHaveCount(0)
  await page.goto(`${adminUrl}/employee-usage`)
  await expect(page.getByText('无权访问“运营”')).toBeVisible()
})

test('workbench records page views by route name only', async ({ page }) => {
  const bodies: string[] = []
  await page.route('**/auth/workbench/page-views', async route => {
    bodies.push(route.request().postDataBuffer()?.toString('utf8') ?? '')
    await route.continue()
  })
  await page.goto(`${workbenchUrl}/c/chats`)
  await expect(page.getByRole('navigation').first()).toBeVisible()
  await expect.poll(() => bodies.length, { timeout: 15_000 }).toBeGreaterThan(0)
  const body = JSON.parse(bodies[0]!) as { app: string; views: Array<{ page: string; inDingtalk: boolean }> }
  expect(body.app).toBe('workbench')
  expect(body.views).toContainEqual({ page: 'collab-chats', inDingtalk: false })
  expect(bodies[0]).not.toContain('http')
})
