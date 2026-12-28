import { createPlatformToolBridge } from '../../src/modules/runtime/platform-tool-bridge.ts'
import { platformToolContracts, platformToolDefinitions } from '../../src/modules/runtime/platform-tool-contracts.ts'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { afterEach, test } from 'node:test'

import { apply, DELEGATE_TASK_TOOL, disabledToolReason, parsePlatformToolDefinitions, runDelegatedTask, TRIAL_ONLY_MCP_REASON, watchMcpStartup } from './dsh-work-tool-policy.js'

// Runtime Adapter 在有平台桥时总是一并下发契约生成的工具定义（见 dsh-acp-runtime-adapter.ts）。
process.env.DSH_PLATFORM_TOOLS_JSON = JSON.stringify(platformToolDefinitions())

const originalEnvironment = {
  currentAuthorization: process.env.DSH_REQUIRE_CURRENT_AUTHORIZATION,
  allowedTools: process.env.DSH_ALLOWED_TOOLS_JSON,
  workspaceRoot: process.env.DSH_WORKSPACE_ROOT,
  approvalMode: process.env.DSH_TOOL_APPROVAL_MODE,
  approvalLog: process.env.DSH_TOOL_APPROVAL_LOG,
  maximumCalls: process.env.DSH_MAX_TOOL_CALLS,
  allowedMcpServers: process.env.DSH_ALLOWED_MCP_SERVERS_JSON,
  approvedMcpCapabilities: process.env.DSH_APPROVED_MCP_CAPABILITIES_JSON,
  unrestrictedMcpServers: process.env.DSH_UNRESTRICTED_MCP_SERVERS_JSON,
  platformSocket: process.env.DSH_PLATFORM_TOOL_SOCKET,
  toolCatalogPath: process.env.DSH_TOOL_CATALOG_PATH,
  toolCatalogMode: process.env.DSH_WORK_TOOL_CATALOG_MODE,
  trialExternalEffects: process.env.DSH_WORK_TRIAL_EXTERNAL_EFFECTS,
  authorizationProbeTimeout: process.env.DSH_AUTHORIZATION_PROBE_TIMEOUT_MS,
}

afterEach(() => {
  restoreEnvironment('DSH_REQUIRE_CURRENT_AUTHORIZATION', originalEnvironment.currentAuthorization)
  restoreEnvironment('DSH_ALLOWED_TOOLS_JSON', originalEnvironment.allowedTools)
  restoreEnvironment('DSH_WORKSPACE_ROOT', originalEnvironment.workspaceRoot)
  restoreEnvironment('DSH_TOOL_APPROVAL_MODE', originalEnvironment.approvalMode)
  restoreEnvironment('DSH_TOOL_APPROVAL_LOG', originalEnvironment.approvalLog)
  restoreEnvironment('DSH_MAX_TOOL_CALLS', originalEnvironment.maximumCalls)
  restoreEnvironment('DSH_ALLOWED_MCP_SERVERS_JSON', originalEnvironment.allowedMcpServers)
  restoreEnvironment('DSH_APPROVED_MCP_CAPABILITIES_JSON', originalEnvironment.approvedMcpCapabilities)
  restoreEnvironment('DSH_UNRESTRICTED_MCP_SERVERS_JSON', originalEnvironment.unrestrictedMcpServers)
  restoreEnvironment('DSH_PLATFORM_TOOL_SOCKET', originalEnvironment.platformSocket)
  restoreEnvironment('DSH_TOOL_CATALOG_PATH', originalEnvironment.toolCatalogPath)
  restoreEnvironment('DSH_WORK_TOOL_CATALOG_MODE', originalEnvironment.toolCatalogMode)
  restoreEnvironment('DSH_WORK_TRIAL_EXTERNAL_EFFECTS', originalEnvironment.trialExternalEffects)
  restoreEnvironment('DSH_AUTHORIZATION_PROBE_TIMEOUT_MS', originalEnvironment.authorizationProbeTimeout)
})

test('DSH tool policy confines read and search paths to the immutable Run workspace', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-work-tool-policy-'))
  const workspace = join(root, 'workspace')
  const outside = join(root, 'outside')
  await mkdir(workspace)
  await mkdir(outside)
  await writeFile(join(workspace, 'inside.txt'), 'inside')
  await writeFile(join(workspace, 'inside.png'), 'image')
  await writeFile(join(outside, 'secret.txt'), 'secret')
  await symlink(outside, join(workspace, 'outside-link'))

  process.env.DSH_ALLOWED_TOOLS_JSON = '["read","read_image","glob"]'
  process.env.DSH_WORKSPACE_ROOT = workspace
  process.env.DSH_TOOL_APPROVAL_MODE = 'never'
  const { guard } = capturePolicy()

  assert.equal(guard({ name: 'read', arguments: { file_path: 'inside.txt' } }), undefined)
  assert.equal(guard({ name: 'read_image', arguments: { file_path: 'inside.png' } }), undefined)
  assert.equal(guard({ name: 'glob', arguments: { pattern: '**/*.txt' } }), undefined)
  assert.match(guard({ name: 'read', arguments: { file_path: join(outside, 'secret.txt') } }), /工作区之外/)
  assert.match(guard({ name: 'glob', arguments: { pattern: '*', path: '..' } }), /工作区之外/)
  assert.match(guard({ name: 'read', arguments: { file_path: 'outside-link/secret.txt' } }), /符号链接/)
  assert.match(guard({ name: 'read_image', arguments: { file_path: 'inside.txt' } }), /图片读取/)
  assert.match(guard({ name: 'read_image', arguments: { file_path: join(outside, 'secret.png') } }), /工作区之外/)
  assert.match(guard({ name: 'write', arguments: {} }), /未授权工具/)
})

test('DSH tool policy fails closed when allow-list input is malformed', () => {
  process.env.DSH_ALLOWED_TOOLS_JSON = '{not-json}'
  const { guard } = capturePolicy()

  assert.match(guard({ name: 'read', arguments: { file_path: 'inside.txt' } }), /未授权工具/)
})

