import { expect, test } from '@playwright/test'

// KB-ADM-P0（e2e/catalog/knowledge.md）：P0 冒烟服务的内存数据，测试身份为平台管理员。加密凭据、权限与
// WeKnora 转发由 server/src/http/knowledge-admin-api.integration.test.ts 覆盖。

const adminUrl = `http://localhost:${process.env.DSH_WORK_ADMIN_PORT ?? 4180}`

test.beforeEach(async ({ page }) => {
  await page.request.post('/api/testing/p0/reset')
})

test('KB-ADM-P0: 企业知识库在独立分组中，列出部门库并标出需要处理的', async ({ page }) => {
  await page.goto(`${adminUrl}/overview`)
  await page.getByRole('navigation', { name: '管理后台主导航' }).getByRole('button', { name: '企业知识库' }).click()
  await expect(page).toHaveURL(`${adminUrl}/knowledge`)
  await expect(page.getByText('知识库', { exact: true }).first()).toBeVisible()
  const summary = page.getByRole('region', { name: '企业知识库概况' })
  await expect(summary).toContainText('已启用')
  await expect(summary).toContainText('需要处理')

  // 普通列表只展示部门库：6 个部门库（含“计划组工作手册”下的可见子库），个人库与 deleting 占位不在这里。
  const baseRows = page.locator('#pane-bases .el-table__body tr')
  await expect(baseRows).toHaveCount(6)
  await expect(baseRows.filter({ hasText: '我的个人资料库' })).toHaveCount(0)
  await expect(baseRows.filter({ hasText: '旧版供应商手册' })).toHaveCount(0)
  // D1 树：子库排在父库之后，“上级”列显示父库名称。
  await expect(page.getByRole('row', { name: /计划组排产规范/ })).toContainText('计划组工作手册')
  await expect(page.getByRole('row', { name: /旧版质量手册/ })).toContainText('已删除')
  await expect(page.getByRole('row', { name: /旧版质量手册/ })).toContainText('无人可见')
  await expect(page.getByRole('row', { name: /销售话术库/ })).toContainText('需重建')
  // 功能规则第 11 节：WeKnora 中被配置了摘要模型的知识库标出。
  await expect(page.getByRole('row', { name: /销售话术库/ })).toContainText('已配置摘要模型')
  // 功能规则第 11 节：最近一次检索的重排序失败时，明确本次不使用检索结果。
  await expect(page.getByText(/重排序模型不可用，本次不使用检索结果/).first()).toBeVisible()

  // 个人库只出现在平台管理员的“个人库（治理）”视图。
  await page.getByRole('tab', { name: '个人库（治理）' }).click()
  const personalRow = page.locator('#pane-personal').getByRole('row', { name: /我的个人资料库/ })
  await expect(personalRow).toContainText('个人库')
  await expect(personalRow).toContainText('林岚')
  await expect(personalRow).not.toContainText('无可见部门')
  await expect(personalRow).not.toContainText('归属部门已删除')
  await expect(personalRow.getByRole('button', { name: '转为部门库' })).toBeVisible()

  // deleting 删除占位只出现在“删除对账”视图，且只能受控对账。
  await page.getByRole('tab', { name: '删除对账' }).click()
  const deletingRow = page.locator('#pane-reconcile').getByRole('row', { name: /旧版供应商手册/ })
  await expect(deletingRow).toContainText('删除处理中')
  await expect(deletingRow.getByRole('button', { name: '对账收敛' })).toBeVisible()
  await expect(deletingRow.getByRole('button', { name: '恢复' })).toBeDisabled()

  await page.getByRole('tab', { name: '全部知识库' }).click()
  await page.getByRole('radio', { name: '需要处理' }).click({ force: true })
  await expect(baseRows).toHaveCount(2)
})

test('KB-14-P0: health dashboard shows circuit state and scoped process counters', async ({ page }) => {
  await page.goto(`${adminUrl}/knowledge`)
  const dashboard = page.getByRole('region', { name: '检索健康看板' })
  await expect(dashboard).toContainText('熔断中，等待探测')
  await expect(dashboard).toContainText('6 / 3 / 2')
  await dashboard.getByRole('button', { name: '刷新健康状态' }).click()
  await expect(dashboard).toContainText('当前进程连接统计')
})

