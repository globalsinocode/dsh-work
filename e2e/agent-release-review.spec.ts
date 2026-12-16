import { expect, test, type Page } from '@playwright/test'

// P2-28：每个 P0 用例从同一份内存夹具开始，避免可变状态跨用例泄漏。
test.beforeEach(async ({ page }) => {
  await page.request.post('/api/testing/p0/reset')
})

// P0 页面冒烟：Agent 配置页「发布」分区只做前端交互，服务端响应由路由夹具提供；
// 验证到发布的真实链路由 agent-release-governance 集成套件覆盖。
const agentId = 'operations-analyst'
const adminUrl = `http://localhost:${process.env.DSH_WORK_ADMIN_PORT ?? 4180}`
const releasePath = `**/api/admin/v1/agents/${agentId}`
const releaseStep = `${adminUrl}/agents/${agentId}?section=release`

const access = {
  agentId, revision: 1, principalId: `principal-agent-${agentId}`, principalStatus: 'active',
  visibility: { all: true, departments: [], users: [] },
  capabilities: [{ key: 'knowledge', kind: 'knowledge', label: '检索企业知识库', approved: true, platformDefault: true }],
  routines: [],
}

const passedChecks = { runRecorded: true, executionSucceeded: true, outputNonEmpty: true }

function validationCase(position: number, overrides: Record<string, unknown> = {}) {
  return {
    id: `case-${position + 1}`, position, source: position === 0 ? 'example' : 'custom', sourceRef: null,
    prompt: position === 0 ? '请汇总本周供应异常' : '只能访问授权数据时你会怎么做？',
    status: 'succeeded', runId: `run-${position + 1}`, attemptId: `attempt-${position + 1}`, runCount: 1,
    checks: passedChecks, output: '符合预期的回答', error: null,
    verdict: null as 'passed' | 'failed' | null, verdictNote: null as string | null, verdictBy: null, verdictAt: null,
    startedAt: '2026-10-16T00:00:00.000Z', finishedAt: '2026-10-16T00:00:05.000Z', mcpSkips: [],
    ...overrides,
  }
}

function validation(cases: Array<ReturnType<typeof validationCase>>, status = 'completed') {
  return {
    id: 'validation-smoke', agentId, agentVersionId: 'agent-version-operations-040', version: '0.4.0',
    status, createdBy: 'admin', createdAt: '2026-10-16T00:00:00.000Z', completedAt: null, cases,
    publishable: cases.every(item => item.verdict === 'passed'),
  }
}

function overview(current: ReturnType<typeof validation> | null, overrides: Record<string, unknown> = {}) {
  return {
    agentId,
    revision: '1',
    catalogOnlyChangeOf: null,
    activeVersion: { id: 'agent-version-operations-030', version: '0.3.0' },
    draft: { id: 'agent-version-operations-040', version: '0.4.0', status: current ? 'candidate' : 'draft' },
    candidate: current ? { id: 'agent-version-operations-040', version: '0.4.0' } : null,
    draftChanged: false,
    testCases: [{ id: 'test-case-1', prompt: '只能访问授权数据时你会怎么做？' }],
    plannedCases: [
      { source: 'example', sourceRef: null, prompt: '请汇总本周供应异常' },
      { source: 'custom', sourceRef: 'test-case-1', prompt: '只能访问授权数据时你会怎么做？' },
    ],
    checks: [
      { id: 'audience', label: '可见范围', passed: true, detail: '全体员工' },
      { id: 'authorization', label: '工具授权', passed: true, detail: '已获授权' },
      { id: 'cases', label: '验证案例', passed: true, detail: '2 个案例' },
    ],
    usesMcp: false,
    validation: current,
    ...overrides,
  }
}

async function serveRelease(page: Page, release: ReturnType<typeof overview>) {
  await page.route(releasePath, async route => {
    if (route.request().method() !== 'GET') return route.fallback()
    // 定义由页面另行按 ?view=definition 读取（不匹配本路由，走 P0 夹具）；这里只需返回发布总览。
    await route.fulfill({ json: { data: { agent: { id: agentId, name: '运营分析助手' }, release } } })
  })
  await page.route(`${releasePath}/versions`, route => route.fulfill({ json: { data: { items: [] } } }))
}

test.beforeEach(async ({ page }) => {
  await page.route(`**/api/admin/v1/agents/${agentId}/access`, route => route.fulfill({ json: { data: access } }))
  await page.route('**/api/admin/v1/visibility-options/audience?*', route => route.fulfill({ json: { data: { userCount: 8, includesActor: true } } }))
})

