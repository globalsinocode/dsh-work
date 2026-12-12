import { expect, test, type Page } from '@playwright/test'

// KB-P0-01、KB-P0-02、KB-10（e2e/catalog/knowledge.md）：P0 冒烟服务的内存知识库，测试身份属于计划组（主）与采购组。
// 可见范围、WeKnora 转发与审计由 server/src/http/knowledge-api.integration.test.ts 覆盖。

async function useLevel(page: Page, level: 'view' | 'docs' | 'bases') {
  const response = await page.request.post('/api/testing/p0/knowledge-level', { data: { level } })
  expect(response.ok()).toBe(true)
}

test.beforeEach(async ({ page }) => {
  await page.request.post('/api/testing/p0/reset')
})

test('KB-P0-01: 知识库列表与详情按项目空间布局展示', async ({ page }) => {
  await page.goto('/workbench')
  const navigation = page.getByRole('navigation', { name: '员工工作台主导航' })
  await navigation.getByRole('button', { name: '知识库' }).click()
  await expect(page).toHaveURL(/\/knowledge$/)
  await expect(page.getByRole('heading', { name: '知识库', exact: true })).toBeVisible()
  // 4 个顶级库 + 1 个“上级库不可见”的顶层子库（KB-10 隐藏祖先 fixture）。
  await expect(page.getByRole('button', { name: /^打开知识库/ })).toHaveCount(5)
  await expect(page.getByText('5 个可查看的知识库')).toBeVisible()

  await page.getByRole('button', { name: '可管理' }).click()
  await expect(page.getByRole('button', { name: /^打开知识库/ })).toHaveCount(3)
  await page.getByRole('button', { name: '全部' }).click()
  await page.getByLabel('搜索知识库名称或归属部门').fill('供应链')
  await expect(page.getByRole('button', { name: /^打开知识库/ })).toHaveCount(1)
  await page.getByLabel('搜索知识库名称或归属部门').fill('')

  await page.getByRole('button', { name: '打开知识库 我的个人资料库' }).click()
  const personalInfo = page.getByLabel('知识库信息', { exact: true })
  await expect(personalInfo.getByText('我的个人库')).toBeVisible()
  await expect(page.getByRole('button', { name: '管理可见部门' })).toHaveCount(0)
  await page.goBack()

  await page.getByRole('button', { name: '打开知识库 计划组工作手册' }).click()
  await expect(page).toHaveURL(/\/knowledge\/kb-plan$/)
  const crumbs = page.getByRole('navigation', { name: '当前位置' })
  await expect(crumbs.getByRole('link', { name: '知识库' })).toBeVisible()
  await expect(crumbs.getByText('计划组工作手册')).toBeVisible()
  await expect(page.getByText('补货会议规则', { exact: true })).toBeVisible()
  await expect(page.getByRole('row', { name: /旧版补货口径/ }).getByText('解析失败')).toBeVisible()
  const info = page.getByLabel('知识库信息', { exact: true })
  await expect(info.getByText('知识库管理')).toBeVisible()
  await expect(info.getByText('管理员授予')).toBeVisible()

  await page.getByRole('button', { name: '解析中' }).click()
  await expect(page.getByRole('cell', { name: '排产计划模板说明', exact: true })).toBeVisible()
  await expect(page.getByText('补货会议规则', { exact: true })).toHaveCount(0)
})

test('KB-P0-01: 三种权限看到不同的操作', async ({ page }) => {
  await useLevel(page, 'view')
  await page.goto('/knowledge')
  await expect(page.getByRole('heading', { name: '知识库', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: '新建知识库' })).toHaveCount(0)
  await page.goto('/knowledge/kb-plan')
  await expect(page.getByText('补货会议规则', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: '上传文件' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: /^更多操作/ })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '管理可见部门' })).toHaveCount(0)
  await expect(page.getByLabel('知识库信息', { exact: true }).getByText('仅查看')).toBeVisible()

  await useLevel(page, 'docs')
  await page.reload()
  await expect(page.getByRole('button', { name: '上传文件' })).toBeVisible()
  await expect(page.getByRole('button', { name: '管理可见部门' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '删除知识库' })).toHaveCount(0)
  // 可见但归属其他部门的知识库只能查看。
  await page.goto('/knowledge/kb-supply')
  await expect(page.getByRole('cell', { name: '委外加工业务管理办法', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: '上传文件' })).toHaveCount(0)

  await useLevel(page, 'bases')
  await page.goto('/knowledge/kb-plan')
  await expect(page.getByRole('button', { name: '管理可见部门' })).toBeVisible()
  await expect(page.getByRole('button', { name: '删除知识库' })).toBeVisible()
})

