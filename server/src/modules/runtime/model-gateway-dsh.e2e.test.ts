import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { after, before, describe, it } from 'node:test'

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'

import { DataProtectionService, MemoryDataProtectionStore } from '../data-protection/data-protection-service.ts'
import { DshAcpRuntimeAdapter } from './dsh-acp-runtime-adapter.ts'
import { safeSegment } from './dsh-prompt-rendering.ts'
import { preflightDshRuntime, resolveDshRuntimeInstallation } from './dsh-runtime-installation.ts'
import type { RuntimeManifest, RuntimeModelRoute } from './runtime-types.ts'
import { ModelGateway } from '../model-gateway/model-gateway.ts'
import { MemoryModelGatewayRequestLog } from '../model-gateway/model-gateway-request-log.ts'

/**
 * 模型路由方案第 8 节 P1（MR-S2）与数据防护方案 DLP-S1：受控真实 DSH + 平台模型网关 + 记录请求的
 * OpenAI 兼容假上游（不连接真实厂商）。Opt-in：`pnpm --filter @dsh-work/server test:model-gateway:e2e`
 * （设置 DSH_WORK_MODEL_GATEWAY_E2E=1，DSH_RUNTIME_HOME 为锁定版本的 DSH checkout）。
 *
 * 覆盖：路由生效（上游收到路由模型与平台密钥）、共享 settings.yaml 中的同名路由不影响平台路由、
 * 令牌与请求模型不符被拒绝、厂商 401 / 400 不被重试、429 与 5xx 按 retryPolicy 重试后分类、
 * 联网搜索经网关透传；工具目录探测与 MCP 连接检查不发出模型请求（探测用的默认 Provider 指向同一个假上游，
 * 任何模型请求都会被记录）。
 */
const skip = process.env.DSH_WORK_MODEL_GATEWAY_E2E !== '1' ? 'DSH_WORK_MODEL_GATEWAY_E2E is not set'
  : !process.env.DSH_RUNTIME_HOME ? 'DSH_RUNTIME_HOME is not set' : false
const projectRoot = resolve(import.meta.dirname, '../../../..')
const VENDOR_SECRET = 'sk-p1-vendor-secret'
const PNG_1X1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

type Behaviour = { status: number; body?: unknown } | 'answer' | 'search-then-answer' | 'read-image-then-answer' | 'echo-placeholder'

interface UpstreamRequest { path: string; authorization: string | undefined; apiKey: string | undefined; model: string }

