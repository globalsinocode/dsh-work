import { expect, test } from '@playwright/test'
import { mockTasks } from '../server/src/testing/p0-smoke/data.ts'

// P2-28：每个 P0 用例从同一份内存夹具开始，避免可变状态跨用例泄漏。
test.beforeEach(async ({ page }) => {
  await page.request.post('/api/testing/p0/reset')
})

const adminUrl = `http://localhost:${process.env.DSH_WORK_ADMIN_PORT ?? 4180}`

test('employee can open the workbench and enter a team workspace', async ({ page }) => {
  await page.goto('/workbench')

  await expect(page).toHaveTitle(/新对话 · dsh-work/)
  await expect(page.getByRole('heading', { name: /dsh-work，我帮你/ })).toBeVisible()
  await expect(page.getByLabel('对话输入')).toBeVisible()
  await expect(page.getByRole('button', { name: '发送消息' })).toBeDisabled()
  await expect(page.getByLabel('当前活动')).toHaveCount(0)
  await expect(page.getByRole('group', { name: '选择工作模式' })).toHaveCount(0)
  await expect(page.getByLabel('选择执行模式')).toHaveCount(0)
  await expect(page.getByLabel('选择数据权限范围')).toHaveCount(0)
  await expect(page.getByLabel('选择 Agent')).toHaveCount(0)

  const commonTasks = page.getByRole('navigation', { name: '常用任务' })
  await expect(commonTasks.getByRole('button')).toHaveCount(4)
  await commonTasks.getByRole('button', { name: '分析文件' }).click()
  await expect(page.getByLabel('对话输入')).toHaveValue('分析我上传的文件，概括主要指标、异常项和需要跟进的问题。')

  await page.getByRole('button', { name: '项目空间', exact: true }).click()
  await expect(page).toHaveURL(/\/workspaces$/)
  await expect(page.getByRole('heading', { name: '项目空间', exact: true })).toBeVisible()
  await expect(page.getByText('供应链经营分析', { exact: true })).toBeVisible()

  await page.getByText('供应链经营分析', { exact: true }).first().click()
  await expect(page).toHaveURL(/\/workspaces\/ws-supply/)
  // 页签可访问名是「标签 + 计数」（如「对话 12」）；对话页签内还有一层
  // 「新对话／历史对话」切换（同为 role=tab），因此限定在外层 tablist 内匹配。
  const workspaceTabs = page.getByRole('tablist', { name: '工作空间内容' })
  // 项目空间默认进入“任务”页签（项目空间 S1）。
  await expect(workspaceTabs.getByRole('tab', { name: /^任务/ })).toHaveAttribute('aria-selected', 'true')
  await expect(workspaceTabs.getByRole('tab', { name: /^对话/ })).toBeVisible()
  await expect(workspaceTabs.getByRole('tab', { name: /^共享文件/ })).toBeVisible()
  await expect(workspaceTabs.getByRole('tab', { name: /^成果/ })).toBeVisible()
  await expect(workspaceTabs.getByRole('tab', { name: /^档案/ })).toBeVisible()
})

test('employee can inspect shared files and workspace artifacts', async ({ page }) => {
  await page.goto('/workspaces/ws-supply?tab=files')

  const workspaceTabs = page.getByRole('tablist', { name: '工作空间内容' })
  await expect(workspaceTabs.getByRole('tab', { name: /^共享文件/ })).toHaveAttribute('aria-selected', 'true')
  await expect(page.locator('#workspace-panel-files')).toBeVisible()

  const filesPanel = page.locator('#workspace-panel-files')
  await expect(filesPanel.getByText('八月生产计划_v3.xlsx', { exact: true })).toBeVisible()
  await expect(filesPanel.getByText('华东区交付口径说明.docx', { exact: true })).toBeVisible()
  // Prototype 文件没有服务端确认的 canReference，团队文件不得提供引用入口。
  await expect(filesPanel.getByRole('button', { name: '引用到对话' })).toHaveCount(0)

  await workspaceTabs.getByRole('tab', { name: /^成果/ }).click()
  await expect(page.locator('#workspace-panel-artifacts')).toBeVisible()
  await expect(page.getByText('华东区订单交付风险清单.xlsx', { exact: true })).toBeVisible()
  await expect(page.getByText('华东区交付风险分析报告.pdf', { exact: true })).toBeVisible()
})

