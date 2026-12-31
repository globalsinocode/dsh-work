import { expect, test, type Page } from '@playwright/test'

/**
 * 员工端协作模式（e2e/catalog/collab-mode.md，P0 浏览器冒烟）。2026-12 工作模式（A）下线，
 * 员工端只有协作模式，A 的地址只保留为跳转。
 */

test.beforeEach(async ({ page }) => {
  await page.request.post('/api/testing/p0/reset')
})

/** SKC-04：冒烟数据中的 Skill 创建专家默认停用，经管理端接口启用（冒烟服务只有一个测试身份）。 */
async function enableSkillCreator(page: Page) {
  const enabled = await page.request.patch('/api/admin/v1/agents/skill-creator/status', { data: { status: 'published' } })
  expect(enabled.ok()).toBeTruthy()
}

async function switchToCollab(page: Page) {
  await page.goto('/c/chats')
  await expect(page.getByRole('navigation', { name: '协作模式主导航' })).toBeVisible()
}

/** 浏览器窄屏（≤820px）与钉钉窄屏使用同一套布局与导航。 */
async function openNarrow(page: Page, width = 375, height = 760) {
  await page.setViewportSize({ width, height })
  await page.goto('/c/chats')
  await expect(page).toHaveURL(/\/c\/chats$/)
}

test('MODE-E2E-01: employees land in the collaboration shell and there is no mode switch', async ({ page }) => {
  await page.goto('/')
  await expect(page).toHaveURL(/\/c\/chats$/)
  await expect(page.getByRole('navigation', { name: '协作模式主导航' })).toBeVisible()
  await expect(page.getByRole('navigation', { name: '员工工作台主导航' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '切换模式' })).toHaveCount(0)
})

test('MODE-E2E-03: collaboration shell has primary entries and an avatar menu for shared pages', async ({ page }) => {
  await switchToCollab(page)
  const navigation = page.getByRole('navigation', { name: '协作模式主导航' })
  // 宽屏图标栏只显示图标：入口名称在可访问名称与悬停提示中；“应用”始终显示。
  const entries = navigation.getByRole('button')
  await expect(entries).toHaveCount(6)
  for (const [index, label] of ['对话', 'AI 同事', '群组', '知识库', '应用', '定时任务'].entries()) {
    await expect(entries.nth(index)).toHaveAccessibleName(label)
  }
  await expect(navigation.getByText('对话', { exact: true })).toBeHidden()
  await entries.nth(1).hover()
  await expect(page.getByRole('tooltip', { name: 'AI 同事' })).toBeVisible()
  await expect(navigation.getByRole('button', { name: '对话' })).toHaveAttribute('aria-current', 'page')

  await navigation.getByRole('button', { name: 'AI 同事' }).click()
  await expect(page).toHaveURL(/\/c\/agents$/)
  await expect(page.getByRole('heading', { name: 'AI 同事', exact: true })).toBeVisible()
  await navigation.getByRole('button', { name: '群组' }).click()
  await expect(page).toHaveURL(/\/c\/groups$/)
  await expect(page.getByRole('heading', { name: '群组', exact: true })).toBeVisible()
  await expect(navigation.getByRole('button', { name: '群组' })).toHaveAttribute('aria-current', 'page')
  await navigation.getByRole('button', { name: '应用' }).click()
  await expect(page).toHaveURL(/\/apps$/)
  await expect(page).toHaveTitle(/应用 · dsh-work/)
  await expect(page.getByRole('heading', { name: '应用', exact: true })).toBeVisible()
  await expect(navigation.getByRole('button', { name: '应用' })).toHaveAttribute('aria-current', 'page')
  await navigation.getByRole('button', { name: '定时任务' }).click()
  await expect(page).toHaveURL(/\/automations$/)
  await expect(page).toHaveTitle(/定时任务 · dsh-work/)
  await expect(page.getByRole('heading', { name: '我的定时任务' })).toBeVisible()
  await expect(navigation).toBeVisible()

  for (const [item, path, heading] of [
    ['用户中心', /\/settings$/, '用户中心'],
    ['Skill 广场', /\/skills$/, undefined],
    ['我的文件', /\/files/, '我的文件'],
    ['历史对话', /\/history/, '历史对话'],
  ] as const) {
    await page.getByRole('button', { name: '打开用户菜单' }).click()
    await page.getByRole('menuitem', { name: item }).click()
    await expect(page).toHaveURL(path)
    if (heading) await expect(page.getByRole('heading', { name: heading, exact: true })).toBeVisible()
    await expect(navigation).toBeVisible()
  }
})

test('NC-03: the rail bell above the avatar opens notifications and a mention opens the group', async ({ page }) => {
  await switchToCollab(page)
  await expect(page.getByRole('navigation', { name: '协作模式主导航' }).getByRole('button')).toHaveCount(6)
  const bell = page.getByRole('button', { name: '通知，2 条未读' })
  const avatar = page.getByRole('button', { name: '打开用户菜单' })
  const [bellBox, avatarBox] = [await bell.boundingBox(), await avatar.boundingBox()]
  expect((bellBox?.y ?? 0) + (bellBox?.height ?? 0)).toBeLessThanOrEqual(avatarBox?.y ?? 0)

  await bell.click()
  const panel = page.getByRole('dialog', { name: '通知' })
  await panel.getByRole('button', { name: /中 @ 了你/ }).click()
  await expect(panel).toBeHidden()
  await expect(page).toHaveURL(/\/c\/chats\/group\/ws-supply$/)
  await expect(page.getByRole('button', { name: '通知，1 条未读' })).toBeVisible()

  // 被加入项目进入群组；任务通知打开群组内的任务详情。
  await page.getByRole('button', { name: '通知，1 条未读' }).click()
  await panel.getByRole('button', { name: /把你加入了项目/ }).click()
  await expect(page).toHaveURL(/\/c\/chats\/group\/ws-supply$/)
  await page.getByRole('button', { name: '通知', exact: true }).click()
  await panel.getByRole('button', { name: /指派给你/ }).click()
  await expect(page).toHaveURL(/\/c\/chats\/group\/ws-supply\/tasks\/ptask-smoke-notification$/)

  // GC-S2：Agent 的回复通知打开群聊，定位到那次执行并高亮，之后地址里不再带执行参数。
  await page.getByRole('button', { name: '通知', exact: true }).click()
  await panel.getByRole('button', { name: /中回复了你/ }).click()
  await expect(page.locator('.is-highlighted')).toBeInViewport()
  await expect(page).toHaveURL(/\/c\/chats\/group\/ws-supply$/)
})

test('NC-03: on narrow screens unread notifications show on "me" and open as a full page', async ({ page }) => {
  await openNarrow(page)
  const navigation = page.getByRole('navigation', { name: '协作模式主导航' })
  // 窄屏没有网页顶栏的铃铛（浏览器与钉钉相同）：未读数显示在底部“我的”上。
  await expect(page.getByRole('button', { name: /^通知/ })).toBeHidden()
  await navigation.getByRole('button', { name: '我的，2 条未读通知' }).click()
  await page.getByRole('link', { name: '通知，2 条未读', exact: true }).click()
  await expect(page).toHaveURL(/\/c\/notifications$/)
  // 浏览器没有宿主返回键：子页保留底部标签栏，并高亮“我的”。
  await expect(navigation.getByRole('button', { name: /^我的/ })).toHaveAttribute('aria-current', 'page')
  await page.getByRole('button', { name: /把你加入了项目/ }).click()
  await expect(page).toHaveURL(/\/c\/chats\/group\/ws-supply$/)
  await page.goBack()
  await expect(navigation.getByRole('button', { name: '我的，1 条未读通知' })).toBeVisible()
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
  expect(overflow).toBeLessThanOrEqual(0)
})

test('SKC-04: in collaboration mode the Skill plaza opens a direct chat with the Skill creator', async ({ page }) => {
  await enableSkillCreator(page)
  await switchToCollab(page)
  await page.getByRole('button', { name: '打开用户菜单' }).click()
  await page.getByRole('menuitem', { name: 'Skill 广场' }).click()
  await page.getByRole('button', { name: '创建 Skill' }).click()
  await expect(page).toHaveURL(/\/c\/chats\/agent\/skill-creator$/)
  await expect(page.getByRole('region', { name: '与 Skill 创建专家 的对话' })).toBeVisible()
  await expect(page.getByLabel('对话输入')).toHaveValue('')
})