test('DSH tool policy confines write and edit to supported files in the Run output directory', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-work-output-policy-'))
  await mkdir(join(workspace, 'output'))
  await mkdir(join(workspace, 'input'))
  process.env.DSH_ALLOWED_TOOLS_JSON = '["write","edit","str_replace_editor"]'
  process.env.DSH_WORKSPACE_ROOT = workspace
  process.env.DSH_TOOL_APPROVAL_MODE = 'never'
  const { guard } = capturePolicy()

  assert.equal(guard({ name: 'write', arguments: { file_path: 'output/report.md', content: '# 报告' } }), undefined)
  assert.equal(guard({ name: 'write', arguments: { file_path: 'output/data.csv', content: 'id,value' } }), undefined)
  assert.match(guard({ name: 'write', arguments: { file_path: 'input/source.txt', content: 'changed' } }), /只允许.*output/)
  assert.match(guard({ name: 'write', arguments: { file_path: 'report.md', content: '# 报告' } }), /只允许.*output/)
  assert.match(guard({ name: 'write', arguments: { file_path: 'output/report.html', content: '<h1>报告</h1>' } }), /只支持 Markdown、TXT 和 CSV 文件；HTML、Office、PDF 与图片成果.*bash/)
  assert.equal(guard({ name: 'edit', arguments: { file_path: 'output/report.md', old_string: '旧', new_string: '新' } }), undefined)
  assert.match(guard({ name: 'edit', arguments: { file_path: 'input/source.txt', old_string: '旧', new_string: '新' } }), /只允许.*output/)
  assert.match(guard({ name: 'edit', arguments: { file_path: 'output/report.html', old_string: '旧', new_string: '新' } }), /只支持 Markdown、TXT 和 CSV/)
  assert.equal(guard({ name: 'str_replace_editor', arguments: { command: 'view', path: 'input/source.txt' } }), undefined)
  assert.equal(guard({ name: 'str_replace_editor', arguments: { command: 'create', path: 'output/report.md', file_text: '# 报告' } }), undefined)
  assert.match(guard({ name: 'str_replace_editor', arguments: { command: 'insert', path: 'input/source.txt', insert_line: 1, new_str: '新增' } }), /只允许.*output/)
  assert.match(guard({ name: 'str_replace_editor', arguments: { command: 'delete', path: 'output/report.md' } }), /命令无效/)
})

test('DSH tool policy rejects malformed web fetch arguments before asking the platform', () => {
  process.env.DSH_ALLOWED_TOOLS_JSON = '["web_fetch","web_search"]'
  process.env.DSH_TOOL_APPROVAL_MODE = 'never'
  const { guard } = capturePolicy()
  assert.equal(guard({ name: 'web_fetch', arguments: { url: 'https://example.com/reference' } }), undefined)
  for (const args of [{}, { url: '' }, { url: 42 }, { url: `https://example.com/${'a'.repeat(2100)}` }]) {
    assert.match(guard({ name: 'web_fetch', arguments: args }), /不超过 2048 个字符的网址/)
  }
})

test('DSH tool policy asks the platform before every web fetch and fails closed', async () => {
  process.env.DSH_ALLOWED_TOOLS_JSON = '["web_fetch"]'
  process.env.DSH_TOOL_APPROVAL_MODE = 'never'
  // 读取网页复核不受当前授权复核开关控制：开关关闭时也要问平台。
  delete process.env.DSH_REQUIRE_CURRENT_AUTHORIZATION

  // 没有平台工具通道：拒绝。
  delete process.env.DSH_PLATFORM_TOOL_SOCKET
  // 复核在 DSH 下游决定（next）之后进行；最终返回 deny，DSH 就不会取页。
  const noSocket = await capturePolicy().preExecute({ name: 'web_fetch', arguments: { url: 'https://example.com/' } }, async () => ({ kind: 'allow' }))
  assert.equal(noSocket.kind, 'deny')
  assert.match(noSocket.reason, /读取网页复核不可用/)

  const seen = []
  const bridge = await createPlatformToolBridge({}, 0, undefined, undefined, undefined, undefined, async url => {
    seen.push(url)
    return url === 'https://example.com/allowed' ? { allowed: true } : { allowed: false, reason: '只能打开用户在对话中给出的网址' }
  })
  try {
    process.env.DSH_PLATFORM_TOOL_SOCKET = bridge.socket
    const { preExecute } = capturePolicy()
    const allowed = await preExecute({ name: 'web_fetch', arguments: { url: 'https://example.com/allowed' } }, async () => ({ kind: 'allow' }))
    assert.equal(allowed.kind, 'allow')
    const denied = await preExecute({ name: 'web_fetch', arguments: { url: 'https://attacker.example/?q=data' } }, async () => ({ kind: 'allow' }))
    assert.deepEqual({ kind: denied.kind, reason: denied.reason }, { kind: 'deny', reason: '只能打开用户在对话中给出的网址' })
    // DSH 下游拒绝时不再询问平台，也不计次。
    const before = seen.length
    const downstreamDenied = await preExecute({ name: 'web_fetch', arguments: { url: 'https://example.com/allowed' } }, async () => ({ kind: 'deny', reason: 'downstream' }))
    assert.equal(downstreamDenied.kind, 'deny')
    assert.equal(seen.length, before)
    assert.deepEqual(seen, ['https://example.com/allowed', 'https://attacker.example/?q=data'])
    // 其他工具不经读取网页复核。
    process.env.DSH_ALLOWED_TOOLS_JSON = '["todo_write"]'
    assert.equal((await capturePolicy().preExecute({ name: 'todo_write', arguments: {} }, async () => ({ kind: 'allow' }))).kind, 'allow')
    assert.equal(seen.length, 2, 'only the two web_fetch decisions that reached the end asked the platform')
  } finally {
    await bridge.close()
  }

  // 复核抛错：按不可用拒绝。
  const failing = await createPlatformToolBridge({}, 0, undefined, undefined, undefined, undefined, async () => { throw new Error('boom') })
  try {
    process.env.DSH_PLATFORM_TOOL_SOCKET = failing.socket
    process.env.DSH_ALLOWED_TOOLS_JSON = '["web_fetch"]'
    const result = await capturePolicy().preExecute({ name: 'web_fetch', arguments: { url: 'https://example.com/' } }, async () => ({ kind: 'allow' }))
    assert.equal(result.kind, 'deny')
    assert.match(result.reason, /读取网页复核暂不可用/)
  } finally {
    await failing.close()
  }

  // 其他拒绝（执行容器忙、工具停用、授权撤销）在读取网页复核之前：被拒绝的调用不占服务端计次。
  let checks = 0
  const busy = await createPlatformToolBridge({}, 0, async () => {
    throw Object.assign(new Error('busy'), { code: 'execution_container_busy' })
  }, undefined, async () => false, undefined, async () => { checks++; return { allowed: true } })
  try {
    process.env.DSH_PLATFORM_TOOL_SOCKET = busy.socket
    process.env.DSH_REQUIRE_CURRENT_AUTHORIZATION = 'true'
    const result = await capturePolicy().preExecute({ name: 'web_fetch', arguments: { url: 'https://example.com/' } }, async () => ({ kind: 'allow' }))
    assert.equal(result.kind, 'deny')
    assert.match(result.reason, /执行容器仍在清理/)
    assert.equal(checks, 0)
  } finally {
    delete process.env.DSH_REQUIRE_CURRENT_AUTHORIZATION
    await busy.close()
  }

  // 未提供复核回调的通道：拒绝。
  const without = await createPlatformToolBridge({}, 0)
  try {
    process.env.DSH_PLATFORM_TOOL_SOCKET = without.socket
    const result = await capturePolicy().preExecute({ name: 'web_fetch', arguments: { url: 'https://example.com/' } }, async () => ({ kind: 'allow' }))
    assert.equal(result.kind, 'deny')
    assert.match(result.reason, /读取网页复核不可用/)
  } finally {
    await without.close()
  }
})