test('employee can preview an HTML artifact inside a sandboxed frame', async ({ page }) => {
  // ART-E2E-01：HTML 成果沙箱预览。
  await page.goto('/workspaces/ws-supply?tab=artifacts')

  const htmlCard = page.locator('.artifact-card', { hasText: '华东区交付风险看板.html' })
  await expect(htmlCard).toBeVisible()
  await expect(htmlCard.getByRole('button', { name: '预览' })).toBeVisible()
  // 非 HTML 成果不提供预览入口。
  const xlsxCard = page.locator('.artifact-card', { hasText: '华东区订单交付风险清单.xlsx' })
  await expect(xlsxCard.getByRole('button', { name: '预览' })).toHaveCount(0)

  await htmlCard.getByRole('button', { name: '预览' }).click()
  const dialog = page.getByRole('dialog', { name: /成果预览/ })
  await expect(dialog).toBeVisible()

  const frame = dialog.locator('iframe[data-testid="artifact-preview-frame"]')
  // opaque origin：允许内联脚本，但不与主机同源（不含 allow-same-origin）。
  await expect(frame).toHaveAttribute('sandbox', 'allow-scripts')
  await expect(page.frameLocator('iframe[data-testid="artifact-preview-frame"]').getByText('华东区交付风险看板')).toBeVisible()

  // el-radio-button 的原生 input 视觉隐藏，点击命中的是包裹它的 label 文本。
  await dialog.getByText('源代码', { exact: true }).click()
  await expect(dialog.getByTestId('artifact-preview-source')).toContainText('E2E-HTML-ARTIFACT-20260917')

  await dialog.getByRole('button', { name: '关闭成果预览' }).click()
  await expect(dialog).toBeHidden()
})

test('administrator can navigate governance modules and switch Skill tabs', async ({ page }) => {
  await page.goto(`${adminUrl}/capabilities`)

  await expect(page).toHaveTitle(/Skill 管理 · dsh-work/)
  await expect(page.getByText('管理平台', { exact: true })).toBeVisible()
  const skillTabs = page.getByRole('tablist', { name: 'Skill 管理' })
  await expect(skillTabs.getByRole('tab', { name: /Skill 列表/ })).toHaveAttribute('aria-selected', 'true')
  await skillTabs.getByRole('tab', { name: '新增 Skill' }).click()
  await expect(page).toHaveURL(/\/skills\/install$/)
  await expect(page.getByRole('combobox', { name: '根包分类' })).toBeVisible()

  await page.getByRole('button', { name: 'MCP 连接器', exact: true }).click()
  await expect(page).toHaveURL(/\/connectors$/)
  await expect(page.getByRole('button', { name: '全部检查' })).toBeVisible()
  await expect(page.getByText('企业知识 MCP', { exact: true })).toBeVisible()
  await expect(page.getByText('DSH Runtime 内置工具连接器', { exact: true })).toHaveCount(0)

  await expect(page.getByRole('button', { name: 'DSH 工具管理', exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '工具权限', exact: true })).toHaveCount(0)

  await page.getByRole('button', { name: 'Runtimes', exact: true }).click()
  await expect(page).toHaveURL(/\/runtimes$/)
  await expect(page.getByText('Runtimes', { exact: true }).first()).toBeVisible()
  await page.getByRole('button', { name: '查看' }).first().click()
  const builtinTools = page.getByRole('region', { name: '内置工具' })
  await expect(builtinTools.getByText('任务进度清单', { exact: true })).toBeVisible()
  await expect(builtinTools.getByText('联网搜索', { exact: true })).toBeVisible()
  await expect(builtinTools.getByText('随平台代码发布', { exact: false })).toBeVisible()
})

