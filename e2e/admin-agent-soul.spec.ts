import { expect, test } from '@playwright/test'

// P2-28：每个 P0 用例从同一份内存夹具开始，避免可变状态跨用例泄漏。
test.beforeEach(async ({ page }) => {
  await page.request.post('/api/testing/p0/reset')
})

const adminUrl = `http://localhost:${process.env.DSH_WORK_ADMIN_PORT ?? 4180}`

test('administrator creates an Agent from the first step without a dialog, then refines the generated SOUL.md', async ({ page }) => {
  const name = `Soul 文本助手 ${Date.now()}`
  await page.goto(`${adminUrl}/agents`)
  await page.getByRole('button', { name: '创建 Agent' }).click()

  // 没有创建弹窗：直接进入同一个配置页的第一步，五步横排。
  await expect(page).toHaveURL(/\/agents\/new$/)
  await expect(page.getByRole('dialog')).toHaveCount(0)
  const steps = page.getByRole('navigation', { name: '配置步骤' })
  await expect(steps.getByRole('button')).toHaveText([/基本信息/, /人格与规程/, /能力/, /谁能用/, /发布/])
  await expect(steps.getByRole('button', { name: /基本信息/ })).toHaveAttribute('aria-current', 'step')

  // 名称和说明没填时不能前进。
  await page.getByRole('button', { name: '下一步：人格与规程' }).click()
  await expect(page).toHaveURL(/\/agents\/new$/)

  await page.getByRole('textbox', { name: '名称' }).fill(name)
  await page.getByRole('textbox', { name: '说明' }).fill('根据用户直接提供的文本整理摘要和待确认信息。')
  await expect(page.getByTestId('agent-employee-preview')).toContainText(name)
  await page.getByRole('button', { name: '下一步：人格与规程' }).click()

  // 创建后换成 Agent 的地址；SOUL.md 已按名称与说明起草。
  await expect(page).toHaveURL(/\/agents\/agent-[0-9a-f]+\?section=soul$/)
  await expect(page.getByRole('heading', { name })).toBeVisible()
  const soul = page.getByRole('textbox', { name: 'SOUL.md' })
  await expect(soul).toHaveValue(new RegExp(`^# ${name}\\n\\n根据用户直接提供的文本整理摘要和待确认信息。`))
  await soul.fill('你是独立的文本整理 AI 员工。只处理用户当前提供的文字，明确列出摘要、依据和待确认事项；不猜测缺失信息。')
  await expect(page.getByTestId('draft-save-status')).toHaveText('已保存')

  await page.getByRole('button', { name: '下一步：能力' }).click()
  await expect(page).toHaveURL(/section=capabilities$/)
  const capabilities = page.getByRole('region', { name: '能力' })
  await expect(capabilities.getByRole('tab')).toHaveText([/Skill\s*0/, /MCP 连接\s*0/, /高级配置/, /模型/])
  // 新建 Agent 的能力开关默认全部开启。
  await capabilities.getByRole('tab', { name: /高级配置/ }).click()
  for (const toggle of await capabilities.getByRole('switch').all()) await expect(toggle).toBeChecked()
  await expect(capabilities.getByTestId('advanced-summary')).toContainText('能力全部开启')
})