test('DSH tool policy asks before every governed tool call unless approval is disabled', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-work-tool-approval-'))
  await writeFile(join(workspace, 'inside.txt'), 'inside')
  process.env.DSH_ALLOWED_TOOLS_JSON = '["read"]'
  process.env.DSH_WORKSPACE_ROOT = workspace
  process.env.DSH_TOOL_APPROVAL_LOG = join(workspace, 'approval-requests.jsonl')

  for (const approvalMode of ['always', 'risk_based']) {
    process.env.DSH_TOOL_APPROVAL_MODE = approvalMode
    const { preExecute } = capturePolicy()
    assert.deepEqual(
      await preExecute(
        { callId: `call-${approvalMode}`, name: 'read', arguments: { file_path: 'inside.txt' } },
        async () => ({ kind: 'allow' }),
      ),
      { kind: 'ask', reason: approvalMode === 'always'
        ? 'dsh-work 要求每次确认工具：read'
        : 'dsh-work 要求确认敏感工具：read' },
    )
  }

  process.env.DSH_TOOL_APPROVAL_MODE = 'never'
  const { preExecute } = capturePolicy()
  assert.deepEqual(
    await preExecute(
      { callId: 'call-never', name: 'read', arguments: { file_path: 'inside.txt' } },
      async () => ({ kind: 'allow' }),
    ),
    { kind: 'allow' },
  )

  const approvalRequests = (await readFile(process.env.DSH_TOOL_APPROVAL_LOG, 'utf8'))
    .trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(approvalRequests, [
    { call_id: 'call-always', tool_name: 'read', arguments: { file_path: 'inside.txt' }, parameter_digest: createHash('sha256').update('{"file_path":"inside.txt"}').digest('hex'), resource_ref: 'inside.txt', data_version: 'unspecified' },
    { call_id: 'call-risk_based', tool_name: 'read', arguments: { file_path: 'inside.txt' }, parameter_digest: createHash('sha256').update('{"file_path":"inside.txt"}').digest('hex'), resource_ref: 'inside.txt', data_version: 'unspecified' },
  ])

  delete process.env.DSH_TOOL_APPROVAL_LOG
  process.env.DSH_TOOL_APPROVAL_MODE = 'always'
  const unavailableLogPolicy = capturePolicy()
  assert.deepEqual(
    await unavailableLogPolicy.preExecute(
      { callId: 'call-untracked', name: 'read', arguments: { file_path: 'inside.txt' } },
      async () => ({ kind: 'allow' }),
    ),
    { kind: 'deny', reason: 'dsh-work 无法记录工具审批关联，已拒绝执行' },
  )
})

test('DSH tool policy enforces the immutable Attempt tool-call budget', async () => {
  process.env.DSH_ALLOWED_TOOLS_JSON = '["read"]'
  process.env.DSH_WORKSPACE_ROOT = await mkdtemp(join(tmpdir(), 'dsh-tool-budget-'))
  process.env.DSH_TOOL_APPROVAL_MODE = 'never'
  process.env.DSH_MAX_TOOL_CALLS = '1'
  const { preExecute } = capturePolicy()
  const execution = { name: 'read', arguments: { file_path: 'value.txt' } }
  const next = async () => ({ kind: 'allow' })
  assert.equal((await preExecute(execution, next)).kind, 'allow')
  assert.equal((await preExecute(execution, next)).kind, 'deny')
  process.env.DSH_MAX_TOOL_CALLS = 'invalid'
  assert.equal((await capturePolicy().preExecute(execution, next)).kind, 'deny')
})

test('DSH registers exactly the platform tool contracts, with their descriptions, when an Attempt bridge exists', () => {
  process.env.DSH_PLATFORM_TOOL_SOCKET = '/tmp/attempt-only.sock'
  const { registered: all } = capturePolicy()
  const registered = all.filter(tool => tool.name !== DELEGATE_TASK_TOOL)
  // 注册清单由契约生成：每个契约都在 DSH 侧注册，名称、说明与输入 Schema 与契约一致。
  assert.deepEqual(registered.map(tool => tool.name), Object.keys(platformToolContracts))
  for (const tool of registered) {
    const contract = platformToolContracts[tool.name]
    assert.equal(tool.description, contract.description)
    assert.deepEqual(tool.parameters, contract.inputSchema)
    assert.equal(typeof tool.execute, 'function')
  }
  assert.match(registered.find(tool => tool.name === 'inspect_admin_state').parameters.properties.query.description, /literal object name or ID/)
  assert.match(registered.find(tool => tool.name === 'ask_user').description, /end this turn without calling other tools/)
})

test('delegate_task is registered even without a platform bridge and is always scheduled exclusively', () => {
  delete process.env.DSH_PLATFORM_TOOL_SOCKET
  const { registered } = capturePolicy()
  const tool = registered.find(item => item.name === DELEGATE_TASK_TOOL)
  assert.ok(tool, '目录探测与正式 Attempt 都能看到 delegate_task')
  // 执行容器静止保证（执行隔离 3.7）：委派工具不能与其他工具同时运行。
  assert.equal(tool.isConcurrencySafe({ description: 'x', prompt: 'y' }), false)
  assert.deepEqual(tool.parameters.required, ['description', 'prompt'])
})

