import { expect, test } from '@playwright/test'

// KB-09（e2e/catalog/knowledge.md）：个人库创建 → 他人不可见 → 平台管理员转为部门库 → 目标部门可见。
// P1：一次性 PostgreSQL + 真实知识库/管理端服务 + WeKnora 测试替身；不连接真实 DSH 或生产库。

test('KB-09 个人库生命周期：创建、隔离、转换与目标部门可见', async ({ browser }, testInfo) => {
  const adminBaseURL = (testInfo.project.metadata as { adminBaseURL?: string }).adminBaseURL
  expect(adminBaseURL).toBeTruthy()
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

  // 创建者上传一份文档，并把个人库固定到自己的个人会话；转换前实时可用。
  const upload = await page.request.post(`/api/workbench/v1/knowledge-bases/${knowledgeBaseId}/documents`, {
    headers: { 'content-type': 'text/plain', 'x-file-name': encodeURIComponent('私人计划.txt') },
    data: '只有创建者可以读取的个人文档',
  })
  expect(upload.status()).toBe(201)
  const documentId = ((await upload.json()).data as { id: string }).id
  const createdSession = await page.request.post('/api/workbench/v1/sessions', {
    data: { title: '个人库会话', workspaceId: 'ws-personal-U00001' },
  })
  expect(createdSession.status()).toBe(201)
  const sessionId = ((await createdSession.json()).data as { id: string }).id
  const selected = await page.request.put(`/api/workbench/v1/sessions/${sessionId}/knowledge-bases`, {
    data: { knowledgeBaseIds: [knowledgeBaseId] },
  })
  expect(((await selected.json()).data as Array<{ id: string; available: boolean }>)).toEqual([
    expect.objectContaining({ id: knowledgeBaseId, available: true }),
  ])

  // 另一名员工看不到个人库，深链和文档接口均不泄露名称或正文。
  const colleague = await browser.newContext({ extraHTTPHeaders: { 'x-test-user-id': 'U00002' } })
  const colleaguePage = await colleague.newPage()
  await colleaguePage.goto('/knowledge')
  await expect(colleaguePage.getByRole('button', { name: '打开知识库 个人资料库' })).toHaveCount(0)
  await colleaguePage.goto(`/knowledge/${knowledgeBaseId}`)
  await expect(colleaguePage.getByText('知识库不存在或你没有查看权限')).toBeVisible()
  for (const path of [
    `/api/workbench/v1/knowledge-bases/${knowledgeBaseId}/documents`,
    `/api/workbench/v1/knowledge-bases/${knowledgeBaseId}/documents/${documentId}/preview`,
    `/api/workbench/v1/knowledge-bases/${knowledgeBaseId}/documents/${documentId}/download`,
  ]) {
    const response = await colleaguePage.request.get(path)
    expect(response.status()).toBe(404)
    const body = await response.text()
    expect(body).not.toContain('个人资料库')
    expect(body).not.toContain('私人计划')
    expect(body).not.toContain('只有创建者')
  }
  const foreignSession = await colleaguePage.request.get(`/api/workbench/v1/sessions/${sessionId}/knowledge-bases`)
  expect(foreignSession.status()).toBe(404)

  // 管理端 UI：个人库在平台管理员的独立治理视图；转换前必须阅读影响说明并明确确认目标部门。
  const adminList = await page.request.get('/api/admin/v1/knowledge/bases')
  expect(adminList.ok()).toBe(true)
  const adminBases = (await adminList.json()).data.items as Array<Record<string, unknown>>
  const personal = adminBases.find(base => base.id === knowledgeBaseId)
  expect(personal?.scope).toBe('personal')
  expect(personal?.ownerName).toBe('林岚')
  expect(personal?.ownerDepartmentId).toBeNull()

  const admin = await browser.newContext({ baseURL: adminBaseURL })
  const adminPage = await admin.newPage()
  await adminPage.goto('/knowledge')
  // D1：普通部门库列表不展示个人库，个人库只在平台管理员的“个人库（治理）”只读视图提供既有转换入口。
  await adminPage.getByRole('tab', { name: '个人库（治理）' }).click()
  const personalRow = adminPage.getByRole('row').filter({ hasText: '个人资料库' })
  await expect(personalRow).toContainText('个人库')
  await personalRow.getByRole('button', { name: '转为部门库' }).click()
  const conversionDialog = adminPage.getByRole('dialog', { name: '转为部门库' })
  await expect(conversionDialog).toContainText('原创建者若不在该部门会失去访问')
  await expect(conversionDialog.getByRole('button', { name: '确认转换' })).toBeDisabled()
  await conversionDialog.getByLabel('归属部门').click()
  await adminPage.getByRole('option', { name: '财务部' }).click()
  await conversionDialog.getByRole('button', { name: '确认转换' }).click()
  await expect(conversionDialog).toBeHidden()
  // 转换后进入部门库树。
  await adminPage.getByRole('tab', { name: '全部知识库' }).click()
  await expect(adminPage.getByRole('row').filter({ hasText: '个人资料库' })).toContainText('财务部')

  const afterList = await adminPage.request.get('/api/admin/v1/knowledge/bases')
  const after = ((await afterList.json()).data.items as Array<Record<string, unknown>>).find(base => base.id === knowledgeBaseId)
  expect(after?.scope).toBe('department')
  expect(after?.ownerDepartmentName).toBe('财务部')
  expect(after?.ownerUserId).toBeNull()
  const repeated = await adminPage.request.patch(`/api/admin/v1/knowledge/bases/${knowledgeBaseId}`, {
    data: { ownerDepartmentId: 'dept-finance', convertToDepartment: true },
  })
  expect(repeated.status()).toBe(409)

  // 财务部员工现在可见同一文档；原创建者不在财务部，知识库与旧会话选择均实时失效。
  await colleaguePage.goto('/knowledge')
  await expect(colleaguePage.getByRole('button', { name: '打开知识库 个人资料库' })).toBeVisible()
  const colleagueDocuments = await colleaguePage.request.get(`/api/workbench/v1/knowledge-bases/${knowledgeBaseId}/documents`)
  expect(colleagueDocuments.ok()).toBe(true)
  expect(JSON.stringify((await colleagueDocuments.json()).data)).toContain('私人计划.txt')
  const creatorSelection = await page.request.get(`/api/workbench/v1/sessions/${sessionId}/knowledge-bases`)
  expect(((await creatorSelection.json()).data as Array<{ id: string; available: boolean }>)).toEqual([
    expect.objectContaining({ id: knowledgeBaseId, available: false }),
  ])
  await page.goto('/knowledge')
  await expect(page.getByRole('button', { name: '打开知识库 个人资料库' })).toHaveCount(0)
  const creatorDocument = await page.request.get(`/api/workbench/v1/knowledge-bases/${knowledgeBaseId}/documents/${documentId}/preview`)
  expect(creatorDocument.status()).toBe(404)

  await creator.close()
  await colleague.close()
  await admin.close()
})