test('MODE-E2E-18: in collaboration mode the Skill plaza starts a new conversation with the chosen Skill', async ({ page }) => {
  await switchToCollab(page)
  await page.getByRole('button', { name: '打开用户菜单' }).click()
  await page.getByRole('menuitem', { name: 'Skill 广场' }).click()
  await page.getByRole('button', { name: '使用 Skill：订单分析' }).click()
  // 通用助手（冒烟夹具 dsh-work-assistant）是员工可见 AI 同事的第一位；地址保留 Skill，输入框上方显示可移除的 Skill 标签。
  await expect(page).toHaveURL(/\/c\/chats\/agent\/dsh-work-assistant/)
  await expect.poll(() => new URL(page.url()).searchParams.get('skill')).toBe('order-analysis@1.3.0')
  await expect(page.getByLabel('已选择 Skill', { exact: true })).toHaveText(/@订单分析/)
  await expect(page.getByRole('status').filter({ hasText: '已选用 Skill“订单分析”，发送后将开始新的对话。' })).toBeVisible()
  await expect(page.getByLabel('对话输入')).toHaveValue('分析本月订单交付风险。')

  // 发送：经创建会话入口开启新会话并选用该 Skill，不指定 AI 同事，由服务端选择
  // （冒烟服务不创建会话，只核对请求；发送成功后的落地由组件单测覆盖）。
  const isCreate = (request: { method(): string; url(): string }) => request.method() === 'POST' && /\/api\/workbench\/v1\/sessions$/.test(request.url())
  const created = page.waitForRequest(isCreate)
  await page.getByRole('button', { name: '发送消息' }).click()
  const withSkill = (await created).postDataJSON() as Record<string, unknown>
  expect(withSkill).toMatchObject({ skillId: 'order-analysis@1.3.0', title: '分析本月订单交付风险。' })
  expect(withSkill).not.toHaveProperty('agentId')

  // 移除标签后按原规则发送：冒烟夹具中通用助手已更新版本、没有可续写的会话，所以经同一入口为该助手开启普通新会话。
  await page.getByRole('button', { name: '移除已选择 Skill' }).click()
  await expect(page).toHaveURL(/\/c\/chats\/agent\/dsh-work-assistant$/)
  await expect(page.getByLabel('已选择 Skill', { exact: true })).toHaveCount(0)
  await expect(page.getByTestId('new-session-notice')).toBeVisible()
  const plain = page.waitForRequest(isCreate)
  await page.getByRole('button', { name: '发送消息' }).click()
  const withoutSkill = (await plain).postDataJSON() as Record<string, unknown>
  expect(withoutSkill).toMatchObject({ agentId: 'dsh-work-assistant' })
  expect(withoutSkill).not.toHaveProperty('skillId')
})

test('MODE-E2E-03: on narrow screens the browser uses the same tab bar as DingTalk', async ({ page }) => {
  await openNarrow(page)
  const navigation = page.getByRole('navigation', { name: '协作模式主导航' })
  await expect(navigation.getByRole('button')).toHaveText(['对话', '通讯录', '知识库', /我的/])
  const box = await navigation.boundingBox()
  expect(box?.y ?? 0).toBeGreaterThan(600)
  await expect(page.getByRole('button', { name: '打开用户菜单' })).toBeHidden()
  await expect(page.getByRole('button', { name: '切换模式' })).toBeHidden()

  // 通讯录：AI 同事与群组合并，页内切换，两者都高亮“通讯录”。浏览器没有宿主导航栏，标题照常显示在页内。
  await navigation.getByRole('button', { name: '通讯录' }).click()
  await expect(page).toHaveURL(/\/c\/agents$/)
  await expect(page).toHaveTitle('通讯录 · dsh-work')
  const contacts = page.getByRole('navigation', { name: '通讯录分类' })
  await contacts.getByRole('link', { name: '群组' }).click()
  await expect(page).toHaveURL(/\/c\/groups$/)
  await expect(navigation.getByRole('button', { name: '通讯录' })).toHaveAttribute('aria-current', 'page')
  await expect(page.getByRole('heading', { name: '群组', level: 1 })).toBeVisible()

  // 我的：原头像菜单的入口（含应用与下载手机 App）。
  await navigation.getByRole('button', { name: /^我的/ }).click()
  await expect(page).toHaveURL(/\/c\/me$/)
  for (const name of ['通知，2 条未读', '定时任务', '应用', 'Skill 广场', '我的文件', '历史对话', '用户中心', '下载手机 App']) {
    await expect(page.getByRole('link', { name, exact: true })).toBeVisible()
  }
  await page.getByRole('link', { name: '定时任务', exact: true }).click()
  await expect(page).toHaveURL(/\/automations$/)
  await expect(navigation).toBeVisible()
  await expect(page.getByRole('heading', { name: '我的定时任务', level: 1 })).toBeVisible()
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
  expect(overflow).toBeLessThanOrEqual(0)

  await page.setViewportSize({ width: 1280, height: 800 })
  await expect(navigation.getByRole('button')).toHaveCount(6)
})

test('MODE-E2E-04: work-mode links and bookmarks land on the collaboration counterpart', async ({ page }) => {
  await switchToCollab(page)
  for (const [from, to] of [
    ['/workbench', /\/c\/chats$/],
    ['/workspaces', /\/c\/groups$/],
    ['/agents', /\/c\/agents$/],
    ['/workspaces/ws-supply', /\/c\/chats\/group\/ws-supply$/],
    ['/workspaces/ws-supply?tab=files', /\/c\/chats\/group\/ws-supply\?tab=files$/],
    ['/workspaces/ws-supply/tasks/ptask-1', /\/c\/chats\/group\/ws-supply\/tasks\/ptask-1$/],
    // 个人对话落到所属 AI 同事的单聊并定位到该段（S5c）；项目空间对话落到群组。
    ['/conversations/run-260827-002', /\/c\/chats\/agent\/dsh-work-assistant\?session=session-0991$/],
    ['/conversations/run-260828-001', /\/c\/chats\/group\/ws-supply\?session=session-1001$/],
    ['/workbench?agent=agent-ops', /\/c\/chats\/agent\/agent-ops$/],
    ['/automations', /\/automations$/],
    ['/settings', /\/settings$/],
  ] as const) {
    await page.goto(from)
    await expect(page).toHaveURL(to)
  }
  await expect(page.getByRole('navigation', { name: '协作模式主导航' })).toBeVisible()
})

test('MODE-E2E-06: the chat list groups personal conversations by AI colleague and lists groups', async ({ page }) => {
  await switchToCollab(page)
  const list = page.getByRole('list', { name: '对话' })
  const rows = list.locator('button.collab-target')
  await expect(rows).toHaveCount(3)
  // 同一 AI 同事的多次对话聚合为一行；群组各一行，按最近活动排序。
  await expect(list.getByRole('button', { name: /^dsh-work Assistant/ })).toHaveCount(1)
  await expect(rows.first()).toContainText('供应链经营分析')
  await expect(list.getByRole('button', { name: /^dsh-work Assistant/ })).toContainText('委外加工发料')

  await page.getByLabel('搜索对话').fill('月度')
  await expect(rows).toHaveCount(1)
  await expect(rows.first()).toContainText('月度经营复盘')
  await page.getByLabel('搜索对话').fill('不存在的名称')
  await expect(page.getByText('没有匹配的对话')).toBeVisible()
  await page.getByLabel('搜索对话').fill('')
  await expect(rows).toHaveCount(3)

  await page.getByRole('button', { name: '发起对话或新建群组' }).click()
  await expect(page.getByRole('menuitem', { name: /新建群组/ })).not.toHaveAttribute('aria-disabled', 'true')
  await page.getByRole('menuitem', { name: /发起对话/ }).click()
  await page.getByRole('dialog', { name: '发起对话' }).getByRole('button', { name: '与 dsh-work Assistant 对话' }).click()
  await expect(page).toHaveURL(/\/c\/chats\/agent\/dsh-work-assistant$/)
  await expect(page.getByRole('heading', { name: 'dsh-work Assistant', level: 1 })).toBeVisible()
})