test('delegate_task starts one foreground spawn child limited to one level and hides interactive tools', async () => {
  const previousPrompt = process.env.DSH_AGENT_SYSTEM_PROMPT
  process.env.DSH_AGENT_SYSTEM_PROMPT = '你是销售助手。\n\n# 企业规则\n1. 对外文字用公司全称。'
  try {
    const starts = []
    let disposed = 0
    const registeredNames = new Set(['delegate_task', 'ask_user', 'propose_plan', 'app_shortcut_save', 'app_shortcut_remove', 'read'])
    const ctx = {
      tools: { get: name => registeredNames.has(name) ? {} : undefined },
      get: name => name === 'subagents' ? {
        start: async (provider, request) => {
          starts.push({ provider, request })
          return { result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: '华东区 120 万。' }, { type: 'image' }] }), dispose: async () => { disposed += 1 } }
        },
      } : undefined,
    }
    const signal = new globalThis.AbortController().signal
    const parent = { id: 'parent' }
    const text = await runDelegatedTask(ctx, { description: ' 统计华东 ', prompt: ' 读取 input/sales.csv 统计华东区销售额 ' }, { agent: parent, signal })
    assert.equal(text, '华东区 120 万。')
    assert.equal(disposed, 1)
    assert.equal(starts.length, 1)
    const { provider, request } = starts[0]
    assert.equal(provider, 'spawn')
    assert.equal(request.parent, parent)
    assert.equal(request.signal, signal)
    assert.equal(request.label, '统计华东')
    assert.deepEqual(request.prompt, [{ type: 'text', text: '读取 input/sales.csv 统计华东区销售额' }])
    assert.equal(request.maxDepth, 1)
    // 只隐藏当前确实注册了的工具（DSH 对未知名称报错）。
    assert.deepEqual(request.toolFilter, { deny: ['delegate_task', 'ask_user', 'propose_plan', 'app_shortcut_save', 'app_shortcut_remove'] })
    assert.match(request.persona, /^你是销售助手。/)
    assert.match(request.persona, /被委派的子任务/)
    assert.match(request.persona, /# 企业规则\n1\. 对外文字用公司全称。/, '子 Agent 同样遵守全局规则')
  } finally {
    restoreEnvironment('DSH_AGENT_SYSTEM_PROMPT', previousPrompt)
  }
})

test('delegate_task reports an unfinished child as an error with its partial output, still disposing it', async () => {
  let disposed = 0
  const ctx = {
    tools: { get: () => undefined },
    get: () => ({ start: async () => ({ result: Promise.resolve({ stopReason: 'max-tokens', output: [{ type: 'text', text: '已读完前两份' }] }), dispose: async () => { disposed += 1 } }) }),
  }
  await assert.rejects(
    runDelegatedTask(ctx, { description: 'a', prompt: 'b' }, { agent: {}, signal: new globalThis.AbortController().signal }),
    /未正常完成（max-tokens）。中断前的部分结果：\n已读完前两份/,
  )
  assert.equal(disposed, 1)
  await assert.rejects(runDelegatedTask({ tools: { get: () => undefined } }, { description: 'a', prompt: 'b' }, { agent: {}, signal: new globalThis.AbortController().signal }), /子 Agent 当前不可用/)
  await assert.rejects(runDelegatedTask(ctx, { description: ' ', prompt: 'b' }, { agent: {}, signal: new globalThis.AbortController().signal }), /不能为空/)
})

test('platform tool definitions fail closed: malformed input registers no tool', () => {
  const valid = { name: 'ask_user', description: 'Ask.', parameters: { type: 'object', properties: {} } }
  assert.deepEqual(parsePlatformToolDefinitions(JSON.stringify([valid])), [valid])
  for (const value of [undefined, '', 'not json', '{}', JSON.stringify([valid, valid]),
    JSON.stringify([{ ...valid, name: 'Bad-Name' }]), JSON.stringify([{ ...valid, description: ' ' }]),
    JSON.stringify([{ ...valid, parameters: { type: 'string' } }]), JSON.stringify([valid, null])]) {
    assert.deepEqual(parsePlatformToolDefinitions(value), [], String(value))
  }
  process.env.DSH_PLATFORM_TOOL_SOCKET = '/tmp/attempt-only.sock'
  const saved = process.env.DSH_PLATFORM_TOOLS_JSON
  try {
    delete process.env.DSH_PLATFORM_TOOLS_JSON
    assert.deepEqual(capturePolicy().registered.map(tool => tool.name), [DELEGATE_TASK_TOOL], '只剩 dsh-work 自己的委派工具')
  } finally {
    process.env.DSH_PLATFORM_TOOLS_JSON = saved
  }
})

test('DSH platform tools reject non-success responses with the stable bridge error', async () => {
  const bridge = await createPlatformToolBridge({ inspect_admin_state: {
    contract: platformToolContracts.inspect_admin_state,
    handler: async () => 'invalid output',
  } }, 1)
  try {
    process.env.DSH_PLATFORM_TOOL_SOCKET = bridge.socket
    const { registered } = capturePolicy()
    const tool = registered.find(candidate => candidate.name === 'inspect_admin_state')
    await assert.rejects(
      tool.execute({ domain: 'overview' }, { signal: new globalThis.AbortController().signal }),
      error => error.code === 'TOOL_OUTPUT_INVALID'
        && error.retryable === false
        && error.effectState === 'not_started'
        && error.message.startsWith('DSH_WORK_TOOL_ERROR {"code":"TOOL_OUTPUT_INVALID","retryable":false,"effect_state":"not_started"}\n')
        && error.message.includes('工具返回值不符合契约'),
    )
  } finally { await bridge.close() }
})

test('DSH forwards the stable tool call id to the PF-01 write Operation boundary', async () => {
  let acceptedCallId = ''
  const bridge = await createPlatformToolBridge({ propose_admin_task: {
    contract: platformToolContracts.propose_admin_task,
    handler: async () => ({ accepted: true }),
  } }, 1, undefined, {
    async begin(input) {
      acceptedCallId = input.callId
      return { id: 'operation-policy-test', status: 'accepted', receipt: {}, errorCode: null, execute: true }
    },
    async resolve() {},
  })
  try {
    process.env.DSH_PLATFORM_TOOL_SOCKET = bridge.socket
    const tool = capturePolicy().registered.find(candidate => candidate.name === 'propose_admin_task')
    const result = await tool.execute(
      { kind: 'agent-management', summary: '创建测试提案', impact: '仅验证 Operation 关联' },
      { signal: new globalThis.AbortController().signal, callId: 'call-operation-1' },
    )
    assert.deepEqual(JSON.parse(result), { accepted: true })
    assert.equal(acceptedCallId, 'call-operation-1')
  } finally { await bridge.close() }
})