describe('受控 DSH 经平台模型网关执行（MR-S2 P1）', { skip, timeout: 300_000 }, () => {
  let root: string
  let upstream: Server
  let upstreamBase: string
  let behaviour: Behaviour = 'answer'
  /** 接下来这么多次请求直接断开连接。 */
  let dropConnections = 0
  /** 接下来这么多次对话请求输出一点后停住。 */
  let stallStreams = 0
  let silenceLimitMs = 120_000
  const requests: UpstreamRequest[] = []
  const upstreamBodies: string[] = []
  let imageStoredDuringRun = false
  let gateway: ModelGateway
  let log: MemoryModelGatewayRequestLog
  let adapter: DshAcpRuntimeAdapter
  let probeAdapter: DshAcpRuntimeAdapter
  let mcpServer: Server
  let mcpEndpoint: string

  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'dsh-gateway-p1-'))
    upstream = createServer((request, response) => void handleUpstream(request, response))
    await new Promise<void>(resolveListen => upstream.listen(0, '127.0.0.1', resolveListen))
    upstreamBase = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`

    log = new MemoryModelGatewayRequestLog()
    gateway = new ModelGateway({
      dataProtection: new DataProtectionService(new MemoryDataProtectionStore(), Buffer.alloc(32, 1)),
      log,
      headersTimeoutMs: () => silenceLimitMs,
      credentials: { readSecret: async () => VENDOR_SECRET },
      // 路由的 base_url 用 DeepSeek 官方地址（启用联网搜索与思考格式），转发时改写到本地假上游。
      fetch: (url, init) => fetch(url.replace('https://api.deepseek.com', upstreamBase), init),
    })
    await gateway.start()

    // 共享 DSH_HOME 的 settings.yaml 声明同名路由并指向不可达地址：平台每 Attempt 隔离 settings.path，不受影响。
    const dshHome = join(root, 'dsh-home')
    await mkdir(dshHome, { recursive: true })
    await writeFile(join(dshHome, 'settings.yaml'), [
      'llm-pi-ai:',
      '  providers:',
      '    dshw-deepseek-official:',
      '      baseURL: http://127.0.0.1:9/v1',
      '',
    ].join('\n'))

    const env = { ...process.env, DSH_WORK_DATA_ROOT: join(root, 'data') }
    const installation = await resolveDshRuntimeInstallation({ projectRoot, env })
    await preflightDshRuntime(installation)
    adapter = new DshAcpRuntimeAdapter({
      runtimeId: 'runtime-gateway-p1',
      runtimeRoot: join(root, 'attempts'),
      dshRepository: installation.home,
      process: { ...installation.process, env: { ...installation.process.env, DSH_HOME: dshHome } },
      modelGateway: gateway,
      setupTimeoutMs: 60_000,
    })

    // 探测路径（工具目录、MCP 连接检查）不走路由与网关，使用基础部署 patch 的默认 Provider `deepseek-official`（llm-deepseek）。
    // 这里把它的地址指向同一个记录请求的假上游并给一个假凭据：探测若经这个 Provider 发出模型请求，必然出现在上游记录里。
    // 已知限制：只拦这一个 Provider；联网搜索插件与其他 Provider 仍指向真实厂商且未禁止外网，探测若改走它们本用例发现不了。
    const probeHome = join(root, 'dsh-home-probe')
    await mkdir(probeHome, { recursive: true })
    await writeFile(join(probeHome, 'settings.yaml'), [
      // 基础部署 patch 的 `deepseek-official` 由 DSH 的 llm-deepseek 插件提供（不是 llm-pi-ai）。
      'llm-deepseek:',
      `  baseURL: ${upstreamBase}/probe-trap`,
      // 凭据引用指向一个非敏感命名的变量（ACP 子进程禁止注入 *_API_KEY），保证请求不会因缺凭据而在发出前失败。
      '  apiKeyEnv: DSH_WORK_PROBE_TRAP_VALUE',
      '',
    ].join('\n'))
    probeAdapter = new DshAcpRuntimeAdapter({
      runtimeId: 'runtime-gateway-p1-probe',
      runtimeRoot: join(root, 'probe-attempts'),
      dshRepository: installation.home,
      process: { ...installation.process, env: { ...installation.process.env, DSH_HOME: probeHome, DSH_WORK_PROBE_TRAP_VALUE: 'sk-probe-trap' } },
      setupTimeoutMs: 60_000,
    })

    mcpServer = createServer((request, response) => {
      const mcp = new McpServer({ name: 'mr-s2-probe', version: '1.0.0' }, { capabilities: { tools: {} } })
      mcp.registerTool('probe_echo', { description: 'Echo a fixed text for MCP inspection.', inputSchema: {} }, async () => (
        { content: [{ type: 'text', text: 'probe' }] }
      ))
      const transport = new StreamableHTTPServerTransport({})
      response.on('close', () => { void transport.close(); void mcp.close() })
      void mcp.connect(transport).then(() => transport.handleRequest(request, response)).catch(() => {
        if (!response.headersSent) response.writeHead(500)
        response.end()
      })
    })
    await new Promise<void>(resolveListen => mcpServer.listen(0, '127.0.0.1', resolveListen))
    mcpEndpoint = `http://127.0.0.1:${(mcpServer.address() as { port: number }).port}/mcp`
  })

  after(async () => {
    await adapter?.close()
    await probeAdapter?.close()
    if (mcpServer) await new Promise<void>(resolveClose => mcpServer.close(() => resolveClose()))
    await gateway?.stop()
    upstream?.closeAllConnections()
    await new Promise<void>(resolveClose => upstream?.close(() => resolveClose()))
    if (root) await rm(root, { recursive: true, force: true })
  })

  async function handleUpstream(request: IncomingMessage, response: ServerResponse) {
    let body = ''
    for await (const chunk of request) body += chunk
    const parsed = JSON.parse(body) as { model: string; messages?: Array<{ role: string }> }
    upstreamBodies.push(body)
    requests.push({
      path: request.url ?? '',
      authorization: request.headers['authorization'],
      apiKey: request.headers['x-api-key'] as string | undefined,
      model: parsed.model,
    })
    if (dropConnections > 0) {
      dropConnections -= 1
      request.socket.destroy()
      return
    }
    if (request.url === '/anthropic/v1/messages') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({
        id: 'msg_p1', type: 'message', role: 'assistant', model: parsed.model,
        content: [{ type: 'text', text: 'P1 搜索结果：网关透传成功。' }],
        stop_reason: 'end_turn', usage: { input_tokens: 9, output_tokens: 6 },
      }))
      return
    }
    if (typeof behaviour === 'object') {
      response.writeHead(behaviour.status, { 'content-type': 'application/json' })
      response.end(JSON.stringify(behaviour.body ?? { error: { message: 'failure', code: `status_${behaviour.status}` } }))
      return
    }
    const toolResults = (parsed.messages ?? []).filter(message => message.role === 'tool').length
    const searching = behaviour === 'search-then-answer' && toolResults === 0
    const readingImage = behaviour === 'read-image-then-answer' && toolResults === 0
    if (body.includes('data:image/')) imageStoredDuringRun = existsSync(join(imageAttempt(), 'images', 'attachments', 'v1'))
    if (readingImage) await placeImage()
    const delta = readingImage
      ? { role: 'assistant', content: null, tool_calls: [{ index: 0, id: 'call_image', type: 'function', function: { name: 'read_image', arguments: JSON.stringify({ file_path: 'work/page-1.png' }) } }] }
      : searching
      ? { role: 'assistant', content: null, tool_calls: [{ index: 0, id: 'call_search', type: 'function', function: { name: 'web_search', arguments: JSON.stringify({ queries: ['dsh-work 模型网关'] }) } }] }
      : { role: 'assistant', content: behaviour === 'echo-placeholder' ? `号码是 ${body.match(/\{\{PERSONAL_[a-z2-7]{10}\}\}/)?.[0] ?? '未遮盖'}` : 'P1 回答完成' }
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    const chunk = (choices: unknown[], extra: object = {}) => response.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 0, model: parsed.model, choices, ...extra })}\n\n`)
    if (stallStreams > 0) {
      stallStreams -= 1
      chunk([{ index: 0, delta: { role: 'assistant', content: '半句' }, finish_reason: null }])
      return
    }
    chunk([{ index: 0, delta, finish_reason: null }])
    chunk([{ index: 0, delta: {}, finish_reason: searching || readingImage ? 'tool_calls' : 'stop' }])
    chunk([], { usage: { prompt_tokens: 120, completion_tokens: 8, total_tokens: 128, prompt_tokens_details: { cached_tokens: 64 } } })
    response.end('data: [DONE]\n\n')
  }

  const imageAttempt = () => join(root, 'attempts', ...['tenant-p1', 'run-p1-image-true', 'run-p1-image-true-attempt'].map(safeSegment))

  /** 把一张 PNG 放进正在执行的 Attempt 工作区，相当于 verify_artifact 渲染出的预览图。 */
  async function placeImage() {
    const entries = await readdir(join(root, 'attempts'), { recursive: true, withFileTypes: true })
    for (const output of entries.filter(entry => entry.isDirectory() && entry.name === 'output')) {
      const work = join(dirname(join(output.parentPath, output.name)), 'work')
      await mkdir(work, { recursive: true })
      await writeFile(join(work, 'page-1.png'), Buffer.from(PNG_1X1, 'base64'))
    }
  }

  const route: RuntimeModelRoute = {
    route_id: 'route-p1', route_key: 'default', provider_key: 'deepseek-official', provider_type: 'openai-completions',
    model_key: 'deepseek-v4-pro', base_url: 'https://api.deepseek.com', credential_ref_id: 'credential-p1', trust_level: 'external',
  }

  function manifest(runId: string, tools: string[] = [], message = '你好'): RuntimeManifest {
    return {
      manifest_version: '1.0',
      run_id: runId,
      attempt_id: `${runId}-attempt`,
      task_id: `task-${runId}`,
      session_id: `session-${runId}`,
      workspace_id: 'ws-p1',
      agent_version_id: 'agent-p1-v1',
      agent_configuration: { system_prompt: '你是用于验证模型网关链路的测试助手，按用户要求简短回答。', skill_instructions: [] },
      user_context: { user_id: 'usr-p1', tenant_id: 'tenant-p1', role_ids: ['role-employee'] },
      permission_policy: { approval_mode: 'never', network_policy: 'deny', write_policy: 'workspace_only' },
      skills: [],
      tools: tools.map(id => ({ id, version: '1.0.0' })),
      data_scopes: [],
      knowledge_context: [],
      model_route_id: route.route_id,
      model_route: route,
      input: { message, file_mounts: [] },
      budget: { scope_task_id: `task-${runId}`, cumulative_limits: { max_duration_ms: null, max_tool_calls: null, max_output_bytes: null }, reservation: { duration_ms: 120_000, tool_calls: 5, output_bytes: 64 * 1024 }, enforcement: { duration: 'hard', tool_calls: 'hard', output_bytes: 'hard', tokens: 'unsupported', cost: 'unsupported' } },
      limits: { timeout_seconds: 120, max_output_bytes: 64 * 1024, max_tool_calls: 5 },
      created_at: new Date().toISOString(),
      trace_id: `trace-${runId}`,
    }
  }

  async function run(runId: string, next: Behaviour, tools: string[] = [], message = '你好') {
    behaviour = next
    requests.length = 0
    const result = await (await adapter.execute(manifest(runId, tools, message))).done
    return { result, requests: [...requests], records: await log.listForAttempt('tenant-p1', `${runId}-attempt`) }
  }

  it('路由生效：上游收到路由模型与平台密钥，共享 settings.yaml 的同名路由不覆盖', async () => {
    upstreamBodies.length = 0
    const { result, requests: seen, records } = await run('run-p1-ok', 'answer')
    assert.equal(result.status, 'completed', result.errorMessage ?? undefined)
    assert.ok(seen.length >= 1)
    assert.equal(JSON.parse(upstreamBodies[0]!).reasoning_effort, 'high')
    assert.ok(seen.every(item => item.path === '/chat/completions' && item.model === 'deepseek-v4-pro'))
    assert.ok(seen.every(item => item.authorization === `Bearer ${VENDOR_SECRET}`), '上游只收到平台密钥')
    assert.equal(records.at(-1)?.outcome, 'succeeded')
    assert.equal(records.at(-1)?.inputTokens, 120)
    assert.equal(records.at(-1)?.cacheReadTokens, 64)
  })

  for (const [id, effort, relay] of [
    ['enhancement-1', 'medium', false], ['prediction-1', 'low', false],
    ['enhancement-2', 'medium', true], ['prediction-2', 'low', true],
  ] as const) {
    it(`提示词系统运行经 DSH 和网关向${relay ? '中转' : '官方'}路由透传 reasoning_effort=${effort}`, async () => {
      behaviour = 'answer'
      upstreamBodies.length = 0
      const input = manifest(`run-p1-${id}`)
      if (relay) input.model_route = { ...route, base_url: upstreamBase, model_key: 'deepseek-flash' }
      input.purpose = 'prompt-enhancement'
      input.prompt_enhancement_target = { enhancement_id: id, reasoning_effort: effort }
      input.workspace_id = ''
      input.session_id = null
      input.agent_version_id = null
      input.permission_policy.write_policy = 'deny'
      const result = await (await adapter.execute(input)).done
      assert.equal(result.status, 'completed', result.errorMessage ?? undefined)
      assert.ok(upstreamBodies.length > 0)
      const request = JSON.parse(upstreamBodies[0]!)
      assert.equal(request.model, input.model_route!.model_key)
      assert.equal(request.thinking?.type, 'enabled')
      assert.equal(request.reasoning_effort, effort)
    })
  }

  it('外部厂商：上游收不到原值，回答中的占位符已还原（DLP-S2）', async () => {
    upstreamBodies.length = 0
    behaviour = 'echo-placeholder'
    const execution = await adapter.execute(manifest('run-p1-mask', [], '记一下电话 13812345678'))
    const emitted: unknown[] = []
    adapter.subscribe('run-p1-mask', event => emitted.push(event))
    const result = await execution.done
    assert.equal(result.status, 'completed', result.errorMessage ?? undefined)
    assert.ok(upstreamBodies.length >= 1)
    assert.ok(upstreamBodies.every(body => !body.includes('13812345678')), '上游请求不含原值')
    assert.ok(upstreamBodies.some(body => /\{\{PERSONAL_[a-z2-7]{10}\}\}/.test(body)))
    assert.match(JSON.stringify(emitted), /号码是 13812345678/, 'DSH 收到的回答已还原')
  })

  it('厂商 401 不被重试，以 MODEL_CREDENTIAL_INVALID 结束', async () => {
    const { result, requests: seen } = await run('run-p1-401', { status: 401, body: { error: { message: 'bad key', type: 'authentication_error' } } })
    assert.equal(result.errorCode, 'MODEL_CREDENTIAL_INVALID')
    assert.equal(seen.length, 1)
  })

  it('除 408/429/5xx 外的 4xx 不被重试', async () => {
    const { result, requests: seen } = await run('run-p1-400', { status: 400 })
    assert.equal(result.errorCode, 'MODEL_INVOCATION_FAILED')
    assert.equal(seen.length, 1)
  })

  it('429 经 retryPolicy 重试仍失败后以 MODEL_RATE_LIMITED 结束', async () => {
    const { result, requests: seen } = await run('run-p1-429', { status: 429, body: { error: { message: 'slow down', code: 'rate_limit_exceeded' } } })
    assert.equal(result.errorCode, 'MODEL_RATE_LIMITED')
    assert.equal(seen.length, 6, '1 次请求 + 5 次重试')
  })

  it('额度类错误以 MODEL_QUOTA_EXHAUSTED 结束且不被重试', async () => {
    const { result, requests: seen } = await run('run-p1-402', { status: 402, body: { error: { message: 'Insufficient Balance' } } })
    assert.equal(result.errorCode, 'MODEL_QUOTA_EXHAUSTED')
    assert.equal(seen.length, 1)
  })

  it('5xx 重试后以 MODEL_UPSTREAM_UNAVAILABLE 结束', async () => {
    const { result, requests: seen } = await run('run-p1-503', { status: 503 })
    assert.equal(result.errorCode, 'MODEL_UPSTREAM_UNAVAILABLE')
    assert.equal(seen.length, 6)
  })

  it('连不上厂商时持续重试，短暂中断恢复后照常完成', async () => {
    dropConnections = 4
    const { result, requests: seen, records } = await run('run-p1-reconnect', 'answer')
    assert.equal(result.status, 'completed', result.errorMessage ?? undefined)
    assert.equal(seen.length, 5, '4 次断开 + 1 次成功')
    assert.deepEqual(records.map(item => item.outcome), ['failed', 'failed', 'failed', 'failed', 'succeeded'])
  })

  it('厂商输出中途停住一次后恢复，任务照常完成', async () => {
    silenceLimitMs = 500
    stallStreams = 1
    const { result, requests: seen, records } = await run('run-p1-stall-once', 'answer')
    silenceLimitMs = 120_000
    assert.equal(result.status, 'completed', result.errorMessage ?? undefined)
    assert.equal(seen.length, 2)
    assert.deepEqual(records.map(item => item.errorCode), ['UPSTREAM_STREAM_STALLED', null])
  })

  it('厂商一直停住：连续 2 次后停止重试，以 MODEL_UPSTREAM_UNAVAILABLE 结束', async () => {
    silenceLimitMs = 500
    stallStreams = 10
    const { result, requests: seen } = await run('run-p1-stall-always', 'answer')
    silenceLimitMs = 120_000
    stallStreams = 0
    assert.equal(result.errorCode, 'MODEL_UPSTREAM_UNAVAILABLE')
    assert.match(result.errorMessage ?? '', /UPSTREAM_STREAM_STALLED/)
    assert.equal(seen.length, 2)
  })

  it('联网搜索经网关透传 DeepSeek 搜索接口，使用平台密钥与搜索模型', async () => {
    const { result, requests: seen, records } = await run('run-p1-search', 'search-then-answer', ['web_search'])
    assert.equal(result.status, 'completed', result.errorMessage ?? undefined)
    const search = seen.find(item => item.path === '/anthropic/v1/messages')
    assert.ok(search, '搜索请求经网关到达上游')
    assert.equal(search.model, 'deepseek-v4-flash')
    assert.equal(search.apiKey, VENDOR_SECRET)
    assert.ok(records.some(record => record.endpoint === 'search' && record.outcome === 'succeeded'))
  })

  it('路由声明图片输入时 read_image 把图片送到上游，未声明时 DSH 拒绝读取', async () => {
    for (const imageInput of [true, false]) {
      const runId = `run-p1-image-${imageInput}`
      upstreamBodies.length = 0
      behaviour = 'read-image-then-answer'
      const input = manifest(runId, ['read_image'], '看一下这张图')
      if (imageInput) input.model_route = { ...route, image_input: true }
      const result = await (await adapter.execute(input)).done
      assert.equal(result.status, 'completed', result.errorMessage ?? undefined)
      assert.equal(upstreamBodies.at(-1)?.includes('data:image/'), imageInput, upstreamBodies.at(-1)?.slice(-1500))
      assert.equal(upstreamBodies.at(-1)?.includes('does not declare image input'), !imageInput)
    }
    // 看过的图片不留在共享 DSH_HOME，也随 Attempt 工作区删除。
    assert.equal(existsSync(join(root, 'dsh-home', 'attachments')), false)
    assert.equal(imageStoredDuringRun, true, '图片写入 Attempt 目录')
    const attempt = imageAttempt()
    assert.equal(existsSync(join(attempt, 'manifest.json')), true)
    assert.equal(existsSync(join(attempt, 'images')), false)
  })

  it('工具目录探测与 MCP 连接检查不发出模型请求', async () => {
    // 对照：probeAdapter 未接网关，正式执行会忽略 Manifest 中的路由、改用基础部署 patch 的默认 Provider，
    // 与探测路径相同；它确实把模型请求发到陷阱地址，说明下面的“零请求”不是假阴性。
    behaviour = 'answer'
    requests.length = 0
    const control = await (await probeAdapter.execute(manifest('run-p1-probe-control'))).done
    assert.equal(control.status, 'completed', control.errorMessage ?? undefined)
    assert.ok(requests.length >= 1 && requests.every(item => item.path.startsWith('/probe-trap/')), 'the trap receives model requests')

    requests.length = 0
    const tools = await probeAdapter.listTools()
    assert.ok(tools.length > 0, 'the tool catalog probe returns tools')
    const inspected = await probeAdapter.inspectMcpConnection({
      snapshot: {
        connector_id: 'connector-mr-s2-probe', server_name: 'mr_s2_probe', transport: 'streamable-http',
        endpoint: mcpEndpoint, auth_type: 'none', capability_digest: '0'.repeat(64),
      },
      headers: {},
    })
    assert.deepEqual(inspected.capabilities.map(item => item.name), ['probe_echo'])
    assert.deepEqual(requests, [], 'neither probe sent a model request (the default provider points at the recording upstream)')
  })
})
