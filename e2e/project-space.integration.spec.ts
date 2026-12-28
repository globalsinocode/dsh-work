import { expect, test } from '@playwright/test'

// P1 项目空间用户旅程（验收目录 e2e/catalog/project-space.md 与 collab-mode.md 中的 P1 条目）。
// 专用可丢弃 PostgreSQL + 真实 HTTP API；Runtime 为确定性合成实现，
// 不证明真实 DSH、模型质量或生产权限。
type Seed = {
  workspaceId: string
  scopedWorkspaceId: string
  archivedWorkspaceId: string
  archivedTaskId: string
  agentId: string
  agentMemberId: string
  ownerTaskId: string
  synthetic: boolean
}

/** 用例自建数据带随机后缀：同一夹具上重跑或 --repeat-each 时互不干扰。 */
function uniqueTitle(label: string) {
  return `${label}-${Math.random().toString(36).slice(2, 8)}`
}

type Page = import('@playwright/test').Page
type Locator = import('@playwright/test').Locator

/** 以指定测试身份打开一个独立的 browser context（多角色旅程不共享页面状态）。 */
async function openAs(
  browser: import('@playwright/test').Browser, baseURL: string | undefined, userId: string,
) {
  const context = await browser.newContext({ baseURL, extraHTTPHeaders: { 'x-test-user-id': userId } })
  return { context, page: await context.newPage() }
}

/** 页面上可见的对话输入框（任务详情里，“对话”页签的输入框隐藏但仍在页面里）。 */
function composerInput(scope: Page | Locator) {
  return scope.getByLabel('对话输入').filter({ visible: true })
}

/** 在输入框里 @ 一个 Agent 或同事。 */
async function mention(page: Page, name: string, scope: Page | Locator = page) {
  await composerInput(scope).pressSequentially('@')
  await page.getByRole('listbox', { name: /^提及 Agent/ }).getByRole('option', { name: new RegExp(`^${name}`) }).click()
}

/** 使用真实增强接口与测试 Runtime，确认正文以外的群聊状态都留在浏览器。 */
async function enhanceDraft(page: Page, prefix: string, draft: string) {
  const input = composerInput(page)
  const request = page.waitForRequest(r => r.method() === 'POST' && r.url().endsWith('/prompt-enhancements'))
  await page.getByRole('button', { name: '增强提问', exact: true }).click()
  expect((await request).postDataJSON()).toEqual({ requestId: expect.any(String), draft })
  await expect(input).toHaveValue(/受控测试运行已完成/, { timeout: 20_000 })
  expect((await input.inputValue()).startsWith(prefix)).toBeTruthy()
}

async function loadSeed(page: import('@playwright/test').Page): Promise<Seed> {
  const response = await page.request.get('/api/workbench/v1/test/fixtures')
  expect(response.ok()).toBeTruthy()
  const data = (await response.json()).data as Seed
  expect(data.synthetic).toBe(true)
  return data
}

test.describe('PS-E2E-03 Agent 任务执行、线程续接与成果', () => {
  test.use({ extraHTTPHeaders: { 'x-test-user-id': 'U00002' } })

  test('成员创建 Agent 任务、启动执行，并在任务线程中直接续接', async ({ page }) => {
    const seed = await loadSeed(page)
    await page.goto(`/c/chats/group/${seed.workspaceId}?tab=tasks`)
    await expect(page.getByRole('tab', { name: /^任务/ })).toHaveAttribute('aria-selected', 'true')

    const title = uniqueTitle('PS-E2E-03 Agent 任务')
    await page.getByRole('button', { name: '新建任务', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '新建任务' })
    await dialog.getByLabel('任务标题').fill(title)
    await dialog.getByTestId('project-task-assignee').click()
    await page.getByRole('option', { name: /项目空间助手/ }).click()
    await dialog.getByRole('button', { name: '保存', exact: true }).click()
    await expect(dialog).toBeHidden()

    const row = page.getByTestId('project-task-row').filter({ hasText: title })
    await expect(row).toHaveCount(1)
    await row.getByRole('button', { name: '立即执行' }).click()

    // 启动后停留在任务详情的任务对话（S3：页签行隐藏，面包屑到任务名）；@ 任务的 Agent 才执行。
    await expect(page).toHaveURL(new RegExp(`/c/chats/group/${seed.workspaceId}/tasks/[^/]+/thread/session-`))
    await expect(page.getByTestId('project-task-detail')).toContainText(title)
    await expect(page.getByTestId('project-task-detail')).toContainText(title)
    await expect(page.getByText(/受控测试运行已完成/).first()).toBeVisible({ timeout: 20_000 })
    await expect(page.getByPlaceholder('发消息，@项目空间助手 执行')).toBeVisible()

    const listResponse = await page.request.get(`/api/workbench/v1/workspaces/${seed.workspaceId}/project-tasks`)
    expect(listResponse.ok()).toBeTruthy()
    const tasks = (await listResponse.json()).data.items as Array<{ title: string; status: string; sessionId: string | null }>
    const startedTask = tasks.find(item => item.title === title)
    expect(startedTask?.sessionId).toBeTruthy()

    // 续接：@ 承接 Agent 的回复产生同一线程的第二次运行。
    await mention(page, '项目空间助手')
    await composerInput(page).pressSequentially('继续整理进展')
    await enhanceDraft(page, '@项目空间助手 ', '继续整理进展')
    const beforeSend = await page.request.get(`/api/workbench/v1/sessions/${startedTask!.sessionId}`)
    expect((await beforeSend.json()).data.runs).toHaveLength(1)
    const edited = '@项目空间助手 继续整理进展，补充明日计划'
    await composerInput(page).fill(edited)
    await page.getByRole('button', { name: '发送消息', exact: true }).click()
    await expect(page.getByTestId('task-conversation-message').getByText(edited, { exact: true })).toBeVisible()
    await expect.poll(async () => {
      const threadResponse = await page.request.get(`/api/workbench/v1/sessions/${startedTask!.sessionId}`)
      if (!threadResponse.ok()) return 0
      const thread = (await threadResponse.json()).data as { runs: Array<{ status: string }> }
      return thread.runs.length
    }, { timeout: 20_000 }).toBeGreaterThanOrEqual(2)

    const finalList = await page.request.get(`/api/workbench/v1/workspaces/${seed.workspaceId}/project-tasks`)
    const finalTask = ((await finalList.json()).data.items as Array<{ title: string; status: string; latestRunStatus: string | null }>)
      .find(item => item.title === title)
    // S4：执行成功不改任务状态，任务保持进行中，等成员标记完成。
    expect(finalTask?.status).toBe('in_progress')
  })
})

test.describe('PS-E2E-03 引用文件、成果标注与他人续接', () => {
  test.use({ extraHTTPHeaders: { 'x-test-user-id': 'U00002' } })

  test('成员引用共享文件启动任务；成果标注所属任务与发起人；负责人在自己的会话中续接', async ({ page, browser, baseURL }) => {
    const seed = await loadSeed(page)
    // 标题带 `P1-成果达成`：合成 Runtime 为这次执行登记一个成果（测试夹具，非真实 DSH 产出）。
    const title = uniqueTitle('PS-E2E-03 P1-成果达成')
    await page.goto(`/c/chats/group/${seed.workspaceId}?tab=tasks`)
    await page.getByRole('button', { name: '新建任务', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '新建任务' })
    await dialog.getByLabel('任务标题').fill(title)
    await dialog.getByTestId('project-task-assignee').click()
    await page.getByRole('option', { name: /项目空间助手/ }).click()
    // 下拉框的占位文字覆盖在输入框上，点它展开（与用户操作一致）。
    await dialog.getByText('选择已解析成功的共享文件').click()
    await page.getByRole('option', { name: 'P1-共享文件.txt（V1）' }).click()
    await dialog.getByTestId('project-task-schedule-editor').getByText('手动', { exact: true }).click()
    await dialog.getByRole('button', { name: '保存并立即执行' }).click()
    await expect(dialog).toBeHidden()

    // 第 1 步：任务详情内的任务对话；任务信息与启动消息都带着引用文件。
    await expect(page).toHaveURL(new RegExp(`/c/chats/group/${seed.workspaceId}/tasks/[^/]+/thread/session-`))
    const taskUrl = page.url()
    await expect(page.getByTestId('project-task-info')).toContainText('P1-共享文件.txt（V1）')
    await expect(page.getByLabel('附带文件').filter({ hasText: 'P1-共享文件.txt' }).first()).toBeVisible()
    await expect(page.getByTestId('task-conversation-run').filter({ hasText: '周衡 交给 项目空间助手 执行 · 执行完成' }))
      .toHaveCount(1, { timeout: 20_000 })
    await expect(page.getByTestId('project-task-detail-status')).toHaveText('进行中')

    const owner = await openAs(browser, baseURL, 'U00001')
    try {
      // 第 3 步：负责人在自己的会话中打开同一任务对话，@ 同一 Agent 继续执行。
      await owner.page.goto(taskUrl)
      await expect(owner.page.getByTestId('project-task-detail')).toContainText(title)
      // 回复也带 `P1-成果达成`：合成 Runtime 只为带该标记的输入登记成果。
      await mention(owner.page, '项目空间助手')
      await composerInput(owner.page).pressSequentially('补充华南区域的数据 P1-成果达成')
      await owner.page.getByRole('button', { name: '发送消息', exact: true }).click()
      await expect(owner.page.getByTestId('task-conversation-run').filter({ hasText: '林岚 交给 项目空间助手 执行 · 执行完成' }))
        .toHaveCount(1, { timeout: 20_000 })
      await expect(owner.page.getByTestId('task-conversation-run')).toHaveCount(2)

      // 第 2 步：文件页签的“成果”筛选按任务与发起人标注两次执行各自的成果（旧 ?tab=artifacts 进入该筛选）。
      await owner.page.goto(`/c/chats/group/${seed.workspaceId}?tab=artifacts`)
      const origins = owner.page.getByTestId('artifact-card-origin').filter({ hasText: `任务「${title}」` })
      await expect(origins).toHaveCount(2)
      await expect(origins.filter({ hasText: /项目空间助手 \S+ · 周衡 发起$/ })).toHaveCount(1)
      await expect(origins.filter({ hasText: /项目空间助手 \S+ · 林岚 发起$/ })).toHaveCount(1)

      // 成果与上传文件同样可以引用到对话：回到对话页签，输入区上方带着该成果。
      const artifactRow = owner.page.getByTestId('workspace-artifact-row').filter({ has: origins }).first()
      const artifactName = (await artifactRow.locator('.workspace-file-row__name-text').textContent())?.trim() ?? ''
      await artifactRow.getByTestId('workspace-artifact-reference').click()
      await expect(owner.page.getByTestId('group-referenced-file')).toContainText(artifactName)
    } finally {
      await owner.context.close()
    }
  })
})

