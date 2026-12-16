import { expect, test } from '@playwright/test'

// P2-28：每个 P0 用例从同一份内存夹具开始，避免可变状态跨用例泄漏。
test.beforeEach(async ({ page }) => {
  await page.request.post('/api/testing/p0/reset')
})

const adminUrl = `http://localhost:${process.env.DSH_WORK_ADMIN_PORT ?? 4180}`

test('Agent configuration autosaves AGENTS.md, Skill and MCP choices; reopening keeps them', async ({ page }) => {
  const name = `能力范围浏览器验证 ${Date.now()}`
  const procedures = '先核对任务目标与已授权资料，再选择必要的工具；完成后列出可验证的结果和未解决事项。'
  await page.goto(`${adminUrl}/agents/new`)
  await page.getByRole('textbox', { name: '名称' }).fill(name)
  await page.getByRole('textbox', { name: '说明' }).fill('用于验证 Agent 定义、工作规程和外部 MCP 使用范围的页面流程。')
  await page.getByRole('textbox', { name: '示例问题 1' }).fill('请核对本周的待办事项')
  await page.getByRole('button', { name: '下一步：人格与规程' }).click()
  await expect(page.getByRole('heading', { name })).toBeVisible()
  await expect(page).toHaveURL(/\/agents\/agent-[0-9a-f]+\?section=soul$/)
  const agentUrl = page.url().replace(/\?.*$/, '')
  const status = page.getByTestId('draft-save-status')

  // 不合法的内容不保存，修正后自动保存。
  const procedureBox = page.getByRole('textbox', { name: 'AGENTS.md' })
  await procedureBox.fill('太短')
  await expect(status).toHaveText('内容不完整，未保存')
  await expect(page.getByText('AGENTS.md 填写后至少需要 20 个字符')).toBeVisible()
  await procedureBox.fill(procedures)
  await expect(status).toHaveText('已保存')

  await page.getByRole('navigation', { name: '配置步骤' }).getByRole('button', { name: /能力/ }).click()
  const capabilities = page.getByRole('region', { name: '能力' })

  // Skill：勾选列表 + 已选清单。
  const skills = capabilities.getByTestId('picker-Skill')
  // Element Plus 把真实勾选框视觉隐藏，点击可见的行标签；状态仍按可访问的 checkbox 断言。
  await skills.locator('label.el-checkbox', { has: page.getByRole('checkbox', { name: '订单分析' }) }).first().click()
  await expect(skills.getByRole('checkbox', { name: '订单分析' }).first()).toBeChecked()
  await expect(skills.getByTestId('picker-chosen-Skill')).toHaveText([/订单分析/])
  await expect(capabilities.getByRole('tab', { name: /Skill/ })).toContainText('1')
  await expect(status).toHaveText('已保存')

  // MCP 单独一块：勾选后出现在已选清单，可查看工具。
  await capabilities.getByRole('tab', { name: /MCP 连接/ }).click()
  const mcp = capabilities.getByTestId('picker-MCP')
  await mcp.getByPlaceholder('搜索 MCP 或系统名').fill('企业知识')
  await mcp.locator('label.el-checkbox', { has: page.getByRole('checkbox', { name: '企业知识 MCP' }) }).first().click()
  await expect(mcp.getByTestId('picker-chosen-MCP')).toHaveText([/企业知识 MCP/])
  await mcp.getByRole('button', { name: '查看 企业知识 MCP 的工具' }).click()
  const tools = page.getByRole('dialog', { name: '工具清单 · 企业知识 MCP' })
  await expect(tools).toContainText('搜索当前身份可访问的企业知识')
  await tools.getByText('输入 Schema').click()
  await expect(tools.getByText('"type"')).toBeVisible()
  await tools.getByRole('button', { name: 'Close this dialog' }).click()
  await expect(status).toHaveText('已保存')

  // 高级配置：关闭读取网页（新建时默认开启），运行限制直接可改。
  await capabilities.getByRole('tab', { name: /高级配置/ }).click()
  const webFetch = capabilities.getByRole('switch', { name: '允许读取网页' })
  await expect(webFetch).toBeChecked()
  // Element Plus 把真实开关输入框视觉隐藏，点击可见的开关本体；状态仍按可访问的 switch 断言。
  await capabilities.getByTestId('agent-capability-web-fetch-switch').click()
  await expect(webFetch).not.toBeChecked()
  await expect(capabilities.getByRole('spinbutton', { name: '超时（秒）' })).toBeVisible()
  await expect(status).toHaveText('已保存')

  // 从列表重新打开，保存结果回显。
  await page.getByRole('button', { name: '返回 Agent 列表' }).click()
  await page.getByRole('row', { name: new RegExp(name) }).getByRole('button', { name: '配置' }).click()
  await expect(page).toHaveURL(new RegExp(`${agentUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\?section=basic$`))
  await expect(page.getByRole('textbox', { name: '示例问题 1' })).toHaveValue('请核对本周的待办事项')
  await page.getByRole('navigation', { name: '配置步骤' }).getByRole('button', { name: /人格与规程/ }).click()
  await expect(page.getByRole('textbox', { name: 'AGENTS.md' })).toHaveValue(procedures)
  await page.getByRole('navigation', { name: '配置步骤' }).getByRole('button', { name: /能力/ }).click()
  const reopened = page.getByRole('region', { name: '能力' })
  await expect(reopened.getByTestId('picker-chosen-Skill')).toHaveText([/订单分析/])
  await expect(reopened.getByRole('tab', { name: /MCP 连接/ })).toContainText('1')
  await reopened.getByRole('tab', { name: /高级配置/ }).click()
  await expect(reopened.getByRole('switch', { name: '允许读取网页' })).not.toBeChecked()
})