test('KB-P0-01: 新建知识库、调整可见部门与删除', async ({ page }) => {
  await page.goto('/knowledge')
  await page.getByRole('button', { name: '新建知识库' }).click()
  const createDialog = page.getByRole('dialog', { name: '新建知识库' })
  await createDialog.getByLabel('名称').fill('采购组作业规范')
  await expect(createDialog.getByText('计划组及其下级部门')).toBeVisible()
  await expect(createDialog.getByText('权限不同的文档请放在不同的知识库里')).toBeVisible()
  await createDialog.getByRole('button', { name: '创建' }).click()
  await expect(page).toHaveURL(/\/knowledge\/kb-new-/)
  await expect(page.getByText('本库暂无直属文档，可从左侧选择子库')).toBeVisible()

  await page.getByRole('button', { name: '管理可见部门' }).click()
  const grantDialog = page.getByRole('dialog', { name: '可见部门' })
  await expect(grantDialog.getByText('你只能授给自己所属的部门')).toBeVisible()
  await grantDialog.getByRole('button', { name: '添加' }).click()
  await expect(grantDialog.getByText('当前可见部门：计划组（含下级）、采购组（含下级）')).toBeVisible()
  await grantDialog.getByRole('button', { name: '撤销采购组' }).click()
  await expect(grantDialog.getByText('当前可见部门：计划组（含下级）')).toBeVisible()
  await grantDialog.getByRole('button', { name: '完成' }).click()

  await page.getByRole('button', { name: '删除知识库' }).click()
  const confirm = page.getByRole('dialog', { name: '删除“采购组作业规范”' })
  await confirm.getByRole('textbox').fill('采购组作业规范')
  await confirm.getByRole('button', { name: '删除' }).click()
  await expect(page).toHaveURL(/\/knowledge$/)
  await expect(page.getByRole('button', { name: '打开知识库 采购组作业规范' })).toHaveCount(0)
})

test('KB-P0-02: 对话中添加与移除知识库', async ({ page }) => {
  await page.goto('/knowledge/kb-plan')
  await page.getByRole('button', { name: '用这个知识库提问' }).click()
  await expect(page).toHaveURL(/\/workbench\?.*knowledgeBase=kb-plan/)
  const chips = page.getByLabel('本对话检索的知识库')
  await expect(chips.getByText('计划组工作手册')).toBeVisible()

  await page.getByRole('button', { name: '添加知识库' }).click()
  const picker = page.getByRole('dialog', { name: '添加知识库' })
  await expect(picker.getByRole('checkbox', { name: '计划组工作手册' })).toBeChecked()
  // Element Plus 隐藏原生复选框，点击可见的标签文字。
  await picker.getByText('供应链制度库', { exact: true }).click()
  await expect(picker.getByRole('checkbox', { name: '供应链制度库' })).toBeChecked()
  await picker.getByRole('button', { name: '确定' }).click()
  await expect(chips.getByText('供应链制度库')).toBeVisible()

  await page.getByRole('button', { name: '移除知识库 计划组工作手册' }).click()
  await expect(chips.getByText('计划组工作手册')).toHaveCount(0)
  await expect(chips.getByText('供应链制度库')).toBeVisible()

  // 一期团队空间不提供添加入口。
  await page.goto('/workspaces/ws-supply?tab=conversation')
  await expect(page.getByLabel('对话输入')).toBeVisible()
  await expect(page.getByRole('button', { name: '添加知识库' })).toHaveCount(0)

  // B 协作模式：主导航有“知识库”，单聊输入框同样可以添加知识库。
  await page.goto('/workbench')
  await page.getByRole('button', { name: '切换模式' }).click()
  await page.getByRole('menuitem', { name: /协作模式/ }).click()
  await expect(page).toHaveURL(/\/c\/chats$/)
  await expect(page.getByRole('navigation', { name: '协作模式主导航' }).getByRole('button', { name: '知识库' })).toBeVisible()
  await page.goto('/c/chats/agent/dsh-work-assistant')
  await expect(page.getByRole('button', { name: '添加知识库' })).toBeVisible()
})