test.describe('PS-E2E-04 成员权限相同与归档空间的任务写入口', () => {
  test.use({ extraHTTPHeaders: { 'x-test-user-id': 'U00003' } })

  test('非创建人的成员同样有新建任务与他人任务的操作入口', async ({ page }) => {
    const seed = await loadSeed(page)
    await page.goto(`/c/chats/group/${seed.workspaceId}?tab=tasks`)
    const row = page.getByTestId('project-task-row').filter({ hasText: 'P1 活跃空间任务' })
    await expect(row).toHaveCount(1)
    await expect(page.getByRole('button', { name: '新建任务', exact: true })).toHaveCount(1)
    expect(await row.locator('button').count()).toBeGreaterThan(0)
  })
})

test.describe('PS-E2E-04 归档空间写入口', () => {
  test.use({ extraHTTPHeaders: { 'x-test-user-id': 'U00001' } })

  test('创建人打开归档空间时任务保持只读', async ({ page }) => {
    const seed = await loadSeed(page)
    await page.goto(`/c/chats/group/${seed.archivedWorkspaceId}?tab=tasks`)
    await expect(page.getByTestId('workspace-archived-alert')).toBeVisible()
    const row = page.getByTestId('project-task-row').filter({ hasText: '归档前的任务' })
    await expect(row).toHaveCount(1)
    await expect(page.getByRole('button', { name: '新建任务', exact: true })).toHaveCount(0)
    await expect(row.locator('button')).toHaveCount(0)
  })
})

test.describe('PS-E2E-07 任务对话（项目空间 S3）', () => {
  test.use({ extraHTTPHeaders: { 'x-test-user-id': 'U00002' } })

  async function createTask(page: import('@playwright/test').Page, workspaceId: string, title: string, assignee: RegExp | string, waitForTask = true) {
    await page.goto(`/c/chats/group/${workspaceId}?tab=tasks`)
    await page.getByRole('button', { name: '新建任务', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '新建任务' })
    await dialog.getByLabel('任务标题').fill(title)
    await dialog.getByTestId('project-task-assignee').click()
    await page.getByRole('option', { name: assignee }).click()
    await dialog.getByRole('button', { name: '保存', exact: true }).click()
    await expect(dialog).toBeHidden()
    // 任务对话读完任务信息才能发言，在这之前点发送只会提示稍候。
    const taskLoaded = waitForTask && page.waitForResponse(response => /\/project-tasks\?.*sessionId=/.test(response.url()))
    await page.getByTestId('project-task-row').filter({ hasText: title }).getByTestId('project-task-open').click()
    await expect(page).toHaveURL(new RegExp(`/c/chats/group/${workspaceId}/tasks/[^/]+/thread/session-`))
    await expect(page.getByTestId('project-task-detail')).toContainText(title)
    await taskLoaded
  }

  async function runCount(page: import('@playwright/test').Page, workspaceId: string, title: string) {
    const list = await page.request.get(`/api/workbench/v1/workspaces/${workspaceId}/project-tasks`)
    const task = ((await list.json()).data.items as Array<{ title: string; sessionId: string | null }>)
      .find(item => item.title === title)
    expect(task?.sessionId).toBeTruthy()
    const thread = await page.request.get(`/api/workbench/v1/sessions/${task!.sessionId}`)
    return ((await thread.json()).data as { runs: unknown[] }).runs.length
  }

  test('负责人在任务对话中更新进度并标记完成，不触发 Agent', async ({ page }) => {
    const seed = await loadSeed(page)
    const title = uniqueTitle('PS-E2E-07 员工任务')
    await createTask(page, seed.workspaceId, title, '周衡')

    await expect(page.getByTestId('project-task-detail-status')).toHaveText('未开始')
    await expect(page.getByTestId('task-send-agent')).toHaveCount(0)
    await expect(page.getByText('设为当前进展')).toHaveCount(0)

    // TK-S1：负责人发言即成为当前进展（不单独设置、不多一条系统记录），任务自动进入“进行中”。
    await page.getByPlaceholder('更新进度或写评论…').fill('已完成数据收集')
    await page.getByRole('button', { name: '发送消息', exact: true }).click()
    await expect(page.getByTestId('project-task-detail-secondary')).toHaveText('已完成数据收集')
    await expect(page.getByTestId('task-conversation-event').filter({ hasText: '将当前进展更新为' })).toHaveCount(0)
    await expect(page.getByTestId('task-conversation-message').filter({ hasText: '已完成数据收集' })
      .getByTestId('task-conversation-tag')).toHaveText('负责人')
    await expect(page.getByTestId('task-conversation-event').filter({ hasText: '周衡 更新了进度，任务进入进行中' })).toHaveCount(1)
    await expect(page.getByTestId('project-task-detail-status')).toHaveText('进行中')

    // 员工任务的主操作“标记完成”：完成说明作为完成记录出现在对话中。
    await page.getByTestId('project-task-primary-complete').click()
    const completion = page.getByRole('dialog', { name: `完成任务“${title}”` })
    await completion.getByLabel('完成说明').fill('报表已交付')
    await completion.getByRole('button', { name: '确认完成' }).click()
    await expect(completion).toBeHidden()
    const completed = page.getByTestId('task-conversation-event').filter({ hasText: '周衡 标记完成' })
    await expect(completed).toHaveCount(1)
    await expect(completed).toContainText('报表已交付')
    await expect(page.getByTestId('project-task-detail-status')).toHaveText('已完成')

    expect(await runCount(page, seed.workspaceId, title)).toBe(0)
  })

  test('任务归属读取完成前保留输入并禁用发送，完成后只写入一次', async ({ page }) => {
    const seed = await loadSeed(page)
    let releaseLookup!: () => void
    const lookupGate = new Promise<void>(resolve => { releaseLookup = resolve })
    await page.route('**/project-tasks?**', async route => {
      if (new URL(route.request().url()).searchParams.has('sessionId')) await lookupGate
      await route.continue()
    })
    let writes = 0
    page.on('request', request => {
      if (request.method() === 'POST' && /\/sessions\/[^/]+\/messages$/.test(new URL(request.url()).pathname)) writes++
    })
    const title = uniqueTitle('PS-E2E-07a 员工任务')
    try {
      await createTask(page, seed.workspaceId, title, '周衡', false)
      const input = page.getByPlaceholder('更新进度或写评论…')
      await input.fill('任务信息读完再发送')
      const send = page.getByRole('button', { name: '发送消息', exact: true })
      await expect(send).toBeDisabled()
      await expect(page.getByTestId('composer-blocked')).toContainText('正在读取任务信息')
      expect(writes).toBe(0)
      releaseLookup()
      await expect(send).toBeEnabled()
      await expect(input).toHaveValue('任务信息读完再发送')
      await send.click()
      await expect(page.getByTestId('task-conversation-message').filter({ hasText: '任务信息读完再发送' })
        .getByTestId('task-conversation-tag')).toHaveText('负责人')
      await expect(page.getByTestId('project-task-detail-status')).toHaveText('进行中')
      expect(writes).toBe(1)
      expect(await runCount(page, seed.workspaceId, title)).toBe(0)
    } finally {
      releaseLookup()
    }
  })

  test('Agent 任务不 @ 只是评论，@ Agent 才开始执行，执行详情只能返回任务对话', async ({ page }) => {
    const seed = await loadSeed(page)
    const title = uniqueTitle('PS-E2E-07 Agent 任务')
    await createTask(page, seed.workspaceId, title, /项目空间助手/)

    await expect(page.getByTestId('task-conversation-start')).toBeVisible()

    // 不 @：标注“评论”，不产生 Run，任务仍未开始。
    await expect(page.getByTestId('task-send-agent')).toHaveCount(0)
    await page.getByPlaceholder('发消息，@项目空间助手 执行').fill('先看下简报再开始')
    await page.getByRole('button', { name: '发送消息', exact: true }).click()
    await expect(page.getByTestId('task-conversation-message').filter({ hasText: '先看下简报再开始' })
      .getByTestId('task-conversation-tag')).toHaveText('评论')
    await expect(page.getByTestId('task-conversation-start')).toBeVisible()
    expect(await runCount(page, seed.workspaceId, title)).toBe(0)

    // @ Agent：未执行过时带补充要求开始执行，执行记录出现在对话中。
    await mention(page, '项目空间助手')
    await composerInput(page).pressSequentially('重点关注交付风险')
    await page.getByRole('button', { name: '发送消息', exact: true }).click()
    await expect(page.getByTestId('task-conversation-message').filter({ hasText: '重点关注交付风险' }).first()).toBeVisible()
    const runRecord = page.getByTestId('task-conversation-run').filter({ hasText: '周衡 交给 项目空间助手 执行 · 执行完成' })
    await expect(runRecord).toHaveCount(1, { timeout: 20_000 })
    await expect(page.getByTestId('task-conversation-start')).toHaveCount(0)
    // S4：执行成功不改任务状态，任务保持进行中；回复首句成为当前进展。
    await expect(page.getByTestId('project-task-detail-status')).toHaveText('进行中')
    await expect(page.getByTestId('project-task-detail-secondary')).not.toBeEmpty()
    expect(await runCount(page, seed.workspaceId, title)).toBe(1)

    // 执行详情不提供输入框，只能回到任务对话发言。
    await runRecord.click()
    await expect(page.getByTestId('run-view-task-return')).toBeVisible()
    await expect(page.getByRole('button', { name: '发送消息', exact: true })).toHaveCount(0)
    await page.getByTestId('run-view-back-to-task').click()
    await expect(page.getByTestId('task-info-pane')).toBeVisible()
    await expect(page.getByTestId('task-conversation-run')).toHaveCount(1)

    // S4：Agent 任务同样由人标记完成；完成后只能评论。
    await page.getByRole('button', { name: '更多任务操作' }).click()
    await page.getByRole('menuitem', { name: '标记完成' }).click()
    const completion = page.getByRole('dialog', { name: `完成任务“${title}”` })
    await completion.getByLabel('完成说明').fill('首轮分析已交付')
    await completion.getByRole('button', { name: '确认完成' }).click()
    await expect(completion).toBeHidden()
    await expect(page.getByTestId('project-task-detail-status')).toHaveText('已完成')
    await expect(page.getByPlaceholder('发消息', { exact: true })).toBeVisible()
  })
})