test('administrator sees the speech transcription configuration tab (VOICE-ADM-P0)', async ({ page }) => {
  await page.goto(`${adminUrl}/model-governance`)
  await page.getByRole('tab', { name: '语音转写' }).click()
  const panel = page.getByRole('region', { name: '语音转写配置' })
  await expect(panel).toBeVisible()
  await expect(panel.getByText('尚未配置。保存地址、模型、API Key 与供应商策略后，必须通过真实连通检查才能启用员工端语音。')).toBeVisible()
  await expect(panel.getByLabel('服务地址')).toBeVisible()
  await expect(panel.getByRole('button', { name: '保存配置' })).toBeVisible()
})

test('administrator sees pending Skill submissions and their content (SKC-01 P0)', async ({ page }) => {
  await page.goto(`${adminUrl}/skills`)
  const skillTabs = page.getByRole('tablist', { name: 'Skill 管理' })
  await skillTabs.getByRole('tab', { name: /待审核/ }).click()
  await expect(page).toHaveURL(/\/skills\/review$/)
  const row = page.getByRole('row', { name: /周报汇总/ })
  await expect(row).toContainText('测试员工')
  await expect(row).toContainText('对话创建')
  await expect(row).toContainText('未试运行')

  await page.getByRole('button', { name: '审核 周报汇总' }).click()
  const drawer = page.getByRole('dialog', { name: '审核：周报汇总' })
  await expect(drawer.getByLabel('SKILL.md 内容')).toContainText('name: 周报汇总')
  await drawer.getByRole('tab', { name: '脚本：scripts/report.py' }).click()
  await expect(drawer.getByLabel('scripts/report.py 内容')).toContainText('import openpyxl')
  await expect(drawer.getByRole('button', { name: '通过并发布' })).toBeDisabled()
})

test('administrator views built-in Skills read-only, sets a covered scenario and disables one in the Runtime (BSK-01)', async ({ page }) => {
  await page.goto(`${adminUrl}/skills`)
  const builtin = page.getByRole('region', { name: '平台内置 Skill' })
  await expect(builtin.getByText('文件分析（平台内置）', { exact: true })).toBeVisible()
  await expect(builtin.getByText('HTML 页面（平台内置）', { exact: true })).toBeVisible()
  await expect(builtin.getByText('Office 文档（平台内置）', { exact: true })).toBeVisible()

  await builtin.getByRole('row', { name: /HTML 页面（平台内置）/ }).getByRole('button', { name: '查看' }).click()
  const builtinDetail = page.getByRole('dialog', { name: 'HTML 页面（平台内置）' })
  await expect(builtinDetail.getByText('不能编辑、发布、回滚或停用', { exact: false })).toBeVisible()
  await expect(builtinDetail.getByRole('button', { name: /发布|停用|回滚/ })).toHaveCount(0)
  await builtinDetail.getByRole('button', { name: /关闭|Close/ }).click()

  await page.getByRole('row', { name: /订单分析/ }).getByRole('button', { name: '查看' }).click()
  const skillDetail = page.getByRole('dialog', { name: '订单分析' })
  const coverage = skillDetail.getByRole('region', { name: '覆盖内置场景' })
  // Element Plus 隐藏原生复选框，按用户可见的选项文字点击。
  await coverage.getByText('HTML 页面', { exact: true }).click()
  await expect(coverage.getByRole('checkbox', { name: 'HTML 页面' })).toBeChecked()
  await coverage.getByRole('button', { name: '保存覆盖场景' }).click()
  await expect(page.getByText('覆盖内置场景已保存，对新运行立即生效')).toBeVisible()
  await expect(coverage.getByRole('button', { name: '保存覆盖场景' })).toBeDisabled()
  await skillDetail.getByRole('button', { name: /关闭|Close/ }).click()

  await page.goto(`${adminUrl}/runtimes`)
  await page.getByRole('row', { name: /本地 Runtime/ }).getByRole('button', { name: '配置' }).click()
  const configuration = page.getByRole('dialog', { name: /配置 Runtime/ })
  await configuration.getByText('不停用任何内置 Skill', { exact: true }).click()
  await page.getByRole('option', { name: /文件分析（平台内置）/ }).click()
  await page.keyboard.press('Escape')
  await expect(configuration.getByText(/文件分析（平台内置） v\d+\.\d+\.\d+/)).toBeVisible()
  await configuration.getByRole('button', { name: '保存配置' }).click()
  await page.getByRole('dialog', { name: '确认停用平台内置 Skill' }).getByRole('button', { name: '确认停用' }).click()
  await expect(page.getByText('配置已保存', { exact: false })).toBeVisible()

  await page.getByRole('row', { name: /本地 Runtime/ }).getByRole('button', { name: '查看' }).click()
  const runtimeSkills = page.getByRole('region', { name: '平台内置 Skill' })
  await expect(runtimeSkills.getByRole('row', { name: /文件分析（平台内置）/ })).toContainText('已停用')
  await expect(runtimeSkills.getByRole('row', { name: /HTML 页面（平台内置）/ })).toContainText('可用')
})

