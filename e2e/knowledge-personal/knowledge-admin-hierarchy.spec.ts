import { expect, test } from '@playwright/test'

// KB-ADM-07（e2e/catalog/knowledge.md）：管理端父子库、移动与删除限制。
// P1：一次性 PostgreSQL + 真实知识库/管理端服务 + WeKnora 测试替身；不连接真实 DSH 或生产库。
// 前置数据由 scripts/testing/knowledge-personal-browser.ts 的 D1 夹具提供（D1 前缀，名称即断言依据）。

test.setTimeout(120_000)

type AdminBase = {
  id: string
  name: string
  scope: 'department' | 'personal'
  parentId: string | null
  parentName: string | null
  trueDepth: number
  childCount: number
  ownerDepartmentName: string | null
  status: string
}

test('KB-ADM-07 管理端父子库、移动与删除限制', async ({ browser }, testInfo) => {
  const adminBaseURL = (testInfo.project.metadata as { adminBaseURL?: string }).adminBaseURL
  expect(adminBaseURL).toBeTruthy()
  const admin = await browser.newContext({ baseURL: adminBaseURL })
  const page = await admin.newPage()
  // 普通知识模块管理员：真实本地角色 U00009 + 管理端模块身份 Cookie（平台管理员的个人库/删除对账视图应不可见）。
  const moduleAdmin = await browser.newContext({
    baseURL: adminBaseURL,
    extraHTTPHeaders: { 'x-test-user-id': 'U00009' },
  })
  await moduleAdmin.addCookies([{ name: 'dsh_test_admin_identity', value: 'knowledge-admin', url: adminBaseURL! }])
  const moduleAdminPage = await moduleAdmin.newPage()

  const listBases = async (requestPage = page) => {
    const response = await requestPage.request.get('/api/admin/v1/knowledge/bases')
    expect(response.ok()).toBe(true)
    return ((await response.json()).data.items as AdminBase[])
  }
  const itemOf = async (id: string) => (await listBases()).find(base => base.id === id)
  const move = (id: string, parentId: string | null) =>
    page.request.post(`/api/admin/v1/knowledge/bases/${id}/move`, { data: { parentId } })

  try {
    // 1. 平台管理员打开管理端：部门库树按“上级/子库 N”展示，子库缩进并显示上级。
    await page.goto('/knowledge')
    await expect(page.getByRole('columnheader', { name: '上级' })).toBeVisible()
    await expect(page.getByRole('columnheader', { name: '子库' })).toBeVisible()
    const parentRow = page.getByRole('row', { name: /^D1 计划组父库/ })
    const seededChildRow = page.getByRole('row', { name: /^D1 计划组现有子库/ })
    await expect(parentRow).toBeVisible()
    await expect(seededChildRow).toBeVisible()
    await expect(parentRow.getByRole('cell').nth(1)).toHaveText('—')
    await expect(parentRow.getByRole('cell').nth(2)).toHaveText('1')
    await expect(seededChildRow.getByRole('cell').nth(1)).toHaveText('D1 计划组父库')
    await expect(parentRow.locator('.knowledge-admin__name').locator('..')).toHaveCSS('padding-left', '0px')
    await expect(seededChildRow.locator('.knowledge-admin__name').locator('..')).toHaveCSS('padding-left', '16px')
    expect((await parentRow.boundingBox())!.y).toBeLessThan((await seededChildRow.boundingBox())!.y)

    // 2. 在部门父库下新建子库：归属部门继承父库且只读；服务端返回 parentId。
    await parentRow.getByRole('button', { name: '新建子库' }).click()
    const createDialog = page.getByRole('dialog', { name: '新建子库' })
    await createDialog.getByLabel('名称').fill('D1 浏览器子库')
    await expect(createDialog.getByText('D1 计划组父库')).toBeVisible()
    await expect(createDialog.getByText('归属部门（继承父库，不可修改）')).toBeVisible()
    await expect(createDialog.getByText('计划组', { exact: true })).toBeVisible()
    await expect(createDialog.getByRole('combobox', { name: '归属部门' })).toHaveCount(0)
    await createDialog.getByRole('button', { name: '创建' }).click()
    await expect(createDialog).toBeHidden()
    const createdRow = page.getByRole('row', { name: /^D1 浏览器子库/ })
    await expect(createdRow).toBeVisible()
    await expect(createdRow.getByRole('cell').nth(1)).toHaveText('D1 计划组父库')
    const created = (await listBases()).find(base => base.name === 'D1 浏览器子库')
    expect(created?.parentId).toBe('d1-plan-parent')
    expect(created?.ownerDepartmentName).toBe('计划组')
    expect(created?.trueDepth).toBe(1)

    // 3. 浏览器驱动正向移动：先移到同部门另一个父库，再设为顶级；负向路径由 API 断言 409/422。
    await createdRow.getByRole('button', { name: '调整上级' }).click()
    const moveDialog = page.getByRole('dialog', { name: '调整上级' })
    await moveDialog.getByLabel('上级知识库').click()
    await page.getByRole('option', { name: 'D1 计划组第二父库' }).click()
    await moveDialog.getByRole('button', { name: '保存' }).click()
    await expect(moveDialog).toBeHidden()
    await expect(page.getByRole('row', { name: /^D1 浏览器子库/ }).getByRole('cell').nth(1)).toHaveText('D1 计划组第二父库')

    await page.getByRole('row', { name: /^D1 浏览器子库/ }).getByRole('button', { name: '调整上级' }).click()
    await moveDialog.getByLabel('上级知识库').click()
    await page.getByRole('option', { name: '顶级知识库（不指定上级）' }).click()
    await moveDialog.getByRole('button', { name: '保存' }).click()
    await expect(moveDialog).toBeHidden()
    await expect(page.getByRole('row', { name: /^D1 浏览器子库/ }).getByRole('cell').nth(1)).toHaveText('—')
    expect((await itemOf(created!.id))?.parentId).toBeNull()

    // 拒绝成环（409）、跨部门/个人库（422）、整棵子树超过 3 层（422）。
    const cycle = await move('d1-plan-parent', 'd1-plan-child')
    expect(cycle.status()).toBe(409)
    expect(await cycle.text()).toContain('子库')
    const crossDepartment = await move(created!.id, 'd1-finance-parent')
    expect(crossDepartment.status()).toBe(422)
    const personalTarget = await move(created!.id, 'd1-personal-standalone')
    expect(personalTarget.status()).toBe(422)
    const tooDeep = await move('d1-plan-parent', 'd1-plan-other-child')
    expect(tooDeep.status()).toBe(422)
    expect(await tooDeep.text()).toContain('3 层')

    // 4. 有子库的父库删除被禁用并给出子库原因；存量原连接已更换库不能直接删除。
    const currentParentRow = page.getByRole('row', { name: /^D1 计划组父库/ })
    await expect(currentParentRow.getByRole('button', { name: '删除' })).toBeDisabled()
    const parentDelete = await page.request.delete('/api/admin/v1/knowledge/bases/d1-plan-parent')
    expect(parentDelete.status()).toBe(409)
    expect(await parentDelete.text()).toContain('子库')
    const unavailableDelete = await page.request.delete('/api/admin/v1/knowledge/bases/d1-unavailable')
    expect(unavailableDelete.status()).toBe(409)
    expect(await unavailableDelete.text()).toContain('原连接已更换')

    // 5. 删除叶子：远端失败时保留 deleting 占位（不静默消失），受控对账视图可见“删除处理中”并可收敛。
    await page.request.post('/api/testing/knowledge-double', { data: { failWith: 503 } })
    const leafRow = page.getByRole('row', { name: /^D1 待删除叶子库/ })
    await leafRow.getByRole('button', { name: '删除' }).click()
    const deleteConfirm = page.getByRole('dialog', { name: '删除“D1 待删除叶子库”' })
    await deleteConfirm.getByRole('textbox').fill('D1 待删除叶子库')
    await deleteConfirm.getByRole('button', { name: '删除' }).click()
    await expect(deleteConfirm).toBeHidden()
    await expect(page.getByRole('row', { name: /^D1 待删除叶子库/ })).toHaveCount(0)
    await page.request.post('/api/testing/knowledge-double', { data: { failWith: null } })

    // 普通模块管理员看不到个人库，也不能看删除占位（无治理视图入口，API 403）。
    await moduleAdminPage.goto('/knowledge')
    await expect(moduleAdminPage.getByRole('columnheader', { name: '上级' })).toBeVisible()
    await expect(moduleAdminPage.getByRole('row', { name: /^D1 计划组父库/ })).toBeVisible()
    await expect(moduleAdminPage.getByRole('tab', { name: '个人库（治理）' })).toHaveCount(0)
    await expect(moduleAdminPage.getByRole('tab', { name: '删除对账' })).toHaveCount(0)
    await expect(moduleAdminPage.getByText('D1 独立个人库')).toHaveCount(0)
    const moduleBases = await listBases(moduleAdminPage)
    expect(moduleBases.some(base => base.scope === 'personal')).toBe(false)
    expect((await moduleAdminPage.request.get('/api/admin/v1/knowledge/bases?scope=personal')).status()).toBe(403)
    expect((await moduleAdminPage.request.get('/api/admin/v1/knowledge/bases?status=deleting')).status()).toBe(403)

    await page.getByRole('tab', { name: '删除对账' }).click()
    const deletingRow = page.getByRole('row', { name: /^D1 待删除叶子库/ })
    await expect(deletingRow).toContainText('删除处理中')
    await expect(deletingRow.getByRole('button', { name: '删除' })).toBeDisabled()
    await expect(deletingRow.getByRole('button', { name: '恢复' })).toBeDisabled()
    // 删除占位只由平台管理员的受控 reconcile 入口收敛，且留审计。
    await deletingRow.getByRole('button', { name: '对账收敛' }).click()
    const reconcileConfirm = page.getByRole('dialog', { name: '删除对账' })
    await reconcileConfirm.getByRole('button', { name: '开始对账' }).click()
    await expect(deletingRow).toHaveCount(0)
    const auditResponse = await page.request.get('/api/testing/knowledge-audit?objectId=d1-delete-leaf')
    expect(auditResponse.ok()).toBe(true)
    const auditActions = ((await auditResponse.json()).data as Array<{ action: string }>).map(row => row.action)
    expect(auditActions).toContain('knowledge.base.delete')
    expect(auditActions).toContain('knowledge.base.reconcile')
    expect((await itemOf('d1-delete-leaf'))).toBeUndefined()

    // 6. 平台管理员个人库治理视图：无树个人库保留转换入口；有父子关系的个人库只读（无转换/移动/删除）。
    await page.getByRole('tab', { name: '全部知识库' }).click()
    await expect(page.getByText('D1 独立个人库')).toHaveCount(0)
    await page.getByRole('tab', { name: '个人库（治理）' }).click()
    const standaloneRow = page.getByRole('row', { name: /^D1 独立个人库/ })
    await expect(standaloneRow).toContainText('个人库')
    await expect(standaloneRow.getByRole('button', { name: '转为部门库' })).toBeVisible()
    const personalParentRow = page.getByRole('row', { name: /^D1 个人父库/ })
    await expect(personalParentRow).toContainText('有父子关系，只读')
    await expect(personalParentRow.getByRole('button', { name: '转为部门库' })).toHaveCount(0)
    await expect(personalParentRow.getByRole('button', { name: '调整上级' })).toHaveCount(0)
    await expect(personalParentRow.getByRole('button', { name: '删除' })).toHaveCount(0)
    const personalChildRow = page.getByRole('row', { name: /^D1 个人子库/ })
    await expect(personalChildRow).toContainText('有父子关系，只读')
    await expect(personalChildRow.getByRole('button', { name: '删除' })).toHaveCount(0)
  } finally {
    // 用例创建/夹具种下的 D1 行都在 finally 清理，失败也复位 WeKnora 替身。
    await page.request.post('/api/testing/knowledge-double', { data: { failWith: null } }).catch(() => undefined)
    await page.request.post('/api/testing/knowledge-reset').catch(() => undefined)
    await moduleAdmin.close()
    await admin.close()
  }
})
