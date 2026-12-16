import { expect, test, type Locator, type Page } from '@playwright/test'

type Access = {
  agentId: string
  revision: number
  principalId: string
  principalStatus: 'active' | 'disabled'
  visibility: { all: boolean; departments: Array<{ id: string; includeDescendants: boolean }>; users: Array<{ id: string }> }
  capabilities: Array<{ key: string; label: string; approved: boolean; platformDefault: boolean }>
}

const accessPath = (agentId: string) => `/api/admin/v1/agents/${agentId}/access`

/** Element Plus 把真实勾选框视觉隐藏：点击可见的行标签。 */
const checkLabel = (page: Page, scope: Locator, name: string) =>
  scope.locator('label.el-checkbox', { has: page.getByRole('checkbox', { name }) }).first().click()

test('AE-02 administrator governs an independent Agent executor without changing the human requester', async ({ page }) => {
  const agentId = 'agent-dsh-work-assistant'
  await page.goto('/agents')
  await page.getByRole('row').filter({ hasText: 'dsh-work' }).first().click()
  await page.getByRole('tab', { name: '谁能用' }).click()
  await expect(page).toHaveURL(/section=access/)
  const access = page.getByRole('region', { name: '谁能用' })
  await expect(access.getByRole('checkbox', { name: '全部员工' })).toBeChecked()
  await expect(page.getByText('岗位角色')).toHaveCount(0)

  const evidence = async () => {
    const response = await page.request.get(`/api/admin/v1/test/agent-principal/evidence?agent_id=${agentId}`)
    expect(response.ok()).toBeTruthy()
    return (await response.json()).data as { allowed: boolean; executorPrincipalId?: string; dataScopes?: string[]; roleIds?: string[] }
  }
  // 升级迁移批准了既有声明的能力；执行授权不再携带岗位角色。
  expect(await evidence()).toMatchObject({ allowed: true, executorPrincipalId: `principal-agent-${agentId}`, roleIds: [] })

  // 紧急停用收在折叠区，二次确认后立即生效。
  await page.locator('[data-action="toggle-access-more"]').click()
  await page.getByRole('button', { name: '紧急停用', exact: true }).click()
  await page.getByRole('dialog').getByRole('button', { name: '紧急停用', exact: true }).click()
  await expect.poll(async () => (await evidence()).allowed).toBe(false)
  await expect(page.locator('[data-action="toggle-access-more"]')).toContainText('已紧急停用')
  await page.getByRole('button', { name: '恢复执行' }).click()
  await page.getByRole('dialog').getByRole('button', { name: '恢复' }).click()
  await expect.poll(async () => (await evidence()).allowed).toBe(true)

  // 撤销一项声明的能力：员工执行被拒绝；在能力页「批准」后恢复。
  const before = (await (await page.request.get(accessPath(agentId))).json()).data as Access
  const toVisibility = (value: Access['visibility']) => ({
    all: value.all,
    departments: value.departments.map(item => ({ id: item.id, includeDescendants: item.includeDescendants })),
    userIds: value.users.map(item => item.id),
  })
  const revoked = await page.request.patch(accessPath(agentId), { data: {
    expectedRevision: before.revision, visibility: toVisibility(before.visibility),
    approvedCapabilities: before.capabilities.filter(item => item.approved && item.key !== 'switch:agentRecommendation').map(item => item.key),
  } })
  expect(revoked.ok(), await revoked.text()).toBeTruthy()
  await expect.poll(async () => (await evidence()).allowed).toBe(false)
  await page.reload()
  await page.getByRole('tab', { name: '能力' }).click()
  const capabilities = page.getByRole('region', { name: '能力' })
  await capabilities.getByRole('tab', { name: /高级配置/ }).click()
  const recommendation = capabilities.locator('.cap-switch').filter({ hasText: '推荐其他 AI 同事' })
  await expect(recommendation).toContainText('待批准')
  await recommendation.getByRole('button', { name: '批准' }).click()
  await expect(recommendation).not.toContainText('待批准')
  await expect.poll(async () => (await evidence()).allowed).toBe(true)

  const currentResponse = await page.request.get(accessPath(agentId))
  expect(currentResponse.ok()).toBeTruthy()
  const current = (await currentResponse.json()).data as Access
  expect(current.capabilities.every(item => item.approved)).toBe(true)
  const visibility = toVisibility(current.visibility)
  const approvedCapabilities = current.capabilities.map(item => item.key)
  // 旧客户端仍传 roleIds 与 dataScopes：服务端忽略。
  const legacy = await page.request.patch(accessPath(agentId), {
    data: { expectedRevision: current.revision, visibility, roleIds: ['role-employee'], dataScopes: ['region:east'] },
  })
  expect(legacy.ok(), await legacy.text()).toBeTruthy()
  await expect.poll(evidence).toMatchObject({ allowed: true, roleIds: [], dataScopes: [] })
  const latest = (await legacy.json()).data as Access
  expect(latest).not.toHaveProperty('dataScopes')
  const stale = await page.request.patch(accessPath(agentId), {
    data: { expectedRevision: current.revision, visibility, approvedCapabilities },
  })
  expect(stale.status()).toBe(409)
  const unknown = await page.request.patch(accessPath(agentId), {
    data: { expectedRevision: latest.revision, visibility, approvedCapabilities: [...approvedCapabilities, 'skill:not-declared'] },
  })
  expect(unknown.status()).toBe(422)
})