test('platform administrator can inspect and resolve an action-bound approval', async ({ page }) => {
  const approval = {
    id: 'approval-e2e', runId: 'run-e2e', taskId: 'task-e2e', sourceAttemptId: 'attempt-source',
    checkpointId: 'checkpoint-e2e', checkpointDigest: 'a'.repeat(64), actionName: 'erp.update',
    parameterDigest: 'b'.repeat(64), resourceRef: 'erp://orders/42', executionIdentity: 'U00008',
    dataVersion: 'etag-v1', riskLevel: 'high', status: 'pending',
    expiresAt: '2026-09-23T00:00:00.000Z', requestedAt: '2026-09-22T00:00:00.000Z',
    resolvedBy: null, resolvedAt: null, resumedAttemptId: null, actionConsumedAt: null,
  }
  let resolved = false
  await page.route('**/api/admin/v1/approvals**', async (route) => {
    if (route.request().method() === 'POST') {
      resolved = true
      await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ data: {
        ...approval, status: 'approved', resolvedBy: 'U00008', resolvedAt: '2026-09-22T00:01:00.000Z', resumedAttemptId: 'attempt-resumed',
      }, meta: { api: 'admin', adapter: 'prototype-memory', timestamp: new Date().toISOString() } }) })
      return
    }
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify({
      data: resolved ? [{ ...approval, status: 'approved', resolvedBy: 'U00008', resolvedAt: '2026-09-22T00:01:00.000Z', resumedAttemptId: 'attempt-resumed' }] : [approval],
      meta: { api: 'admin', adapter: 'prototype-memory', timestamp: new Date().toISOString() },
    }) })
  })
  await page.goto(`${adminUrl}/approvals`)
  await expect(page.locator('.admin-topbar').getByText('动作审批', { exact: true })).toBeVisible()
  const row = page.getByRole('row').filter({ hasText: 'erp.update' })
  await expect(row).toContainText('erp://orders/42')
  await expect(row).toContainText('bbbbbbbbbbbb')
  await row.getByRole('button', { name: '批准', exact: true }).click()
  await page.getByRole('dialog', { name: '批准动作' }).getByRole('button', { name: '批准', exact: true }).click()
  await expect(page.getByText('已批准并创建恢复 Attempt', { exact: true })).toBeVisible()
  await expect(row).toHaveCount(0)
  expect(resolved).toBe(true)
})

