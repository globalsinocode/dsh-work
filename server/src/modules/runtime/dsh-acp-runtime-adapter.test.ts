import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { AcpJsonRpcClient, buildAcpChildEnvironment } from './acp-json-rpc-client.ts'
import { DshAcpRuntimeAdapter } from './dsh-acp-runtime-adapter.ts'
import { createPlatformToolBridge } from './platform-tool-bridge.ts'
import type { PlatformToolContract } from './platform-tool-contract.ts'
import type { RuntimeManifest } from './runtime-types.ts'

const contract: PlatformToolContract = {
  description: 'Echo a value.',
  inputSchema: {
    type: 'object', additionalProperties: false,
    properties: { value: { type: 'string', minLength: 1 } }, required: ['value'],
  },
  outputSchema: {
    type: 'object', additionalProperties: false,
    properties: { result: { type: 'string' } }, required: ['result'],
  },
  effect: 'read', retryPolicy: 'safe', concurrencyPolicy: 'concurrent',
  completionSemantics: 'completed', timeoutMs: 1_000, maxOutputBytes: 1_024,
}

const adapterBridgeCallingWorker = String.raw`
const { request } = require('node:http')
const { createInterface } = require('node:readline')
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
lines.on('line', line => {
  const message = JSON.parse(line)
  if (message.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } }) + '\n')
  } else if (message.method === 'session/new') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { sessionId: 'bridge-session' } }) + '\n')
  } else if (message.method === 'session/prompt') {
    const body = JSON.stringify({ value: 'adapter child process' })
    const req = request({ socketPath: process.env.DSH_PLATFORM_TOOL_SOCKET, path: '/tools/inspect_admin_state', method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, response => {
      let output = ''
      response.setEncoding('utf8')
      response.on('data', chunk => { output += chunk })
      response.on('end', () => {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'bridge-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: output } } } }) + '\n')
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { stopReason: 'end_turn' } }) + '\n')
      })
    })
    req.end(body)
  }
})
`

const bridgeCallingWorker = String.raw`
const { request } = require('node:http')
const { createInterface } = require('node:readline')
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
lines.on('line', line => {
  const message = JSON.parse(line)
  if (message.method !== 'initialize') return
  const body = JSON.stringify({ value: 'child process' })
  const req = request({
    socketPath: process.env.DSH_PLATFORM_TOOL_SOCKET,
    path: '/tools/sample', method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
  }, response => {
    let output = ''
    response.setEncoding('utf8')
    response.on('data', chunk => { output += chunk })
    response.on('end', () => process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: message.id,
      result: {
        protocolVersion: 1,
        bridgeSocket: process.env.DSH_PLATFORM_TOOL_SOCKET,
        bridgeStatus: response.statusCode,
        bridgeBody: JSON.parse(output),
      },
    }) + '\n'))
  })
  req.on('error', error => {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: error.message } }) + '\n')
  })
  req.end(body)
})
`

test('runtime adapter injects its bridge path into the ACP child and the child can call it', { timeout: 15_000 }, async () => {
  const runtimeRoot = await mkdtemp(join(tmpdir(), 'dsh-adapter-bridge-'))
  const adapter = new DshAcpRuntimeAdapter({
    runtimeId: 'runtime-adapter-bridge', runtimeRoot, dshRepository: process.cwd(), setupTimeoutMs: 5_000,
    process: { command: process.execPath, args: ['-e', adapterBridgeCallingWorker], cwd: process.cwd() },
    inspectAdminState: async input => ({ received: input['value'] }),
  })
  const manifest: RuntimeManifest = {
    manifest_version: '1.0', run_id: 'run-adapter-bridge', attempt_id: 'attempt-adapter-bridge',
    task_id: 'task-adapter-bridge', session_id: 'session-adapter-bridge', workspace_id: 'workspace-adapter-bridge',
    agent_version_id: 'agent-adapter-bridge', purpose: 'admin-assistant',
    agent_configuration: { system_prompt: 'Use the platform inspection tool.', skill_instructions: [] },
    user_context: { user_id: 'user-1', tenant_id: 'tenant-1', role_ids: ['admin'] },
    permission_policy: { approval_mode: 'never', network_policy: 'deny', write_policy: 'workspace_only' },
    skills: [], tools: [{ id: 'inspect_admin_state', version: '1.0.0' }], data_scopes: [], knowledge_context: [],
    model_route_id: null, input: { message: 'inspect', file_mounts: [] },
    budget: { scope_task_id: 'task-adapter-bridge', cumulative_limits: { max_duration_ms: null, max_tool_calls: null, max_output_bytes: null }, reservation: { duration_ms: 5_000, tool_calls: 1, output_bytes: 1_024 }, enforcement: { duration: 'hard', tool_calls: 'hard', output_bytes: 'hard', tokens: 'unsupported', cost: 'unsupported' } },
    limits: { timeout_seconds: 5, max_output_bytes: 1_024, max_tool_calls: 1 },
    created_at: '2026-12-01T00:00:00.000Z', trace_id: 'trace-adapter-bridge',
  }
  try {
    const result = await (await adapter.execute(manifest)).done
    assert.equal(result.status, 'completed', result.errorMessage ?? undefined)
  } finally {
    try {
      await adapter.close()
    } finally {
      await rm(runtimeRoot, { recursive: true, force: true })
    }
  }
})

test('ACP child environment preserves the platform bridge transport path verbatim', () => {
  const socket = process.platform === 'win32'
    ? String.raw`\\.\pipe\dsh-tool-11111111-1111-4111-8111-111111111111`
    : '/tmp/dsh-tool-regression/bridge.sock'
  assert.equal(buildAcpChildEnvironment({ DSH_PLATFORM_TOOL_SOCKET: socket })['DSH_PLATFORM_TOOL_SOCKET'], socket)
})

test('ACP child inherits and calls the real platform tool bridge transport', { timeout: 15_000 }, async () => {
  const bridge = await createPlatformToolBridge({ sample: {
    contract,
    handler: async input => ({ result: `called by ${input['value']}` }),
  } }, 1)
  let client: AcpJsonRpcClient | undefined
  let testFailure: unknown
  try {
    client = AcpJsonRpcClient.launch({
      command: process.execPath,
      args: ['-e', bridgeCallingWorker],
      cwd: process.cwd(),
      env: { DSH_PLATFORM_TOOL_SOCKET: bridge.socket },
    }, {
      onSessionUpdate: () => undefined,
      onPermissionRequest: async () => ({ outcome: { outcome: 'cancelled' } }),
    })
    const initialized = await client.initialize()
    assert.equal(initialized['bridgeSocket'], bridge.socket)
    assert.equal(initialized['bridgeStatus'], 200)
    assert.deepEqual(initialized['bridgeBody'], { result: 'called by child process' })
  } catch (error) {
    testFailure = error
  }
  const cleanup = await Promise.allSettled([client?.close(), bridge.close()])
  const cleanupFailures = cleanup.flatMap(result => result.status === 'rejected' ? [result.reason] : [])
  if (testFailure !== undefined || cleanupFailures.length) {
    throw new AggregateError([...(testFailure === undefined ? [] : [testFailure]), ...cleanupFailures], 'ACP child bridge regression failed')
  }
})