test('KB-10: 树形列表只显示根库与“上级库不可见”子库，父库带子库数', async ({ page }) => {
  await page.goto('/knowledge')
  await expect(page.getByRole('heading', { name: '知识库', exact: true })).toBeVisible()

  // 父库卡片汇总直属 4 + 子库 1；直接子库不进入顶层列表。
  const parentCard = page.getByRole('button', { name: '打开知识库 计划组工作手册' })
  await expect(parentCard).toContainText('子库 1')
  await expect(parentCard).toContainText('5 篇文档（含子库）')
  await expect(page.getByRole('button', { name: '打开知识库 计划组排产规范' })).toHaveCount(0)

  // 隐藏祖先的子库作为顶层展示并标注，但列表不泄露隐藏父库名称。
  const hiddenLeafCard = page.getByRole('button', { name: '打开知识库 销售报价审批规范' })
  await expect(hiddenLeafCard).toBeVisible()
  await expect(hiddenLeafCard).toContainText('上级库不可见')
  await expect(page.getByText('销售部内部政策库')).toHaveCount(0)
  await expect(page.getByText('销售合同评审办法')).toHaveCount(0)
})

test('KB-10: 父库详情目录树列出可见子库并可新建子库', async ({ page }) => {
  await page.goto('/knowledge/kb-plan')
  const crumbs = page.getByRole('navigation', { name: '当前位置' })
  await expect(crumbs.getByText('计划组工作手册')).toBeVisible()

  await page.getByRole('button', { name: '展开 计划组工作手册', exact: true }).click()
  await expect(page.getByRole('button', { name: '选择知识库 计划组排产规范', exact: true })).toBeVisible()
  // 父库可管理且真实深度允许：显示“新建子库”入口。
  const createChild = page.getByRole('button', { name: '新建子库' })
  await expect(createChild).toBeVisible()
  await createChild.click()

  const dialog = page.getByRole('dialog', { name: '新建子库' })
  await expect(dialog.getByText('计划组（继承父库，不可修改）')).toBeVisible()
  await expect(dialog.getByText(/子库独立授权，不继承父库可见部门/)).toBeVisible()
  await dialog.getByLabel('名称').fill('计划组班组排产规范')
  await dialog.getByRole('button', { name: '创建' }).click()
  await expect(page).toHaveURL(/\/knowledge\/kb-new-\d+$/)
  await expect(page.getByRole('navigation', { name: '当前位置' }).getByRole('link', { name: '计划组工作手册' })).toBeVisible()

  // 回到父库，展开目录后可见新建子库。
  await page.goto('/knowledge/kb-plan')
  await page.getByRole('button', { name: '展开 计划组工作手册', exact: true }).click()
  await expect(page.getByRole('button', { name: '选择知识库 计划组班组排产规范', exact: true })).toBeVisible()
})

test('KB-10: 隐藏祖先下按 canCreateChild 隐藏“新建子库”', async ({ page }) => {
  await page.goto('/knowledge/kb-hidden-leaf')
  const info = page.getByLabel('知识库信息', { exact: true })
  await expect(info.getByText('上级库不可见')).toBeVisible()
  // 可见 depth 为 0，但真实深度已是 2：入口只能用服务端 canCreateChild 判断。
  await expect(page.getByRole('navigation', { name: '知识库目录' })).toBeVisible()
  await expect(page.getByRole('button', { name: '新建子库' })).toHaveCount(0)
})