test('platform administrator reconciles an unknown MCP call and sees the conflict case (PF-MCP-02)', async ({ page }) => {
  const meta = { api: 'admin', adapter: 'prototype-memory', timestamp: new Date().toISOString() }
  const call = (id: string, capabilityName: string) => ({
    id, runId: `run-${id}`, attemptId: `attempt-${id}`, connectorId: 'mcp-orders', connectorName: '订单系统', connectorDeleted: false,
    actorUserId: 'U00001', actorName: '发起员工', executorPrincipalId: 'principal-1', executorName: '订单助手',
    capabilityName, parameterDigest: 'c'.repeat(64), result: 'unknown', occurredAt: '2026-11-09T06:00:00.000Z',
    resolvedResult: null as string | null, resolvedBy: null as string | null, resolvedByName: null as string | null,
    resolvedAt: null as string | null, resolutionNote: null as string | null,
  })
  const calls = [call('one', 'orders.update'), call('two', 'orders.cancel')]
  const resolveCall = (item: ReturnType<typeof call>, result: string, resolvedByName: string, note: string) => Object.assign(item, {
    resolvedResult: result, resolvedBy: 'U00008', resolvedByName, resolvedAt: '2026-11-09T07:00:00.000Z', resolutionNote: note,
  })
  await page.route('**/api/admin/v1/connectors/mcp/invocations/**', async (route) => {
    const request = route.request()
    if (request.method() === 'POST') {
      const item = calls.find(entry => request.url().includes(`/${entry.id}/resolve`))!
      if (item.id === 'two') {
        resolveCall(item, 'failed', '另一位管理员', '回执系统中没有这次写入')
        await route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: { code: 'state_conflict', message: '该调用不是待核对状态' } }) })
        return
      }
      const body = request.postDataJSON() as { result: string; note: string }
      resolveCall(item, body.result, '当前管理员', body.note)
      await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ data: { resolved: true }, meta }) })
      return
    }
    const resolved = new URL(request.url()).searchParams.get('status') === 'resolved'
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ data: {
      items: calls.filter(item => Boolean(item.resolvedResult) === resolved),
      limit: 200,
      connectors: [{ id: 'mcp-orders', name: '订单系统', deleted: false, pendingCount: calls.filter(item => !item.resolvedResult).length, resolvedCount: calls.filter(item => item.resolvedResult).length }],
    }, meta }) })
  })

  await page.goto(`${adminUrl}/connectors`)
  await page.getByRole('button', { name: '调用对账', exact: true }).click()
  await expect(page).toHaveURL(/\/mcp-reconciliation$/)
  const row = page.getByRole('row').filter({ hasText: 'orders.update' })
  await expect(row).toContainText('订单系统')
  await expect(row).toContainText('发起员工')
  await expect(row).toContainText('订单助手')
  await expect(row).toContainText('结果未知')

  await row.getByRole('button', { name: '登记结论' }).click()
  const dialog = page.getByRole('dialog', { name: '登记核对结论' })
  await expect(dialog.getByText(/不会查询外部系统，也不会自动重试/)).toBeVisible()
  const confirm = dialog.getByRole('button', { name: '确认登记' })
  await expect(confirm).toBeDisabled()
  await dialog.getByRole('radio', { name: /^已生效/ }).check({ force: true })
  await expect(dialog.getByText(/继续禁止重试/)).toBeVisible()
  await dialog.getByLabel('核对依据').fill('   ')
  await expect(confirm).toBeDisabled()
  await dialog.getByLabel('核对依据').fill('回执号 R-1001 已查到')
  await confirm.click()

  await expect(page.getByRole('tab', { name: /已登记 1/ })).toHaveAttribute('aria-selected', 'true')
  const resolvedRow = page.getByRole('row').filter({ hasText: 'orders.update' })
  await expect(resolvedRow).toContainText('结果未知')
  await expect(resolvedRow).toContainText('已生效')
  await expect(resolvedRow).toContainText('当前管理员')
  await expect(resolvedRow).toContainText('回执号 R-1001 已查到')

  await page.getByRole('tab', { name: /待核对/ }).click()
  await page.getByRole('row').filter({ hasText: 'orders.cancel' }).getByRole('button', { name: '登记结论' }).click()
  const second = page.getByRole('dialog', { name: '登记核对结论' })
  await second.getByRole('radio', { name: /^未生效/ }).check({ force: true })
  await second.getByLabel('核对依据').fill('我的依据')
  await second.getByRole('button', { name: '确认登记' }).click()
  await expect(second.getByText('该调用不是待核对状态')).toBeVisible()
  await expect(second).toContainText('另一位管理员')
  await expect(second).toContainText('我的依据')
  await second.getByRole('button', { name: '关闭' }).click()
  await expect(page.getByText('没有待核对的调用')).toBeVisible()
})