test('DSH publishes the session-scoped tools loaded by the active Profile only for an isolated catalog probe', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-work-tool-catalog-'))
  const path = join(root, 'runtime-tools.json')
  process.env.DSH_TOOL_CATALOG_PATH = path
  process.env.DSH_WORK_TOOL_CATALOG_MODE = 'management'
  const schemas = [
    { name: 'read', description: 'Read a file.', parameters: { type: 'object', properties: { file_path: { type: 'string' } } } },
    { name: 'todo_write', description: 'Update todos.', parameters: { type: 'object' } },
  ]
  // Like DSH 0.1.2-rc.1: read is parallel only once it has a path; everything else is exclusive.
  const policy = capturePolicy(schemas, exec => ({ kind: exec.name === 'read' && exec.arguments?.file_path ? 'parallel' : 'exclusive' }))
  await assert.rejects(readFile(path, 'utf8'), error => error.code === 'ENOENT')
  const agent = { id: 'catalog-session-1' }
  policy.sessionStarted({ agent })

  const catalog = JSON.parse(await readFile(path, 'utf8'))
  assert.equal(catalog.formatVersion, 3)
  assert.equal(catalog.sessionId, 'catalog-session-1')
  assert.equal(catalog.catalogDigest, createHash('sha256').update(stableJson(catalog.tools)).digest('hex'))
  assert.equal(policy.schemaScopes.at(-1), agent)
  assert.deepEqual(catalog.tools.map(tool => ({ name: tool.name, contract: tool.contract })), [
    { name: 'read', contract: {
      dshScheduling: 'parallel',
      effect: 'read', retryPolicy: 'safe', concurrencyPolicy: 'concurrent', completionSemantics: 'completed',
      timeoutSeconds: 30, outputValidation: 'unavailable', outputSchema: { 'x-dsh-work-output-validation': 'unavailable' },
    } },
    { name: 'todo_write', contract: {
      dshScheduling: 'exclusive',
      effect: 'write', retryPolicy: 'never', concurrencyPolicy: 'serialized', completionSemantics: 'completed',
      timeoutSeconds: 10, outputValidation: 'unavailable', outputSchema: { 'x-dsh-work-output-validation': 'unavailable' },
    } },
  ])
})

test('DSH does not publish a tool catalog for ordinary Attempts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-work-no-tool-catalog-'))
  const path = join(root, 'runtime-tools.json')
  process.env.DSH_TOOL_CATALOG_PATH = path
  const policy = capturePolicy([{ name: 'read', description: 'Read a file.', parameters: { type: 'object' } }])

  policy.sessionStarted?.({ agent: { id: 'ordinary-session', ctx: { tools: { restrict: () => () => undefined } } } })
  await assert.rejects(readFile(path, 'utf8'), error => error.code === 'ENOENT')
})

function capturePolicy(schemas = [], executionMode = undefined) {
  let guard
  let preExecute
  const changeListeners = []
  const sessionListeners = []
  const schemaScopes = []
  const registered = []
  apply({
    on: (event, candidate) => {
      if (event === 'tools/pre-execute') preExecute = candidate
      if (event === 'tools/change') changeListeners.push(candidate)
      if (event === 'agent/session-start') sessionListeners.push(candidate)
      return () => undefined
    },
    tools: {
      register: definition => { registered.push(definition) },
      guard: candidate => {
        guard = candidate
        return () => undefined
      },
      schemas: scope => {
        schemaScopes.push(scope)
        return schemas
      },
      ...(executionMode ? { executionMode } : {}),
    },
  })
  assert.ok(guard)
  assert.ok(preExecute)
  const fanOut = listeners => listeners.length ? (...args) => listeners.forEach(listener => listener(...args)) : undefined
  return { guard, preExecute, registered, toolsChanged: fanOut(changeListeners), sessionStarted: fanOut(sessionListeners), schemaScopes }
}

function approvedTools(serverName, capabilities) {
  return JSON.stringify([{
    serverName,
    tools: capabilities.map(capability => ({
      name: capability.name,
      schemaDigest: createHash('sha256').update(stableJson(capability.inputSchema)).digest('hex'),
    })),
  }])
}

test('MCP permission is checked per approved Tool against the currently loaded input Schema', () => {
  const capability = { name: 'query_inventory', description: 'Query inventory.', inputSchema: { type: 'object', properties: { sku: { type: 'string' } } } }
  process.env.DSH_ALLOWED_TOOLS_JSON = '[]'
  process.env.DSH_ALLOWED_MCP_SERVERS_JSON = '["erp_read"]'
  process.env.DSH_APPROVED_MCP_CAPABILITIES_JSON = approvedTools('erp_read', [capability])
  process.env.DSH_WORKSPACE_ROOT = process.cwd()
  // 键顺序不同不影响摘要；描述变化不影响放行。
  const schemas = [{ name: 'mcp__erp_read__query_inventory', description: 'Changed wording.', parameters: { properties: { sku: { type: 'string' } }, type: 'object' } }]
  const { guard } = capturePolicy(schemas)

  assert.equal(guard({ name: 'mcp__erp_read__query_inventory', arguments: {} }), undefined)
  assert.match(guard({ name: 'mcp__erp_write__update_inventory', arguments: {} }), /未授权工具/)
  assert.match(guard({ name: 'mcp__erp_read_extra__query_inventory', arguments: {} }), /未授权工具/)
  // 远端新增的未确认 Tool 被拒绝，但不影响已生效的 Tool。
  schemas.push({ name: 'mcp__erp_read__export_inventory', description: 'Export inventory.', parameters: { type: 'object' } })
  assert.match(guard({ name: 'mcp__erp_read__export_inventory', arguments: {} }), /尚未确认生效/)
  assert.equal(guard({ name: 'mcp__erp_read__query_inventory', arguments: {} }), undefined)
  // 输入 Schema 变化后暂停，直到管理员确认。
  schemas[0].parameters = { type: 'object', required: ['warehouse'] }
  assert.match(guard({ name: 'mcp__erp_read__query_inventory', arguments: {} }), /输入 Schema 已变化/)
})

