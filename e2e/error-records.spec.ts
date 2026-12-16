import { expect, test } from '@playwright/test'

// EL-E2E-01～EL-E2E-04（e2e/catalog/admin-platform.md）：错误记录逐条列表、两端合并、筛选、详情、可能原因与处理、
// 只看同类、搜索与 Session 定位、浏览器上报带接口，以及运行问题逐条列表。
// P0 冒烟数据为确定性内存数据（server/src/testing/p0-smoke/error-records-service.ts），合并与分页口径由 PostgreSQL 集成测试覆盖。
const adminUrl = `http://localhost:${process.env.DSH_WORK_ADMIN_PORT ?? 4180}`
const workbenchUrl = `http://localhost:${process.env.DSH_WORK_WORKBENCH_PORT ?? 4174}`
const traceId = 'trace-http-7c1e9d20-0f3b-4a8e-9b61-5d2c88e4b42a'
const runId = 'run-260828-002'
const mergedTitle = '运行进度实时流 · 503 EXECUTION_CONTAINER_UNAVAILABLE'

test('administrator reviews each failure once, with filters, details and same-type records', async ({ page }) => {
  await page.goto(`${adminUrl}/overview`)
  await page.getByRole('navigation', { name: '管理后台主导航' }).getByRole('button', { name: '错误记录' }).click()
  await expect(page).toHaveURL(`${adminUrl}/error-records`)

  const panel = page.getByRole('region', { name: '错误记录' })
  await expect(panel.getByRole('tab', { name: '错误' })).toHaveAttribute('aria-selected', 'true')
  const network = panel.getByRole('row').filter({ has: page.getByRole('button', { name: '查看错误详情：发起运行 · 网络失败' }) })
  await expect(network.getByText('POST /api/workbench/v1/sessions/:sessionId/runs', { exact: false })).toBeVisible()
  await expect(network.getByText('页面在后台')).toBeVisible()
  await expect(network.getByText('1 分钟内重复 3 次', { exact: false })).toBeVisible()
  // 没有次数、影响人数等汇总列。
  await expect(panel.getByRole('columnheader', { name: /次数|影响人数/ })).toHaveCount(0)

  // 员工端与服务端同一链路编号的失败只出现一条，同时标两端。
  const merged = panel.getByRole('row').filter({ has: page.getByRole('button', { name: `查看错误详情：${mergedTitle}` }) })
  await expect(merged).toHaveCount(2) // 另一条是不同链路编号的同类服务端失败。
  const first = merged.filter({ hasText: '员工端' })
  await expect(first).toHaveCount(1)
  await expect(first.getByText('服务端', { exact: true })).toBeVisible()
  await expect(first.getByText('失败提示', { exact: true })).toBeVisible()

  // 设备离线与只有失败提示的记录默认隐藏，并提示隐藏条数。
  await expect(panel.getByRole('status')).toHaveText('已隐藏设备离线 1 条、只有失败提示的 1 条')
  await expect(panel.getByText('失败提示 打开项目（forbidden）')).toHaveCount(0)
  await panel.getByText('显示“设备离线”').click()
  await panel.getByText('显示员工看到的失败提示').click()
  await expect(panel.getByText('失败提示 打开项目（forbidden）')).toBeVisible()
  await expect(panel.getByText('设备离线', { exact: true })).toBeVisible()
  await expect(panel.getByRole('status')).toHaveCount(0)

  // 来源筛选“服务端”：合并的那条仍在，纯浏览器记录不在。
  await panel.getByRole('radio', { name: '服务端' }).check({ force: true })
  await expect(first).toBeVisible()
  await expect(panel.getByRole('button', { name: '查看错误详情：发起运行 · 网络失败' })).toHaveCount(0)
  await panel.getByRole('radio', { name: '全部' }).check({ force: true })

  await first.getByRole('button', { name: `查看错误详情：${mergedTitle}` }).click()
  const drawer = page.getByRole('dialog', { name: '错误详情' })
  await expect(drawer.getByText(traceId)).toBeVisible()
  await expect(drawer.getByText(runId)).toBeVisible()
  const ends = drawer.getByRole('region', { name: '同一次失败的两端' })
  await expect(ends.getByText('服务端记录')).toBeVisible()
  await expect(ends.getByText('员工端看到的接口失败')).toBeVisible()
  // 可能原因与处理（EL7）：执行与运行时类错误附当前系统健康。
  const explain = drawer.getByRole('region', { name: '可能原因与处理' })
  await expect(explain.getByText('可能原因与处理 · 执行容器不可用')).toBeVisible()
  await expect(explain.getByRole('group', { name: '系统健康' })).toContainText('执行镜像 不可用')
  await expect(drawer.getByText('同类记录 2 条（近 7 天）')).toBeVisible()
  await drawer.getByRole('button', { name: '在列表中只看同类' }).click()
  await expect(drawer).toBeHidden()
  await expect(panel.getByText(`只看同类：${mergedTitle}`)).toBeVisible()
  await expect(panel.getByRole('button', { name: /^查看错误详情：/ })).toHaveCount(2)
  await panel.getByRole('button', { name: '清除同类筛选' }).click()
  await expect(panel.getByRole('button', { name: '查看错误详情：发起运行 · 网络失败' })).toBeVisible()

  // 服务端未预期异常显示相对路径的堆栈。
  await panel.getByRole('button', { name: '查看错误详情：上传对话文件 · 500 operation_failed' }).click()
  await expect(drawer.getByRole('region', { name: '堆栈' }).getByText(/src\/modules\/workbench\/files\.ts:212:18/)).toBeVisible()
  await drawer.getByRole('button', { name: /Close|关闭/ }).click()

})

