import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { after, before, test } from 'node:test'

import { registerToolRoutes } from './admin/tool-routes.ts'
import { Router } from './router.ts'
import { RequestError } from '../domain/request-errors.ts'
import type { ConnectorDefinition } from '../domain/types.ts'
import type { PostgresMcpConnectorService } from '../modules/tool/postgres-mcp-connector-service.ts'
import { createSmokeRouter } from '../testing/p0-smoke/smoke-router.ts'
import { testApiAuthenticator } from '../testing/test-identity.ts'

let server: Server
let baseUrl = ''

interface SessionEnvelope {
  data: { user: { role: string } }
  meta: { api: string; adapter: string }
}

interface ErrorEnvelope {
  error: { code: string; message: string; object: string; suggestion: string; traceId: string }
}

interface AgentEnvelope {
  data: Array<{ id: string; status?: string; systemPrompt?: string; owner?: string }>
  meta: { api: string; adapter: string }
}

interface SkillEnvelope {
  data: Array<{ id: string; status?: string; instructions?: string; toolIds?: string[]; testPrompt: string }>
  meta: { api: string; adapter: string }
}

interface WorkspaceEnvelope {
  data: Array<{ id: string; type: 'personal' | 'team'; name: string }>
}

interface OperationsSummaryEnvelope {
  data: { runs24h: number; modelTokens24h: number; attentionEvents24h: number }
  meta: { adapter: string }
}

interface SkillTestProgressEnvelope {
  data: { runId: string; skillId: string; version: string; status: string; steps: Array<{ title: string; status: string }> }
  meta: { adapter: string }
}

interface RecordListEnvelope {
  data: Array<Record<string, unknown>>
}

before(async () => {
  const router = createSmokeRouter()
  server = createServer((request, response) => void router.handle(request, response))
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('测试 HTTP Server 没有获得端口')
  baseUrl = `http://127.0.0.1:${address.port}`
})