// S4 执行规则：新建时选择规则并“保存并立即执行”；到点的定时执行以“定时执行”记录出现在任务对话中。
test.describe('PS-E2E-08 执行规则（项目空间 S4）', () => {
  test.use({ extraHTTPHeaders: { 'x-test-user-id': 'U00002' } })

  test('新建工作日规则并立即执行，修改规则，到点的定时执行出现在任务对话中', async ({ page }) => {
    const seed = await loadSeed(page)
    await page.goto(`/c/chats/group/${seed.workspaceId}?tab=tasks`)
    const title = uniqueTitle('PS-E2E-08 定时任务')
    await page.getByRole('button', { name: '新建任务', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '新建任务' })
    await dialog.getByLabel('任务标题').fill(title)
    await dialog.getByTestId('project-task-assignee').click()
    await page.getByRole('option', { name: /项目空间助手/ }).click()
    const rule = dialog.getByTestId('project-task-schedule-editor')
    await expect(rule.getByRole('radio', { name: '手动' })).toBeChecked()
    await expect(rule.getByTestId('project-task-schedule-time')).toHaveCount(0)
    await rule.getByText('工作日', { exact: true }).click()
    await dialog.getByRole('button', { name: '保存并立即执行' }).click()
    await expect(dialog).toBeHidden()

    // 保存后直接进入任务对话并开始第一次执行。
    await expect(page).toHaveURL(new RegExp(`/c/chats/group/${seed.workspaceId}/tasks/[^/]+/thread/session-`))
    await expect(page.getByTestId('project-task-fact-schedule')).toContainText('工作日 09:00 执行')
    await expect(page.getByTestId('task-conversation-run').filter({ hasText: '周衡 交给 项目空间助手 执行 · 执行完成' }))
      .toHaveCount(1, { timeout: 20_000 })
    await expect(page.getByTestId('project-task-detail-status')).toHaveText('进行中')

    // 修改规则：对话中出现系统记录。
    await page.getByTestId('project-task-schedule-edit').click()
    const editor = page.getByRole('dialog', { name: '编辑任务' })
    await editor.getByTestId('project-task-schedule-editor').getByText('手动', { exact: true }).click()
    await editor.getByRole('button', { name: '保存', exact: true }).click()
    await expect(editor).toBeHidden()
    await expect(page.getByTestId('project-task-fact-schedule')).toContainText('手动执行')
    await expect(page.getByTestId('task-conversation-event').filter({ hasText: '将执行规则改为手动' })).toHaveCount(1)

    // 到点（测试钩子拨动时间点）：以“定时执行”记录出现，不显示固定提示。
    const taskId = page.url().match(/tasks\/([^/]+)/)![1]!
    const fired = await page.request.post(`/api/workbench/v1/test/project-tasks/${taskId}/fire-schedule`)
    expect(fired.ok()).toBeTruthy()
    await page.reload()
    await expect(page.getByTestId('task-conversation-run').filter({ hasText: /定时执行 · 执行完成/ }))
      .toHaveCount(1, { timeout: 20_000 })
    await expect(page.getByText('按任务说明执行本期工作')).toHaveCount(0)

    // Agent 执行结果写进空间的最近动态（群信息），带任务标题。
    await page.goto(`/c/chats/group/${seed.workspaceId}?tab=tasks&info=1`)
    await expect(page.getByTestId('group-info-activity').filter({ hasText: `项目空间助手 完成了任务“${title}”的一次执行` }).first())
      .toBeVisible({ timeout: 20_000 })
  })

})

// TK-S3：手动执行的 Agent 任务由 Agent 在执行中判断已完成（合成 Runtime 经工具处理器调用 project_task_mark_done）。
test.describe('PS-E2E-12 Agent 自主完成（TK-S3）', () => {
  test.use({ extraHTTPHeaders: { 'x-test-user-id': 'U00002' } })

  test('立即执行后 Agent 判断已完成，执行成功收尾时任务进入已完成', async ({ page }) => {
    const seed = await loadSeed(page)
    const title = uniqueTitle('PS-E2E-12 P1-判断完成')
    const created = await page.request.post(`/api/workbench/v1/workspaces/${seed.workspaceId}/project-tasks`, {
      data: { title, assignee: { type: 'agent', id: seed.agentMemberId } },
    })
    expect(created.ok()).toBeTruthy()
    const taskId = (await created.json()).data.id as string

    await page.goto(`/c/chats/group/${seed.workspaceId}/tasks/${taskId}`)
    await expect(page.getByTestId('project-task-detail-status')).toHaveText('未开始')
    await page.getByTestId('project-task-primary-start').click()
    await expect(page.getByTestId('task-conversation-event').filter({ hasText: '项目空间助手 判断任务已完成' }))
      .toHaveCount(1, { timeout: 20_000 })
    await expect(page.getByTestId('project-task-detail-status')).toHaveText('已完成')
    await expect(page.getByTestId('project-task-fact-done')).toBeVisible()

    const task = (await (await page.request.get(`/api/workbench/v1/workspaces/${seed.workspaceId}/project-tasks/${taskId}`)).json()).data as { status: string; completionNote: string | null }
    expect(task.status).toBe('done')
    expect(task.completionNote).toBe('P1 合成：任务要求的内容已全部交付')
  })
})