test('MODE-E2E-07: a 1:1 chat shows its sessions with topic dividers and offers to start a new one after a version change', async ({ page }) => {
  await switchToCollab(page)
  await page.getByRole('list', { name: '对话' }).getByRole('button', { name: /^dsh-work Assistant/ }).click()
  const chat = page.getByRole('region', { name: '与 dsh-work Assistant 的对话' })
  await expect(chat.getByText(/^查询委外加工发料制度 · /)).toBeVisible()
  await expect(chat.getByText('公司的委外加工业务应该如何处理发料和库存扣减？')).toBeVisible()
  await expect(chat.getByRole('button', { name: '复制回答' })).toBeVisible()
  // 夹具中这段对话固定在旧版本：发送时会开始新的对话（P1 覆盖真实续写与新会话）。
  await expect(page.getByTestId('new-session-notice')).toBeVisible()
  await expect(page.getByLabel('对话输入')).toBeVisible()
})

test('MODE-E2E-21: chats open and send in browsers without Array.at and crypto.randomUUID (Chrome 86)', async ({ page }) => {
  await page.addInitScript(() => {
    for (const target of [Array.prototype, String.prototype]) Reflect.deleteProperty(target, 'at')
    Reflect.deleteProperty(Crypto.prototype, 'randomUUID')
  })
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  // 冒烟服务不创建会话：这里应答创建，只核对随后发出的提问。
  await page.route(/\/api\/workbench\/v1\/sessions$/, async route => route.request().method() === 'POST'
    ? route.fulfill({ status: 201, json: { data: { id: 'session-legacy-browser' } } })
    : route.fallback())
  await switchToCollab(page)
  await page.getByRole('list', { name: '对话' }).getByRole('button', { name: /^dsh-work Assistant/ }).click()
  await expect(page.getByText('公司的委外加工业务应该如何处理发料和库存扣减？')).toBeVisible()
  await page.getByLabel('对话输入').fill('旧浏览器也能提问')
  const started = page.waitForRequest(request => request.method() === 'POST' && request.url().endsWith('/sessions/session-legacy-browser/runs'))
  await page.getByRole('button', { name: '发送消息' }).click()
  expect((await started).postDataJSON()).toMatchObject({ prompt: '旧浏览器也能提问', idempotencyKey: expect.stringMatching(/^[0-9a-f-]{36}$/) })
  expect(errors).toEqual([])
})

test('MODE-E2E-06/07: narrow screens go from the list to a full-screen chat and back', async ({ page }) => {
  await openNarrow(page, 390, 844)
  const navigation = page.getByRole('navigation', { name: '协作模式主导航' })
  await page.getByRole('list', { name: '对话' }).getByRole('button', { name: /^dsh-work Assistant/ }).click()
  await expect(page.getByRole('list', { name: '对话' })).toBeHidden()
  await expect(page.getByRole('heading', { name: 'dsh-work Assistant', level: 1 })).toBeVisible()
  // 对话整页显示：底部标签栏隐藏，页头贴顶、输入框贴近底部；浏览器里保留页内名称与返回。
  await expect(navigation).toBeHidden()
  await expect(page.getByRole('button', { name: '打开用户菜单' })).toBeHidden()
  expect((await page.getByRole('heading', { name: 'dsh-work Assistant', level: 1 }).boundingBox())?.y ?? 99).toBeLessThan(40)
  // 窄屏输入框收起为胶囊，贴近底部。
  expect((await page.getByRole('button', { name: '展开对话输入' }).boundingBox())?.y ?? 0).toBeGreaterThan(600)
  await page.getByRole('button', { name: '返回对话列表' }).click()
  await expect(page).toHaveURL(/\/c\/chats$/)
  await expect(page.getByRole('list', { name: '对话' })).toBeVisible()
  await expect(navigation).toBeVisible()

  // 群聊同样整页显示，切换群内页签不恢复标签栏。
  await page.getByRole('list', { name: '对话' }).getByRole('button', { name: /^供应链经营分析/ }).click()
  await expect(page).toHaveURL(/\/c\/chats\/group\/ws-supply$/)
  await expect(navigation).toBeHidden()
  await page.getByRole('tab', { name: '任务' }).click()
  await expect(page).toHaveURL(/tab=tasks/)
  await expect(navigation).toBeHidden()
  await page.getByRole('button', { name: '返回对话列表' }).click()
  await expect(navigation).toBeVisible()
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
  expect(overflow).toBeLessThanOrEqual(0)
})

test('MODE-E2E-08: conversation links land on the owning chat, missing ones explain why', async ({ page }) => {
  await switchToCollab(page)
  await page.goto('/conversations/run-260827-002')
  await expect(page).toHaveURL(/\/c\/chats\/agent\/dsh-work-assistant\?session=session-0991$/)
  await expect(page.getByRole('region', { name: '查询委外加工发料制度 · ', exact: false })).toBeVisible()

  await page.goto('/conversations/run-does-not-exist')
  await expect(page).toHaveURL(/\/c\/chats$/)
  await expect(page.getByText('对话不存在或你没有访问权限')).toBeVisible()
})

test('MODE-E2E-09/10: a group shows its chat timeline, the shared tabs and the group info', async ({ page }) => {
  await switchToCollab(page)
  await page.getByRole('list', { name: '对话' }).getByRole('button', { name: /^周林赵王供应链经营分析|供应链经营分析/ }).first().click()
  await expect(page).toHaveURL(/\/c\/chats\/group\/ws-supply$/)
  await expect(page.getByRole('heading', { name: '供应链经营分析', level: 1 })).toBeVisible()
  await expect(page.getByRole('tab')).toHaveText([/^对话/, /^任务/, /^文件/])
  await expect(page.getByRole('tab', { name: '对话' })).toHaveAttribute('aria-selected', 'true')
  const chat = page.getByRole('region', { name: '群聊' })
  await expect(chat.getByText(/^分析华东区本月订单交付风险 · /)).toBeVisible()
  await expect(chat.getByTestId('group-system-record').first()).toContainText('创建了群组')
  // PS-S6-01 P0：经 Agent 新建的任务卡片文案（冒烟夹具，不模拟工具调用）。
  const viaCreated = chat.getByTestId('group-task-card').filter({ hasText: '经助手分配的周报' }).filter({ hasText: '创建了任务' })
  await expect(viaCreated).toContainText('经 dsh-work Assistant')
  const viaReassigned = chat.getByTestId('group-task-card').filter({ hasText: '改派了任务' })
  await expect(viaReassigned).toContainText('负责人 周衡 → 林岚')
  await expect(viaReassigned).not.toContainText('完成说明')
  // 冒烟夹具的空间没有 Agent 成员：输入区照常可用（GC-S4）。
  await expect(chat.getByLabel('对话输入')).toBeEnabled()

  // D36：执行记录并入 Agent 回复——有回复的执行不再单独占一行；执行中的执行以 Agent 条目显示进度。
  const answered = chat.locator('.conversation-message--assistant', { hasText: '本月华东区共有 126 张在制订单' })
  await expect(answered).not.toContainText('发起')
  await expect(answered.getByRole('button', { name: '查看执行详情' })).toBeVisible()
  // EX-STYLE-01：群聊是多人对话，每条消息都显示发送人，不使用一对一对话中只留气泡的样式。
  await expect(chat.getByRole('article', { name: /^我的消息，/ })).toHaveCount(0)
  const running = chat.getByTestId('group-run-entry')
  await expect(running).toHaveCount(1)
  await expect(running).not.toContainText('发起')
  await expect(running).not.toContainText(/执行中 · 已用/)
  await expect(running.getByRole('list', { name: '执行步骤' })).toBeVisible()
  await expect(running.getByTestId('run-progress-step')).toHaveCount(1)
  await expect(running).toContainText(/已完成 \d+ 步/)
  await expect(running.getByRole('button', { name: '停止' })).toBeVisible()
  await running.getByRole('button', { name: '查看执行详情' }).click()
  await expect(page).toHaveURL(/\/c\/chats\/group\/ws-supply\/conversations\/run-/)

  await page.getByRole('tab', { name: /^文件/ }).click()
  await expect(page).toHaveURL(/\/c\/chats\/group\/ws-supply\?tab=files$/)
  await expect(page.locator('#workspace-panel-files').getByText('八月生产计划_v3.xlsx', { exact: true })).toBeVisible()

  await page.getByRole('button', { name: '群信息', exact: true }).click()
  await expect(page).toHaveURL(/info=1/)
  await expect(page.getByText('群信息', { exact: true }).last()).toBeVisible()
  await expect(page.getByText('项目简报').first()).toBeVisible()
})

