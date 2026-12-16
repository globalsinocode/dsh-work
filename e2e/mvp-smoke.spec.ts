import { expect, test } from '@playwright/test'
import { mockTasks } from '../server/src/testing/p0-smoke/data.ts'

// P2-28：每个 P0 用例从同一份内存夹具开始，避免可变状态跨用例泄漏。
test.beforeEach(async ({ page }) => {
  await page.request.post('/api/testing/p0/reset')
})

const adminUrl = `http://localhost:${process.env.DSH_WORK_ADMIN_PORT ?? 4180}`

test('employee can inspect shared files and workspace artifacts', async ({ page }) => {
  await page.goto('/c/chats/group/ws-supply?tab=files')

  const workspaceTabs = page.getByRole('tablist', { name: '群组内容' })
  await expect(workspaceTabs.getByRole('tab', { name: /^文件/ })).toHaveAttribute('aria-selected', 'true')
  await expect(page.locator('#workspace-panel-files')).toBeVisible()

  const filesPanel = page.locator('#workspace-panel-files')
  await expect(filesPanel.getByText('八月生产计划_v3.xlsx', { exact: true })).toBeVisible()
  await expect(filesPanel.getByText('华东区交付口径说明.docx', { exact: true })).toBeVisible()
  // Prototype 文件没有服务端确认的 canReference，团队文件不得提供引用入口。
  await expect(filesPanel.getByRole('button', { name: '引用到对话' })).toHaveCount(0)

  // 2026-12：成果并入“文件”页签，不再有单独的“成果”页签；“全部”同时列出上传文件与成果。
  await expect(workspaceTabs.getByRole('tab', { name: /^成果/ })).toHaveCount(0)
  await expect(filesPanel.getByText('华东区订单交付风险清单.xlsx', { exact: true })).toBeVisible()

  await filesPanel.getByRole('radio', { name: /^成果/ }).click()
  await expect(filesPanel.getByText('华东区订单交付风险清单.xlsx', { exact: true })).toBeVisible()
  await expect(filesPanel.getByText('华东区交付风险分析报告.pdf', { exact: true })).toBeVisible()
  await expect(filesPanel.getByText('八月生产计划_v3.xlsx', { exact: true })).toHaveCount(0)
})