after(async () => {
  if (server?.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
})

test('workbench and admin audiences return distinct typed envelopes', async () => {
  const workbench = await getJson<SessionEnvelope>('/api/workbench/v1/session')
  assert.equal(workbench.response.status, 200)
  assert.equal(workbench.body.meta.api, 'workbench')
  assert.equal(workbench.body.meta.adapter, 'prototype-memory')
  assert.equal(workbench.body.data.user.role, 'employee')

  const admin = await getJson<SessionEnvelope>('/api/admin/v1/session')
  assert.equal(admin.response.status, 200)
  assert.equal(admin.body.meta.api, 'admin')
  assert.equal(admin.body.data.user.role, 'platform_admin')
})

test('audience-specific routes do not leak into the other API namespace', async () => {
  const result = await getJson<ErrorEnvelope>('/api/workbench/v1/runtimes')
  assert.equal(result.response.status, 404)
  assert.equal(result.body.error.code, 'route_not_found')
  assert.equal(result.body.error.object, '当前接口')
  assert.match(result.body.error.traceId, /^trace-http-/)
})

test('removed management and detail routes stay unavailable', async () => {
  const removedRoutes = [
    '/api/admin/v1/roles',
    '/api/admin/v1/members',
    '/api/admin/v1/sessions/session-demo-001',
    '/api/workbench/v1/workspaces/ws-supply',
  ]
  for (const path of removedRoutes) {
    const result = await getJson<ErrorEnvelope>(path)
    assert.equal(result.response.status, 404, path)
    assert.equal(result.body.error.code, 'route_not_found', path)
  }
})

test('registered personal history reports unavailable persistence rather than a removed route', async () => {
  const result = await getJson<ErrorEnvelope>('/api/workbench/v1/sessions')
  assert.equal(result.response.status, 503)
  assert.equal(result.body.error.code, 'workbench_runtime_not_configured')
  assert.match(result.body.error.traceId, /^trace-http-/)
  assert.ok(result.body.error.suggestion)
  assert.equal('data' in result.body, false, 'missing persistence must not fabricate personal history')
})

test('operations DTOs omit metrics that are not collected', async () => {
  const runtimes = await getJson<RecordListEnvelope>('/api/admin/v1/runtimes')
  assert.equal(runtimes.response.status, 200)
  for (const runtime of runtimes.body.data) {
    assert.equal('cpuUsage' in runtime, false)
    assert.equal('memoryUsage' in runtime, false)
    assert.equal('latency' in runtime, false)
  }

  const health = await getJson<RecordListEnvelope>('/api/admin/v1/health')
  assert.equal(health.response.status, 200)
  for (const component of health.body.data) {
    assert.equal('latency' in component, false)
    assert.equal('availability' in component, false)
  }
})

test('prototype workbench Agent DTO exposes only published employee-safe fields', async () => {
  const result = await getJson<AgentEnvelope>('/api/workbench/v1/agents')
  assert.equal(result.response.status, 200)
  assert.ok(result.body.data.length >= 1)
  assert.ok(result.body.data.every(agent => agent.status === undefined))
  assert.ok(result.body.data.every(agent => agent.systemPrompt === undefined))
  assert.ok(result.body.data.every(agent => agent.owner === undefined))
})

test('prototype workbench Skill plaza exposes only published employee-safe fields', async () => {
  const result = await getJson<SkillEnvelope>('/api/workbench/v1/skills')
  assert.equal(result.response.status, 200)
  assert.equal(result.body.meta.adapter, 'prototype-memory')
  assert.ok(result.body.data.length >= 1)
  assert.ok(result.body.data.every(skill => skill.status === undefined))
  assert.ok(result.body.data.every(skill => skill.instructions === undefined))
  assert.ok(result.body.data.every(skill => skill.toolIds === undefined))
  assert.ok(result.body.data.every(skill => skill.testPrompt.length >= 4))
})

test('prototype workbench exposes exactly one default personal workspace', async () => {
  const result = await getJson<WorkspaceEnvelope>('/api/workbench/v1/workspaces')
  assert.equal(result.response.status, 200)
  const personal = result.body.data.filter(workspace => workspace.type === 'personal')
  assert.equal(personal.length, 1)
  assert.equal(personal[0]?.name, '我的空间')
})

test('prototype admin exposes the operations summary required by the global store', async () => {
  const result = await getJson<OperationsSummaryEnvelope>('/api/admin/v1/operations/summary')
  assert.equal(result.response.status, 200)
  assert.equal(result.body.meta.adapter, 'prototype-memory')
  assert.ok(result.body.data.runs24h > 0)
  assert.ok(result.body.data.modelTokens24h > 0)
  assert.ok(result.body.data.attentionEvents24h >= 0)
})

test('prototype admin exposes the asynchronous Skill test progress contract', async () => {
  const skills = await getJson<{ data: Array<{ id: string }> }>('/api/admin/v1/skills')
  const skillId = skills.body.data[0]!.id
  const removed = await fetch(`${baseUrl}/api/admin/v1/skills`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
  assert.equal(removed.status, 404)

  const startResponse = await fetch(`${baseUrl}/api/admin/v1/skills/test-runs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ skillId, prompt: '验证试运行进度' }),
  })
  const started = await startResponse.json() as SkillTestProgressEnvelope
  assert.equal(startResponse.status, 202)
  assert.equal(started.data.status, 'passed')
  assert.ok(started.data.steps.some(step => step.status === 'completed'))

  const progress = await getJson<SkillTestProgressEnvelope>(`/api/admin/v1/skills/${skillId}/test-runs/${started.data.runId}`)
  assert.equal(progress.response.status, 200)
  assert.equal(progress.body.data.runId, started.data.runId)
  assert.equal(progress.body.data.status, 'passed')
})

test('prototype admin lists only MCP connectors and shows built-in tools read-only', async () => {
  const connectors = await getJson<{ data: Array<{ id: string; protocol: string }> }>('/api/admin/v1/connectors')
  assert.equal(connectors.response.status, 200)
  assert.ok(connectors.body.data.length > 0)
  assert.ok(connectors.body.data.every(connector => connector.protocol === 'mcp'))
  assert.equal(connectors.body.data.some(connector => connector.id === 'connector-dsh-workspace'), false)

  const builtin = await getJson<{
    data: { tools: Array<{ name: string; source: string; assembly: string }>; disabledTools: string[] }
  }>('/api/admin/v1/runtimes/builtin-tools')
  assert.equal(builtin.response.status, 200)
  assert.ok(builtin.body.data.tools.some(tool => tool.name === 'read' && tool.source === 'dsh' && tool.assembly === 'always'))
  assert.ok(builtin.body.data.tools.some(tool => tool.name === 'web_search' && tool.assembly === 'agent-opt-in'))
  assert.deepEqual(builtin.body.data.disabledTools, [])
  const removed = await fetch(`${baseUrl}/api/admin/v1/tools`)
  assert.equal(removed.status, 404)
})

interface McpStatusInput {
  connectorId: string
  status: 'enabled' | 'disabled'
  actor: string
}

interface StatusServer {
  calls: McpStatusInput[]
  url: string
  close: () => Promise<void>
}

/** 挂载真实的管理端 MCP 路由，只把服务层替换为契约桩：验证 HTTP 状态与错误信封不被路由改写。 */
async function startMcpStatusServer(handler: (input: McpStatusInput) => Promise<ConnectorDefinition>): Promise<StatusServer> {
  const calls: McpStatusInput[] = []
  const router = new Router({ authenticateApi: testApiAuthenticator })
  registerToolRoutes(router, {
    setMcpConnectorStatus: async (input: McpStatusInput) => {
      calls.push(input)
      return handler(input)
    },
  } as unknown as PostgresMcpConnectorService, async () => ({}) as never)
  const local = createServer((request, response) => void router.handle(request, response))
  await new Promise<void>((resolve, reject) => {
    local.once('error', reject)
    local.listen(0, '127.0.0.1', () => resolve())
  })
  const address = local.address()
  if (!address || typeof address === 'string') throw new Error('MCP 状态契约测试服务没有获得端口')
  return {
    calls,
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => local.close(error => error ? reject(error) : resolve())),
  }
}

// 启用/停用接口只锁定本次改造新增的 409/422/503 与连接器名契约；
// 401（未登录）、403（无 connector 写权限）、404（非 MCP 或已不存在的 Connector）与 500（未预期故障）
// 沿用既有通用错误口径，差异记录在 PR/提交说明中，不在此重复断言。
test('MCP connector status contract keeps 409/422/503, typed codes and connector name without healthy data', async () => {
  const connectorName = 'WK知识库-开发知识库'
  const cases: Array<{ status: 409 | 422 | 503; code: string; message: string }> = [
    { status: 422, code: 'invalid_request', message: `MCP Connector「${connectorName}」的认证方式「user_oauth」已不受支持，请删除或改为 Bearer Token 后重新登记` },
    { status: 422, code: 'invalid_request', message: 'status 仅支持 enabled 或 disabled' },
    { status: 409, code: 'state_conflict', message: '连接器配置或状态已变化，请重新检查' },
    { status: 409, code: 'state_conflict', message: '能力清单已变化，请先重新检查并确认' },
    { status: 409, code: 'state_conflict', message: `MCP Connector「${connectorName}」的 Bearer 凭据不可用，请重新录入 Token 后再启用` },
    { status: 503, code: 'MCP_CONNECTOR_ENABLE_PROBE_FAILED', message: `MCP Connector「${connectorName}」启用探测失败（authentication_failed），连接器保持停用` },
  ]
  const queue = [...cases]
  const routeServer = await startMcpStatusServer(async () => {
    const next = queue.shift()
    if (!next) throw new Error('契约桩收到了多余的启用请求')
    throw new RequestError(next.status, next.code, next.message)
  })
  try {
    for (const [index, expected] of cases.entries()) {
      const response = await fetch(`${routeServer.url}/api/admin/v1/connectors/mcp/status`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ connectorId: 'connector-mcp-contract', status: 'enabled' }),
      })
      const body = await response.json() as { data?: unknown; error: ErrorEnvelope['error'] }
      assert.equal(response.status, expected.status, expected.message)
      assert.equal(body.error.code, expected.code, expected.message)
      assert.equal(body.error.message, expected.message)
      assert.equal(body.error.object, '连接器 mcp')
      assert.deepEqual(Object.keys(body.error).sort(), ['code', 'message', 'object', 'suggestion', 'traceId'])
      assert.equal('data' in body, false, '启用失败不能返回连接器 data（不得显示为 healthy）')
      if (expected.message.includes('「')) assert.match(body.error.message, /MCP Connector「WK知识库-开发知识库」/)
      const call = routeServer.calls[index]!
      assert.equal(call.connectorId, 'connector-mcp-contract')
      assert.equal(call.status, 'enabled')
      assert.equal(call.actor, 'U00008')
      assert.match(body.error.traceId, /^trace-http-/)
    }
  } finally {
    await routeServer.close()
  }
})

test('MCP connector status success contract returns the probed connector (healthy only after probe)', async () => {
  const connector = {
    id: 'connector-mcp-contract', name: '契约验证 MCP', system: 'MCP', status: 'healthy',
    toolCount: 2, protocol: 'mcp', endpoint: 'https://mcp.example.test/rpc', authType: 'none',
    credentialRef: '无独立凭据', scopeDescription: '契约测试', latency: '5 ms', lastCheckedAt: '刚刚',
  } as ConnectorDefinition
  const routeServer = await startMcpStatusServer(async () => connector)
  try {
    const response = await fetch(`${routeServer.url}/api/admin/v1/connectors/mcp/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ connectorId: connector.id, status: 'enabled' }),
    })
    const body = await response.json() as { data: ConnectorDefinition; meta: { api: string; adapter: string } }
    assert.equal(response.status, 200)
    assert.equal(body.data.status, 'healthy')
    assert.equal(body.meta.api, 'admin')
    assert.equal(body.meta.adapter, 'postgres')
    assert.equal(routeServer.calls.length, 1)
  } finally {
    await routeServer.close()
  }
})