test('connector administrator turns “发送员工身份” on and off for a Bearer MCP Connector (PF-MCP-03)', async ({ page }) => {
  await page.goto(`${adminUrl}/connectors`)
  const row = page.getByRole('row', { name: /企业知识 MCP/ })
  await expect(row).toBeVisible()
  await expect(row.getByText('发送员工身份', { exact: true })).toHaveCount(0)
  await row.getByRole('button', { name: '查看' }).click()

  const toggle = page.getByRole('switch', { name: '发送员工身份' })
  // Element Plus 把真实开关输入框视觉隐藏，点击其可见的开关本体；状态仍按可访问的 switch 断言。
  const switchControl = page.locator('[data-action="toggle-employee-identity"]')
  await expect(toggle).not.toBeChecked()
  await expect(page.getByText(/结果只给一个人看的调用.*Agent 主动任务/)).toBeVisible()
  await switchControl.click()
  const dialog = page.getByRole('dialog', { name: '向“企业知识 MCP”发送员工身份？' })
  await expect(dialog).toContainText('平台用户 ID、手机号、邮箱和钉钉账号')
  await dialog.getByRole('button', { name: '确认开启' }).click()
  await expect(toggle).toBeChecked()
  await expect(row.getByText('发送员工身份', { exact: true })).toBeVisible()

  // 关闭不再确认，冒烟数据恢复原状，不影响其他用例。
  await switchControl.click()
  await expect(toggle).not.toBeChecked()
  await expect(row.getByText('发送员工身份', { exact: true })).toHaveCount(0)
})

test('a Connector without authentication cannot turn on “发送员工身份” and says why (PF-MCP-03)', async ({ page }) => {
  // 冒烟夹具只有一个 Bearer 连接器：在列表响应中追加一个无认证连接器，开关状态与原因由服务端给出。
  await page.route('**/api/admin/v1/connectors', async route => {
    const response = await route.fetch()
    const body = await response.json() as { data: Array<Record<string, unknown> & { mcp?: Record<string, unknown> }> }
    const source = body.data.find(item => item.id === 'connector-mcp-knowledge')!
    body.data.push({
      ...source, id: 'connector-mcp-open', name: '公开查询 MCP', authType: 'none', credentialRef: '无独立凭据',
      mcp: { ...source.mcp, serverName: 'open_query', employeeIdentity: { enabled: false, available: false, unavailableReason: '无认证的连接器任何人都能伪造员工身份，只有 Bearer 认证的连接器可以开启' } },
    })
    await route.fulfill({ response, json: body })
  })
  await page.goto(`${adminUrl}/connectors`)
  const row = page.getByRole('row', { name: /公开查询 MCP/ })
  await row.getByRole('button', { name: '查看' }).click()
  await expect(page.getByRole('switch', { name: '发送员工身份' })).toBeDisabled()
  await expect(page.getByRole('note')).toHaveText('无认证的连接器任何人都能伪造员工身份，只有 Bearer 认证的连接器可以开启')
})