test.describe('MODE-E2E-09/10 群聊（S5d）', () => {
  test.use({ extraHTTPHeaders: { 'x-test-user-id': 'U00002' } })


  test('群聊中讨论不触发执行，@Agent 才执行；任务卡片进入群组内的任务详情', async ({ page }) => {
    const seed = await loadSeed(page)
    await page.goto(`/c/chats/group/${seed.workspaceId}`)
    const chat = page.getByRole('region', { name: '群聊' })
    await expect(page.getByRole('tab', { name: '对话' })).toHaveAttribute('aria-selected', 'true')

    // 群里有其他同事：不预选 Agent，直接发送就是讨论，不产生执行。
    const discussion = uniqueTitle('MODE-09 讨论')
    const entriesBefore = await chat.getByTestId('group-run-entry').count()
    await expect(page.getByLabel('对话输入')).toBeVisible()
    await expect(page.getByTestId('group-preset')).toHaveCount(0)
    await page.getByLabel('对话输入').fill(discussion)
    await page.getByRole('button', { name: '发送消息', exact: true }).click()
    await expect(chat.locator('.user-message', { hasText: discussion })).toBeVisible()
    const discussionTimeline = await page.request.get(`/api/workbench/v1/workspaces/${seed.workspaceId}/timeline`)
    expect(discussionTimeline.ok()).toBeTruthy()
    const sentDiscussion = ((await discussionTimeline.json()).data.items as Array<{ kind: string; content?: string; runId?: string | null }>)
      .filter(item => item.kind === 'message' && item.content === discussion)
    expect(sentDiscussion).toHaveLength(1)
    expect(sentDiscussion[0]!.runId).toBeNull()
    await expect(chat.getByTestId('group-run-entry')).toHaveCount(entriesBefore)

    // @Agent：回复进入时间线，问题与回复之间不再单独显示执行记录（D36）；续写最近一段讨论（不新增话题）。
    const dividers = await chat.locator('.collab-group-timeline__divider').count()
    const ask = uniqueTitle('MODE-09 执行')
    await mention(page, '项目空间助手')
    await page.getByLabel('对话输入').pressSequentially(ask)
    await page.getByRole('button', { name: '发送消息', exact: true }).click()
    await expect(chat.getByText(/受控测试运行已完成/).last()).toBeVisible({ timeout: 20_000 })
    await expect(chat.getByTestId('group-run-entry')).toHaveCount(entriesBefore)
    expect(await chat.locator('.collab-group-timeline__divider').count()).toBe(dividers)

    // 回复下的“查看执行详情”进入群组内的执行详情。
    const reply = chat.locator('.conversation-message--assistant:not([data-testid="group-run-entry"])', { hasText: '受控测试运行已完成' }).last()
    await expect(reply).not.toContainText('发起')
    await reply.getByRole('button', { name: '查看执行详情' }).click()
    await expect(page).toHaveURL(new RegExp(`/c/chats/group/${seed.workspaceId}/conversations/run-`))
    await page.getByRole('tab', { name: '对话' }).click()

    // 在“任务”页签新建任务，回到对话出现任务卡片，点卡片进入任务详情。
    const title = uniqueTitle('MODE-10 任务')
    await page.getByRole('tab', { name: /^任务/ }).click()
    await expect(page).toHaveURL(new RegExp(`/c/chats/group/${seed.workspaceId}\\?tab=tasks`))
    await page.getByRole('button', { name: '新建任务', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '新建任务' })
    await dialog.getByLabel('任务标题').fill(title)
    await dialog.getByTestId('project-task-assignee').click()
    await page.getByRole('option', { name: /项目空间助手/ }).click()
    await dialog.getByRole('button', { name: '保存', exact: true }).click()
    await expect(dialog).toBeHidden()
    await page.getByRole('tab', { name: '对话' }).click()
    await page.getByRole('button', { name: `打开任务：${title}` }).click()
    await expect(page).toHaveURL(new RegExp(`/c/chats/group/${seed.workspaceId}/tasks/[^/]+`))
    await expect(page.getByTestId('project-task-detail')).toContainText(title)

    // D37：右栏默认显示任务信息，与任务对话并列；头部“群信息”切到群信息（A 的右栏：简报、成员与 Agent）。
    await expect(page.getByRole('tab', { name: '任务信息' })).toHaveAttribute('aria-selected', 'true')
    await expect(page.getByTestId('task-info-pane').getByTestId('project-task-info')).toBeVisible()
    await page.getByRole('button', { name: '群信息', exact: true }).click()
    await expect(page).toHaveURL(/info=1/)
    await expect(page.getByRole('tab', { name: '群信息' })).toHaveAttribute('aria-selected', 'true')
  })
})

test.describe('MODE-E2E-16 群组任务详情（D37）', () => {
  test.use({ extraHTTPHeaders: { 'x-test-user-id': 'U00002' } })


  test('任务对话与任务信息并列；回复下有成果与执行步骤，继续修改的引用随 @ Agent 的消息执行', async ({ page }) => {
    const seed = await loadSeed(page)
    // 标题带 `P1-成果达成`：合成 Runtime 为这次执行登记一个成果（测试夹具，非真实 DSH 产出）。
    const title = uniqueTitle('MODE-16 P1-成果达成')
    const created = await page.request.post(`/api/workbench/v1/workspaces/${seed.workspaceId}/project-tasks`, {
      data: { title, description: 'MODE-16 任务说明', assignee: { type: 'agent', id: seed.agentMemberId } },
    })
    expect(created.ok()).toBeTruthy()
    const taskId = (await created.json()).data.id as string
    const started = await page.request.post(`/api/workbench/v1/workspaces/${seed.workspaceId}/project-tasks/${taskId}/start`, {
      data: { idempotencyKey: `mode-16-${taskId}` },
    })
    expect(started.ok()).toBeTruthy()

    await page.goto(`/c/chats/group/${seed.workspaceId}/tasks/${taskId}`)
    await expect(page).toHaveURL(new RegExp(`/c/chats/group/${seed.workspaceId}/tasks/${taskId}/thread/session-`))
    const thread = page.getByRole('main', { name: '对话内容' })
    const reply = thread.locator('.conversation-message--assistant', { hasText: '成果已登记' })
    await expect(reply).toBeVisible({ timeout: 20_000 })

    // 任务信息与任务对话同时可见；不再有面包屑与“执行详情”按钮。
    const info = page.getByTestId('task-info-pane').getByTestId('project-task-info')
    await expect(info).toBeVisible()
    await expect(page.getByTestId('project-task-description')).toContainText('MODE-16 任务说明')
    await expect(page.getByTestId('workspace-crumb-task')).toHaveCount(0)
    await expect(page.getByTestId('project-task-run-detail')).toHaveCount(0)
    await page.getByRole('button', { name: '更多任务操作' }).click()
    await expect(page.getByRole('menuitem', { name: '编辑任务' })).toBeVisible()
    await expect(page.getByRole('menuitem', { name: '标记完成' })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('task-complete-from-conversation')).toHaveCount(0)

    // 回复下：这次执行登记的成果与可展开的执行步骤。
    const preview = reply.getByRole('button', { name: /^预览成果 P1-任务成果-/ })
    await expect(preview).toBeVisible()
    await preview.click()
    const closePreview = page.getByRole('button', { name: '关闭成果预览' })
    await expect(closePreview).toBeVisible()
    await expect(preview).toHaveAttribute('aria-pressed', 'true')
    await closePreview.click()
    await expect(closePreview).toBeHidden()
    const steps = reply.getByTestId('run-steps-disclosure').locator('summary')
    await steps.click()
    await expect(steps).toHaveText(/已完成 \d+ 个步骤|这次执行没有记录步骤/)

    // 继续修改：成果作为引用随下一条 @ Agent 的消息发送。
    await reply.getByRole('button', { name: '继续修改' }).click()
    await expect(page.getByTestId('referenced-artifacts')).toContainText('P1-任务成果-')
    const runRequest = page.waitForRequest(request => request.method() === 'POST' && /\/sessions\/[^/]+\/runs$/.test(request.url()))
    // “对话”页签的群聊输入框隐藏但仍在页面里：限定在任务详情的任务对话内。
    const taskThread = page.locator('.project-task-detail__thread')
    await mention(page, '项目空间助手', taskThread)
    await taskThread.getByLabel('对话输入').pressSequentially('MODE-16 补充华南')
    await enhanceDraft(page, '@项目空间助手 ', 'MODE-16 补充华南')
    await expect(page.getByTestId('referenced-artifacts')).toContainText('P1-任务成果-')
    await taskThread.getByRole('button', { name: '发送消息', exact: true }).click()
    expect(((await runRequest).postDataJSON() as { fileIds: string[] }).fileIds).toHaveLength(1)
    await expect(page.getByTestId('referenced-artifacts')).toHaveCount(0)

    // 执行记录进入该次执行详情。
    const runRecord = page.getByTestId('task-conversation-run').last()
    await expect(runRecord).toBeVisible({ timeout: 20_000 })
    await runRecord.click()
    await expect(page).toHaveURL(new RegExp(`/c/chats/group/${seed.workspaceId}/tasks/${taskId}/thread/run-`))
  })
})

