import { expect, test } from '@playwright/test'

// KB-14 P1: disposable PostgreSQL, production services, synthetic Runtime and WeKnora HTTP double.
test('KB-14: explicit knowledge retry starts one new turn; cancel keeps old answer and health refresh is read-only', async ({ page }, testInfo) => {
  const base = '/api/workbench/v1'
  const created = await page.request.post(`${base}/knowledge-bases`, { data: { name: `R07 恢复-${crypto.randomUUID()}` } })
  expect(created.status()).toBe(201)
  const kb = (await created.json()).data.id as string
  const session = await page.request.post(`${base}/sessions`, { data: { title: 'R07检索恢复', workspaceId: 'ws-personal-U00001' } })
  expect(session.status()).toBe(201)
  const sid = (await session.json()).data.id as string
  const selected = await page.request.put(`${base}/sessions/${sid}/knowledge-bases`, { data: { knowledgeBaseIds: [kb] } })
  expect(selected.ok()).toBe(true)
  try {
    expect((await page.request.post('/api/testing/knowledge-recovery', { data: { outage: true } })).ok()).toBe(true)
    const started = await page.request.post(`${base}/sessions/${sid}/runs`, { data: { prompt: '库存管理制度是什么？', idempotencyKey: crypto.randomUUID() } })
    expect(started.status()).toBe(202)
    const original = (await started.json()).data.id as string
    await page.goto(`/conversations/${original}`)
    const retry = page.getByRole('button', { name: '重试知识库', exact: true })
    await expect(retry).toBeVisible()
    await expect(page.getByText('企业知识库暂不可用，本次回答未引用企业知识。', { exact: true })).toBeVisible()
    await retry.click()
    const dialog = page.getByRole('dialog', { name: '重试知识库' })
    await expect(dialog).toContainText('一条新的检索提问')
    await dialog.getByRole('button', { name: '取消', exact: true }).click()
    await expect(page).toHaveURL(new RegExp(`/conversations/${original}$`))
    const sends: string[] = []
    page.on('request', request => { if (request.method() === 'POST' && request.url().endsWith(`/sessions/${sid}/runs`)) sends.push(request.url()) })
    expect((await page.request.post('/api/testing/knowledge-recovery', { data: { outage: false } })).ok()).toBe(true)
    await retry.click()
    await dialog.getByRole('button', { name: '重新检索并回答' }).click()
    await expect(page).not.toHaveURL(new RegExp(`/conversations/${original}$`))
    await expect(page.getByRole('button', { name: '重试知识库', exact: true })).toHaveCount(0)
    expect(sends).toHaveLength(1)
    await expect(page.getByText('企业知识库暂不可用，本次回答未引用企业知识。', { exact: true })).toBeVisible()
    await expect(page.getByText('已查询所添加的知识库，没有找到相关内容，本次回答未引用企业知识。', { exact: true })).toBeVisible()
    await page.setViewportSize({ width: 390, height: 844 })
    await expect(page.getByLabel('对话输入')).toBeVisible()
    const admin = String(testInfo.project.metadata.adminBaseURL)
    await page.goto(`${admin}/knowledge`)
    const dashboard = page.getByRole('region', { name: '检索健康看板' })
    await expect(dashboard).toContainText('正常放行')
    const before = await (await page.request.get('/api/testing/knowledge-recovery')).json()
    await dashboard.getByRole('button', { name: '刷新健康状态' }).click()
    await expect(dashboard.getByRole('button', { name: '刷新健康状态' })).toBeEnabled()
    expect(await (await page.request.get('/api/testing/knowledge-recovery')).json()).toEqual(before)
    await expect(dashboard).toContainText('当前进程连接统计')
    await expect(dashboard).not.toContainText('test-weknora-key')
  } finally {
    await page.request.post('/api/testing/knowledge-recovery', { data: { outage: false } })
    expect((await page.request.delete(`${base}/sessions/${sid}`)).ok()).toBe(true)
    expect((await page.request.delete(`${base}/knowledge-bases/${kb}`)).ok()).toBe(true)
  }
})