test('AE-02 access step reports a read failure and recovers on retry', async ({ page }) => {
  let failing = true
  await page.route('**/api/admin/v1/agents/agent-dsh-work-assistant/access', async route => {
    if (failing && route.request().method() === 'GET') {
      await route.fulfill({ status: 503, contentType: 'application/json',
        body: JSON.stringify({ error: { code: 'unavailable', message: '权限暂不可用' } }) })
      return
    }
    await route.continue()
  })
  await page.goto('/agents/agent-dsh-work-assistant?section=access')
  const access = page.getByRole('region', { name: '谁能用' })
  await expect(access).toContainText('权限暂不可用')
  failing = false
  await access.getByRole('button', { name: '重新读取' }).click()
  await expect(access.getByRole('checkbox', { name: '全部员工' })).toBeChecked()
})

async function createAgent(page: Page, name: string, description: string) {
  await page.goto('/agents')
  await page.getByRole('button', { name: '创建 Agent' }).click()
  await expect(page).toHaveURL(/\/agents\/new$/)
  await page.getByRole('textbox', { name: '名称' }).fill(name)
  await page.getByRole('textbox', { name: '说明' }).fill(description)
  await page.getByRole('button', { name: '下一步：人格与规程' }).click()
  await expect(page.getByRole('heading', { name })).toBeVisible()
  await expect(page).toHaveURL(/\/agents\/agent-[0-9a-f]+\?section=soul$/)
  const agents = await page.request.get('/api/admin/v1/agents')
  expect(agents.ok()).toBeTruthy()
  const created = ((await agents.json()).data as Array<{ id: string; name: string }>).find(item => item.name === name)
  expect(created).toBeTruthy()
  return created!.id
}

test('AE-02 a basic Agent gets an independent executor without inheriting creator permissions', async ({ page }) => {
  const agentId = await createAgent(page, '无默认执行授权测试', '验证员工可见范围不会自动变成 AI 员工的执行授权。')
  const response = await page.request.get(accessPath(agentId))
  expect(response.ok()).toBeTruthy()
  // 开启即批准：创建人自己能用的能力随草稿一起批准；可见范围不预填。
  expect((await response.json()).data).toMatchObject({
    principalStatus: 'active', visibility: { all: false, departments: [], users: [] },
  })
  expect(((await (await page.request.get(accessPath(agentId))).json()).data as Access).capabilities
    .find(item => item.key === 'knowledge')).toMatchObject({ approved: true, platformDefault: true })

  // 未设置谁能用时不能进入发布，回到谁能用这一步。
  const steps = page.getByRole('navigation', { name: '配置步骤' })
  await steps.getByRole('button', { name: /发布/ }).click()
  await expect(page.getByText('请先选择谁能用它')).toBeVisible()
  await expect(page).toHaveURL(/section=access$/)
  const untouched = await page.request.get(accessPath(agentId))
  expect((await untouched.json()).data).toMatchObject({ visibility: { all: false, departments: [], users: [] } })
})

test('AE-02 the configuration flow requires who can use it and saves it when leaving the step', async ({ page }) => {
  const agentId = await createAgent(page, '权限步骤测试', '验证配置流程中谁能用必填，并随下一步保存。')
  const steps = page.getByRole('navigation', { name: '配置步骤' })
  await steps.getByRole('button', { name: /谁能用/ }).click()
  await expect(page).toHaveURL(/section=access$/)
  const section = page.getByRole('region', { name: '谁能用' })
  await expect(page.getByTestId('access-save-bar')).toHaveCount(0)
  await expect(page.getByText('岗位角色')).toHaveCount(0)

  // 必填未完成时停留在本步。
  await page.getByRole('button', { name: '下一步：发布' }).click()
  await expect(section.getByText('请选择谁能用它')).toBeVisible()
  await expect(page).toHaveURL(/section=access$/)

  await checkLabel(page, section, '全部员工')
  // 选择后实时显示可以使用的在职员工人数，以及操作人本人是否在内。
  await expect(section.getByTestId('visibility-audience')).toContainText('人可以使用')
  await expect(section.getByTestId('visibility-audience')).toContainText('包含你')

  await page.getByRole('button', { name: '下一步：发布' }).click()
  await expect(page).toHaveURL(/section=release$/)
  await expect(page.getByRole('region', { name: '发布清单' }).getByRole('group', { name: '谁能用' })).toContainText('全体员工')
  await expect(steps.getByRole('button', { name: /谁能用/ })).toHaveClass(/is-done/)
  const saved = (await (await page.request.get(accessPath(agentId))).json()).data as Access
  expect(saved).toMatchObject({ visibility: { all: true } })
  expect(saved.capabilities.find(item => item.key === 'knowledge')).toMatchObject({ approved: true })
})