test.describe('PS-E2E-11 群助手拆解项目（2026-12 第 4 步）', () => {
  test.use({ extraHTTPHeaders: { 'x-test-user-id': 'U00002' } })

  test('标题行“拆解项目”切到对话页签，在群聊输入框填好 @群助手 的请求，由人发送', async ({ page }) => {
    const seed = await loadSeed(page)
    await page.goto(`/c/chats/group/${seed.workspaceId}?tab=tasks`)
    await page.getByRole('button', { name: '拆解项目', exact: true }).click()
    await expect(page).toHaveURL(new RegExp(`/c/chats/group/${seed.workspaceId}$`))
    const chat = page.getByRole('region', { name: '群聊' })
    await expect(composerInput(chat)).toHaveValue('@群助手 按项目目标拆解任务，直接加到任务列表')
    await expect(composerInput(chat)).toBeFocused()
  })
})

test.describe('MODE-E2E-09 归档群组（S5d）', () => {
  // 归档夹具空间的创建人是 U00001（与 PS-E2E-04 归档用例同一身份）。
  test.use({ extraHTTPHeaders: { 'x-test-user-id': 'U00001' } })


  test('归档群组可读但不显示输入区', async ({ page }) => {
    const seed = await loadSeed(page)
    await page.goto(`/c/chats/group/${seed.archivedWorkspaceId}`)
    await expect(page.getByRole('region', { name: '群聊' })).toBeVisible()
    await expect(page.getByTestId('group-archived-notice')).toBeVisible()
    await expect(page.getByLabel('对话输入')).toHaveCount(0)
  })
})

test.describe('MODE-E2E-13 群组未读（S5e）', () => {
  // 成员 U00003 是读者，成员 U00002 在另一个独立的 browser context 中发言。
  test.use({ extraHTTPHeaders: { 'x-test-user-id': 'U00003' } })


  test('他人在群里发言后出现未读，打开群组即已读并保存在服务端', async ({ page, browser, baseURL }) => {
    const seed = await loadSeed(page)
    const read = await page.request.post(`/api/workbench/v1/me/conversation-targets/group/${seed.workspaceId}/read`, { data: {} })
    expect(read.ok()).toBeTruthy()
    await page.goto('/c/chats')
    const row = () => page.getByRole('list', { name: '对话' }).getByRole('button', { name: /^P1 项目空间/ })
    await expect(row()).toBeVisible()
    await expect(row().getByTestId('conversation-unread')).toHaveCount(0)

    const member = await browser.newContext({ baseURL, extraHTTPHeaders: { 'x-test-user-id': 'U00002' } })
    try {
      const memberPage = await member.newPage()
      await memberPage.goto(`/c/chats/group/${seed.workspaceId}`)
      const message = uniqueTitle('MODE-13 新进展')
      // 群里有其他同事，不预选 Agent：这条是讨论，不触发执行。
      await memberPage.getByLabel('对话输入').fill(message)
      await memberPage.getByRole('button', { name: '发送消息', exact: true }).click()
      await expect(memberPage.getByRole('region', { name: '群聊' }).locator('.user-message', { hasText: message })).toBeVisible()
      // 发言者本人：正打开该群组，自己的发言不产生未读。
      await expect(memberPage.getByRole('list', { name: '对话' }).getByRole('button', { name: /^P1 项目空间/ }).getByTestId('conversation-unread')).toHaveCount(0)
    } finally {
      await member.close()
    }

    // 读者回到对话页（重新加载列表）后出现未读；预览为他人的新发言。
    await page.reload()
    await expect(row()).toContainText('周衡：MODE-13 新进展')
    await expect(row()).toHaveAccessibleName(/，1 条未读$/)

    await row().click()
    await expect(page).toHaveURL(new RegExp(`/c/chats/group/${seed.workspaceId}$`))
    await expect(row().getByTestId('conversation-unread')).toHaveCount(0)
    await page.reload()
    await expect(row()).toBeVisible()
    await expect(row().getByTestId('conversation-unread')).toHaveCount(0)
  })
})

test.describe('AMP-RO-01 项目空间不再出现数据范围（RO-S1）', () => {
  test.use({ extraHTTPHeaders: { 'x-test-user-id': 'U00001' } })

  test('Agent 名册不显示可交付数据范围，加入范围更小的员工不再弹出收紧确认', async ({ page }) => {
    const seed = await loadSeed(page)
    // 防御：上一次中断的运行可能留下顾远。
    await page.request.delete(`/api/workbench/v1/workspaces/${seed.scopedWorkspaceId}/members/U00004`)
    try {
      await page.goto(`/c/chats/group/${seed.scopedWorkspaceId}?info=1`)
      const info = page.getByTestId('collab-group-info')
      await info.getByRole('button', { name: '添加成员' }).click()
      await page.getByRole('menuitem', { name: 'Agent' }).click()
      const agents = page.getByRole('dialog', { name: '管理 Agent' })
      await expect(agents.getByTestId('agent-member-row').filter({ hasText: '区域数据助手' })).toHaveCount(1)
      await expect(agents.getByTestId('agent-deliverable-scopes')).toHaveCount(0)
      await expect(agents).not.toContainText('数据范围')
      await agents.getByRole('button', { name: '关闭', exact: true }).click()
      await expect(agents).toBeHidden()

      await info.getByRole('button', { name: '添加成员' }).click()
      await page.getByRole('menuitem', { name: '同事' }).click()
      const dialog = page.getByRole('dialog', { name: '管理成员' })
      await dialog.getByTestId('member-add-employee').click()
      await dialog.getByRole('textbox', { name: '输入姓名搜索企业员工' }).fill('顾远')
      await dialog.getByTestId('member-candidate-row').filter({ hasText: '顾远' }).getByRole('button', { name: '加入' }).click()
      await expect(dialog.getByTestId('member-row').filter({ hasText: '顾远' })).toHaveCount(1)
      await expect(page.getByRole('dialog', { name: '加入后 Agent 的可用数据范围会缩小' })).toHaveCount(0)
    } finally {
      await page.request.delete(`/api/workbench/v1/workspaces/${seed.scopedWorkspaceId}/members/U00004`)
    }
  })
})