test('MODE-E2E-09: the group composer stops the own run while it is empty and still sends otherwise', async ({ page }) => {
  // 冒烟会话的员工不是夹具执行的发起人：改为以发起人身份查看。
  await page.route('**/api/workbench/v1/session', async (route) => {
    const response = await route.fetch()
    const body = await response.json()
    body.data.user.id = 'U10086'
    await route.fulfill({ response, json: body })
  })
  await switchToCollab(page)
  await page.goto('/c/chats/group/ws-supply')
  const chat = page.getByRole('region', { name: '群聊' })
  const stop = chat.getByRole('button', { name: '停止本轮执行' })
  await stop.click()
  const dialog = page.getByRole('dialog', { name: '停止 dsh-work Assistant 的执行？' })
  await dialog.getByRole('button', { name: '继续等待' }).click()
  await expect(dialog).toBeHidden()

  await chat.getByLabel('对话输入').fill('大家先看看')
  await expect(stop).toHaveCount(0)
  await expect(chat.getByRole('button', { name: '发送消息' })).toBeEnabled()
  await chat.getByLabel('对话输入').fill('')
  await expect(stop).toBeVisible()

  // 手机窄屏的胶囊收起时也留着停止按钮。
  await page.setViewportSize({ width: 375, height: 812 })
  await expect(chat.getByRole('button', { name: '展开对话输入' })).toBeVisible()
  await expect(stop).toBeVisible()
})

test('MODE-E2E-20: the group title row holds the tabs and 新建任务; narrow screens put the tabs on their own row', async ({ page }) => {
  await switchToCollab(page)
  await page.goto('/c/chats/group/ws-supply')
  const heading = page.getByRole('heading', { name: '供应链经营分析', level: 1 })
  const tabs = page.getByRole('tablist', { name: '群组内容' })
  await expect(heading).toBeVisible()
  // 默认对话页签，群信息栏收起。
  await expect(tabs.getByRole('tab', { name: '对话' })).toHaveAttribute('aria-selected', 'true')
  await expect(page).not.toHaveURL(/info=1/)
  const headingBox = (await heading.boundingBox())!
  const tabsBox = (await tabs.boundingBox())!
  expect(tabsBox.y).toBeLessThan(headingBox.y + headingBox.height)
  expect(tabsBox.x).toBeGreaterThan(headingBox.x + headingBox.width)

  const create = page.getByRole('button', { name: '新建任务', exact: true })
  await expect(create).toHaveCount(1)
  await create.click()
  const dialog = page.getByRole('dialog', { name: '新建任务' })
  await expect(dialog).toBeVisible()
  await dialog.getByRole('button', { name: '取消' }).click()
  await expect(dialog).toBeHidden()
  // 任务页签不再重复提供新建入口。
  await tabs.getByRole('tab', { name: /^任务/ }).click()
  await expect(page.getByTestId('project-task-create')).toHaveCount(0)

  await page.setViewportSize({ width: 390, height: 844 })
  const narrowHeading = (await heading.boundingBox())!
  const narrowTabs = (await tabs.boundingBox())!
  expect(narrowTabs.y).toBeGreaterThanOrEqual(narrowHeading.y + narrowHeading.height)
})

test('MODE-E2E-15: the group header adds members with the same picker as creating a group', async ({ page }) => {
  await switchToCollab(page)
  await page.goto('/c/chats/group/ws-supply')
  await expect(page.getByRole('heading', { name: '供应链经营分析', level: 1 })).toBeVisible()
  await expect(page.getByText('8 位成员', { exact: true })).toBeVisible()
  // 头部不显示成员头像；“＋”在群组名称之后，“⋯”为群信息。
  await expect(page.getByRole('button', { name: '群信息', exact: true })).toBeVisible()
  await page.getByRole('button', { name: '添加成员', exact: true }).click()

  const dialog = page.getByRole('dialog', { name: '添加成员' })
  const people = dialog.getByRole('region', { name: '同事' })
  const selected = dialog.getByRole('complementary', { name: '已选成员' })
  await expect(dialog.getByRole('region', { name: 'AI 同事' }).getByText('dsh-work Assistant', { exact: true })).toBeVisible()
  // 已在群里的同事（林岚、周衡）不在候选中。
  await expect(people.getByText('赵宁', { exact: true })).toBeVisible()
  await expect(people.getByText('周衡', { exact: true })).toHaveCount(0)
  await expect(dialog.getByRole('button', { name: '添加' })).toBeDisabled()

  await people.getByText('赵宁', { exact: true }).click()
  await expect(selected.getByRole('heading', { name: '已选 1' })).toBeVisible()
  await expect(dialog.getByRole('button', { name: '添加 1 位' })).toBeEnabled()
  await dialog.getByRole('button', { name: '取消' }).click()
  await expect(dialog).toBeHidden()
})

test('MODE-E2E-10: task details open inside the group and old task links land there', async ({ page }) => {
  const created = await page.request.post('/api/workbench/v1/workspaces/ws-supply/project-tasks', {
    data: { title: 'MODE-10 冒烟任务', assignee: { type: 'employee', id: 'U00001' } },
  })
  expect(created.ok()).toBeTruthy()
  const taskId = (await created.json()).data.id as string
  await switchToCollab(page)
  await page.goto('/c/chats/group/ws-supply?tab=tasks')
  await page.getByTestId('project-task-open').filter({ hasText: 'MODE-10 冒烟任务' }).click()
  await expect(page).toHaveURL(new RegExp(`/c/chats/group/ws-supply/tasks/${taskId}$`))
  await expect(page.getByTestId('project-task-detail')).toContainText('MODE-10 冒烟任务')
  // D37：群组任务详情不显示面包屑，经“任务”页签返回列表。
  await expect(page.getByTestId('workspace-crumb-tasks')).toHaveCount(0)
  await page.getByRole('tablist', { name: '群组内容' }).getByRole('tab', { name: /^任务/ }).click()
  await expect(page).toHaveURL(/\/c\/chats\/group\/ws-supply\?tab=tasks$/)
  await page.goto(`/workspaces/ws-supply/tasks/${taskId}`)
  await expect(page).toHaveURL(new RegExp(`/c/chats/group/ws-supply/tasks/${taskId}$`))
})