test('platform administrator can review one Agent experience iteration application', async ({ page }) => {
  const application = {
    id: 'memory-proposal-e2e', agentId: 'agent-quality', agentName: '质量分析 Agent',
    sourceAgentVersionId: 'agent-version-quality-2', sourceAgentVersion: '2.0.0',
    sourceRunId: 'run-quality-e2e', sourceAttemptId: 'attempt-quality-e2e', proposedBy: 'principal-agent-quality',
    title: '异常分析核对方法',
    content: '分析异常时先核对当前数据版本、缺失字段和外部操作回执，再形成可复核的结论。',
    contentDigest: 'b'.repeat(64), status: 'pending', reviewedBy: null, reviewedAt: null,
    reviewComment: null, publishedVersionId: null, createdAt: '2026-09-22T00:00:00.000Z',
  }
  let published = false
  await page.route('**/api/admin/v1/experience-iterations/agents', async route => {
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify({
      data: [{
        agentId: application.agentId, agentName: application.agentName, agentVersion: '2.1.0', agentStatus: 'published',
        totalApplications: published ? 1 : 1, pendingApplications: published ? 0 : 1,
        approvedApplications: published ? 1 : 0, rejectedApplications: 0, latestApplicationAt: application.createdAt,
      }],
      meta: { api: 'admin', adapter: 'postgres', timestamp: new Date().toISOString() },
    }) })
  })
  await page.route('**/api/admin/v1/experience-iterations/applications**', async route => {
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify({
      data: published ? [] : [application],
      meta: { api: 'admin', adapter: 'postgres', timestamp: new Date().toISOString() },
    }) })
  })
  await page.route('**/api/admin/v1/experience-iterations/applications/*/review', async (route) => {
    if (route.request().method() === 'POST') {
      published = true
      await route.fulfill({ contentType: 'application/json', body: JSON.stringify({
        data: { ...application, status: 'approved', publishedVersionId: 'memory-version-e2e' },
        meta: { api: 'admin', adapter: 'postgres', timestamp: new Date().toISOString() },
      }) })
      return
    }
    await route.continue()
  })

  await page.goto(`${adminUrl}/experience-iterations`)
  await expect(page.locator('.admin-topbar').getByText('经验迭代', { exact: true })).toBeVisible()
  await expect(page.locator('.admin-topbar__subtitle')).toContainText('按稳定 Agent 归属')
  await expect(page.getByRole('alert').filter({ hasText: '经验迭代按稳定 Agent 归属' })).toHaveCount(0)
  const row = page.getByRole('row').filter({ hasText: '异常分析核对方法' })
  await expect(row).toContainText('质量分析 Agent')
  await expect(row).toContainText('run-quality-e2e')
  await row.getByRole('button', { name: '批准发布', exact: true }).click()
  await page.getByRole('dialog', { name: '批准并发布经验迭代申请' }).getByRole('button', { name: '批准并发布', exact: true }).click()
  await expect(page.getByText('已发布 Agent 经验版本', { exact: true })).toBeVisible()
  expect(published).toBe(true)
})

test('employee conversations do not expose controlled-memory submission', async ({ page }) => {
  const run = mockTasks.find(item => item.id === 'run-260827-002')
  if (!run) throw new Error('Missing succeeded personal Run fixture')
  const runDetail = {
    ...run,
    requestedBy: 'U00001',
    messages: run.messages.map(message => message.role === 'assistant'
      ? { ...message, runId: run.id }
      : message),
  }
  await page.route(`**/api/workbench/v1/runs/${run.id}`, async route => {
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify({
      data: runDetail, meta: { api: 'workbench', adapter: 'prototype', timestamp: new Date().toISOString() },
    }) })
  })
  await page.goto(`/conversations/${run.id}`)
  await expect(page.getByText('委外加工发料应依据已审核的委外订单执行', { exact: false })).toBeVisible()
  await expect(page.getByRole('button', { name: '提交受控记忆候选' })).toHaveCount(0)
  await page.goto('/settings')
  await expect(page.getByRole('heading', { name: '用户中心' })).toBeVisible()
  await expect(page.getByRole('heading', { name: '受控记忆授权' })).toHaveCount(0)
})