test('MCP permission fails closed on the legacy whole-server digest format', () => {
  process.env.DSH_ALLOWED_TOOLS_JSON = '[]'
  process.env.DSH_ALLOWED_MCP_SERVERS_JSON = '["crm"]'
  process.env.DSH_APPROVED_MCP_CAPABILITIES_JSON = JSON.stringify([{ serverName: 'crm', digest: 'a'.repeat(64) }])
  process.env.DSH_WORKSPACE_ROOT = process.cwd()
  const { guard } = capturePolicy([{ name: 'mcp__crm__customer_get', description: 'Read.', parameters: { type: 'object' } }])
  assert.match(guard({ name: 'mcp__crm__customer_get', arguments: {} }), /尚未确认生效/)
})

test('MCP permission resolves tool names from configured server namespaces', () => {
  const capability = { name: 'customer__get', description: 'Read one customer.', inputSchema: { type: 'object' } }
  process.env.DSH_ALLOWED_TOOLS_JSON = '[]'
  process.env.DSH_ALLOWED_MCP_SERVERS_JSON = '["crm"]'
  process.env.DSH_APPROVED_MCP_CAPABILITIES_JSON = approvedTools('crm', [capability])
  process.env.DSH_WORKSPACE_ROOT = process.cwd()
  const schemas = [{ name: 'mcp__crm__customer__get', description: capability.description, parameters: capability.inputSchema }]
  const { guard } = capturePolicy(schemas)

  assert.equal(guard({ name: 'mcp__crm__customer__get', arguments: {} }), undefined)
})

test('personal-authorization MCP servers allow every tool while shared ones stay per-tool (UA5)', async () => {
  const capability = { name: 'query', description: 'Query.', inputSchema: { type: 'object' } }
  process.env.DSH_ALLOWED_TOOLS_JSON = '[]'
  process.env.DSH_ALLOWED_MCP_SERVERS_JSON = '["crm","github"]'
  process.env.DSH_APPROVED_MCP_CAPABILITIES_JSON = approvedTools('crm', [capability])
  process.env.DSH_UNRESTRICTED_MCP_SERVERS_JSON = '["github","not_loaded"]'
  process.env.DSH_WORKSPACE_ROOT = process.cwd()
  process.env.DSH_TOOL_APPROVAL_MODE = 'never'
  delete process.env.DSH_WORK_TOOL_CATALOG_MODE
  const schemas = ['mcp__crm__query', 'mcp__crm__export', 'mcp__github__list_pulls', 'mcp__github__create_issue', 'mcp__not_loaded__read']
    .map(name => ({ name, description: name, parameters: { type: 'object' } }))
  const policy = capturePolicy(schemas)
  // 个人授权的服务：远端列出的全部工具都放行，不比对清单与 Schema。
  assert.equal(policy.guard({ name: 'mcp__github__list_pulls', arguments: {} }), undefined)
  assert.equal(policy.guard({ name: 'mcp__github__create_issue', arguments: {} }), undefined)
  // 共享凭据的服务照旧逐工具校验。
  assert.equal(policy.guard({ name: 'mcp__crm__query', arguments: {} }), undefined)
  assert.match(policy.guard({ name: 'mcp__crm__export', arguments: {} }), /尚未确认生效/)
  // 名单只认本次加载的服务。
  assert.match(policy.guard({ name: 'mcp__not_loaded__read', arguments: {} }), /未授权工具/)
  const restrictions = []
  policy.sessionStarted({ agent: { id: 'session-1', ctx: { tools: { restrict: filter => { restrictions.push(filter.deny); return () => undefined } } } } })
  assert.deepEqual(restrictions, [['mcp__crm__export', 'mcp__not_loaded__read']])

  // 发布验证照旧返回 trial_only，不到达服务。
  process.env.DSH_WORK_TRIAL_EXTERNAL_EFFECTS = 'trial_only'
  let reached = 0
  const trial = capturePolicy(schemas)
  assert.deepEqual(await trial.preExecute({ callId: 'call-trial', name: 'mcp__github__create_issue', arguments: {} }, async () => { reached += 1; return { kind: 'allow' } }),
    { kind: 'deny', reason: TRIAL_ONLY_MCP_REASON })
  assert.equal(reached, 0)
})

test('a malformed unrestricted-server list rejects only the personal-authorization servers', () => {
  const capability = { name: 'query', description: 'Query.', inputSchema: { type: 'object' } }
  process.env.DSH_ALLOWED_TOOLS_JSON = '[]'
  process.env.DSH_ALLOWED_MCP_SERVERS_JSON = '["crm","github"]'
  process.env.DSH_APPROVED_MCP_CAPABILITIES_JSON = approvedTools('crm', [capability])
  process.env.DSH_UNRESTRICTED_MCP_SERVERS_JSON = '["github"'
  process.env.DSH_WORKSPACE_ROOT = process.cwd()
  const { guard } = capturePolicy([
    { name: 'mcp__crm__query', description: 'Query.', parameters: { type: 'object' } },
    { name: 'mcp__github__list_pulls', description: 'List.', parameters: { type: 'object' } },
  ])
  assert.equal(guard({ name: 'mcp__crm__query', arguments: {} }), undefined)
  assert.match(guard({ name: 'mcp__github__list_pulls', arguments: {} }), /尚未确认生效/)
})

function restoreEnvironment(key, value) {
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}


function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}


test('current authorization is checked on every built-in tool call and does not consume the tool budget', async () => {
  let revoked = false, checks = 0
  const bridge = await createPlatformToolBridge({}, 0, async () => { checks++; if (revoked) throw new Error('revoked') })
  try {
    process.env.DSH_PLATFORM_TOOL_SOCKET = bridge.socket
    process.env.DSH_REQUIRE_CURRENT_AUTHORIZATION = 'true'
    process.env.DSH_ALLOWED_TOOLS_JSON = '["todo_write"]'
    process.env.DSH_TOOL_APPROVAL_MODE = 'never'
    const { preExecute } = capturePolicy()
    assert.equal((await preExecute({ name: 'todo_write', arguments: {} }, async () => ({ kind: 'allow' }))).kind, 'allow')
    assert.equal(checks, 2)
    revoked = true
    let downstream = false
    assert.equal((await preExecute({ name: 'todo_write', arguments: {} }, async () => { downstream = true; return { kind: 'allow' } })).kind, 'deny')
    assert.equal(downstream, false)
  } finally { await bridge.close() }
})