test.describe('MODE-E2E-22 群聊回复、引用与通知（GC-S2）', () => {
  // 林岚（U00001，受控测试环境里页面的登录身份）与周衡（U00002）同时向同一个 Agent 提问。
  test.use({ extraHTTPHeaders: { 'x-test-user-id': 'U00001' } })

  test('两人同时提问各得到回复；点引用跳回所答的问题；回复 Agent 与同事；提问者从通知定位到回复', async ({ page, browser, baseURL }) => {
    const seed = await loadSeed(page)
    const colleague = await openAs(browser, baseURL, 'U00002')
    try {
      await page.goto(`/c/chats/group/${seed.workspaceId}`)
      const chat = page.getByRole('region', { name: '群聊' })
      const input = page.getByLabel('对话输入')
      await expect(input).toBeVisible()
      // 先留一条讨论，两次提问都接在这一段里。
      const opening = uniqueTitle('MODE-22 开场')
      await input.fill(opening)
      await page.getByRole('button', { name: '发送消息', exact: true }).click()
      await expect(chat.locator('.user-message', { hasText: opening })).toBeVisible()
      type Entry = { id: string; role?: string; content?: string; sessionId: string; runId?: string | null }
      const timeline = async () => (await (await page.request.get(`/api/workbench/v1/workspaces/${seed.workspaceId}/timeline`)).json()).data.items as Entry[]
      const sessionId = (await timeline()).find(item => item.content === opening)!.sessionId
      /** 某次执行的回复条目：同一夹具上重跑时，不与之前同文案的回复混淆。 */
      const replyOf = async (runId: string) => {
        let id: string | undefined
        await expect.poll(async () => {
          id = (await timeline()).find(item => item.role === 'assistant' && item.runId === runId)?.id
          return Boolean(id)
        }, { timeout: 20_000 }).toBe(true)
        const entry = chat.locator(`[data-entry-id="${id}"]`)
        await expect(entry).toBeVisible()
        return entry
      }

      const [mine, theirs] = [uniqueTitle('MODE-22 林岚的问题'), uniqueTitle('MODE-22 周衡的问题')]
      const ask = (from: Page, question: string) => from.request.post(`/api/workbench/v1/sessions/${sessionId}/runs`, {
        data: { prompt: `@项目空间助手 ${question}`, idempotencyKey: question, workspaceAgentMemberId: seed.agentMemberId },
      })
      const started = await Promise.all([ask(page, mine), ask(colleague.page, theirs)])
      for (const response of started) expect(response.ok()).toBeTruthy()
      const [runId, theirRunId] = await Promise.all(started.map(async response => (await response.json()).data.id as string)) as [string, string]

      // 两个回复都到齐后，其中一个回复与问题之间隔着别人的问题或回复：上方显示一行引用，点击跳回并高亮。
      const [myReply, theirReply] = await Promise.all([replyOf(runId), replyOf(theirRunId)])
      const quote = myReply.or(theirReply).getByTestId('message-quote').first()
      await expect(quote).toBeVisible()
      const quotedText = (await quote.innerText()).split('：')[1]!
      expect(quotedText).not.toContain('@项目空间助手')
      await quote.click()
      const target = chat.locator('.is-highlighted')
      await expect(target).toContainText(quotedText)
      await expect(target).toBeInViewport()

      // 回复 Agent：自动 @ 它、输入框里显示引用；发出后消息带引用并再次执行。
      await theirReply.getByRole('button', { name: '回复', exact: true }).click()
      await expect(input).toHaveValue('@项目空间助手 ')
      await expect(page.getByTestId('group-reply-context')).toContainText('项目空间助手：')
      const follow = uniqueTitle('MODE-22 追问')
      await input.pressSequentially(follow)
      await page.getByRole('button', { name: '发送消息', exact: true }).click()
      const followed = chat.locator('.user-message', { hasText: follow })
      await expect(followed.getByTestId('message-quote')).toContainText('项目空间助手：')
      await expect(page.getByTestId('group-reply-context')).toHaveCount(0)
      const followRunId = (await timeline()).find(item => item.role === 'user' && item.content?.includes(follow))!.runId!
      await expect(await replyOf(followRunId)).toContainText('受控测试运行已完成')

      // 回复同事：自动 @ 对方，只作为讨论；漏了空格时拦下。
      const theirMessage = chat.locator('[data-entry-id^="m:"]', { has: page.locator('.user-message', { hasText: theirs }) })
      await theirMessage.hover()
      await theirMessage.getByRole('button', { name: '回复 周衡' }).click()
      await expect(input).toHaveValue('@周衡 ')
      await input.fill('@周衡这个我来跟')
      await expect(page.getByTestId('composer-mention-hint')).toHaveText('在“@周衡”后加一个空格')
      await expect(page.getByRole('button', { name: '发送消息', exact: true })).toBeDisabled()
      const remind = uniqueTitle('MODE-22 我来跟')
      await input.fill(`@周衡 ${remind}`)
      await page.getByRole('button', { name: '发送消息', exact: true }).click()
      await expect(chat.locator('.user-message', { hasText: remind }).getByTestId('message-quote')).toContainText('周衡：')
      expect((await timeline()).find(item => item.content?.includes(remind))!.runId).toBeNull()

      // 提问者的通知：打开群聊并定位到那次执行的回复。
      const notices = (await (await page.request.get('/api/workbench/v1/me/notifications')).json()).data.items as Array<{ kind: string; target: { id: string } | null }>
      expect(notices.filter(item => item.kind === 'agent_replied' && item.target?.id === runId)).toHaveLength(1)
      await page.goto(`/c/chats/group/${seed.workspaceId}?run=${runId}`)
      await expect(chat.locator('.is-highlighted')).toContainText('受控测试运行已完成')
      await expect(page).toHaveURL(new RegExp(`/c/chats/group/${seed.workspaceId}$`))
    } finally {
      await colleague.context.close()
    }
  })
})

test.describe('MODE-E2E-23 群里提问与代答（GC-S3）', () => {
  test.use({ extraHTTPHeaders: { 'x-test-user-id': 'U00001' } })

  test('原提问者直接选；其他人先点“我来回答”再替对方确认；回答留在卡片上，继续执行后通知两人', async ({ page, browser, baseURL }) => {
    const seed = await loadSeed(page)
    const colleague = await openAs(browser, baseURL, 'U00002')
    try {
      await page.goto(`/c/chats/group/${seed.workspaceId}`)
      await colleague.page.goto(`/c/chats/group/${seed.workspaceId}`)
      type Entry = { kind: string; id: string; role?: string; content?: string; runId?: string | null; question?: { messageId: string } | null }
      const timeline = async () => (await (await page.request.get(`/api/workbench/v1/workspaces/${seed.workspaceId}/timeline`)).json()).data.items as Entry[]
      const kinds = async (from: Page, runId: string) => ((await (await from.request.get('/api/workbench/v1/me/notifications')).json()).data.items as Array<{ kind: string; target: { id: string } | null }>)
        .filter(item => item.target?.id === runId).map(item => item.kind)
      /** 林岚提问，返回这次执行与它的提问所在的条目 id。 */
      const ask = async (question: string) => {
        const input = page.getByLabel('对话输入')
        await input.fill(`@项目空间助手 P1-提问 ${question}`)
        await page.getByRole('button', { name: '发送消息', exact: true }).click()
        let reply: Entry | undefined
        await expect.poll(async () => {
          const items = await timeline()
          const runId = items.find(item => item.role === 'user' && item.content?.includes(question))?.runId
          return Boolean(reply = items.find(item => item.role === 'assistant' && runId && item.runId === runId))
        }, { timeout: 20_000 }).toBe(true)
        return { runId: reply!.runId!, messageId: reply!.id }
      }
      const cardOn = (target: Page, id: string) => target.locator(`[data-entry-id="${id}"]`).getByTestId('group-question')
      /** 等到回答发起的执行回复：它引用的是 Agent 的那条提问，回答本身不单独出现。 */
      const answeredRun = async (messageId: string) => {
        let found: Entry | undefined
        await expect.poll(async () => Boolean(found = (await timeline()).find(item => item.role === 'assistant' && item.question?.messageId === messageId.slice(2))), { timeout: 20_000 }).toBe(true)
        expect((await timeline()).filter(item => item.role === 'user' && item.runId === found!.runId)).toHaveLength(0)
        return found!.runId!
      }

      // 其他人：先点“我来回答”，选好后替对方确认。
      const first = await ask(uniqueTitle('MODE-23 代答'))
      const mine = cardOn(page, first.messageId)
      await expect(mine.getByRole('heading')).toHaveText('需要你确认')
      await expect(mine.getByRole('button', { name: '发送回答' })).toBeDisabled()
      expect(await kinds(page, first.runId)).toEqual(['agent_waiting'])
      const theirs = cardOn(colleague.page, first.messageId)
      await expect(theirs.getByRole('heading')).toHaveText('等林岚确认')
      await expect(theirs.getByRole('radio')).toHaveCount(0)
      await theirs.getByRole('button', { name: '我来回答' }).click()
      await expect(theirs.getByRole('radio', { name: '本月（推荐）' })).toBeFocused()
      await theirs.getByRole('radio', { name: /^本季度/ }).click()
      await theirs.getByRole('checkbox', { name: '华东' }).click()
      await theirs.getByRole('checkbox', { name: '华北' }).click()
      await theirs.getByLabel('包括哪些区域？ 的补充说明').fill('不含退货')
      await theirs.getByRole('button', { name: '替林岚确认' }).click()
      for (const card of [theirs, mine]) {
        await expect(card.getByRole('heading')).toHaveCount(0)
        await expect(card.getByRole('radio', { name: /^本季度.*周衡$/ })).toBeDisabled()
        await expect(card.getByText('周衡', { exact: true })).toHaveCount(2)
        await expect(card).toContainText('不含退货')
      }
      const followRunId = await answeredRun(first.messageId)
      await expect.poll(() => kinds(page, followRunId)).toEqual(['agent_replied'])
      expect(await kinds(colleague.page, followRunId)).toEqual(['agent_replied'])

      // 原提问者：直接在卡片上选。
      const second = await ask(uniqueTitle('MODE-23 本人回答'))
      const own = cardOn(page, second.messageId)
      await own.getByRole('radio', { name: '本月（推荐）' }).click()
      await own.getByRole('button', { name: '发送回答' }).click()
      await expect(own.getByRole('radio', { name: /^本月（推荐）.*林岚$/ })).toBeDisabled()
      await answeredRun(second.messageId)
    } finally {
      await colleague.context.close()
    }
  })
})

