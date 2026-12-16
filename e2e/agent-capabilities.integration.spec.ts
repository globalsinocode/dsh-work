import { randomUUID } from 'node:crypto'
import { expect, test, type APIResponse } from '@playwright/test'

async function data<T>(response: APIResponse): Promise<T> {
  expect(response.ok(), await response.text()).toBeTruthy()
  return (await response.json()).data as T
}

test('P1 Agent work procedures, default tools, and MCP scopes use the same persisted definition', async ({ page }) => {
  const suffix = randomUUID().slice(0, 8)
  const name = `P1 能力装配 ${suffix}`
  const connectorName = `P1 能力连接 ${suffix}`
  const procedures = '先核对授权数据的来源，再选择必要工具；保留调用证据，无法确认的结论必须交给人工复核。'
  const connector = await data<{ id: string }>(await page.request.post('/api/admin/v1/connectors/mcp', {
    data: { name: connectorName, endpoint: 'https://agent-capabilities.example.test/mcp',
      authType: 'none', scopeDescription: '隔离测试中可丢弃的合成客户数据' },
  }))

  await page.goto('/agents')
  await page.getByRole('button', { name: '创建 Agent' }).click()
  await expect(page).toHaveURL(/\/agents\/new$/)
  await page.getByRole('textbox', { name: '名称' }).fill(name)
  await page.getByRole('textbox', { name: '说明' }).fill('验证工作规程、内置工具装配与 MCP Connector 选择随 Agent 草稿保存。')
  await page.getByRole('button', { name: '下一步：人格与规程' }).click()

  // 配置页自动保存：工作规程与 MCP 选择不需要点击保存。
  await expect(page).toHaveURL(/\/agents\/agent-[0-9a-f]+\?section=soul$/)
  const status = page.getByTestId('draft-save-status')
  await page.getByRole('textbox', { name: 'AGENTS.md' }).fill(procedures)
  await expect(status).toHaveText('已保存')
  await page.getByRole('button', { name: '下一步：能力' }).click()
  const capabilities = page.getByRole('region', { name: '能力' })
  await capabilities.getByRole('tab', { name: /MCP 连接/ }).click()
  const mcp = capabilities.getByTestId('picker-MCP')
  await mcp.getByPlaceholder('搜索 MCP 或系统名').fill(connectorName)
  // Element Plus 把真实勾选框视觉隐藏：点击可见的行标签。
  await mcp.locator('label.el-checkbox', { has: page.getByRole('checkbox', { name: connectorName }) }).first().click()
  await expect(mcp.getByTestId('picker-chosen-MCP')).toHaveText([new RegExp(connectorName)])
  await expect(status).toHaveText('已保存')
  // 新建时能力开关默认全部开启；关闭联网搜索后不再装配 web_search。
  await capabilities.getByRole('tab', { name: /高级配置/ }).click()
  const webSearch = capabilities.getByRole('switch', { name: '允许联网搜索' })
  await expect(webSearch).toBeChecked()
  await capabilities.getByTestId('agent-capability-web-search-switch').click()
  await expect(webSearch).not.toBeChecked()

  const agents = await data<Array<{ id: string; name: string }>>(await page.request.get('/api/admin/v1/agents'))
  const agentId = agents.find(item => item.name === name)?.id
  expect(agentId).toBeTruthy()
  type Version = { id: string; agentId: string; version: string; mcpScope: { mode: string; connectorIds: string[] } }
  // 工作版本（草稿）：先从 Agent 列表取版本号，再按 Agent 与版本号读取。
  const draftVersion = async () => {
    const current = (await data<Array<{ id: string; version: string }>>(await page.request.get('/api/admin/v1/agents')))
      .find(item => item.id === agentId)
    expect(current, `Agent 列表中应有 ${agentId}`).toBeTruthy()
    return data<Version>(await page.request.get(`/api/admin/v1/agents/${agentId}/versions/${current!.version}`))
  }
  await expect.poll(async () => (await draftVersion())?.mcpScope).toEqual({ mode: 'selected', connectorIds: [connector.id] })
  await expect(status).toHaveText('已保存')
  const version = await draftVersion()
  // 草稿尚未发布：只有配置步骤，没有版本、运行记录等运营标签。
  await expect(page.getByRole('tab', { name: '版本' })).toHaveCount(0)
  await expect(page.getByRole('navigation', { name: '配置步骤' }).getByRole('button')).toHaveCount(5)
  const evidence = async () => data<{ systemPrompt: string; runtimeTools: string[]; mcpConnectorIds: string[] }>(
    await page.request.get(`/api/admin/v1/test/agent-capabilities/evidence?version_id=${version!.id}`),
  )
  expect(await evidence()).toMatchObject({ mcpConnectorIds: [connector.id] })
  expect((await evidence()).systemPrompt).toContain(procedures)
  expect((await evidence()).runtimeTools).toEqual(expect.arrayContaining(['read', 'write']))
  expect((await evidence()).runtimeTools).not.toContain('web_search')

  const another = await data<{ id: string }>(await page.request.post('/api/admin/v1/connectors/mcp', {
    data: { name: `P1 新增连接 ${suffix}`, endpoint: 'https://new-capability.example.test/mcp',
      authType: 'none', scopeDescription: '新登记的连接器不会自动进入任何 Agent' },
  }))
  expect((await evidence()).mcpConnectorIds).toEqual([connector.id])
  const unselectedEvidence = await data<{ mcpConnectorIds: string[] }>(await page.request.get(
    '/api/admin/v1/test/agent-capabilities/evidence?version_id=agent-version-dsh-work-assistant-1',
  ))
  expect(unselectedEvidence.mcpConnectorIds).not.toContain(another.id)

  await data(await page.request.patch('/api/admin/v1/connectors/mcp/status', {
    data: { connectorId: connector.id, status: 'disabled' },
  }))
  const blocked = await page.request.get(`/api/admin/v1/test/agent-capabilities/evidence?version_id=${version!.id}`)
  expect(blocked.ok()).toBe(false)
  expect(await blocked.text()).toContain('已选 MCP Connector 不可用')
})