test('MODE-E2E-16: group task details show the task info beside the task conversation', async ({ page }) => {
  const created = await page.request.post('/api/workbench/v1/workspaces/ws-supply/project-tasks', {
    data: { title: 'MODE-16 冒烟任务', description: 'MODE-16 任务说明', assignee: { type: 'employee', id: 'U00001' } },
  })
  expect(created.ok()).toBeTruthy()
  const taskId = (await created.json()).data.id as string
  await switchToCollab(page)
  await page.goto(`/c/chats/group/ws-supply/tasks/${taskId}`)

  // 宽屏：右栏默认显示任务信息（含任务说明），与任务对话并列；标题行没有“执行详情”。
  const taskTab = page.getByRole('tab', { name: '任务信息' })
  const info = page.getByTestId('task-info-pane').getByTestId('project-task-info')
  await expect(taskTab).toHaveAttribute('aria-selected', 'true')
  await expect(info).toBeVisible()
  // TK-S1：任务说明在标题下方，任务信息只放自述短语。
  await expect(page.getByTestId('project-task-description')).toHaveText(/MODE-16 任务说明/)
  await expect(info.getByTestId('project-task-fact-assignee')).toContainText('负责')
  // TK-S2：跟进人默认是创建人，可改为其他成员。
  const follower = info.getByTestId('project-task-fact-follower')
  await expect(follower).toContainText('林岚 跟进')
  await follower.getByRole('button', { name: '更改' }).click()
  await page.getByRole('dialog', { name: '跟进人' }).getByRole('button', { name: /周衡/ }).click()
  await expect(follower).toContainText('周衡 跟进')
  await expect(info.getByRole('button', { name: '编辑' })).toHaveCount(0)
  await expect(page.getByTestId('project-task-run-detail')).toHaveCount(0)

  // 员工任务的主操作是“标记完成”（打开完成弹窗），编辑与移除在“更多任务操作”菜单里。
  await page.getByRole('button', { name: '更多任务操作' }).click()
  await expect(page.getByRole('menuitem', { name: '编辑任务' })).toBeVisible()
  await expect(page.getByRole('menuitem', { name: '移除任务' })).toBeVisible()
  await expect(page.getByRole('menuitem', { name: '标记完成' })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await page.getByTestId('project-task-primary-complete').click()
  const complete = page.getByRole('dialog', { name: /完成任务/ })
  await expect(complete).toBeVisible()
  await complete.getByRole('button', { name: '取消' }).click()
  await expect(complete).toBeHidden()

  // 群信息：右栏切到群信息，再点回到任务信息。
  await page.getByRole('button', { name: '群信息', exact: true }).click()
  await expect(page.getByRole('tab', { name: '群信息' })).toHaveAttribute('aria-selected', 'true')
  await expect(info).toBeHidden()
  await page.getByRole('button', { name: '群信息', exact: true }).click()
  await expect(taskTab).toHaveAttribute('aria-selected', 'true')
  await expect(info).toBeVisible()

  // 收起右栏：任务信息就地显示在任务说明下方；状态标签写“未开始”。
  await page.getByRole('button', { name: '收起信息栏' }).click()
  await expect(page.getByTestId('project-task-detail-status')).toHaveText('未开始')
  await expect(page.getByTestId('project-task-info')).toBeVisible()
  await expect(page.getByTestId('task-info-pane')).toHaveCount(0)
})

test('MODE-E2E-16: on narrow screens the task info shows in place', async ({ page }) => {
  const created = await page.request.post('/api/workbench/v1/workspaces/ws-supply/project-tasks', {
    data: { title: 'MODE-16 窄屏任务', assignee: { type: 'employee', id: 'U00001' } },
  })
  expect(created.ok()).toBeTruthy()
  const taskId = (await created.json()).data.id as string
  await switchToCollab(page)
  await page.setViewportSize({ width: 1000, height: 760 })
  await page.goto(`/c/chats/group/ws-supply/tasks/${taskId}`)
  // 窄屏：没有右栏，任务信息以浅底块显示在标题与状态下方。
  await expect(page.getByTestId('project-task-detail-status')).toHaveText('未开始')
  await expect(page.getByTestId('project-task-info')).toContainText('负责')
  await expect(page.getByTestId('project-task-summary')).toHaveCount(0)

  // 窄屏变宽：回到任务信息与任务对话并列的默认。
  await page.setViewportSize({ width: 1440, height: 900 })
  await expect(page.getByRole('tab', { name: '任务信息' })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByTestId('task-info-pane').getByTestId('project-task-info')).toBeVisible()
})

test('MODE-E2E-11: AI colleague and group directories open the matching chats', async ({ page }) => {
  await switchToCollab(page)
  await page.getByRole('navigation', { name: '协作模式主导航' }).getByRole('button', { name: 'AI 同事' }).click()
  await expect(page.getByRole('heading', { name: 'AI 同事', level: 1 })).toBeVisible()
  await page.getByRole('button', { name: /dsh-work Assistant/ }).first().click()
  await expect(page).toHaveURL(/\/c\/agents\/dsh-work-assistant$/)
  await page.getByRole('button', { name: '发消息' }).click()
  await expect(page).toHaveURL(/\/c\/chats\/agent\/dsh-work-assistant$/)

  await page.getByRole('navigation', { name: '协作模式主导航' }).getByRole('button', { name: '群组' }).click()
  await expect(page.getByRole('heading', { name: '群组', level: 1 })).toBeVisible()
  await page.getByRole('button', { name: /供应链经营分析/ }).first().click()
  await expect(page).toHaveURL(/\/c\/groups\/ws-supply$/)
  // 原型的居中详情：名称、状态与任务信息卡片、成员。
  const detail = page.getByRole('region', { name: '详情' })
  await expect(detail.getByRole('heading', { name: '供应链经营分析', level: 2 })).toBeVisible()
  await expect(detail.getByText('状态', { exact: true })).toBeVisible()
  await expect(detail.getByRole('region', { name: '成员' })).toBeVisible()
  await expect(page.getByRole('group', { name: '群组筛选' }).getByRole('button', { name: '全部' })).toHaveAttribute('aria-pressed', 'true')
  await page.getByRole('button', { name: '管理群组' }).click()
  await expect(page).toHaveURL(/\/c\/chats\/group\/ws-supply\?info=1$/)
})

test('MODE-E2E-12: a group can be created without an AI colleague', async ({ page }) => {
  await switchToCollab(page)
  await page.goto('/c/groups')
  await page.getByRole('button', { name: '新建群组' }).click()
  const dialog = page.getByRole('dialog', { name: '新建群组' })
  await dialog.getByLabel('群组名称').fill('MODE-12 新群组')
  const submit = dialog.getByRole('button', { name: '创建群组' })
  // 只有一位 AI 同事时默认选中；取消选择后仍可创建（GC-S4）。
  const agent = dialog.getByRole('checkbox', { name: /dsh-work Assistant/ })
  await expect(agent).toBeChecked()
  // Element Plus 复选框的原生 input 不可见，点击其可见标签切换。
  await dialog.getByRole('region', { name: 'AI 同事' }).getByText('dsh-work Assistant', { exact: true }).click()
  await expect(agent).not.toBeChecked()
  await expect(submit).toBeEnabled()
  // 冒烟服务不实现创建：核对提交内容后关闭。
  await page.route('**/api/workbench/v1/workspaces', route => route.request().method() === 'POST' ? route.abort() : route.fallback())
  const request = page.waitForRequest(item => item.method() === 'POST' && item.url().endsWith('/workspaces'))
  await submit.click()
  expect((await request).postDataJSON()).toMatchObject({ name: 'MODE-12 新群组', agentIds: [] })
})

test('MODE-E2E-25: any member adds and removes the group knowledge bases; joining colleagues who cannot see them are flagged first', async ({ page }) => {
  await switchToCollab(page)
  await page.goto('/c/chats/group/ws-supply?info=1')
  const section = page.getByTestId('group-knowledge')
  await section.getByRole('button', { name: '添加知识库' }).click()
  const dialog = page.getByRole('dialog', { name: '添加知识库' })
  // 有成员看不到的知识库不能选。
  const unavailable = dialog.locator('.el-checkbox', { hasText: '部分成员无权访问' }).first()
  await expect(unavailable).toHaveClass(/is-disabled/)
  await dialog.getByText('计划组工作手册', { exact: true }).click()
  await dialog.getByRole('button', { name: '添加', exact: true }).click()
  await expect(dialog).toBeHidden()
  await expect(section.getByRole('listitem')).toHaveText(['计划组工作手册'])

  await page.getByRole('button', { name: '添加成员', exact: true }).first().click()
  const members = page.getByRole('dialog', { name: '添加成员' })
  await members.getByRole('region', { name: '同事', exact: true }).getByText('赵宁', { exact: true }).click()
  await expect(members.getByTestId('knowledge-pause-notice')).toHaveText('「计划组工作手册」因部分成员无权访问，加入后将暂停检索')
  await expect(members.getByRole('button', { name: '添加 1 位' })).toBeEnabled()
  await members.getByRole('button', { name: '取消' }).click()

  await section.getByRole('listitem').hover()
  await section.getByRole('button', { name: '移除 计划组工作手册' }).click()
  await page.getByRole('dialog', { name: '移除“计划组工作手册”？' }).getByRole('button', { name: '移除' }).click()
  await expect(section.getByRole('listitem')).toHaveCount(0)
})

test('MODE-E2E-14: the new-group picker selects AI colleagues and colleagues together', async ({ page }) => {
  await switchToCollab(page)
  await page.goto('/c/groups')
  await page.getByRole('button', { name: '新建群组' }).click()
  const dialog = page.getByRole('dialog', { name: '新建群组' })
  const agents = dialog.getByRole('region', { name: 'AI 同事' })
  const people = dialog.getByRole('region', { name: '同事' })
  const selected = dialog.getByRole('complementary', { name: '已选成员' })
  await expect(agents.getByRole('checkbox', { name: /dsh-work Assistant/ })).toBeChecked()
  // 同事候选不含本人（冒烟身份林岚）。
  await expect(people.getByText('周衡', { exact: true })).toBeVisible()
  await expect(people.getByText('林岚', { exact: true })).toHaveCount(0)
  await expect(selected.getByRole('heading', { name: '已选 1' })).toBeVisible()

  // 栏标题全选当前显示的同事；“已选”逐个移除。
  // Element Plus 复选框的原生 input 不可见，点击其可见标签切换。
  await people.getByLabel('全选同事', { exact: true }).click()
  await expect(selected.getByRole('heading', { name: '已选 4' })).toBeVisible()
  await selected.getByRole('button', { name: '移除 赵宁' }).click()
  await expect(people.getByRole('checkbox', { name: /赵宁/ })).not.toBeChecked()
  await expect(selected.getByRole('heading', { name: '已选 3' })).toBeVisible()

  // 搜索同时过滤两栏，已选不受影响。
  await dialog.getByRole('textbox', { name: '搜索 AI 同事或同事' }).fill('王')
  await expect(agents.getByText('没有匹配的 AI 同事')).toBeVisible()
  await expect(people.getByText('周衡', { exact: true })).toHaveCount(0)
  await expect(people.getByText('王呈', { exact: true })).toBeVisible()
  await expect(people.getByRole('checkbox', { name: /王呈/ })).toBeChecked()
  await expect(selected.getByText('dsh-work Assistant')).toBeVisible()

  await dialog.getByLabel('群组名称').fill('MODE-14 新群组')
  await expect(dialog.getByRole('button', { name: '创建群组' })).toBeEnabled()
})

test('MODE-E2E-13: unread counts show in the chat list and clear when the conversation is opened', async ({ page }) => {
  await switchToCollab(page)
  const list = page.getByRole('list', { name: '对话' })
  const group = list.getByRole('button', { name: /供应链经营分析/ }).first()
  const agent = list.getByRole('button', { name: /^dsh-work Assistant/ })
  // 冒烟夹具：未读数为该对话对象中 AI 同事回复的条数，可访问名称含“N 条未读”。
  await expect(group).toHaveAccessibleName(/\d+ 条未读/)
  await expect(agent).toHaveAccessibleName(/\d+ 条未读/)

  await group.click()
  await expect(page).toHaveURL(/\/c\/chats\/group\/ws-supply$/)
  await expect(group.getByTestId('conversation-unread')).toHaveCount(0)
  await expect(agent.getByTestId('conversation-unread')).toHaveCount(1)

  // 已读保存在服务端：重新加载后仍为已读，未打开的对话仍有未读。
  await page.reload()
  await expect(list.getByRole('button', { name: /^dsh-work Assistant/ })).toHaveAccessibleName(/\d+ 条未读/)
  await expect(list.getByRole('button', { name: /供应链经营分析/ }).first().getByTestId('conversation-unread')).toHaveCount(0)
})

test('MODE-E2E-17: an @ mention shows in the chat list and clears when the group is opened', async ({ page }) => {
  // 冒烟夹具预置一条 @ 测试身份的未读提醒（ws-supply）；登记与成员校验由 MODE-API-04 集成测试覆盖。
  await switchToCollab(page)
  const navigation = page.getByRole('navigation', { name: '协作模式主导航' })
  await expect(navigation.getByRole('button', { name: '对话，有人@我' })).toBeVisible()
  const list = page.getByRole('list', { name: '对话' })
  const group = list.getByRole('button', { name: /^供应链经营分析，有人@我/ })
  await expect(group.getByTestId('conversation-mention')).toHaveText('[有人@我]')

  await group.click()
  await expect(page).toHaveURL(/\/c\/chats\/group\/ws-supply$/)
  await expect(list.getByTestId('conversation-mention')).toHaveCount(0)
  await expect(navigation.getByTestId('nav-mention-dot')).toHaveCount(0)

  // 已读保存在服务端：重新加载后不再提醒。
  await page.reload()
  await expect(list.getByRole('button', { name: /供应链经营分析/ }).first()).toBeVisible()
  await expect(list.getByTestId('conversation-mention')).toHaveCount(0)
  await expect(navigation.getByRole('button', { name: '对话', exact: true })).toBeVisible()
})

test('MODE-E2E-19: inside the Android App the WebView is locked to collaboration mode and hands login back to native', async ({ browser, baseURL }) => {
  const context = await browser.newContext({
    baseURL,
    viewport: { width: 390, height: 800 },
    userAgent: 'Mozilla/5.0 (Linux; Android 14; wv) AppleWebKit/537.36 Chrome/130 Mobile Safari/537.36 DshWorkAndroid/0.1.0',
  })
  await context.addInitScript(() => {
    const calls: string[] = []
    Object.assign(window, {
      __nativeCalls: calls,
      dshAndroid: {
        onAuthExpired: () => calls.push('auth'),
        onPasswordChangeRequired: () => calls.push('password'),
        saveFile: (name: string) => calls.push(`save:${name}`),
      },
    })
  })
  const page = await context.newPage()
  await page.goto('/workbench')
  await expect(page).toHaveURL(/\/c\/chats$/)
  await expect(page.getByRole('navigation', { name: '协作模式主导航' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '打开用户菜单' })).toHaveCount(0)

  await page.goto('/settings')
  await expect(page.getByRole('heading', { name: '企业身份' })).toBeVisible()
  await expect(page.getByRole('link', { name: '修改密码' })).toHaveCount(0)

  await page.goto('/login')
  await expect.poll(() => page.evaluate(() => (window as unknown as { __nativeCalls: string[] }).__nativeCalls)).toContain('auth')
  await expect(page.getByRole('button', { name: '登录' })).toHaveCount(0)
  await context.close()
})

test('MODE-E2E-03: inside DingTalk on a phone, chats fill the screen and inputs do not trigger iOS focus zoom', async ({ browser, baseURL }) => {
  // 钉钉 iOS 容器：UA 含 DingTalk，触屏设备（命中 touch.css 的触屏规则）。
  const context = await browser.newContext({
    baseURL,
    viewport: { width: 375, height: 760 },
    hasTouch: true,
    isMobile: true,
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 AliApp(DingTalk/7.6.0) DingTalk/7.6.0',
  })
  const page = await context.newPage()
  try {
    await page.goto('/workbench')
    await expect(page).toHaveURL(/\/c\/chats$/)
    const navigation = page.getByRole('navigation', { name: '协作模式主导航' })
    await expect(navigation).toBeVisible()
    // 钉钉内不显示网页顶栏（logo、铃铛、头像），底部四个标签；冒烟夹具有 2 条未读通知，角标在“我的”上。
    await expect(navigation.getByRole('button')).toHaveText(['对话', '通讯录', '知识库', /我的/])
    await expect(navigation.getByRole('button', { name: '我的，2 条未读通知' })).toBeVisible()
    await expect(page.getByRole('button', { name: '打开用户菜单' })).toBeHidden()
    await expect(page.getByRole('button', { name: /^通知/ })).toBeHidden()
    expect(await page.getByRole('searchbox', { name: '搜索对话' }).evaluate(element => getComputedStyle(element).fontSize)).toBe('16px')

    await page.getByRole('list', { name: '对话' }).getByRole('button', { name: /^dsh-work Assistant/ }).click()
    await expect(navigation).toBeHidden()
    // 输入框平时收起为一行胶囊（保留“＋”添加文件；冒烟语音设置开启，右侧有文字/语音切换、没有桌面麦克风），点按展开为输入卡片并聚焦。
    const pill = page.getByRole('button', { name: '展开对话输入' })
    await expect(pill).toHaveText('发消息…')
    expect((await pill.boundingBox())?.height ?? 999).toBeLessThanOrEqual(56)
    await expect(page.getByRole('button', { name: '添加文件' })).toBeVisible()
    await expect(page.getByRole('button', { name: '切换到语音输入' })).toBeVisible()
    await expect(page.getByRole('button', { name: '语音输入', exact: true })).toHaveCount(0)
    await pill.click()
    const input = page.getByLabel('对话输入', { exact: true })
    await expect(input).toBeFocused()
    expect(await input.evaluate(element => getComputedStyle(element).fontSize)).toBe('16px')
    await expect(page.getByRole('button', { name: '添加知识库' })).toBeVisible()
    // 随内容增高；收起后胶囊显示草稿，再次展开内容仍在。
    const oneLine = (await input.boundingBox())?.height ?? 999
    expect(oneLine).toBeLessThanOrEqual(52)
    await input.fill(Array.from({ length: 6 }, (_, index) => `第 ${index + 1} 行：核对委外加工发料与库存扣减`).join('\n'))
    await expect.poll(async () => (await input.boundingBox())?.height ?? 0).toBeGreaterThan(oneLine + 60)
    await page.getByRole('button', { name: '收起输入框' }).click()
    await expect(input).toBeHidden()
    await expect(pill).toHaveText(/^第 1 行：核对委外加工发料与库存扣减/)
    await pill.click()
    await expect(input).toHaveValue(/第 6 行/)
    // 添加文件后保持展开（不显示“收起”），移除最后一个文件时正在输入的卡片不会突然收起。
    await page.locator('input[type="file"]').setInputFiles({ name: '发料清单.txt', mimeType: 'text/plain', buffer: Buffer.from('SO20260821001') })
    await expect(page.getByRole('button', { name: '移除 发料清单.txt' })).toBeVisible()
    await expect(page.getByRole('button', { name: '收起输入框' })).toHaveCount(0)
    await page.getByRole('button', { name: '移除 发料清单.txt' }).click()
    await expect(input).toBeVisible()
    await expect(page.getByRole('button', { name: '收起输入框' })).toBeVisible()

    // 钉钉内不显示页内返回与名称，标题交给钉钉导航栏；返回用钉钉的返回键（浏览器后退）。
    await expect(page.getByRole('button', { name: '返回对话列表' })).toBeHidden()
    await expect(page.getByRole('heading', { name: 'dsh-work Assistant', level: 1 })).toBeAttached()
    await expect(page).toHaveTitle('dsh-work Assistant · dsh-work')
    await page.goBack()
    await expect(page).toHaveURL(/\/c\/chats$/)
    await expect(page.getByRole('list', { name: '对话' })).toBeVisible()
    // 离开对话后标题恢复为路由的通用标题，不停在 AI 同事名称上。
    await expect(page).toHaveTitle('对话 · dsh-work')

    // 群聊同样：群名在钉钉导航栏，页签、成员与群信息保留。
    await page.getByRole('list', { name: '对话' }).getByRole('button', { name: /^供应链经营分析/ }).click()
    await expect(page).toHaveTitle('供应链经营分析 · dsh-work')
    await expect(page.getByRole('button', { name: '返回对话列表' })).toBeHidden()
    await expect(page.getByRole('button', { name: '群信息', exact: true })).toBeVisible()
    await page.getByRole('tab', { name: '任务' }).click()
    await expect(page).toHaveURL(/tab=tasks/)
    await expect(page).toHaveTitle('供应链经营分析 · dsh-work')

    // 通讯录：AI 同事与群组合并，页内切换，两者都高亮“通讯录”；钉钉导航栏标题为“通讯录”。
    await page.goto('/c/chats')
    await navigation.getByRole('button', { name: '通讯录' }).click()
    await expect(page).toHaveURL(/\/c\/agents$/)
    await expect(page).toHaveTitle('通讯录 · dsh-work')
    const contacts = page.getByRole('navigation', { name: '通讯录分类' })
    await expect(contacts.getByRole('link', { name: 'AI 同事' })).toHaveAttribute('aria-current', 'page')
    await contacts.getByRole('link', { name: '群组' }).click()
    await expect(page).toHaveURL(/\/c\/groups$/)
    await expect(navigation.getByRole('button', { name: '通讯录' })).toHaveAttribute('aria-current', 'page')
    await expect(page.getByRole('button', { name: '新建群组' })).toBeVisible()

    // 我的：通知（带未读数）、定时任务与原头像菜单入口；子页不显示底部标签栏，钉钉返回键回到“我的”。
    await navigation.getByRole('button', { name: /^我的/ }).click()
    await expect(page).toHaveURL(/\/c\/me$/)
    await expect(page.getByText('林岚', { exact: true })).toBeVisible()
    for (const name of ['通知，2 条未读', '定时任务', '应用', 'Skill 广场', '我的文件', '历史对话', '用户中心']) {
      await expect(page.getByRole('link', { name, exact: true })).toBeVisible()
    }
    await page.getByRole('link', { name: '定时任务', exact: true }).click()
    await expect(page).toHaveURL(/\/automations$/)
    await expect(navigation).toBeHidden()
    await expect(page.getByRole('button', { name: '新建定时任务' }).first()).toBeVisible()
    await page.goBack()
    await expect(page).toHaveURL(/\/c\/me$/)
    await expect(navigation).toBeVisible()

    // 直接打开链接（没有应用内上一页）：对话页保留页内返回，“我的”的子页保留底部标签栏。
    await page.goto('/c/chats/group/ws-supply')
    await expect(page.getByRole('button', { name: '返回对话列表' })).toBeVisible()
    await page.getByRole('button', { name: '返回对话列表' }).click()
    await expect(page).toHaveURL(/\/c\/chats$/)
    await page.goto('/automations')
    await expect(navigation).toBeVisible()
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
    expect(overflow).toBeLessThanOrEqual(0)
  } finally {
    await context.close()
  }
})

test('CHAT-DELETE-E2E-01: deleting a round from its answer removes the question too; the last round empties the chat', async ({ page }) => {
  await switchToCollab(page)
  const list = page.getByRole('list', { name: '对话' })
  await list.getByRole('button', { name: /^dsh-work Assistant/ }).click()
  const chat = page.getByRole('region', { name: '与 dsh-work Assistant 的对话' })
  await expect(chat.getByText('公司的委外加工业务应该如何处理发料和库存扣减？')).toBeVisible()
  // 分隔线上不再有 #335 的移除图标；提问与回答下方都有“⋯”。
  await expect(chat.getByRole('button', { name: /^移除对话/ })).toHaveCount(0)
  await expect(chat.getByRole('button', { name: '更多：提问' })).toHaveCount(1)

  await chat.getByRole('button', { name: '更多：回答' }).click()
  const item = page.getByRole('menuitem', { name: '删除' })
  await item.hover()
  // 悬停“删除”时整轮（提问与回答）标浅红。
  await expect(chat.locator('.conversation-message--doomed')).toHaveCount(2)
  await item.click()
  const dialog = page.getByRole('dialog', { name: '删除这轮对话？' })
  await expect(dialog).toContainText('提问和回答会一起删除')
  await dialog.getByRole('button', { name: '删除' }).click()
  await expect(page.getByText('已删除', { exact: true })).toBeVisible()
  // 这是唯一一轮：这一段消失，单聊停留在欢迎页，列表里的这一行随之离开（显示为待开始的单聊）。
  await expect(chat.getByText('公司的委外加工业务应该如何处理发料和库存扣减？')).toHaveCount(0)
  await expect(chat.getByText('开始与 dsh-work Assistant 对话')).toBeVisible()
  await expect(page).toHaveURL(/\/c\/chats\/agent\/dsh-work-assistant$/)
  await expect(list.locator('button.collab-target--pending')).toHaveCount(1)
})

test('CHAT-DELETE-E2E-02: the AI colleague row deletes all chats with it and closes the open chat', async ({ page }) => {
  await switchToCollab(page)
  const list = page.getByRole('list', { name: '对话' })
  await list.getByRole('button', { name: /^dsh-work Assistant/ }).click()
  await expect(page.getByRole('heading', { name: 'dsh-work Assistant', level: 1 })).toBeVisible()
  await list.getByRole('button', { name: '更多：dsh-work Assistant' }).click()
  await page.getByRole('menuitem', { name: '删除' }).click()
  const dialog = page.getByRole('dialog', { name: '删除与“dsh-work Assistant”的全部对话？' })
  await dialog.getByRole('button', { name: '删除' }).click()
  await expect(page.getByText('已删除', { exact: true })).toBeVisible()
  await expect(page).toHaveURL(/\/c\/chats$/)
  await expect(page.getByText('选择一个对话，或点“＋”发起与 AI 同事的对话')).toBeVisible()
  await expect(list.getByRole('button', { name: /^dsh-work Assistant/ })).toHaveCount(0)
})

test('CHAT-DELETE-E2E-03: on a phone a group leaves only my list and comes back when opened from 群组', async ({ page }) => {
  await openNarrow(page, 390, 844)
  const list = page.getByRole('list', { name: '对话' })
  await expect(list.getByRole('button', { name: /^供应链经营分析/ })).toHaveCount(1)
  await list.getByRole('button', { name: '更多：供应链经营分析' }).click()
  await page.getByRole('menuitem', { name: '删除' }).click()
  const dialog = page.getByRole('dialog', { name: '从对话列表移除“供应链经营分析”？' })
  await expect(dialog).toContainText('你仍是群成员')
  await dialog.getByRole('button', { name: '移除' }).click()
  await expect(page.getByText('已从对话列表移除')).toBeVisible()
  await expect(list.getByRole('button', { name: /^供应链经营分析/ })).toHaveCount(0)

  // 窄屏没有“群组”标签：经群组链接打开（与从“群组”页进入同一地址），它回到列表。
  await page.goto('/c/chats/group/ws-supply')
  await expect(page.getByRole('heading', { name: '供应链经营分析', level: 1 })).toBeVisible()
  await page.getByRole('button', { name: '返回对话列表' }).click()
  await expect(list.getByRole('button', { name: /^供应链经营分析/ })).toHaveCount(1)
})

test('EX-PREDICT-01: 续写只提示当前回复，采纳可以撤销，忽略后仍可编辑', async ({ page }) => {
  const requests: unknown[] = []
  await page.route('**/workbench/v1/prompt-predictions', async route => {
    requests.push(route.request().postDataJSON())
    await route.fulfill({ json: { data: { status: 'succeeded', suggestions: [
      '请举例说明委外加工的库存变化。', '请总结委外加工发料的关键结论，并列出待确认事项。',
    ] } } })
  })
  // 冒烟夹具默认让旧版本开启新会话。本例把最新一段标为可续写。
  await page.route('**/me/conversation-targets/agent/dsh-work-assistant/sessions', async route => {
    const response = await route.fetch()
    const json = await response.json()
    json.data.continueSessionId = json.data.items[0].sessionId
    await route.fulfill({ response, json })
  })
  await page.goto('/c/chats/agent/dsh-work-assistant')
  const input = page.getByRole('textbox', { name: '对话输入' })
  const suggestion = page.locator('.composer__suffix')
  const placeholder = await input.getAttribute('placeholder')
  const height = await input.evaluate(el => el.clientHeight)
  await input.focus()
  await expect(input).toHaveAttribute('placeholder', '请举例说明委外加工的库存变化。')
  expect(await input.evaluate(el => el.clientHeight)).toBe(height)
  await expect(page.locator('.composer__prediction')).toHaveCount(0)
  await input.click()
  await expect(input).toHaveValue('')
  await input.press('Escape')
  await expect(input).toHaveAttribute('placeholder', placeholder!)
  await expect(suggestion).toBeHidden()
  await input.fill('请总结')
  await expect(suggestion).toContainText('委外加工发料')
  expect(requests).toEqual([{ runId: 'run-260827-002' }])
  await expect(suggestion).toHaveCSS('color', await input.evaluate(el => getComputedStyle(el, '::placeholder').color))
  await expect(suggestion).toHaveCSS('pointer-events', 'none')
  await expect(input).toHaveValue('请总结')
  await input.press('ArrowLeft')
  await expect(suggestion).toBeHidden()
  await input.press('End')
  await expect(suggestion).toBeVisible()
  await input.press('Tab')
  await expect(input).toBeFocused()
  await expect(input).toHaveValue('请总结委外加工发料的关键结论，并列出待确认事项。')
  await input.press('ControlOrMeta+z')
  await expect(input).toHaveValue('请总结')
  await expect(suggestion).toBeVisible()
  await input.press('Shift+Enter')
  await expect(input).toHaveValue('请总结\n')
  await expect(suggestion).toBeHidden()
  const multiline = '已核对历史订单。\n'.repeat(10) + '请举例'
  await input.fill(multiline)
  await input.press('ControlOrMeta+End')
  await expect(suggestion).toContainText('库存变化')
  await expect(input).toHaveValue(multiline)
  await expect(suggestion).toBeInViewport()
  const scroll = await input.evaluate(el => el.scrollTop)
  expect(scroll).toBeGreaterThan(0)
  expect(await page.locator('.composer__preview').evaluate(el => el.scrollTop)).toBe(scroll)
  await page.getByRole('list', { name: '对话' }).getByRole('button', { name: /^供应链经营分析/ }).click()
  await expect(page).toHaveURL(/\/group\/ws-supply$/)
  await expect(suggestion).toBeHidden()
})

test('EX-PREDICT-01: 窄屏补全跟随草稿，点按不写入，只有 Tab 采纳', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 760 })
  await page.goto('/c/chats/agent/dsh-work-assistant')
  await page.getByRole('button', { name: '展开对话输入' }).click()
  const input = page.getByRole('textbox', { name: '对话输入' })
  const suggestion = page.locator('.composer__suffix')
  await input.fill('请总结')
  await expect(suggestion).toContainText('以下内容')
  await input.click()
  await expect(input).toHaveValue('请总结')
  await input.press('Escape')
  await expect(suggestion).toBeHidden()
  await input.fill('请分析')
  await expect(suggestion).toContainText('以下内容')
  await input.press('Tab')
  await expect(input).toHaveValue('请分析以下内容，指出主要问题并给出改进建议。')
  await expect(input).toBeFocused()
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375)
})