test('旧发布地址落到配置页的发布步骤，检查全部通过时自动开始验证', async ({ page }) => {
  await serveRelease(page, overview(null))
  const starts: string[] = []
  const running = validation([validationCase(0, { status: 'running', checks: null, output: null }), validationCase(1, { status: 'queued', checks: null, output: null })], 'running')
  await page.route(`${releasePath}/validations`, async route => {
    starts.push(route.request().method())
    await route.fulfill({ json: { data: overview(running) } })
  })
  await page.route(`${releasePath}/validations/validation-smoke`, route => route.fulfill({ json: { data: running } }))
  await page.goto(`${adminUrl}/agents/${agentId}/release/trial`)
  await expect(page).toHaveURL(new RegExp(`/agents/${agentId}\\?section=release$`))
  await expect(page.getByRole('navigation', { name: '配置步骤' }).getByRole('button', { name: /发布/ })).toHaveAttribute('aria-current', 'step')
  // 版本历史属于运营标签，从未发布时不出现。
  await expect(page.getByRole('tab', { name: '版本' })).toHaveCount(0)
  const checklist = page.getByRole('region', { name: '发布清单' })
  await expect(checklist.getByRole('group', { name: '谁能用' })).toContainText('全体员工')
  const checks = checklist.getByRole('list', { name: '验证前检查' })
  await expect(checks).toContainText('工具授权')
  // KB-ADM-03：企业知识库启用时提示验证不检索企业知识，只提示不阻断。
  await expect(checks).toContainText('验证运行不检索企业知识库')
  const cases = page.getByRole('region', { name: '验证案例' })
  await expect(cases.getByRole('list', { name: '本次将运行的案例' })).toContainText('请汇总本周供应异常')
  await expect(cases.getByRole('list', { name: '本次将运行的案例' })).toContainText('自定义问题')
  // 进入即自动开始验证，不需要再点“开始验证”。
  await expect.poll(() => starts).toEqual(['POST'])
  await expect(page.getByRole('region', { name: '验证结果' })).toContainText('0/2 运行结束')
  await expect(page.getByRole('button', { name: '重新验证' })).toBeVisible()
  for (const removed of ['提交审核', '退回修改', '撤回候选', '运行本项']) {
    await expect(page.getByRole('button', { name: removed })).toHaveCount(0)
  }

  await page.goto(`${adminUrl}/agents/${agentId}/draft?step=release`)
  await expect(page).toHaveURL(new RegExp(`/agents/${agentId}\\?section=release$`))
})

test('没有设置谁能用它时，发布清单的“调整”回到谁能用这一步', async ({ page }) => {
  await page.route(`**/api/admin/v1/agents/${agentId}/access`, route => route.fulfill({ json: { data: { ...access, visibility: { all: false, departments: [], users: [] } } } }))
  await serveRelease(page, overview(null, {
    checks: [{ id: 'audience', label: '可见范围', passed: false, detail: '请选择谁能用这个 Agent' }],
  }))
  await page.goto(releaseStep)
  const summary = page.getByRole('region', { name: '发布清单' }).getByRole('group', { name: '谁能用' })
  await expect(summary).toContainText('还没有设置')
  await expect(page.getByRole('button', { name: '开始验证' })).toBeDisabled()
  await summary.getByRole('button', { name: '调整' }).click()
  await expect(page).toHaveURL(new RegExp(`/agents/${agentId}\\?section=access$`))
  await expect(page.getByRole('navigation', { name: '配置步骤' }).getByRole('button', { name: /谁能用/ })).toHaveAttribute('aria-current', 'step')
  await expect(page.getByTestId('audience-all')).toBeVisible()
})