test('employee can preview an HTML artifact inside a sandboxed frame', async ({ page }) => {
  // ART-E2E-01：HTML 成果沙箱预览。
  // 成果在“文件”页签的“成果”筛选下（2026-12 合并），旧的 ?tab=artifacts 直接进入该筛选。
  await page.goto('/c/chats/group/ws-supply?tab=artifacts')

  const htmlCard = page.getByTestId('workspace-artifact-row').filter({ hasText: '华东区交付风险看板.html' })
  await expect(htmlCard).toBeVisible()
  await expect(htmlCard.getByRole('button', { name: '预览' })).toBeVisible()
  // 非 HTML 成果不提供预览入口。
  const xlsxCard = page.getByTestId('workspace-artifact-row').filter({ hasText: '华东区订单交付风险清单.xlsx' })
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
  await expect(builtin.getByText('应用开发（平台内置）', { exact: true })).toBeVisible()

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

test('administrator registers OAuth MCP connectors and maintains their clients (UA-ADMIN-OAUTH-P0)', async ({ page }) => {
  await page.goto(`${adminUrl}/connectors`)
  const open = async (name: string, endpoint: string) => {
    await page.getByRole('button', { name: '新增 MCP' }).click()
    const dialog = page.getByRole('dialog', { name: '新增 MCP Connector' })
    await dialog.getByLabel('连接器名称').fill(name)
    await dialog.getByLabel('Streamable HTTP 地址').fill(endpoint)
    await dialog.getByText('员工 OAuth', { exact: true }).click()
    await dialog.getByLabel('上游权限说明').fill('按员工本人的权限')
    return { dialog, inspect: dialog.getByRole('button', { name: '检查授权方式' }), submit: dialog.getByRole('button', { name: '添加 MCP' }) }
  }

  const notion = await open('Notion', 'https://no-oauth.example.invalid/mcp')
  await notion.inspect.click()
  await expect(notion.dialog.getByRole('alert').filter({ hasText: '没有提供 OAuth 授权信息' })).toContainText('员工个人 Token')
  await expect(notion.submit).toBeDisabled()
  await notion.dialog.getByLabel('Streamable HTTP 地址').fill('https://notion.example.invalid/mcp')
  await notion.inspect.click()
  await expect(notion.dialog.getByText('支持自动注册，登记时平台自动取得客户端。')).toBeVisible()
  await notion.dialog.getByText('content:write', { exact: true }).click()
  await notion.submit.click()
  const notionRow = page.getByRole('row').filter({ hasText: 'Notion' })
  await expect(notionRow).toContainText('员工 OAuth')
  await expect(notionRow.getByRole('button', { name: '检查' })).toHaveCount(0)
  await notionRow.getByRole('button', { name: '查看' }).click()
  const notionDetail = page.getByRole('dialog', { name: 'Notion' })
  await expect(notionDetail).toContainText('自动注册')
  await expect(notionDetail).toContainText('content:read、comments:write')
  await expect(notionDetail.getByText('员工获取 Token 的方法')).toHaveCount(0)
  await notionDetail.getByRole('button', { name: '重新注册' }).click()
  await page.getByRole('dialog', { name: '重新注册' }).getByRole('button', { name: '重新注册' }).click()
  await expect(page.getByText('已重新注册')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(notionDetail).toBeHidden()

  const linear = await open('Linear', 'https://manual.example.invalid/mcp')
  await linear.inspect.click()
  await expect(linear.dialog.getByText('https://work.example.invalid/oauth/mcp/callback')).toBeVisible()
  await expect(linear.submit).toBeDisabled()
  await linear.dialog.getByLabel('Client ID').fill('linear-client')
  await linear.dialog.getByLabel('Client Secret').fill('fixture-only')
  await linear.submit.click()
  await expect(page.getByRole('row').filter({ hasText: 'Linear' })).toBeVisible()

  // 声明支持自动注册、登记时却拒绝的：改为手工填写。
  const figma = await open('Figma', 'https://rejects.example.invalid/mcp')
  await figma.inspect.click()
  await figma.submit.click()
  await expect(figma.dialog.getByText('服务拒绝了自动注册')).toBeVisible()
  await expect(figma.submit).toBeDisabled()
  await figma.dialog.getByLabel('Client ID').fill('figma-client')
  await figma.dialog.getByLabel('Client Secret').fill('fixture-only')
  await figma.submit.click()
  await expect(page.getByRole('row').filter({ hasText: 'Figma' })).toBeVisible()

  // 平台地址改变过的连接器：更新回调地址后提示消失，已有授权保留。
  await page.getByRole('row').filter({ hasText: 'GitHub' }).getByRole('button', { name: '查看' }).click()
  const github = page.getByRole('dialog', { name: 'GitHub' })
  await expect(github).toContainText('Client ID：example-client-id')
  await expect(github.getByRole('alert')).toContainText('更新之前员工不能授权')
  await github.getByRole('button', { name: '更新回调地址' }).click()
  await page.getByRole('dialog', { name: '更新回调地址' }).getByRole('button', { name: '已改好，更新' }).click()
  await expect(github.getByRole('alert')).toHaveCount(0)
  await expect(github).toContainText('https://work.example.invalid/oauth/mcp/callback')
  await expect(github).toContainText('5 人')
  await github.getByRole('button', { name: '更换 Client Secret' }).click()
  // 没有保存就关闭详情：密钥不留到下次打开。
  await github.getByLabel('新的 Client Secret').fill('fixture-unsaved')
  await github.getByRole('button', { name: /关闭|Close/ }).click()
  await expect(github).toBeHidden()
  await page.getByRole('row').filter({ hasText: 'GitHub' }).getByRole('button', { name: '查看' }).click()
  await github.getByRole('button', { name: '更换 Client Secret' }).click()
  await expect(github.getByLabel('新的 Client Secret')).toHaveValue('')
  await github.getByLabel('新的 Client Secret').fill('fixture-next')
  await github.getByRole('button', { name: '保存' }).click()
  await expect(github.getByRole('status').filter({ hasText: '已更换' })).toBeVisible()
})

test('administrator edits an MCP connector name and upstream scope only (UA-S3)', async ({ page }) => {
  await page.goto(`${adminUrl}/connectors`)
  const edit = async (from: string, to: string, scope: string) => {
    await page.getByRole('row').filter({ hasText: from }).getByRole('button', { name: '更多' }).click()
    await page.getByRole('menuitem', { name: '编辑' }).click()
    const dialog = page.getByRole('dialog', { name: `编辑 MCP Connector · ${from}` })
    await expect(dialog.getByLabel('Streamable HTTP 地址')).toHaveValue('https://knowledge.internal.example/mcp')
    await expect(dialog.getByLabel('Streamable HTTP 地址')).toBeDisabled()
    await expect(dialog.getByLabel('认证方式')).toHaveValue('Bearer Token')
    await expect(dialog.getByLabel('认证方式')).toBeDisabled()
    await dialog.getByLabel('连接器名称').fill('')
    await expect(dialog.getByRole('button', { name: '保存' })).toBeDisabled()
    await dialog.getByLabel('连接器名称').fill(to)
    await dialog.getByLabel('上游权限说明').fill(scope)
    await dialog.getByRole('button', { name: '保存' }).click()
    await expect(dialog).toBeHidden()
  }
  await edit('企业知识 MCP', '企业知识库', '读取已授权的企业知识空间与公告。')
  const row = page.getByRole('row').filter({ hasText: '企业知识库' })
  await expect(row).toContainText('https://knowledge.internal.example/mcp')
  await expect(row).toContainText('Bearer Token')
  await row.getByRole('button', { name: '查看' }).click()
  await expect(page.getByRole('dialog', { name: '企业知识库' })).toContainText('读取已授权的企业知识空间与公告。')
  await page.keyboard.press('Escape')
  await edit('企业知识库', '企业知识 MCP', '读取已授权的企业知识空间。')
  await expect(page.getByRole('row').filter({ hasText: '企业知识 MCP' })).toBeVisible()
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
  await expect(page).toHaveURL(/\/c\/chats\/agent\//)
  await expect(page.getByText('委外加工发料应依据已审核的委外订单执行', { exact: false }).first()).toBeVisible()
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

  await page.goto('/c/chats/group/ws-supply/conversations/run-260828-002')
  // 已结束的步骤默认收起为一行，只显示当前步骤与计时；展开后按顺序列出已结束的步骤。
  await expect(page.getByRole('list', { name: '已完成的步骤' })).toHaveCount(0)
  const steps = page.getByRole('list', { name: '当前步骤' })
  await expect(steps.getByRole('listitem')).toHaveCount(1)
  const current = steps.getByRole('listitem').last()
  await expect(current).toContainText('正在调用 mes.get_work_order_progress')
  await page.getByText('已完成 3 个步骤（调用工具 1 次）').click()
  const finishedSteps = page.getByRole('list', { name: '已完成的步骤' })
  await expect(finishedSteps.getByRole('listitem')).toHaveCount(3)
  await expect(finishedSteps.getByRole('listitem').first()).toContainText('理解问题')
  const before = await current.textContent()
  await expect.poll(() => current.textContent()).not.toBe(before)
  await expect(page.getByText(/正在处理 · 已用/)).toBeVisible()
  await expect(page.getByText(/没有新的输出/)).toHaveCount(0)

  await page.goto('/c/chats/group/ws-supply/conversations/run-260828-001')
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