test('administrator reviews each run problem with where it stopped, its likely cause and same-type runs', async ({ page }) => {
  await page.goto(`${adminUrl}/error-records?view=runs&range=30d`)
  const panel = page.getByRole('region', { name: '错误记录' })
  await expect(panel.getByRole('tab', { name: '运行问题' })).toHaveAttribute('aria-selected', 'true')
  await expect(panel.getByRole('region', { name: '运行问题概况' }))
    .toHaveText('近 30 天共 240 次员工运行（按开始时间），其中失败 2 · 超时 2 · 取消 1 · 没有回答 1')
  // 不再有汇总卡片、原因表与工具表。
  await expect(panel.getByRole('region', { name: '按原因' })).toHaveCount(0)

  const timeout = panel.getByRole('row').filter({ has: page.getByText('执行中超时 · 最后工具 bash（进行中）') })
  await expect(timeout).toHaveCount(1)
  await expect(timeout.getByText('合同审阅助手 · 个人对话')).toBeVisible()
  await expect(timeout.getByText('5 分 02 秒')).toBeVisible()
  const runtimeFailed = panel.getByRole('row').filter({ has: page.getByRole('button', { name: '查看运行详情：运行时执行失败' }) })
  await expect(runtimeFailed.getByText('诊断：文件无权限', { exact: false })).toBeVisible()
  const empty = panel.getByRole('row').filter({ has: page.getByRole('button', { name: '查看运行详情：成功但没有回答' }) })
  await expect(empty.getByText('最后工具 bash（被拒绝）')).toBeVisible()
  await expect(empty.getByText('文件分析 · 定时任务')).toBeVisible()
  await expect(panel.getByRole('row').filter({ has: page.getByRole('button', { name: '查看运行详情：已取消' }) }).getByText('员工取消 · 最后工具 bash（进行中）')).toBeVisible()

  // 按原因筛选。
  await panel.getByRole('radio', { name: '超时' }).check({ force: true })
  await expect(panel.getByRole('button', { name: /^查看运行详情：/ })).toHaveCount(2)
  await expect(panel.getByRole('button', { name: '查看运行详情：运行超时' })).toHaveCount(2)
  await panel.getByRole('radio', { name: '全部' }).check({ force: true })
  await expect(panel.getByRole('button', { name: /^查看运行详情：/ })).toHaveCount(6)

  // 详情：事实、可能原因与处理、当前系统健康、同类。
  await panel.getByRole('button', { name: '查看运行详情：运行时执行失败' }).click()
  const drawer = page.getByRole('dialog', { name: '运行详情' })
  await expect(drawer.getByText('文件分析')).toBeVisible()
  await expect(drawer.getByText('项目空间')).toBeVisible()
  const explain = drawer.getByRole('region', { name: '可能原因与处理' })
  await expect(explain.getByText('可能原因与处理 · 运行时执行失败')).toBeVisible()
  // 失败分层：平台原因；不会自动重试的不显示自动重试说明。
  await expect(explain.getByText('分类：平台原因')).toBeVisible()
  await expect(explain.getByText(/^自动重试：/)).toHaveCount(0)
  await expect(explain.getByRole('group', { name: '系统健康' })).toContainText('当前状态，不代表发生时')
  await expect(explain.getByRole('link', { name: '打开系统健康' })).toHaveAttribute('href', '/health')
  // DSH 失败信息（EL8）：只有结构化字段与命中的规则（文件名），没有诊断原文；同类按规则。
  const diagnostic = drawer.getByRole('region', { name: 'DSH 失败信息' })
  await expect(diagnostic).toContainText('-32603')
  await expect(diagnostic).toContainText('internal')
  await expect(diagnostic.getByRole('listitem')).toHaveText('文件无权限（报价单.xlsx）')
  await expect(drawer.getByText('同类记录 1 条（近 30 天，诊断“文件无权限”）')).toBeVisible()
  await drawer.getByRole('button', { name: '在列表中只看同类' }).click()
  await expect(drawer).toBeHidden()
  await expect(panel.getByText('只看同类：文件无权限')).toBeVisible()
  await expect(panel.getByRole('button', { name: /^查看运行详情：/ })).toHaveCount(1)
  await panel.getByRole('button', { name: '清除同类筛选' }).click()
  await expect(panel.getByRole('button', { name: /^查看运行详情：/ })).toHaveCount(6)

  // 从运行详情查看该运行的错误记录，条数一致：此前在“错误”标签留下的“只看同类”与运行原因筛选不沿用。
  await panel.getByRole('tab', { name: '错误' }).click()
  await panel.getByRole('button', { name: '查看错误详情：发起运行 · 网络失败' }).click()
  const errorDrawer = page.getByRole('dialog', { name: '错误详情' })
  await errorDrawer.getByRole('button', { name: '在列表中只看同类' }).click()
  await expect(panel.getByText('只看同类：发起运行 · 网络失败')).toBeVisible()
  await panel.getByRole('tab', { name: '运行问题' }).click()
  await panel.getByRole('radio', { name: '超时' }).check({ force: true })
  await panel.getByRole('button', { name: '查看运行详情：运行超时' }).first().click()
  // 没有 DSH 失败信息的运行不显示这一区块。
  await expect(drawer.getByRole('region', { name: '可能原因与处理' })).toBeVisible()
  await expect(drawer.getByRole('region', { name: 'DSH 失败信息' })).toHaveCount(0)
  // 上下文回执：只有类型、大小、摘要与投递方式；员工消息与附件不显示名称，按需 Skill 标出是否激活。
  const receipt = drawer.getByRole('region', { name: '上下文回执' })
  await expect(receipt.getByRole('row').filter({ hasText: '企业知识' })).toContainText('采购付款制度')
  await expect(receipt.getByRole('row').filter({ hasText: '合同审阅 ·' })).toContainText('已激活')
  await expect(receipt.getByRole('row').filter({ hasText: 'PDF 处理' })).toContainText('未激活')
  await expect(receipt.getByRole('row').filter({ hasText: '附件' })).toContainText('挂载为文件')
  await expect(receipt).not.toContainText('付款条款')
  await drawer.getByRole('button', { name: '查看该运行的错误记录（1 条）' }).click()
  await expect(panel.getByRole('tab', { name: '错误' })).toHaveAttribute('aria-selected', 'true')
  await expect(panel.getByText(/^只看同类：/)).toHaveCount(0)
  await expect(panel.getByRole('button', { name: /^查看错误详情：/ })).toHaveCount(1)
  await panel.getByRole('tab', { name: '运行问题' }).click()
  await expect(panel.getByRole('radio', { name: '全部' })).toBeChecked()
})