test('KB-ADM-P0: 可见部门授给全公司、撤销，授给指定人员，修改归属部门，新建与删除', async ({ page }) => {
  await page.goto(`${adminUrl}/knowledge`)
  // 用行首名称锚定父库：子库行的“上级”列也会出现“计划组工作手册”，不能用子串匹配。
  const planRow = page.getByRole('row', { name: /^计划组工作手册/ })
  await planRow.getByRole('button', { name: '可见范围' }).click()
  const grants = page.getByRole('dialog', { name: /可见范围/ })
  await grants.getByLabel('添加部门').click()
  await page.getByRole('option', { name: '全公司（根部门）' }).click()
  await grants.getByRole('button', { name: '添加' }).click()
  await expect(grants.getByText('全公司', { exact: true })).toBeVisible()
  await grants.getByRole('button', { name: '撤销计划组（含下级）' }).click()
  await expect(grants.getByText('计划组（含下级）')).toHaveCount(0)
  // VIS-03：在部门之外授给指定人员。
  await grants.getByTestId('visibility-some').click()
  await grants.getByLabel('添加人员').click()
  await page.getByRole('option', { name: /张伟/ }).click()
  await grants.getByRole('button', { name: '保存' }).click()
  await expect(grants.getByTestId('visibility-chosen-user')).toContainText('张伟')
  await grants.getByRole('button', { name: '完成' }).click()
  await expect(planRow).toContainText('全公司')
  await expect(planRow).toContainText('张伟')

  await page.getByRole('row', { name: /旧版质量手册/ }).getByRole('button', { name: '归属部门' }).click()
  const owner = page.getByRole('dialog', { name: '修改归属部门' })
  await owner.getByLabel('归属部门').click()
  await page.getByRole('option', { name: '综合管理部' }).click()
  await owner.getByRole('button', { name: '保存' }).click()
  await expect(page.getByRole('row', { name: /旧版质量手册/ })).not.toContainText('已删除')

  await page.getByRole('button', { name: '新建知识库' }).click()
  const create = page.getByRole('dialog', { name: '新建知识库' })
  await create.getByLabel('名称').fill('全员安全制度')
  await create.getByLabel('归属部门').click()
  await page.getByRole('option', { name: '综合管理部' }).click()
  await expect(create.getByText(/嵌入模型使用当前配置（5d0f6c2a-7b1e-4c3d-9a8e-2f4b6d8c1a90）/)).toBeVisible()
  await create.getByRole('button', { name: '创建' }).click()
  await expect(page.getByRole('row', { name: /全员安全制度/ })).toContainText('综合管理部（含下级）')

  await page.getByRole('row', { name: /全员安全制度/ }).getByRole('button', { name: '删除' }).click()
  const confirm = page.getByRole('dialog', { name: '删除“全员安全制度”' })
  await confirm.getByRole('textbox').fill('全员安全制度')
  await confirm.getByRole('button', { name: '删除' }).click()
  await expect(page.getByRole('row', { name: /全员安全制度/ })).toHaveCount(0)
})

test('KB-ADM-P0: 为知识库指定维护人（功能规则第 11 节，RO8）', async ({ page }) => {
  await page.goto(`${adminUrl}/knowledge`)
  const row = page.getByRole('row', { name: /^计划组工作手册/ })
  await expect(row).toContainText('未设置')
  await row.getByRole('button', { name: '维护人' }).click()
  const dialog = page.getByRole('dialog', { name: /维护人/ })
  await dialog.getByLabel('维护人').fill('张伟')
  await page.getByRole('option', { name: /张伟/ }).click()
  await dialog.getByRole('heading', { name: /维护人/ }).click()
  await expect(page.getByRole('option', { name: /张伟/ })).toBeHidden()
  await dialog.getByRole('button', { name: '保存' }).click()
  await expect(dialog).toBeHidden()
  await expect(row).toContainText('张伟')
  await expect(row).not.toContainText('未设置')
})