test('KB-10: 添加知识库选择器树形展开，选择父库时检索其可见子库', async ({ page }) => {
  await page.goto('/knowledge/kb-plan')
  await page.getByRole('button', { name: '用这个知识库提问' }).click()
  await expect(page).toHaveURL(/\/workbench\?.*knowledgeBase=kb-plan/)

  await page.getByRole('button', { name: '添加知识库' }).click()
  const picker = page.getByRole('dialog', { name: '添加知识库' })
  // D2：选择父库时展开当前可见子库；D1 的“仅直选”文案不再出现。
  await expect(picker.getByText('选择父库时将同时检索其可见子库（最多 20 个可见知识库）')).toBeVisible()
  await expect(picker.getByText('当前仅检索所选知识库；选择子库需单独添加')).toHaveCount(0)
  await expect(picker.getByRole('button', { name: '展开 计划组工作手册 的子库' })).toBeVisible()

  // 展开父库可看到可见子库，并可与父库一起作为独立直选库勾选。
  await picker.getByRole('button', { name: '展开 计划组工作手册 的子库' }).click()
  await expect(picker.getByRole('checkbox', { name: '计划组工作手册' })).toBeChecked()
  await picker.getByText('计划组排产规范', { exact: true }).click()
  await expect(picker.getByRole('checkbox', { name: '计划组排产规范' })).toBeChecked()
  await picker.getByRole('button', { name: '确定' }).click()

  const chips = page.getByLabel('本对话检索的知识库')
  await expect(chips.getByText('计划组工作手册')).toBeVisible()
  await expect(chips.getByText('计划组排产规范')).toBeVisible()
})


test('KB-12: 左树选择、面包屑与右侧直属文档一致，前进后退保持位置', async ({ page }) => {
  await page.goto('/knowledge/kb-plan')
  await expect(page.getByRole('heading', { name: '计划组工作手册 · 本库文档' })).toBeVisible()
  await expect(page.getByText('本库直属 4 篇 / 含子库共 5 篇')).toBeVisible()
  await page.getByRole('button', { name: '展开 计划组工作手册', exact: true }).click()
  await page.getByRole('button', { name: '选择知识库 计划组排产规范', exact: true }).click()
  await expect(page.getByRole('heading', { name: '计划组排产规范 · 本库文档' })).toBeVisible()
  await expect(page.getByText('上传到：计划组工作手册 / 计划组排产规范')).toBeVisible()
  await expect(page.getByRole('cell', { name: '班组交接规范', exact: true })).toBeVisible()
  await expect(page.getByText('补货会议规则', { exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '选择知识库 计划组排产规范', exact: true })).toHaveAttribute('aria-current', 'page')
  await page.goBack()
  await expect(page.getByRole('heading', { name: '计划组工作手册 · 本库文档' })).toBeVisible()
  await page.goForward()
  await expect(page.getByRole('heading', { name: '计划组排产规范 · 本库文档' })).toBeVisible()
  await page.getByRole('button', { name: '预览', exact: true }).click()
  await expect(page.getByRole('dialog').getByText('所在位置：计划组工作手册 / 计划组排产规范')).toBeVisible()
})

test('KB-12: 窄屏通过目录抽屉切换子库', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/knowledge/kb-plan')
  await page.getByRole('button', { name: '知识库目录', exact: true }).click()
  const drawer = page.getByRole('dialog', { name: '知识库目录', exact: true })
  await drawer.getByRole('button', { name: '展开 计划组工作手册', exact: true }).click()
  await drawer.getByRole('button', { name: '选择知识库 计划组排产规范', exact: true }).click()
  await expect(drawer).toBeHidden()
  await expect(page.getByRole('heading', { name: '计划组排产规范 · 本库文档' })).toBeVisible()
})

test('KB-13: 已完成文档抽样警告不阻断浏览，未知文档不误标', async ({ page }) => {
  await page.goto('/knowledge/kb-plan')
  const suspect = page.getByRole('row', { name: /补货会议规则/ })
  await expect(suspect.getByText('疑似无可检索文本')).toBeVisible()
  await expect(suspect.getByText('已完成', { exact: true })).toBeVisible()
  await suspect.getByText('疑似无可检索文本').hover()
  await expect(page.getByText('抽查的分块未发现足够正文，可能是扫描件。请联系管理员检查 OCR，或上传可复制文字的版本。')).toBeVisible()
  await expect(page.getByRole('row', { name: /需求预测评审流程/ }).getByText('疑似无可检索文本')).toHaveCount(0)
  await suspect.getByRole('button', { name: '预览', exact: true }).click()
  await expect(page.getByRole('dialog')).toBeVisible()
})