test('administrator searches a trace id and a run id, then locates the run in the session list', async ({ page }) => {
  await page.goto(`${adminUrl}/error-records`)
  const panel = page.getByRole('region', { name: '错误记录' })
  const search = panel.getByRole('textbox', { name: '搜索链路编号、运行编号、员工或接口' })
  await search.fill(traceId)
  await search.press('Enter')
  await expect(panel.getByRole('button', { name: /^查看错误详情：/ })).toHaveCount(1)
  await expect(panel.getByRole('button', { name: `查看错误详情：${mergedTitle}` })).toBeVisible()

  await search.fill(runId)
  await search.press('Enter')
  await expect(panel.getByRole('button', { name: /^查看错误详情：/ })).toHaveCount(1)
  const related = panel.getByRole('region', { name: '关联运行' })
  await expect(related.getByText(/RUN_TIMEOUT/)).toBeVisible()
  await related.getByRole('link', { name: '在 Session 列表中打开该运行' }).click()

  await expect(page).toHaveURL(new RegExp(`/sessions\\?runId=${runId}&from=error-records$`))
  const located = page.getByRole('status', { name: '定位结果' })
  await expect(located.getByText('已按运行编号定位')).toBeVisible()
  await expect(page.getByText('1 个 Session')).toBeVisible()
  const detail = page.getByRole('dialog', { name: 'Session 治理详情' })
  await expect(detail.getByText(runId)).toBeVisible()
  // 按钮条数与点开后的列表同一口径（近 90 天，含离线与只有失败提示的记录）。
  await detail.getByRole('button', { name: '查看该运行的错误记录（1 条）' }).click()
  await expect(page).toHaveURL(/\/error-records\?.*range=90d/)
  await expect(panel.getByRole('radio', { name: '近 90 天' })).toBeChecked()
  await expect(panel.getByRole('button', { name: /^查看错误详情：/ })).toHaveCount(1)
  await page.goBack()
  await detail.getByRole('button', { name: /Close|关闭/ }).click()
  await located.getByRole('button', { name: '返回错误记录' }).click()
  await expect(page).toHaveURL(new RegExp('/error-records'))

  // 在“运行问题”搜索链路编号：留在“运行问题”，只列出该运行；其他内容不按姓名或接口匹配。
  await page.goto(`${adminUrl}/error-records?view=runs&range=30d`)
  await expect(panel.getByRole('tab', { name: '运行问题' })).toHaveAttribute('aria-selected', 'true')
  await search.fill(traceId)
  await search.press('Enter')
  await expect(panel.getByRole('tab', { name: '运行问题' })).toHaveAttribute('aria-selected', 'true')
  await expect(page).toHaveURL(/view=runs/)
  await expect(panel.getByRole('button', { name: /^查看运行详情：/ })).toHaveCount(1)
  await expect(panel.getByRole('button', { name: '查看运行详情：运行超时' })).toBeVisible()
  await expect(panel.getByText('“运行问题”只按运行编号或链路编号查找。')).toBeVisible()
  await search.fill('林岚')
  await search.press('Enter')
  await expect(panel.getByText('当前筛选范围内没有运行问题')).toBeVisible()

  // 定位时忽略 Session 列表的其余筛选。
  await page.goto(`${adminUrl}/sessions?user=user-not-here&runId=${runId}`)
  await expect(page.getByRole('status', { name: '定位结果' }).getByText('已按运行编号定位')).toBeVisible()
  await expect(page.getByText('1 个 Session')).toBeVisible()
  await page.getByRole('dialog', { name: 'Session 治理详情' }).getByRole('button', { name: /Close|关闭/ }).click()

  await page.goto(`${adminUrl}/sessions?runId=run-not-here`)
  await expect(page.getByRole('status', { name: '定位结果' }).getByText('未找到该运行')).toBeVisible()
  await page.getByRole('status', { name: '定位结果' }).getByRole('button', { name: '清除定位' }).click()
  await expect(page.getByRole('status', { name: '定位结果' })).toHaveCount(0)
  await expect(page).toHaveURL(`${adminUrl}/sessions`)
})