test('KB-ADM-P0: 连接配置只显示 Key 末四位，修改嵌入模型与停用时给出提示', async ({ page }) => {
  await page.goto(`${adminUrl}/knowledge`)
  await page.getByRole('tab', { name: '连接配置' }).click()
  await expect(page.getByText('•••• 7f3a')).toBeVisible()
  await expect(page.getByLabel('新的 API Key')).toHaveCount(0)
  // 改了地址：已保存的 Key 不会发往新地址，自动要求重新填写。
  await page.getByLabel('WeKnora 地址').fill('https://weknora-new.internal.example.com')
  await expect(page.getByText('更换地址须重新填写 API Key：已保存的 Key 不会发往新地址。')).toBeVisible()
  await expect(page.getByLabel('新的 API Key')).toBeVisible()
  await page.getByLabel('WeKnora 地址').fill('https://weknora.internal.example.com')

  await page.getByLabel('统一嵌入模型 ID').fill('bge-m3-v2')
  await expect(page.getByText(/现有 6 个知识库仍按原模型检索/)).toBeVisible()
  // 功能规则第 11 节：填成模型名称时当场提示，保存前再确认一次。
  await expect(page.getByText('这看起来不是 WeKnora 的模型 ID（应为 UUID，不是模型名称）。')).toBeVisible()
  await page.getByRole('button', { name: '保存' }).click()
  const confirmModel = page.getByRole('dialog', { name: '确认保存连接配置' })
  await expect(confirmModel).toContainText('看起来不是 WeKnora 的模型 ID')
  await confirmModel.getByRole('button', { name: '返回修改' }).click()
  await expect(page.getByLabel('统一嵌入模型 ID')).toHaveValue('bge-m3-v2')
  await page.getByLabel('统一嵌入模型 ID').fill('5d0f6c2a-7b1e-4c3d-9a8e-2f4b6d8c1a90')
  // Element Plus 隐藏原生复选框，点击可见的标签文字。
  await page.getByText('启用企业知识库', { exact: true }).click()
  await expect(page.getByText(/停用后：员工端不显示/)).toBeVisible()

  await page.getByRole('button', { name: '测试连接' }).click()
  await expect(page.getByText('连接正常：地址与 API Key 可用。')).toBeVisible()
  const health = page.getByRole('complementary', { name: '健康状态' })
  await expect(health).toContainText('128 次')
})

test('KB-ADM-06: 校验嵌入模型给出可用或解析失败的结果，不保存配置', async ({ page }) => {
  await page.goto(`${adminUrl}/knowledge`)
  await page.getByRole('tab', { name: '连接配置' }).click()
  const verify = page.getByRole('button', { name: '校验嵌入模型' })
  await page.getByLabel('统一嵌入模型 ID').fill('')
  await expect(verify).toBeDisabled()

  await page.getByLabel('统一嵌入模型 ID').fill('5d0f6c2a-7b1e-4c3d-9a8e-2f4b6d8c1a90')
  await verify.click()
  await expect(page.getByText('嵌入模型可用：已用它解析了一份测试文本。')).toBeVisible()

  // 改了模型 ID：旧结果不再适用，随即清除。
  await page.getByLabel('统一嵌入模型 ID').fill('bge-m3')
  await expect(page.getByText('嵌入模型可用：已用它解析了一份测试文本。')).toHaveCount(0)
  await verify.click()
  await expect(page.getByText(/嵌入模型不可用：测试文本解析失败（model not found）。常见原因是填了模型名称而不是模型 ID。/)).toBeVisible()

  // 校验不保存：重新打开页面仍是已保存的模型。
  await page.reload()
  await page.getByRole('tab', { name: '连接配置' }).click()
  await expect(page.getByLabel('统一嵌入模型 ID')).toHaveValue('5d0f6c2a-7b1e-4c3d-9a8e-2f4b6d8c1a90')
})

test('KB-ADM-P0: 更换 WeKnora 地址后原有知识库标为原连接已更换，可逐个恢复（功能规则第 11 节）', async ({ page }) => {
  await page.goto(`${adminUrl}/knowledge`)
  await page.getByRole('tab', { name: '连接配置' }).click()
  await page.getByLabel('WeKnora 地址').fill('https://weknora-new.internal.example.com')
  await expect(page.getByText(/现有 6 个知识库将标为“原连接已更换”/)).toBeVisible()
  await page.getByLabel('新的 API Key').fill('new-weknora-key-1234')
  await page.getByRole('button', { name: '保存' }).click()
  const confirm = page.getByRole('dialog', { name: '确认保存连接配置' })
  await expect(confirm).toContainText('现有 6 个知识库属于原地址')
  await confirm.getByRole('button', { name: '仍然保存' }).click()
  await expect(page.getByText('连接配置已保存')).toBeVisible()

  await page.getByRole('tab', { name: '全部知识库' }).click()
  const row = page.getByRole('row', { name: /^计划组工作手册/ })
  await expect(row).toContainText('原连接已更换')
  await row.getByRole('button', { name: '恢复' }).click()
  await expect(row).not.toContainText('原连接已更换')
  await expect(row.getByRole('button', { name: '恢复' })).toHaveCount(0)
})