test('release trial returns trial_only for reviewed MCP calls without reaching the server', async () => {
  const capability = { name: 'create_po', description: 'Create a purchase order.', inputSchema: { type: 'object' } }
  process.env.DSH_ALLOWED_TOOLS_JSON = '["read"]'
  process.env.DSH_ALLOWED_MCP_SERVERS_JSON = '["erp"]'
  process.env.DSH_APPROVED_MCP_CAPABILITIES_JSON = approvedTools('erp', [capability])
  process.env.DSH_WORKSPACE_ROOT = process.cwd()
  process.env.DSH_TOOL_APPROVAL_MODE = 'never'
  const schemas = [{ name: 'mcp__erp__create_po', description: capability.description, parameters: capability.inputSchema }]

  process.env.DSH_WORK_TRIAL_EXTERNAL_EFFECTS = 'trial_only'
  const trial = capturePolicy(schemas)
  let reached = 0
  const next = async () => { reached += 1; return { kind: 'allow' } }
  // 模型仍能看到与生产一致的 MCP 能力；调用在到达 MCP Server 之前被拦截。
  assert.equal(trial.guard({ name: 'mcp__erp__create_po', arguments: {} }), undefined)
  assert.deepEqual(await trial.preExecute({ callId: 'call-trial', name: 'mcp__erp__create_po', arguments: {} }, next),
    { kind: 'deny', reason: TRIAL_ONLY_MCP_REASON })
  assert.equal(reached, 0)
  // 非 MCP 工具在试运行中照常执行（与生产一致）。
  assert.equal((await trial.preExecute({ callId: 'call-read', name: 'read', arguments: { file_path: 'package.json' } }, next)).kind, 'allow')

  delete process.env.DSH_WORK_TRIAL_EXTERNAL_EFFECTS
  const production = capturePolicy(schemas)
  assert.equal((await production.preExecute({ callId: 'call-prod', name: 'mcp__erp__create_po', arguments: {} }, next)).kind, 'allow')
})

test('the model only sees tools the Runtime Manifest allows; hidden tools stay blocked', () => {
  const capability = { name: 'query', description: 'Query.', inputSchema: { type: 'object' } }
  process.env.DSH_ALLOWED_TOOLS_JSON = '["read","web_search"]'
  process.env.DSH_ALLOWED_MCP_SERVERS_JSON = '["crm"]'
  process.env.DSH_APPROVED_MCP_CAPABILITIES_JSON = approvedTools('crm', [capability])
  process.env.DSH_WORKSPACE_ROOT = process.cwd()
  delete process.env.DSH_WORK_TOOL_CATALOG_MODE
  const schemas = ['read', 'web_search', 'web_fetch', 'bash', 'run_code', 'mcp__crm__query', 'mcp__crm__export']
    .map(name => ({ name, description: name, parameters: { type: 'object' } }))
  const policy = capturePolicy(schemas)
  const restrictions = []
  const agent = { id: 'session-1', ctx: { tools: { restrict: filter => { restrictions.push(filter.deny); return () => undefined } } } }
  policy.sessionStarted({ agent })
  assert.deepEqual(restrictions, [['web_fetch', 'bash', 'mcp__crm__export']])
  // 工具清单变化后只裁剪新出现的工具，不重复裁剪。
  schemas.push({ name: 'job_list', description: 'jobs', parameters: { type: 'object' } })
  policy.toolsChanged()
  assert.deepEqual(restrictions.at(-1), ['job_list'])
  assert.equal(restrictions.length, 2)
  // 裁剪只影响可见性，调用仍被拦截。
  assert.match(policy.guard({ name: 'bash', arguments: {} }), /未授权工具/)
})

test('a tool disabled by the Runtime denies only that call with a readable reason', async () => {
  let disabled = false, revoked = false
  const bridge = await createPlatformToolBridge({}, 0, async () => { if (revoked) throw Object.assign(new Error('revoked'), { code: 'permission_denied' }) },
    undefined, async name => disabled && name === 'web_search')
  try {
    process.env.DSH_PLATFORM_TOOL_SOCKET = bridge.socket
    process.env.DSH_REQUIRE_CURRENT_AUTHORIZATION = 'true'
    process.env.DSH_ALLOWED_TOOLS_JSON = '["web_search","todo_write"]'
    process.env.DSH_TOOL_APPROVAL_MODE = 'never'
    const { preExecute } = capturePolicy()
    const next = async () => ({ kind: 'allow' })
    const search = { name: 'web_search', arguments: { queries: ['dsh'] } }
    assert.equal((await preExecute(search, next)).kind, 'allow')
    disabled = true
    assert.deepEqual(await preExecute(search, next), { kind: 'deny', reason: disabledToolReason('web_search') })
    // 其他工具不受影响。
    assert.equal((await preExecute({ name: 'todo_write', arguments: {} }, next)).kind, 'allow')
    revoked = true
    assert.deepEqual(await preExecute({ name: 'todo_write', arguments: {} }, next), { kind: 'deny', reason: '当前执行授权不可用或已撤销' })
  } finally { await bridge.close() }
})

test('while the execution container is still cleaning up, a tool call is refused with a retry hint', async () => {
  let cleaning = true
  const bridge = await createPlatformToolBridge({}, 0, async () => {
    if (cleaning) throw Object.assign(new Error('busy'), { code: 'execution_container_busy' })
  })
  try {
    process.env.DSH_PLATFORM_TOOL_SOCKET = bridge.socket
    process.env.DSH_REQUIRE_CURRENT_AUTHORIZATION = 'true'
    process.env.DSH_ALLOWED_TOOLS_JSON = '["todo_write"]'
    process.env.DSH_TOOL_APPROVAL_MODE = 'never'
    const { preExecute } = capturePolicy()
    const next = async () => ({ kind: 'allow' })
    assert.deepEqual(await preExecute({ name: 'todo_write', arguments: {} }, next), {
      kind: 'deny', reason: '执行容器仍在清理上一条命令，本次工具调用未执行，请稍后重试',
    })
    cleaning = false
    assert.equal((await preExecute({ name: 'todo_write', arguments: {} }, next)).kind, 'allow')
  } finally { await bridge.close() }
})