test('EX-UPLOAD-01: 旧版钉钉能看到附件解析原因，保留草稿并重试发送', async ({ page }) => {
  await page.addInitScript(() => {
    Reflect.deleteProperty(Array.prototype, 'at')
    Reflect.deleteProperty(Crypto.prototype, 'randomUUID')
  })
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/me/conversation-targets/agent/dsh-work-assistant/sessions*', async route => {
    const response = await route.fetch()
    const json = await response.json()
    json.data.continueSessionId = json.data.items[0].sessionId
    await route.fulfill({ response, json })
  }, { times: 1 })
  let uploads = 0
  await page.route('**/sessions/*/files', async route => {
    uploads++
    if (uploads === 1) {
      await route.fulfill({ status: 422, json: { error: {
        code: 'invalid_request', message: 'XLSX 超过 2500000 个单元格限制', traceId: 'trace-test', suggestion: '请拆分文件',
      } } })
    } else await route.fulfill({ status: 201, json: { data: { id: 'file-demo' } } })
  })
  const runs: unknown[] = []
  await page.route('**/sessions/*/runs', async route => {
    runs.push(route.request().postDataJSON())
    await route.fulfill({ status: 202, json: { data: { id: 'task-demo', sessionId: 'session-demo', status: 'succeeded', messages: [] } } })
  })
  await page.route('**/runs/task-demo/events', route => route.fulfill({ status: 204 }))
  await page.goto('/c/chats/agent/dsh-work-assistant')
  await expect(page.getByText('公司的委外加工业务应该如何处理发料和库存扣减？').first()).toBeVisible()
  const input = page.getByRole('textbox', { name: '对话输入' })
  await input.fill('核对物料')
  await page.locator('input[type=file]').setInputFiles({ name: '清单.xlsx', mimeType: 'application/octet-stream', buffer: Buffer.from('sample') })
  const send = page.getByRole('button', { name: '发送消息', exact: true })
  await send.click()
  await expect(page.getByText(/清单.xlsx.*2500000.*请拆分文件.*trace-test/)).toBeVisible()
  await expect(input).toHaveValue('核对物料')
  expect(runs).toHaveLength(0)
  await send.click()
  await expect(input).toHaveValue('')
  expect(runs).toEqual([expect.objectContaining({
    fileIds: ['file-demo'], prompt: '核对物料',
    idempotencyKey: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
  })])
  expect(uploads).toBe(2)
  expect(errors).toEqual([])
  await page.unrouteAll({ behavior: 'wait' })
})