test('workbench reports script errors and api failures with the endpoint and failure type', async ({ page }) => {
  const bodies: string[] = []
  await page.route('**/auth/workbench/client-errors', async route => {
    bodies.push(route.request().postDataBuffer()?.toString('utf8') ?? '')
    await route.continue()
  })
  // 让 AI 同事列表请求网络失败（EL1）：上报带方法、不含基础地址与查询参数的路径、失败类型与耗时。
  await page.route(url => url.pathname === '/api/workbench/v1/agents', route => route.request().method() === 'GET' ? route.abort('connectionfailed') : route.continue())
  await page.goto(`${workbenchUrl}/workbench`)
  await expect(page.getByRole('navigation').first()).toBeVisible()
  await page.evaluate(() => { setTimeout(() => { throw new Error('e2e-probe') }, 0) })
  await expect.poll(() => bodies.some(body => body.includes('e2e-probe')), { timeout: 15_000 }).toBe(true)
  const reports = bodies.flatMap(body => (JSON.parse(body) as { app: string; reports: Array<Record<string, unknown>> }).reports)
  expect(reports).toContainEqual(expect.objectContaining({ kind: 'script', message: expect.stringContaining('e2e-probe'), occurredAt: expect.any(Number) }))
  const failure = reports.find(report => report.kind === 'api' && report.failure === 'network')
  expect(failure).toMatchObject({ endpoint: { method: 'GET', path: '/agents' }, message: '网络请求失败' })
  expect(typeof failure!.elapsedMs).toBe('number')
  expect(JSON.stringify(reports)).not.toContain('/api/workbench/v1')
})