test('prototype admin shows built-in Skills read-only and only accepts fixed coverage scenarios', async () => {
  const builtin = await getJson<{
    data: { skills: Array<{ id: string; scenario: string; version: string }>; scenarios: Array<{ id: string }>; disabledBuiltinSkills: string[] }
  }>('/api/admin/v1/skills/builtin')
  assert.equal(builtin.response.status, 200)
  assert.deepEqual(builtin.body.data.skills.map(skill => skill.scenario).sort(), ['app-development', 'file-analysis', 'html-page', 'office-document'])
  assert.ok(builtin.body.data.skills.every(skill => skill.id.startsWith('dsh-work-')))
  assert.deepEqual(builtin.body.data.disabledBuiltinSkills, [])

  const patch = (body: unknown) => fetch(`${baseUrl}/api/admin/v1/skills/builtin-coverage`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
  const skills = await getJson<{ data: Array<{ id: string }> }>('/api/admin/v1/skills')
  const skillId = skills.body.data[0]!.id
  const rejected = await patch({ skillId, scenarios: ['chart'] })
  assert.ok(rejected.status >= 400 && rejected.status < 500, String(rejected.status))
  const accepted = await patch({ skillId, scenarios: ['html-page'] })
  const updated = await accepted.json() as { data: { coveredBuiltinScenarios: string[] } }
  assert.equal(accepted.status, 200)
  assert.deepEqual(updated.data.coveredBuiltinScenarios, ['html-page'])
  await patch({ skillId, scenarios: [] })
})

test('unavailable conversation commands return an actionable 503 instead of a route 404', async () => {
  const response = await fetch(`${baseUrl}/api/workbench/v1/sessions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: '测试对话' }),
  })
  const body = await response.json() as ErrorEnvelope

  assert.equal(response.status, 503)
  assert.equal(body.error.code, 'workbench_runtime_not_configured')
  assert.equal(body.error.object, '对话')
  assert.match(body.error.message, /对话服务不可用/)
  assert.match(body.error.suggestion, /联系管理员/)
  assert.match(body.error.traceId, /^trace-http-/)

})

test('prototype conversation deletion works on the in-memory fixtures (chat-delete plan 4.8)', async () => {
  // 冒烟后端实现对话删除，供员工端删除交互的浏览器冒烟；真实锁序与过滤由 CHAT-DELETE-01 集成测试保证。
  const team = await fetch(`${baseUrl}/api/workbench/v1/sessions/session-1002/messages/msg-1`, { method: 'DELETE' })
  assert.equal(team.status, 403)

  const round = await fetch(`${baseUrl}/api/workbench/v1/sessions/session-0991/messages/msg-32`, { method: 'DELETE' })
  assert.equal(round.status, 200)
  const roundBody = await round.json() as { data: { removedMessageIds: string[]; sessionArchived: boolean } }
  assert.deepEqual(roundBody.data.removedMessageIds, ['msg-31', 'msg-32'])
  assert.equal(roundBody.data.sessionArchived, true)
  const tasks = await getJson<{ data: Array<{ id: string }> }>('/api/workbench/v1/tasks')
  assert.equal(tasks.body.data.some(task => task.id === 'run-260827-002'), false)

  const removed = await fetch(`${baseUrl}/api/workbench/v1/sessions/session-demo-001`, { method: 'DELETE' })
  assert.equal(removed.status, 200)
  assert.equal((await removed.json() as { data: { archived: boolean } }).data.archived, true)

  const hidden = await fetch(`${baseUrl}/api/workbench/v1/me/conversation-targets/group/no-such-group/hide`, { method: 'POST' })
  assert.equal(hidden.status, 404)
})

test('prototype run result route reports unavailable persistence rather than a route 404', async () => {
  // I-06：无库原型不提供真实结果投影；必须给出可操作的 503，不能 404 伪装成路由缺失。
  const result = await getJson<ErrorEnvelope>('/api/workbench/v1/runs/run-260828-001/result')
  assert.equal(result.response.status, 503)
  assert.equal(result.body.error.code, 'workbench_runtime_not_configured')
  assert.equal('data' in result.body, false)
})

test('prototype Task execution routes report unavailable persistence rather than version skew', async () => {
  for (const [method, path] of [
    ['POST', '/api/workbench/v1/task-executions'],
    ['GET', '/api/workbench/v1/task-executions/task-example'],
    ['GET', '/api/workbench/v1/task-executions/task-example/operations'],
    ['POST', '/api/workbench/v1/task-executions/task-example/cancel'],
    ['POST', '/api/workbench/v1/task-executions/task-example/retry'],
    ['POST', '/api/admin/v1/task-executions/task-example/operations/operation-example/resolve'],
  ] as const) {
    const response = await fetch(`${baseUrl}${path}`, { method })
    const body = await response.json() as ErrorEnvelope
    assert.equal(response.status, 503, `${method} ${path}`)
    assert.equal(body.error.code, 'workbench_runtime_not_configured')
  }
})

test('malformed management payloads use the shared actionable error contract', async () => {
  const response = await fetch(`${baseUrl}/api/admin/v1/agents`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{"name":',
  })
  const body = await response.json() as ErrorEnvelope
  assert.equal(response.status, 422)
  assert.deepEqual(Object.keys(body.error).sort(), ['code', 'message', 'object', 'suggestion', 'traceId'].sort())
  assert.equal(body.error.code, 'invalid_request')
  assert.equal(body.error.object, 'Agent')
})

async function getJson<T>(path: string) {
  const response = await fetch(`${baseUrl}${path}`)
  return { response, body: await response.json() as T }
}