test('employee sees each step and a running timer while a run is in progress (EX-PROGRESS-01)', async ({ page }) => {
  // P0 冒烟服务不提供单个 Run 详情，这里与受控记忆用例一样按夹具返回，并把发起人设为当前员工。
  for (const run of mockTasks.filter(item => ['run-260828-002', 'run-260828-001'].includes(item.id))) {
    await page.route(`**/api/workbench/v1/runs/${run.id}`, async route => {
      await route.fulfill({ contentType: 'application/json', body: JSON.stringify({
        data: { ...run, requestedBy: 'U00001' }, meta: { api: 'workbench', adapter: 'prototype', timestamp: new Date().toISOString() },
      }) })
    })
  }

  await page.goto('/conversations/run-260828-002')
  const steps = page.getByRole('list', { name: '执行步骤' })
  await expect(steps.getByRole('listitem')).toHaveCount(4)
  await expect(steps.getByRole('listitem').first()).toContainText('理解问题')
  const current = steps.getByRole('listitem').last()
  await expect(current).toContainText('正在调用 mes.get_work_order_progress')
  const before = await current.textContent()
  await expect.poll(() => current.textContent()).not.toBe(before)
  await expect(page.getByText(/正在处理 · 已用/)).toBeVisible()
  await expect(page.getByText(/没有新的输出/)).toHaveCount(0)

  await page.goto('/conversations/run-260828-001')
  await expect(page.getByRole('list', { name: '执行步骤' })).toHaveCount(0)
  await page.getByText('已完成 5 个步骤（调用工具 2 次）').click()
  const finished = page.getByRole('list', { name: '执行步骤' })
  await expect(finished.getByRole('listitem')).toHaveCount(5)
  await expect(finished.getByRole('listitem').last()).toContainText('整理回答')
})

test('administrator can open system information from the user menu', async ({ page }) => {
  await page.goto(`${adminUrl}/overview`)

  const userMenu = page.getByRole('button', { name: /平台管理员/ })
  await expect(userMenu).toBeVisible()
  await userMenu.click()
  await page.getByRole('menuitem', { name: '关于 dsh-work' }).click()

  await expect(page).toHaveURL(/\/about$/)
  await expect(page.getByRole('heading', { name: 'dsh-work 管理平台' })).toBeVisible()
  await expect(page.getByTestId('about-system-version')).toHaveText(/^v\d{4}\.\d{2}\.\d{2}-\d{2}$/)
  await expect(page.getByTestId('about-dsh-version')).toHaveText('0.1.2-rc.1')
})

test('administrator can read the integration guide and api docs', async ({ page }) => {
  await page.goto(`${adminUrl}/overview`)

  const nav = page.getByRole('navigation', { name: '管理后台主导航' })
  await expect(nav.getByRole('button', { name: '接入规范' })).toBeVisible()
  await expect(nav.getByRole('button', { name: '接口文档' })).toBeVisible()

  await nav.getByRole('button', { name: '接入规范' }).click()
  await expect(page).toHaveURL(/\/docs\/guide$/)
  await expect(page.getByRole('heading', { name: '移动端接入规范' })).toBeVisible()
  await expect(page.getByRole('heading', { name: '认证与会话' })).toBeVisible()
  await expect(page.getByRole('heading', { name: '事件流（SSE）' })).toBeVisible()

  const [guideDownload] = await Promise.all([
    page.waitForEvent('download'),
    page.getByTestId('download-guide').click(),
  ])
  expect(guideDownload.suggestedFilename()).toBe('dsh-work-移动端接入规范.md')

  await nav.getByRole('button', { name: '接口文档' }).click()
  // Scalar 会附加文档内锚点（如 #description/introduction），只断言路径前缀。
  await expect(page).toHaveURL(/\/docs\/api/)
  const apiPanel = page.getByTestId('api-docs-panel')
  // 页面渲染移动端 H5 子集契约（openapi-mobile-h5.json）：左侧接口目录按 tag
  // 分组，正文以「接口信息表 + 请求/响应报文 + 字段表」展示每个端点。
  // 以下断言对应其中路径 /workspaces 与 /runs/{runId}/events 的 summary。
  await expect(apiPanel.getByRole('heading', { name: /查询当前员工的个人工作空间/ })).toBeVisible()
  await expect(apiPanel.getByRole('link', { name: /通过 SSE 订阅 Run 事件/ })).toBeVisible()
  // 端点信息表包含 HTTP URL / HTTP Method / 权限要求三行。
  await expect(apiPanel.getByText('权限要求').first()).toBeVisible()
  await expect(apiPanel.getByText(/GET \/api\/workbench\/v1\/session/).first()).toBeVisible()

  const [specDownload] = await Promise.all([
    page.waitForEvent('download'),
    page.getByTestId('download-spec').click(),
  ])
  expect(specDownload.suggestedFilename()).toBe('openapi-mobile-h5.json')
})