test.describe('MODE-E2E-24 群助手推荐与“交给它”（GC-S4）', () => {
  test.use({ extraHTTPHeaders: { 'x-test-user-id': 'U00001' } })

  test('任一成员把问题交给群里的同事，按钮原处变成谁交给了谁，两人都收到回复通知；只有提问者能去单聊，问题已填好', async ({ page, browser, baseURL }) => {
    const seed = await loadSeed(page)
    const colleague = await openAs(browser, baseURL, 'U00002')
    try {
      await page.goto(`/c/chats/group/${seed.workspaceId}`)
      await colleague.page.goto(`/c/chats/group/${seed.workspaceId}`)
      type Entry = { id: string; kind: string; role?: string; content?: string; runId?: string | null; question?: { messageId: string } | null }
      const timeline = async () => (await (await page.request.get(`/api/workbench/v1/workspaces/${seed.workspaceId}/timeline`)).json()).data.items as Entry[]
      const question = uniqueTitle('MODE-24 这批为什么晚了')
      await page.getByLabel('对话输入').fill(`@群助手 P1-推荐同事 ${question}`)
      await page.getByRole('button', { name: '发送消息', exact: true }).click()
      let asked: Entry | undefined
      let reply: Entry | undefined
      await expect.poll(async () => {
        const items = await timeline()
        asked = items.find(item => item.role === 'user' && item.content?.includes(question))
        return Boolean(reply = items.find(item => item.role === 'assistant' && asked?.runId && item.runId === asked.runId))
      }, { timeout: 20_000 }).toBe(true)

      const cardOn = (target: Page) => target.locator(`[data-entry-id="${reply!.id}"]`).getByTestId('group-recommendations')
      await expect(cardOn(page).getByRole('button')).toHaveText(['交给项目空间助手', '和区域数据助手单聊'])
      await expect(cardOn(colleague.page).getByRole('button')).toHaveText(['交给项目空间助手'])
      await cardOn(colleague.page).getByRole('button', { name: '交给项目空间助手' }).click()
      for (const target of [page, colleague.page]) await expect(cardOn(target)).toContainText('周衡 已交给 项目空间助手')
      await expect(cardOn(page).getByRole('button')).toHaveText(['和区域数据助手单聊'])
      await expect(cardOn(colleague.page).getByRole('button')).toHaveCount(0)

      // 原问题由项目空间助手回答：引用原消息，群里不多出一条问题。
      let handled: Entry | undefined
      await expect.poll(async () => Boolean(handled = (await timeline()).find(item => item.role === 'assistant' && item.runId !== asked!.runId
        && item.question?.messageId === asked!.id.slice(2))), { timeout: 20_000 }).toBe(true)
      expect((await timeline()).filter(item => item.role === 'user' && item.content?.includes(question))).toHaveLength(1)
      for (const target of [page, colleague.page]) {
        await expect.poll(async () => ((await (await target.request.get('/api/workbench/v1/me/notifications')).json()).data.items as Array<{ kind: string; target: { id: string } | null }>)
          .filter(item => item.target?.id === handled!.runId).map(item => item.kind)).toEqual(['agent_replied'])
      }

      await cardOn(page).getByRole('button', { name: '和区域数据助手单聊' }).click()
      await expect(page).toHaveURL(/\/c\/chats\/agent\/agent-ps-p1-scoped/)
      await expect(composerInput(page)).toHaveValue('华东区 12 月有哪些订单延误？')
    } finally {
      await colleague.context.close()
    }
  })
})

test.describe('MODE-E2E-26 群助手自动回复（GC-S5）', () => {
  // 创建人林岚（U00001）；提问者顾远（U00004，业务员工，建群时能选）。提问后停顿 5 秒才处理，等的是页面状态。
  test.use({ extraHTTPHeaders: { 'x-test-user-id': 'U00004' } })

  test('新群默认开启，创建人改为“立即”；答不上时提问者请同事协助，对方从通知跳到原问题；闲聊收起、失败换成提示、回答带来源', async ({ page, browser, baseURL }) => {
    test.setTimeout(90_000)
    const owner = await openAs(browser, baseURL, 'U00001')
    try {
      const created = await owner.page.request.post('/api/workbench/v1/workspaces', { data: { name: uniqueTitle('P1 答疑群'), agentIds: [], memberUserIds: ['U00004'] } })
      expect(created.status()).toBe(201)
      const groupId = (await created.json()).data.id as string
      expect((await owner.page.request.put(`/api/workbench/v1/workspaces/${groupId}/brief`, { data: { content: '周五前完成复盘。', dueDate: null } })).ok()).toBeTruthy()

      await owner.page.goto(`/c/chats/group/${groupId}?info=1`)
      const records = owner.page.getByTestId('group-system-record')
      await expect(records.filter({ hasText: '群助手 加入了群组，没人回应的提问由它回复' })).toHaveCount(1)
      const setting = owner.page.getByTestId('group-auto-reply')
      await expect(setting.getByRole('switch')).toBeChecked()
      await setting.getByText('立即', { exact: true }).click()
      await expect(setting).toContainText('答不上时可请')
      await expect(records.filter({ hasText: '林岚 把群助手自动回复改为“立即”' })).toHaveCount(1)

      await page.goto(`/c/chats/group/${groupId}?info=1`)
      await expect(page.getByTestId('group-auto-reply')).toHaveText('群助手自动回复立即答不上时可请林岚')
      const prompt = page.getByTestId('group-auto-reply-prompt')
      const send = async (text: string) => {
        await composerInput(page).fill(text)
        await page.getByRole('button', { name: '发送消息', exact: true }).click()
        await expect(page.locator('.user-message', { hasText: text })).toBeVisible()
      }

      // 答不上：提示行只有提问者看得到；回复引用原问题，只有提问者能请同事。
      const question = uniqueTitle('P1-没查到 差旅超标找谁批？')
      await send(question)
      await expect(prompt).toHaveText('群助手正在查找解答…', { timeout: 15_000 })
      await expect(owner.page.locator('.user-message', { hasText: question })).toBeVisible()
      await expect(owner.page.getByTestId('group-auto-reply-prompt')).toHaveCount(0)
      const replyOn = (target: Page) => target.locator('[data-entry-id]', { hasText: '这个问题我答不上。' })
      await expect(replyOn(page)).toBeVisible({ timeout: 15_000 })
      await expect(prompt).toHaveCount(0)
      await expect(replyOn(page).getByRole('button', { name: '查看执行详情' })).toHaveCount(0)
      await expect(replyOn(owner.page)).toBeVisible()
      await expect(replyOn(owner.page)).not.toContainText('协助')
      await replyOn(page).getByRole('button', { name: '请 林岚 协助' }).click()
      for (const target of [page, owner.page]) await expect(replyOn(target)).toContainText('顾远 已请 林岚 协助')

      // 对方从通知跳到原问题。
      await owner.page.goto('/c/notifications')
      await owner.page.getByTestId('notification-page-item').filter({ hasText: '顾远' }).first().click()
      await expect(owner.page.locator('[data-entry-id].is-highlighted', { hasText: question })).toBeVisible()

      // 闲聊：提示出现后收起，不留回复。
      await send(uniqueTitle('好的收到'))
      await expect(prompt).toHaveText('群助手正在查找解答…', { timeout: 15_000 })
      await expect(prompt).toHaveCount(0, { timeout: 15_000 })

      // 失败：只告诉提问者，下次发言时消失。
      await send(uniqueTitle('P1-自动回复失败 打印机怎么连？'))
      await expect(prompt).toHaveText('暂时没有结果，可以稍后再问或 @ 同事', { timeout: 20_000 })
      await send(uniqueTitle('P1-简报里有 复盘什么时候交？'))
      await expect(prompt.filter({ hasText: '暂时没有结果' })).toHaveCount(0)
      const answer = page.locator('[data-entry-id].collab-group-timeline__message', { hasText: '周五前完成复盘。' })
      await expect(answer).toBeVisible({ timeout: 20_000 })
      await expect(answer.getByRole('list', { name: '来源' }).getByRole('button')).toHaveText(['项目简报'])
      await expect(page.locator('.conversation-message--assistant')).toHaveCount(2)
    } finally {
      await owner.context.close()
    }
  })
})

test.describe('MODE-E2E-27 群聊断线后自动重连', () => {
  test.use({ extraHTTPHeaders: { 'x-test-user-id': 'U00003' } })

  test('后端重启期间代理返回 502：恢复后不切换群组也能看到期间与之后的新消息', async ({ page, browser, baseURL }) => {
    const seed = await loadSeed(page)
    const member = await openAs(browser, baseURL, 'U00002')
    try {
      let down = true
      let rejected = 0
      await page.route('**/session-events*', async (route) => {
        if (!down) return route.continue()
        rejected += 1
        await route.fulfill({ status: 502, body: 'Bad Gateway' })
      })
      await page.goto(`/c/chats/group/${seed.workspaceId}`)
      await member.page.goto(`/c/chats/group/${seed.workspaceId}`)
      const say = async (text: string) => {
        await composerInput(member.page).fill(text)
        await member.page.getByRole('button', { name: '发送消息', exact: true }).click()
        await expect(member.page.locator('.user-message', { hasText: text })).toBeVisible()
      }
      const during = uniqueTitle('MODE-27 断线期间')
      await expect(composerInput(page)).toBeVisible()
      await say(during)
      await expect.poll(() => rejected, { timeout: 15_000 }).toBeGreaterThan(1)
      await expect(page.locator('.user-message', { hasText: during })).toHaveCount(0)

      down = false
      await expect(page.locator('.user-message', { hasText: during })).toBeVisible({ timeout: 20_000 })
      const after = uniqueTitle('MODE-27 恢复之后')
      await say(after)
      await expect(page.locator('.user-message', { hasText: after })).toBeVisible()
    } finally {
      await member.context.close()
    }
  })
})