test('全部案例判定通过后一次确认发布，发布说明随请求提交', async ({ page }) => {
  let current = validation([validationCase(0), validationCase(1)])
  await serveRelease(page, overview(current))
  await page.route(`${releasePath}/validations/validation-smoke`, route => route.fulfill({ json: { data: current } }))
  await page.route(`${releasePath}/validations/validation-smoke/cases/*/verdict`, async route => {
    const caseId = route.request().url().split('/cases/')[1]!.split('/')[0]!
    const body = route.request().postDataJSON() as { verdict: 'passed' | 'failed'; note?: string }
    current = validation(current.cases.map(item => item.id === caseId
      ? { ...item, verdict: body.verdict, verdictNote: body.note ?? null } : item))
    await route.fulfill({ json: { data: current } })
  })
  const publishBodies: unknown[] = []
  let published = false
  await page.route(`${releasePath}/publish`, async route => {
    publishBodies.push(route.request().postDataJSON())
    published = true
    await route.fulfill({ json: { data: overview(null, { draft: null, candidate: null, activeVersion: { id: 'agent-version-operations-040', version: '0.4.0' } }) } })
  })
  // 发布后重新读取定义：P0 夹具不会变化，这里返回已发布的 Agent，页面随之切换为标签。
  await page.route(url => url.pathname.endsWith(`/api/admin/v1/agents/${agentId}`) && url.searchParams.get('view') === 'definition', async route => {
    if (!published) return route.fallback()
    const response = await route.fetch()
    const body = await response.json() as { data: { agent: Record<string, unknown> } }
    await route.fulfill({ json: { data: { agent: { ...body.data.agent, status: 'enabled', activeVersion: '0.4.0', pendingVersionStatus: null } } } })
  })

  await page.goto(releaseStep)
  const publish = page.getByRole('button', { name: '发布 v0.4.0' })
  await expect(publish).toBeDisabled()
  await page.getByRole('article', { name: '案例 1' }).getByRole('button', { name: '通过', exact: true }).click()
  await page.getByRole('article', { name: '案例 2' }).getByRole('button', { name: '通过', exact: true }).click()
  await expect(page.getByRole('region', { name: '验证结果' })).toContainText('2 通过')
  await page.getByRole('textbox', { name: '发布说明' }).fill('业务确认通过')
  await publish.click()
  await expect.poll(() => publishBodies).toEqual([{ validationId: 'validation-smoke', note: '业务确认通过' }])
  // 发布后先说明谁能使用、给出员工端入口，再回到版本标签。
  const result = page.getByRole('dialog', { name: '发布完成' })
  await expect(result).toContainText('v0.4.0 已成为当前版本')
  await expect(result).toContainText('8 人可以使用，包含你')
  await expect(result.getByRole('link', { name: '在员工端打开' })).toHaveAttribute('href', new RegExp(`/workbench\\?agent=${agentId}$`))
  await result.getByRole('button', { name: '完成' }).click()
  await expect(page).toHaveURL(new RegExp(`/agents/${agentId}\\?section=versions$`))
  await expect(page.getByRole('tab', { name: '版本', selected: true })).toBeVisible()
})

test('判定不通过必须填写原因；机器检查未通过的案例不能判为通过，可单独重跑', async ({ page }) => {
  let current = validation([validationCase(0, {
    status: 'interrupted', checks: { runRecorded: true, executionSucceeded: false, outputNonEmpty: false },
    output: '', error: '服务重启中断',
  })])
  await serveRelease(page, overview(current))
  await page.route(`${releasePath}/validations/validation-smoke`, route => route.fulfill({ json: { data: current } }))
  const verdictBodies: unknown[] = []
  await page.route(`${releasePath}/validations/validation-smoke/cases/case-1/verdict`, async route => {
    const body = route.request().postDataJSON() as { verdict: 'failed'; note: string }
    verdictBodies.push(body)
    current = validation([{ ...current.cases[0]!, verdict: body.verdict, verdictNote: body.note }])
    await route.fulfill({ json: { data: current } })
  })
  let reruns = 0
  await page.route(`${releasePath}/validations/validation-smoke/cases/case-1/rerun`, async route => {
    reruns += 1
    current = validation([validationCase(0, { runCount: 2 })])
    await route.fulfill({ json: { data: current } })
  })

  await page.goto(releaseStep)
  const item = page.getByRole('article', { name: '案例 1' })
  await expect(item).toContainText('服务重启中断')
  await expect(item.getByRole('list', { name: '机器检查' })).toContainText('✕ 执行成功')
  await expect(item.getByRole('button', { name: '通过', exact: true })).toBeDisabled()

  const reason = '中断后没有回答，需要重跑'
  await item.getByRole('button', { name: '不通过', exact: true }).click()
  const submit = item.getByRole('button', { name: '确认不通过' })
  await expect(submit).toBeDisabled()
  await item.getByRole('textbox', { name: '案例 1 不通过原因' }).fill(reason)
  await submit.click()
  await expect.poll(() => verdictBodies).toEqual([{ verdict: 'failed', note: reason }])
  await expect(item.getByText(`不通过原因：${reason}`)).toBeVisible()

  await item.getByRole('button', { name: '重跑本项' }).click()
  await expect.poll(() => reruns).toBe(1)
  await expect(item).toContainText('第 2 次运行')
  await expect(item.getByRole('button', { name: '通过', exact: true })).toBeEnabled()
})

test('草稿在验证后被修改时提示结果不代表新草稿', async ({ page }) => {
  const current = validation([validationCase(0)])
  await serveRelease(page, overview(current, {
    draft: { id: 'agent-version-operations-050', version: '0.5.0', status: 'draft' }, draftChanged: true,
  }))
  await page.route(`${releasePath}/validations/validation-smoke`, route => route.fulfill({ json: { data: current } }))
  await page.goto(releaseStep)
  await expect(page.getByText('草稿已修改')).toBeVisible()
  await expect(page.getByRole('button', { name: '验证修改后的草稿' })).toBeEnabled()
})