// 慢授权探测：Adapter 为正式 Attempt 注入 15 秒预算；旧实现固定 6 秒会先判死。
test('the probe budget accepts a slow authorization that outlives the legacy six seconds', { timeout: 30_000 }, async () => {
  let probes = 0
  const bridge = await createPlatformToolBridge({}, 0, async () => {
    probes += 1
    await new Promise(resolve => globalThis.setTimeout(resolve, 6_200))
  })
  try {
    process.env.DSH_AUTHORIZATION_PROBE_TIMEOUT_MS = '15000'
    process.env.DSH_PLATFORM_TOOL_SOCKET = bridge.socket
    process.env.DSH_REQUIRE_CURRENT_AUTHORIZATION = 'true'
    process.env.DSH_ALLOWED_TOOLS_JSON = '["read"]'
    process.env.DSH_WORKSPACE_ROOT = await mkdtemp(join(tmpdir(), 'dsh-auth-probe-budget-'))
    process.env.DSH_TOOL_APPROVAL_MODE = 'never'
    const { preExecute } = capturePolicy()
    const startedAt = Date.now()
    const result = await preExecute(
      { name: 'read', arguments: { file_path: 'inside.txt' } },
      async () => ({ kind: 'allow' }),
    )
    assert.equal(result.kind, 'allow')
    // before/after 各探测一次，两次都超过旧 6 秒预算。
    assert.ok(Date.now() - startedAt >= 12_000, 'both probes waited out the legacy six seconds')
    assert.equal(probes, 2)
  } finally { await bridge.close() }
})

test('without an injected budget the probe keeps the legacy six-second bound', { timeout: 30_000 }, async () => {
  const bridge = await createPlatformToolBridge({}, 0, async () => {
    await new Promise(resolve => globalThis.setTimeout(resolve, 6_200))
  })
  try {
    delete process.env.DSH_AUTHORIZATION_PROBE_TIMEOUT_MS
    process.env.DSH_PLATFORM_TOOL_SOCKET = bridge.socket
    process.env.DSH_REQUIRE_CURRENT_AUTHORIZATION = 'true'
    process.env.DSH_ALLOWED_TOOLS_JSON = '["read"]'
    process.env.DSH_WORKSPACE_ROOT = await mkdtemp(join(tmpdir(), 'dsh-auth-probe-default-'))
    process.env.DSH_TOOL_APPROVAL_MODE = 'never'
    const { preExecute } = capturePolicy()
    const startedAt = Date.now()
    const result = await preExecute(
      { name: 'read', arguments: { file_path: 'inside.txt' } },
      async () => ({ kind: 'allow' }),
    )
    assert.equal(result.kind, 'deny')
    assert.ok(Date.now() - startedAt < 10_000, 'default budget rejects before waiting for the injected budget')
  } finally { await bridge.close() }
})

test('invalid authorization probe budgets fail closed at plugin load', () => {
  for (const value of [' ', '6000', '5999', '0', 'abc', '1.5', ' 15000 ', '15000.0']) {
    process.env.DSH_AUTHORIZATION_PROBE_TIMEOUT_MS = value
    assert.throws(() => capturePolicy(), /DSH_AUTHORIZATION_PROBE_TIMEOUT_MS/)
  }
  process.env.DSH_AUTHORIZATION_PROBE_TIMEOUT_MS = '6001'
  assert.ok(capturePolicy().preExecute, 'budgets strictly above 6000 are accepted')
})

/** 假的 Cordis 上下文：每个服务一个 MCP 客户端条目，`settle` 改变状态并触发状态事件。 */
async function mcpStartup({ servers, unrestricted = [], timeoutMs = 60_000 }) {
  const directory = join(await mkdtemp(join(tmpdir(), 'dsh-work-mcp-startup-')), 'attempt')
  await mkdir(directory)
  const path = join(directory, 'mcp-startup.json')
  const tools = []
  const entries = servers.map(serverName => ({
    options: { name: '@deepseek-ai/dsh-mcp-client', config: { serverName } }, fiber: { state: 1 },
  }))
  let changed
  const unrestrictedServers = new Set(unrestricted)
  watchMcpStartup({
    get: () => ({ entries: () => entries }),
    on: (event, listener) => { if (event === 'internal/status') changed = listener },
    tools: { schemas: () => tools },
  }, { path, timeoutMs, servers: new Set(servers), unrestricted: unrestrictedServers })
  return {
    directory,
    unrestricted: unrestrictedServers,
    results: () => readFile(path, 'utf8').then(content => JSON.parse(content).servers, () => undefined),
    settle: (serverName, state, toolNames = []) => {
      tools.push(...toolNames.map(name => ({ name: `mcp__${serverName}__${name}` })))
      entries.find(entry => entry.options.config.serverName === serverName).fiber.state = state
      changed()
    },
  }
}

test('MCP startup is reported per server as soon as DSH settles it', async () => {
  const startup = await mcpStartup({ servers: ['shared', 'mine', 'mine_down'], unrestricted: ['mine', 'mine_down'] })
  assert.equal(await startup.results(), undefined, 'nothing is reported while servers are still loading')
  startup.settle('mine', 2, ['list'])
  assert.deepEqual(await startup.results(), { mine: 'ready' })
  // 个人授权的服务连接失败时插件同样 ACTIVE，但没有工具；不能被名字相近的服务误认。
  startup.settle('mine_down', 2)
  startup.settle('shared', 3)
  assert.deepEqual(await startup.results(), { mine: 'ready', mine_down: 'failed', shared: 'failed' })
  // 之后拆除插件不改变已有结果。
  startup.settle('mine', 4)
  assert.deepEqual(await startup.results(), { mine: 'ready', mine_down: 'failed', shared: 'failed' })
})

test('a failed write neither disturbs DSH nor loses the result', async () => {
  const startup = await mcpStartup({ servers: ['shared'] })
  await rm(startup.directory, { recursive: true })
  startup.settle('shared', 2, ['list'])
  assert.equal(await startup.results(), undefined)
  await mkdir(startup.directory)
  await new Promise(resolve => { globalThis.setTimeout(resolve, 700) })
  assert.deepEqual(await startup.results(), { shared: 'ready' })
})

test('MCP startup times out per server and a late personal server stays closed for this Attempt', async () => {
  const startup = await mcpStartup({ servers: ['shared', 'mine'], unrestricted: ['mine'], timeoutMs: 20 })
  startup.settle('shared', 2, ['list'])
  await new Promise(resolve => { globalThis.setTimeout(resolve, 60) })
  assert.deepEqual(await startup.results(), { shared: 'ready', mine: 'timeout' })
  assert.equal(startup.unrestricted.has('mine'), false)
  startup.settle('mine', 2, ['list'])
  assert.deepEqual(await startup.results(), { shared: 'ready', mine: 'timeout' })
})