test.describe('MODE-E2E-17 @ 同事站内提醒（P1）', () => {
  // 发言人周衡（U00002）；接收人陈默（U00005）由创建人临时加入“P1 项目空间”，用例结束时移除。
  test.use({ extraHTTPHeaders: { 'x-test-user-id': 'U00002' } })


  test('他人 @ 产生提醒，对话列表显示并在打开群组后清除；同时 @Agent 与同事；移出后不再显示', async ({ page, browser, baseURL }) => {
    const seed = await loadSeed(page)
    const owner = await openAs(browser, baseURL, 'U00001')
    const receiver = await openAs(browser, baseURL, 'U00005')
    const members = `/api/workbench/v1/workspaces/${seed.workspaceId}/members`
    try {
      const joined = await owner.page.request.post(members, { data: { userId: 'U00005', role: 'member' } })
      expect(joined.ok()).toBeTruthy()
      // 提醒按现任成员在读取时复核：同一夹具上重跑时，上一轮移出前未读的提醒会随重新加入再次出现，先清空。
      const cleared = await receiver.page.request.post('/api/workbench/v1/me/mentions/read', { data: { workspaceId: seed.workspaceId } })
      expect(cleared.ok()).toBeTruthy()

      // 第 2 步：同一条消息同时 @ 同事与 Agent：交给 Agent 执行，同时提醒同事。
      const historyResponse = page.waitForResponse(response =>
        response.request().method() === 'GET' && new URL(response.url()).pathname === `/api/workbench/v1/workspaces/${seed.workspaceId}/timeline`)
      await page.goto(`/c/chats/group/${seed.workspaceId}`)
      const history = await (await historyResponse).json()
      const historicalReplies = (history.data.items as Array<{ kind: string; role?: string; content?: string }>)
        .filter(item => item.kind === 'message' && item.role === 'assistant' && item.content?.includes('受控测试运行已完成')).length
      const chat = page.getByRole('region', { name: '群聊' })
      await expect(page.getByLabel('对话输入')).toBeVisible()
      // 输入框会先于历史消息出现；先等待本次历史响应渲染，再保留精确 +1 断言。
      const replies = chat.locator('.conversation-message--assistant', { hasText: '受控测试运行已完成' })
      await expect(replies).toHaveCount(historicalReplies)
      const repliesBefore = historicalReplies
      await mention(page, '陈默')
      await mention(page, '项目空间助手')
      const ask = uniqueTitle('MODE-17 请一起看')
      await page.getByLabel('对话输入').pressSequentially(ask)
      await page.locator('.collab-group-timeline__dock input[type="file"]').setInputFiles({
        name: '群组附件.txt', mimeType: 'text/plain', buffer: Buffer.from('仅供附件测试'),
      })
      await enhanceDraft(page, '@陈默 @项目空间助手 ', ask)
      await expect(page.getByRole('button', { name: '移除 群组附件.txt' })).toBeVisible()
      await expect(replies).toHaveCount(repliesBefore)
      await page.getByRole('button', { name: '撤销增强' }).click()
      await expect(composerInput(page)).toHaveValue(`@陈默 @项目空间助手 ${ask}`)
      await expect(page.getByRole('button', { name: '移除 群组附件.txt' })).toBeVisible()
      await page.getByRole('button', { name: '发送消息', exact: true }).click()
      await expect(replies).toHaveCount(repliesBefore + 1, { timeout: 20_000 })
      await expect(replies.last()).not.toContainText('发起')

      await expect.poll(async () => {
        const response = await receiver.page.request.get('/api/workbench/v1/me/mentions')
        return ((await response.json()).data.items as unknown[]).length
      }, { message: '陈默应收到一条 @ 提醒' }).toBe(1)

      // 第 3、4 步：接收人在对话列表看到“[有人@我]”；打开群组后清除。
      await receiver.page.goto('/c/chats')
      const groupRow = receiver.page.getByRole('list', { name: '对话' }).getByRole('button', { name: /^P1 项目空间/ })
      await expect(groupRow.getByTestId('conversation-mention')).toHaveText('[有人@我]')
      await groupRow.click()
      await expect(receiver.page).toHaveURL(new RegExp(`/c/chats/group/${seed.workspaceId}$`))
      await expect.poll(async () => {
        const response = await receiver.page.request.get('/api/workbench/v1/me/mentions')
        return ((await response.json()).data.items as unknown[]).length
      }).toBe(0)
      await expect(groupRow.getByTestId('conversation-mention')).toHaveCount(0)
      // 接收人仍停在该群组时，新的 @ 会随实时刷新直接记为已读；先离开群组再触发第二次提醒。
      await receiver.page.goto('/c/groups')
      await expect(receiver.page.getByRole('heading', { name: '群组', exact: true })).toBeVisible()

      // 第 5 步：再被 @ 一次后移出空间，提醒不再显示。
      await mention(page, '陈默')
      const again = uniqueTitle('MODE-17 再提醒')
      await page.getByLabel('对话输入').pressSequentially(again)
      await page.getByRole('button', { name: '发送消息', exact: true }).click()
      await expect(chat.locator('.user-message', { hasText: again })).toBeVisible()
      await expect.poll(async () => {
        const response = await receiver.page.request.get('/api/workbench/v1/me/mentions')
        return ((await response.json()).data.items as unknown[]).length
      }).toBe(1)

      const removed = await owner.page.request.delete(`${members}/U00005`)
      expect(removed.ok()).toBeTruthy()
      const after = await receiver.page.request.get('/api/workbench/v1/me/mentions')
      expect((await after.json()).data.items).toHaveLength(0)
      await receiver.page.goto('/c/groups')
      await expect(receiver.page.getByRole('heading', { name: '群组', exact: true })).toBeVisible()
      await expect(receiver.page.getByText('P1 项目空间')).toHaveCount(0)
    } finally {
      await owner.page.request.delete(`${members}/U00005`)
      await owner.context.close()
      await receiver.context.close()
    }
  })
})

// PS-E2E-13（P1）：成员资格被移除后，员工在该空间发起对话必须收到不可枚举的空间拒绝
// （403 `workspace_access_denied`，建议联系负责人加入成员，不是角色/数据范围文案）；负责人重新加入后恢复 201。
// 2026-12-16 同步上游后，空间详情里的新对话入口随工作模式（A）下线，改为在同一 P1 环境里直接走真实接口。
// 员工用陈默（U00005，业务员工目录中的账号），由负责人在另一 context 中加入/移除；
// 已归档空间成员的固定 403 body 由 API 集成测试覆盖。
test.describe('PS-E2E-13 被移出空间后的发起对话与权限收敛', () => {
  test.use({ extraHTTPHeaders: { 'x-test-user-id': 'U00005' } })
  test.setTimeout(90_000)

  test('成员被移出后发起对话被拒，重新加入后恢复', async ({ page, browser, baseURL }) => {
    const seed = await loadSeed(page)
    const members = `/api/workbench/v1/workspaces/${seed.workspaceId}/members`
    const owner = await openAs(browser, baseURL, 'U00001')
    let createdSessionId = ''
    const startConversation = (title: string) => page.request.post('/api/workbench/v1/sessions', {
      data: { title, workspaceId: seed.workspaceId },
    })
    try {
      const prepared = await owner.page.request.post(members, { data: { userId: 'U00005', role: 'member' } })
      expect(prepared.ok()).toBeTruthy()

      const removed = await owner.page.request.delete(`${members}/U00005`)
      expect(removed.ok()).toBeTruthy()

      const denied = await startConversation(uniqueTitle('PS-E2E-13 撤权后提交'))
      expect(denied.status()).toBe(403)
      const deniedBody = await denied.json() as { error: { code: string; message: string; suggestion?: string } }
      expect(deniedBody.error.code).toBe('workspace_access_denied')
      expect(deniedBody.error.suggestion).toContain('项目空间负责人或管理员')
      expect(deniedBody.error.suggestion).toContain('空间详情中把你加入为成员')
      expect(JSON.stringify(deniedBody)).not.toContain('配置角色与数据范围')

      const rejoined = await owner.page.request.post(members, { data: { userId: 'U00005', role: 'member' } })
      expect(rejoined.ok()).toBeTruthy()
      const created = await startConversation(uniqueTitle('PS-E2E-13 恢复后对话'))
      expect(created.status()).toBe(201)
      createdSessionId = ((await created.json()) as { data: { id: string } }).data.id
    } finally {
      if (createdSessionId) {
        await page.request.delete(`/api/workbench/v1/sessions/${createdSessionId}`).catch(() => undefined)
      }
      await owner.page.request.delete(`${members}/U00005`).catch(() => undefined)
      await owner.context.close()
    }
  })
})
