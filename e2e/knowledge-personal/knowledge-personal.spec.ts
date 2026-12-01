import { expect, test } from '@playwright/test'

// KB-09（e2e/catalog/knowledge.md）：个人库创建 → 他人不可见 → 平台管理员转为部门库 → 目标部门可见。
// P1：一次性 PostgreSQL + 真实知识库/管理端服务 + WeKnora 测试替身；不连接真实 DSH 或生产库。

test('KB-09 个人库生命周期：创建、隔离、转换与目标部门可见', async ({ browser }) => {
  const creator = await browser.newContext()
  const page = await creator.newPage()
  await page.goto('/knowledge')

  await page.getByRole('button', { name: '新建知识库' }).click()
  const dialog = page.getByRole('dialog', { name: '新建知识库' })
  await dialog.getByLabel('名称').fill('个人资料库')
  await dialog.getByText('计划组（主部门）').click()
  await page.getByRole('option', { name: '仅自己可见（个人库）' }).click()
  await expect(dialog.getByText('仅自己可见：个人库不会授给任何部门，其他员工无法查看。')).toBeVisible()
  await dialog.getByRole('button', { name: '创建' }).click()
  await expect(page).toHaveURL(/\/knowledge\/[^/]+$/)
  const knowledgeBaseId = page.url().split('/').at(-1)!
  const info = page.getByRole('complementary', { name: '知识库信息' })
  await expect(info.getByText('我的个人库')).toBeVisible()
  await expect(page.getByRole('button', { name: '管理可见部门' })).toHaveCount(0)

  await page.goto('/knowledge')
  await expect(page.getByRole('button', { name: '打开知识库 个人资料库' })).toBeVisible()
  await expect(page.getByRole('button', { name: '打开知识库 个人资料库' })).toContainText('个人库')

  // 另一名员工看不到个人库，深链也不泄露名称。
  const colleague = await browser.newContext({ extraHTTPHeaders: { 'x-test-user-id': 'U00002' } })
  const colleaguePage = await colleague.newPage()
  await colleaguePage.goto('/knowledge')
  await expect(colleaguePage.getByRole('button', { name: '打开知识库 个人资料库' })).toHaveCount(0)
  await colleaguePage.goto(`/knowledge/${knowledgeBaseId}`)
  await expect(colleaguePage.getByText('知识库不存在或你没有查看权限')).toBeVisible()

  // 管理端 API：个人库出现在平台管理员列表且不标无可见部门，然后显式转换为财务部部门库。
  const adminList = await page.request.get('/api/admin/v1/knowledge/bases')
  expect(adminList.ok()).toBe(true)
  const adminBases = (await adminList.json()).data.items as Array<Record<string, unknown>>
  const personal = adminBases.find(base => base.id === knowledgeBaseId)
  expect(personal?.scope).toBe('personal')
  expect(personal?.ownerName).toBe('林岚')
  expect(personal?.ownerDepartmentId).toBeNull()

  const converted = await page.request.patch(`/api/admin/v1/knowledge/bases/${knowledgeBaseId}`, {
    data: { ownerDepartmentId: 'dept-finance', convertToDepartment: true },
  })
  expect(converted.ok()).toBe(true)
  const after = ((await converted.json()).data.items as Array<Record<string, unknown>>).find(base => base.id === knowledgeBaseId)
  expect(after?.scope).toBe('department')
  expect(after?.ownerDepartmentName).toBe('财务部')
  expect(after?.ownerUserId).toBeNull()

  // 财务部员工现在可见；原创建者不在财务部，失去访问。
  await colleaguePage.goto('/knowledge')
  await expect(colleaguePage.getByRole('button', { name: '打开知识库 个人资料库' })).toBeVisible()
  await page.reload()
  await expect(page.getByRole('button', { name: '打开知识库 个人资料库' })).toHaveCount(0)

  await creator.close()
  await colleague.close()
})
