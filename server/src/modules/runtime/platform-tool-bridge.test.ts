import assert from 'node:assert/strict'
import { AGENT_CAPABILITIES } from '../../domain/agent-capabilities.ts'
import { builtinTools } from './builtin-tools.ts'
import { request } from 'node:http'
import { test } from 'node:test'

import { stateConflict } from '../../domain/request-errors.ts'
import { platformToolOperationKey, taskOperationParameterDigest } from '../task/postgres-task-repository.ts'
import { createPlatformToolBridge } from './platform-tool-bridge.ts'
import { compileToolContract, toolPreconditionFailed, type PlatformToolContract } from './platform-tool-contract.ts'
import {
  assertPlatformToolPurpose,
  platformToolContracts,
  platformToolsForPurpose,
} from './platform-tool-contracts.ts'

const baseContract: PlatformToolContract = {
  description: 'Test tool.',
  inputSchema: {
    type: 'object', additionalProperties: false,
    properties: { value: { type: 'string', minLength: 1 } }, required: ['value'],
  },
  outputSchema: {
    type: 'object', additionalProperties: false,
    properties: { result: { type: 'string' } }, required: ['result'],
  },
  effect: 'read', retryPolicy: 'safe', concurrencyPolicy: 'concurrent',
  completionSemantics: 'completed', timeoutMs: 1000, maxOutputBytes: 1024,
}

test('memory proposal operation keys are scoped to an Attempt without changing other Task writes', () => {
  const digest = taskOperationParameterDigest({ kind: 'experience', title: '核对经验' })
  assert.equal(platformToolOperationKey('propose_memory', digest, 'attempt-1'),
    platformToolOperationKey('propose_memory', digest, 'attempt-1'))
  assert.notEqual(platformToolOperationKey('propose_memory', digest, 'attempt-1'),
    platformToolOperationKey('propose_memory', digest, 'attempt-2'))
  assert.equal(platformToolOperationKey('python_execute', digest, 'attempt-1'),
    platformToolOperationKey('python_execute', digest, 'attempt-2'))
})

test('platform bridge uses the native local transport name and removes the listener on close', async () => {
  const bridge = await createPlatformToolBridge({ sample: {
    contract: baseContract,
    handler: async input => ({ result: input['value'] }),
  } }, 1)
  const socket = bridge.socket
  try {
    if (process.platform === 'win32') {
      const prefix = '\\\\.\\pipe\\dsh-tool-'
      assert.equal(socket.slice(0, prefix.length), prefix)
      assert.match(socket.slice(prefix.length), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i)
    } else {
      assert.match(socket, /[\\/]dsh-tool-[^\\/]+[\\/]bridge\.sock$/)
    }
    assert.deepEqual(await call(socket, 'sample', { value: 'native transport' }), {
      status: 200,
      body: { result: 'native transport' },
    })
  } finally {
    await bridge.close()
  }
  await assert.rejects(call(socket, 'sample', { value: 'after close' }), error => {
    const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
    return process.platform === 'win32'
      ? code === 'ENOENT' || code === 'ECONNREFUSED'
      : code === 'ENOENT'
  })
})

test('all governed platform tool contracts compile in strict JSON Schema mode', () => {
  for (const contract of Object.values(platformToolContracts)) assert.doesNotThrow(() => compileToolContract(contract))
  assert.equal(platformToolContracts.propose_memory.completionSemantics, 'completed',
    'only the application staging completes; review and publication are separate human actions')
})

test('EX-01 the bridge records each tool request outcome with its typed error code only', async () => {
  const bridge = await createPlatformToolBridge({ sample: {
    contract: baseContract,
    handler: async input => {
      if (input['value'] === 'boom') throw toolPreconditionFailed('前置条件不满足')
      return { result: 'ok' }
    },
  } }, 3)
  try {
    assert.equal((await call(bridge.socket, 'sample', { value: 'a' }, 'call-1')).status, 200)
    assert.equal((await call(bridge.socket, 'sample', { value: 'boom' })).status, 422)
    assert.equal((await call(bridge.socket, 'sample', {}, 'call-3')).status, 422)
    assert.equal((await call(bridge.socket, 'sample', { value: 'a' })).status, 429)
    assert.equal((await call(bridge.socket, 'missing', { value: 'a' })).status, 403)
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(bridge.outcomes(), [
      { toolName: 'sample', callId: 'call-1', errorCode: null },
      { toolName: 'sample', callId: null, errorCode: 'TOOL_PRECONDITION_FAILED' },
      { toolName: 'sample', callId: 'call-3', errorCode: 'TOOL_INPUT_INVALID' },
      { toolName: 'sample', callId: null, errorCode: 'TOOL_CALL_LIMIT_EXCEEDED' },
      { toolName: 'missing', callId: null, errorCode: 'TOOL_PERMISSION_DENIED' },
    ])
    assert.ok(!JSON.stringify(bridge.outcomes()).includes('boom'), 'parameters never reach the outcome summary')
  } finally {
    await bridge.close()
  }
})

test('platform tools are registered once and injected only for their run purpose', () => {
  assert.deepEqual(
    builtinTools.filter(tool => tool.source === 'platform').map(tool => tool.name).sort(),
    Object.keys(platformToolContracts).sort(),
  )
  assert.deepEqual(
    builtinTools.filter(tool => tool.source === 'platform' && tool.assembly === 'runtime').map(tool => tool.name).sort(),
    ['activate_skill', 'propose_memory', 'python_execute', 'verify_artifact'],
  )
  assert.deepEqual(
    platformToolsForPurpose('admin-assistant').map(tool => tool.id).sort(),
    ['inspect_admin_state', 'prepare_admin_action', 'propose_admin_task'],
  )
  assert.deepEqual(
    platformToolsForPurpose('admin-agent-manage').map(tool => tool.id).sort(),
    ['inspect_admin_state', 'prepare_admin_action'],
  )
  assert.deepEqual(platformToolsForPurpose('admin-skill-install'), [
    { id: 'prepare_skill_installation', version: '1.0.0' },
  ])
  assert.deepEqual(platformToolsForPurpose('admin-skill-test'), [])
})

test('prepare_admin_action tells the model which target values each action accepts', () => {
  const schema = platformToolContracts['prepare_admin_action']!.inputSchema as { properties: { changes: { description: string } } }
  const text = schema.properties.changes.description
  assert.match(text, /Target values only[\s\S]*Never pass before\/after pairs/)
  for (const field of ['status', 'systemPrompt', 'schedulingStatus', 'disabledTools', ...AGENT_CAPABILITIES.map(item => item.apiField)]) assert.ok(text.includes(field), field)
})

test('dsh-work platform tools are rejected outside their approved run purpose', () => {
  assert.doesNotThrow(() => assertPlatformToolPurpose({
    purpose: 'admin-assistant',
    tools: [{ id: 'inspect_admin_state', version: '1.0.0' }],
  }))
  assert.doesNotThrow(() => assertPlatformToolPurpose({
    tools: [{ id: 'activate_skill', version: '1.0.0' }],
  }))
  assert.throws(() => assertPlatformToolPurpose({
    purpose: 'admin-agent-manage',
    tools: [{ id: 'propose_admin_task', version: '1.0.0' }],
  }), /不允许用于当前运行用途/)
  assert.throws(() => assertPlatformToolPurpose({
    tools: [{ id: 'inspect_admin_state', version: '1.0.0' }],
  }), /employee/)
  // 知识检索工具（KO9）同样只用于员工个人对话。
  assert.doesNotThrow(() => assertPlatformToolPurpose({ tools: [{ id: 'knowledge_search', version: '1.0.0' }] }))
  for (const purpose of ['agent-release-trial', 'automation', 'agent-routine', 'admin-assistant'] as const) {
    assert.throws(() => assertPlatformToolPurpose({ purpose, tools: [{ id: 'knowledge_search', version: '1.0.0' }] }), /不允许用于当前运行用途/)
  }
  // 推荐工具只用于员工个人对话：无 purpose 放行，任何运行用途都拒绝。
  assert.doesNotThrow(() => assertPlatformToolPurpose({ tools: [{ id: 'recommend_agents', version: '1.0.0' }] }))
  for (const purpose of ['agent-release-trial', 'automation', 'admin-assistant'] as const) {
    assert.throws(() => assertPlatformToolPurpose({ purpose, tools: [{ id: 'list_colleague_agents', version: '1.0.0' }] }), /不允许用于当前运行用途/)
  }
})

test('python output budget accepts the runner maximum after JSON serialization', () => {
  const result = {
    exitCode: 0,
    stdout: '\u0000'.repeat(1_048_576),
    stderr: '\u0000'.repeat(1_048_576),
    artifacts: Array.from({ length: 20 }, (_, index) => ({ name: `${index}-${'x'.repeat(497)}`, size: 10 * 1024 * 1024 })),
  }
  const validators = compileToolContract(platformToolContracts.python_execute)
  assert.equal(validators.output(result), true)
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= platformToolContracts.python_execute.maxOutputBytes)
})

test('authorization probe distinguishes revocation from an unavailable authorization service', async () => {
  let authorization: 'revoked' | 'unavailable' | 'allowed' = 'revoked'
  const bridge = await createPlatformToolBridge({}, 1, async () => {
    if (authorization === 'revoked') throw Object.assign(new Error('revoked'), { code: 'permission_denied' })
    if (authorization === 'unavailable') throw new Error('authorization database unavailable')
  })
  try {
    assert.deepEqual(await probeAuthorization(bridge.socket), {
      status: 403, body: { error: '当前执行授权已撤销' },
    })
    authorization = 'unavailable'
    assert.deepEqual(await probeAuthorization(bridge.socket), {
      status: 503, body: { error: '当前执行授权检查暂不可用' },
    })
    authorization = 'allowed'
    assert.deepEqual(await probeAuthorization(bridge.socket), {
      status: 200, body: { authorized: true },
    })
  } finally { await bridge.close() }
})

test('platform bridge validates input and output with stable error envelopes', async () => {
  let calls = 0
  const bridge = await createPlatformToolBridge({ sample: {
    contract: baseContract,
    handler: async input => { calls++; return input['value'] === 'bad-output' ? { unexpected: true } : { result: input['value'] } },
  } }, 3)
  try {
    assert.deepEqual(await call(bridge.socket, 'sample', { value: 'ok' }), { status: 200, body: { result: 'ok' } })
    const invalidInput = await call(bridge.socket, 'sample', { value: '' })
    assert.equal(invalidInput.status, 422)
    const inputError = requireError(invalidInput.body)
    assert.equal(inputError.code, 'TOOL_INPUT_INVALID')
    assert.match(inputError.message, /工具参数不符合契约/)
    assert.equal(inputError.retryable, false)
    assert.equal(inputError.effect_state, 'not_started')
    assert.equal(calls, 1, '输入无效时不能进入处理器')
    const invalidOutput = await call(bridge.socket, 'sample', { value: 'bad-output' })
    assert.equal(invalidOutput.status, 502)
    assert.equal(requireError(invalidOutput.body).code, 'TOOL_OUTPUT_INVALID')
    const overLimit = await call(bridge.socket, 'sample', { value: 'over-limit' })
    assert.equal(overLimit.status, 429)
    assert.equal(requireError(overLimit.body).code, 'TOOL_CALL_LIMIT_EXCEEDED')
    assert.equal(calls, 2, '超过调用上限时不能进入处理器')
  } finally { await bridge.close() }
})

test('platform bridge decodes UTF-8 text split across request chunks', async () => {
  const bridge = await createPlatformToolBridge({ sample: {
    contract: baseContract,
    handler: async input => ({ result: input['value'] }),
  } }, 3)
  try {
    assert.deepEqual(await callInTwoChunks(bridge.socket, 'sample', { value: '生产计划' }, '产'), { status: 200, body: { result: '生产计划' } })
  } finally { await bridge.close() }
})

test('platform bridge distinguishes authorization, safe read timeout and unknown write result', async () => {
  const waitForever = async (_input: Record<string, unknown>, signal: AbortSignal) => {
    await new Promise<void>((_resolve, reject) => signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true }))
    return { result: 'never' }
  }
  let authorization: 'revoked' | 'unavailable' | 'allowed' = 'revoked'
  const bridge = await createPlatformToolBridge({
    read: { contract: { ...baseContract, timeoutMs: 10 }, handler: waitForever },
    write: { contract: { ...baseContract, effect: 'write', retryPolicy: 'never', concurrencyPolicy: 'serialized', timeoutMs: 10 }, handler: waitForever },
  }, 4, async () => {
    if (authorization === 'revoked') throw Object.assign(new Error('revoked'), { code: 'permission_denied' })
    if (authorization === 'unavailable') throw new Error('authorization database unavailable')
  })
  try {
    const denied = await call(bridge.socket, 'read', { value: 'x' })
    assert.equal(denied.status, 403)
    assert.equal(requireError(denied.body).code, 'TOOL_PERMISSION_DENIED')
    authorization = 'unavailable'
    const unavailable = await call(bridge.socket, 'read', { value: 'x' })
    assert.deepEqual(requireError(unavailable.body), {
      code: 'TOOL_AUTHORIZATION_UNAVAILABLE', message: '当前工具授权检查暂不可用，工具未执行',
      retryable: true, effect_state: 'not_started',
    })
    authorization = 'allowed'
    const readTimeout = await call(bridge.socket, 'read', { value: 'x' })
    assert.deepEqual(requireError(readTimeout.body), {
      code: 'TOOL_TIMEOUT', message: '工具调用超时', retryable: true, effect_state: 'not_started',
    })
    const writeTimeout = await call(bridge.socket, 'write', { value: 'x' })
    const writeError = requireError(writeTimeout.body)
    assert.equal(writeError.code, 'TOOL_RESULT_UNKNOWN')
    assert.equal(writeError.retryable, false)
    assert.equal(writeError.effect_state, 'unknown')
  } finally { await bridge.close() }
})

test('write completion stays unknown when the post-effect authorization check is unavailable', async () => {
  let checks = 0
  let calls = 0
  const bridge = await createPlatformToolBridge({ write: {
    contract: { ...baseContract, effect: 'write', retryPolicy: 'never', concurrencyPolicy: 'serialized' },
    handler: async input => { calls++; return { result: input['value'] } },
  } }, 1, async () => {
    checks++
    if (checks === 2) throw new Error('authorization database unavailable')
  })
  try {
    const response = await call(bridge.socket, 'write', { value: 'x' })
    assert.equal(response.status, 503)
    assert.deepEqual(requireError(response.body), {
      code: 'TOOL_AUTHORIZATION_UNAVAILABLE',
      message: '工具执行后授权复核暂不可用，写入效果可能已发生；核对实际效果后再决定后续操作',
      retryable: false,
      effect_state: 'unknown',
    })
    assert.equal(calls, 1)
  } finally { await bridge.close() }
})

test('platform bridge rejects overlapping serialized calls before the second effect starts', async () => {
  let release!: () => void
  let calls = 0
  const gate = new Promise<void>(resolve => { release = resolve })
  const bridge = await createPlatformToolBridge({ write: {
    contract: { ...baseContract, effect: 'write', retryPolicy: 'never', concurrencyPolicy: 'serialized' },
    handler: async input => { calls++; await gate; return { result: input['value'] } },
  } }, 2)
  try {
    const first = call(bridge.socket, 'write', { value: 'first' })
    await waitFor(() => calls === 1)
    const conflicting = await call(bridge.socket, 'write', { value: 'second' })
    assert.equal(conflicting.status, 409)
    assert.deepEqual(requireError(conflicting.body), {
      code: 'TOOL_CONFLICT', message: '该工具已有调用正在执行，请等待结果后再调用', retryable: false, effect_state: 'not_started',
    })
    assert.equal(calls, 1)
    release()
    assert.deepEqual(await first, { status: 200, body: { result: 'first' } })
  } finally {
    release()
    await bridge.close()
  }
})

test('platform bridge preserves governed conflict and unavailable failures', async () => {
  const bridge = await createPlatformToolBridge({
    conflict: {
      contract: { ...baseContract, effect: 'write', retryPolicy: 'never', concurrencyPolicy: 'serialized' },
      handler: async () => { throw Object.assign(new Error('版本已变化'), { status: 409, code: 'VERSION_CONFLICT' }) },
    },
    unavailable: {
      contract: baseContract,
      handler: async () => { throw Object.assign(new Error('依赖暂不可用'), { status: 503, code: 'DEPENDENCY_UNAVAILABLE' }) },
    },
  }, 2)
  try {
    const conflict = requireError((await call(bridge.socket, 'conflict', { value: 'x' })).body)
    assert.equal(conflict.code, 'VERSION_CONFLICT')
    assert.equal(conflict.effect_state, 'unknown')
    assert.equal(conflict.retryable, false)
    const unavailable = requireError((await call(bridge.socket, 'unavailable', { value: 'x' })).body)
    assert.equal(unavailable.code, 'DEPENDENCY_UNAVAILABLE')
    assert.equal(unavailable.effect_state, 'not_started')
    assert.equal(unavailable.retryable, true)
  } finally { await bridge.close() }
})

test('platform bridge marks write failures after handler start as an unknown effect', async () => {
  let checks = 0
  const writeContract = { ...baseContract, effect: 'write' as const, retryPolicy: 'never' as const, concurrencyPolicy: 'serialized' as const }
  const bridge = await createPlatformToolBridge({
    invalid_output: { contract: writeContract, handler: async () => ({ unexpected: true }) },
    failed: { contract: writeContract, handler: async () => { throw new Error('after write') } },
    revoked_after: { contract: writeContract, handler: async input => ({ result: input['value'] }) },
  }, 3, async () => {
    checks++
    if (checks === 5) throw Object.assign(new Error('revoked after execution'), { code: 'permission_denied' })
  })
  try {
    const invalid = requireError((await call(bridge.socket, 'invalid_output', { value: 'x' })).body)
    assert.equal(invalid.code, 'TOOL_OUTPUT_INVALID')
    assert.equal(invalid.effect_state, 'unknown')
    const failed = requireError((await call(bridge.socket, 'failed', { value: 'x' })).body)
    assert.equal(failed.code, 'TOOL_RESULT_UNKNOWN')
    assert.equal(failed.effect_state, 'unknown')
    const revoked = requireError((await call(bridge.socket, 'revoked_after', { value: 'x' })).body)
    assert.equal(revoked.code, 'TOOL_PERMISSION_DENIED')
    assert.equal(revoked.effect_state, 'unknown')
  } finally { await bridge.close() }
})

test('platform bridge preserves caller-correctable write preconditions', async () => {
  const bridge = await createPlatformToolBridge({ write: {
    contract: { ...baseContract, effect: 'write', retryPolicy: 'never', concurrencyPolicy: 'serialized' },
    handler: async () => { throw toolPreconditionFailed('执行 Python 前必须先激活对应 Skill') },
  } }, 1)
  try {
    const response = await call(bridge.socket, 'write', { value: 'x' })
    assert.equal(response.status, 422)
    assert.deepEqual(requireError(response.body), {
      code: 'TOOL_PRECONDITION_FAILED',
      message: '执行 Python 前必须先激活对应 Skill',
      retryable: false,
      effect_state: 'not_started',
    })
  } finally { await bridge.close() }
})

test('timeout waits until an aborting handler finishes cleanup', async () => {
  let cleaned = false
  const bridge = await createPlatformToolBridge({
    read: {
      contract: { ...baseContract, timeoutMs: 20 },
      handler: async (_input, signal) => {
        await new Promise<void>(resolve => {
          if (signal.aborted) resolve()
          else signal.addEventListener('abort', () => resolve(), { once: true })
        })
        await new Promise(resolve => setTimeout(resolve, 50))
        cleaned = true
        throw new DOMException('Aborted', 'AbortError')
      },
    },
  }, 1)
  try {
    const timedOut = requireError((await call(bridge.socket, 'read', { value: 'x' })).body)
    assert.equal(cleaned, true)
    assert.equal(timedOut.code, 'TOOL_TIMEOUT')
    assert.equal(timedOut.effect_state, 'not_started')
  } finally { await bridge.close() }
})

test('timeout reports sandbox cleanup failure instead of a generic timeout', async () => {
  const bridge = await createPlatformToolBridge({
    write: {
      contract: { ...baseContract, effect: 'write', retryPolicy: 'never', timeoutMs: 20 },
      handler: async (_input, signal) => {
        await new Promise<void>(resolve => {
          if (signal.aborted) resolve()
          else signal.addEventListener('abort', () => resolve(), { once: true })
        })
        throw stateConflict('Python 沙箱容器清理失败，容器可能仍在运行：dsh-py-test')
      },
    },
  }, 1)
  try {
    const failed = requireError((await call(bridge.socket, 'write', { value: 'x' })).body)
    assert.equal(failed.code, 'state_conflict')
    assert.match(failed.message, /清理失败/)
    assert.equal(failed.effect_state, 'unknown')
    assert.equal(failed.retryable, false)
  } finally { await bridge.close() }
})

test('serialized lock remains held after timeout until the underlying write handler settles', async () => {
  let release!: () => void
  let calls = 0
  let firstSettled = false
  const gate = new Promise<void>(resolve => { release = resolve })
  const bridge = await createPlatformToolBridge({ write: {
    contract: { ...baseContract, effect: 'write', retryPolicy: 'never', concurrencyPolicy: 'serialized', timeoutMs: 10 },
    handler: async input => {
      calls++
      if (calls === 1) {
        await gate // Deliberately ignores AbortSignal to exercise fail-closed locking.
        firstSettled = true
      }
      return { result: input['value'] }
    },
  } }, 3)
  try {
    const timedOut = requireError((await call(bridge.socket, 'write', { value: 'first' })).body)
    assert.equal(timedOut.code, 'TOOL_RESULT_UNKNOWN')
    const conflicting = requireError((await call(bridge.socket, 'write', { value: 'second' })).body)
    assert.equal(conflicting.code, 'TOOL_CONFLICT')
    assert.equal(calls, 1)
    release()
    await waitFor(() => firstSettled)
    assert.deepEqual(await call(bridge.socket, 'write', { value: 'third' }), {
      status: 200, body: { result: 'third' },
    })
  } finally {
    release()
    await bridge.close()
  }
})

test('PF-01 write operations persist completion and replay the receipt without a second side effect', async () => {
  let calls = 0
  let stored: import('./platform-tool-bridge.ts').PlatformToolOperationRecord | undefined
  const bridge = await createPlatformToolBridge({ write: {
    contract: { ...baseContract, effect: 'write', retryPolicy: 'verify-first' },
    async handler(input) { calls += 1; return { result: input['value'] } },
  } }, 3, undefined, {
    async begin() {
      if (stored) return { ...stored, execute: false }
      stored = { id: 'operation-1', status: 'accepted', receipt: {}, errorCode: null, execute: true }
      return stored
    },
    async resolve(input) {
      stored = { id: input.operationId, status: input.status, receipt: input.receipt, errorCode: input.errorCode ?? null, execute: false }
    },
  })
  try {
    assert.deepEqual(await call(bridge.socket, 'write', { value: 'once' }, 'call-1'), {
      status: 200, body: { result: 'once' },
    })
    assert.deepEqual(await call(bridge.socket, 'write', { value: 'once' }, 'call-2'), {
      status: 200, body: { result: 'once' },
    })
    assert.equal(calls, 1)
    assert.equal(stored?.status, 'completed')
  } finally {
    await bridge.close()
  }
})

test('a write whose Attempt ends while it is being registered is recorded as not executed', async () => {
  let calls = 0
  let registering!: () => void
  let finishRegistration!: () => void
  const registrationStarted = new Promise<void>(resolve => { registering = resolve })
  const registrationGate = new Promise<void>(resolve => { finishRegistration = resolve })
  const resolved: Array<{ status: string; errorCode?: string }> = []
  const bridge = await createPlatformToolBridge({ write: {
    contract: { ...baseContract, effect: 'write', retryPolicy: 'never' },
    async handler(input) { calls += 1; return { result: input['value'] } },
  } }, 3, undefined, {
    async begin() {
      registering()
      await registrationGate
      return { id: 'operation-late', status: 'accepted' as const, receipt: {}, errorCode: null, execute: true }
    },
    async resolve(input) { resolved.push({ status: input.status, errorCode: input.errorCode }) },
  })
  try {
    const pending = call(bridge.socket, 'write', { value: 'late' }, 'call-late')
    await registrationStarted
    bridge.abort()
    finishRegistration()
    assert.equal(requireError((await pending).body).code, 'TOOL_PERMISSION_DENIED')
    assert.equal(calls, 0)
    assert.deepEqual(resolved, [{ status: 'failed', errorCode: 'TOOL_PERMISSION_DENIED' }])
  } finally {
    finishRegistration()
    await bridge.close()
  }
})

test('PF-01 asynchronous writes remain accepted after acknowledgement and cannot execute twice', async () => {
  let calls = 0
  let stored: import('./platform-tool-bridge.ts').PlatformToolOperationRecord | undefined
  const bridge = await createPlatformToolBridge({ write: {
    contract: { ...baseContract, effect: 'write', retryPolicy: 'verify-first', completionSemantics: 'accepted' },
    async handler(input) { calls += 1; return { result: input['value'] } },
  } }, 2, undefined, {
    async begin() {
      if (stored) return { ...stored, execute: false }
      stored = { id: 'operation-async', status: 'accepted', receipt: {}, errorCode: null, execute: true }
      return stored
    },
    async resolve(input) {
      stored = { id: input.operationId, status: input.status, receipt: input.receipt, errorCode: input.errorCode ?? null, execute: false }
    },
  })
  try {
    assert.deepEqual(await call(bridge.socket, 'write', { value: 'queued' }, 'call-1'), {
      status: 200, body: { result: 'queued' },
    })
    assert.equal(stored?.status, 'accepted')
    assert.deepEqual(stored?.receipt, { result: { result: 'queued' } })
    const repeated = await call(bridge.socket, 'write', { value: 'queued' }, 'call-2')
    assert.equal(repeated.status, 409)
    assert.equal(requireError(repeated.body).code, 'TOOL_OPERATION_IN_PROGRESS')
    assert.equal(calls, 1)
    assert.equal(stored?.status, 'accepted', 'duplicate delivery must not corrupt the pending operation')
  } finally {
    await bridge.close()
  }
})

interface ToolHttpBody {
  result?: string
  error?: { code: string; message: string; retryable: boolean; effect_state: string }
}

function requireError(body: ToolHttpBody): NonNullable<ToolHttpBody['error']> {
  assert.ok(body.error)
  return body.error
}

function call(socketPath: string, tool: string, input: unknown, callId?: string): Promise<{ status: number; body: ToolHttpBody }> {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(input)
    const req = request({ socketPath, path: `/tools/${tool}`, method: 'POST', headers: {
      'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body),
      ...(callId ? { 'X-DSH-Tool-Call-ID': callId } : {}),
    } }, response => {
      let text = ''
      response.setEncoding('utf8')
      response.on('data', chunk => { text += chunk })
      response.on('end', () => resolve({ status: response.statusCode ?? 0, body: JSON.parse(text) as ToolHttpBody }))
      response.on('error', reject)
    })
    req.on('error', reject)
    req.end(body)
  })
}

/** Sends the JSON body as two separate writes, cut inside the UTF-8 bytes of `splitInside`. */
function callInTwoChunks(socketPath: string, tool: string, input: unknown, splitInside: string): Promise<{ status: number; body: ToolHttpBody }> {
  return new Promise((resolve, reject) => {
    const body = Buffer.from(JSON.stringify(input))
    const cut = body.indexOf(Buffer.from(splitInside)) + 1
    const req = request({ socketPath, path: `/tools/${tool}`, method: 'POST', headers: {
      'Content-Type': 'application/json', 'Content-Length': body.length,
    } }, response => {
      let text = ''
      response.setEncoding('utf8')
      response.on('data', chunk => { text += chunk })
      response.on('end', () => resolve({ status: response.statusCode ?? 0, body: JSON.parse(text) as ToolHttpBody }))
      response.on('error', reject)
    })
    req.on('error', reject)
    req.flushHeaders()
    req.write(body.subarray(0, cut), () => { setTimeout(() => req.end(body.subarray(cut)), 20) })
  })
}

function probeAuthorization(socketPath: string): Promise<{
  status: number
  body: { authorized?: boolean; error?: string }
}> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path: '/authorize-execution', method: 'POST' }, response => {
      let text = ''
      response.setEncoding('utf8')
      response.on('data', chunk => { text += chunk })
      response.on('end', () => resolve({
        status: response.statusCode ?? 0,
        body: JSON.parse(text) as { authorized?: boolean; error?: string },
      }))
      response.on('error', reject)
    })
    req.on('error', reject)
    req.end()
  })
}

async function waitFor(predicate: () => boolean) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 1))
  }
  throw new Error('condition was not reached')
}

test('python_execute writes only the Attempt workspace: no Task operation record, every call runs the script', async () => {
  assert.equal(platformToolContracts.python_execute.writeScope, 'attempt-workspace')
  let runs = 0, begun = 0
  let data = 'v1'
  const operations = {
    async begin() { begun += 1; return { id: 'operation-python', status: 'completed' as const, receipt: { result: { exitCode: 0, stdout: 'stale', stderr: '', artifacts: [] } }, errorCode: null, execute: false } },
    async resolve() { throw new Error('python_execute must not resolve a Task operation') },
  }
  const bridgeFor = () => createPlatformToolBridge({ python_execute: {
    contract: platformToolContracts.python_execute,
    async handler() { runs += 1; return { exitCode: 0, stdout: `total from ${data}`, stderr: '', artifacts: [] } },
  } }, 5, undefined, operations)
  const input = { skill: 'report', entry: 'scripts/sum.py', args: [] }
  const first = await bridgeFor()
  try {
    assert.equal(((await call(first.socket, 'python_execute', input, 'call-1')).body as { stdout?: string }).stdout, 'total from v1')
    data = 'v2' // e.g. the model edits the input with bash, then reruns the same script
    assert.equal(((await call(first.socket, 'python_execute', input, 'call-2')).body as { stdout?: string }).stdout, 'total from v2')
  } finally {
    await first.close()
  }
  // A Run retry keeps the Task but gets a new Attempt and a fresh workspace: the script must run again.
  const retry = await bridgeFor()
  try {
    assert.equal(((await call(retry.socket, 'python_execute', input, 'call-3')).body as { stdout?: string }).stdout, 'total from v2')
  } finally {
    await retry.close()
  }
  assert.equal(runs, 3)
  assert.equal(begun, 0)
})

test('activate_skill only writes Attempt state: a retried Attempt activates again instead of replaying a receipt', async () => {
  assert.equal(platformToolContracts.activate_skill.writeScope, 'attempt-workspace')
  let activations = 0, begun = 0
  const operations = {
    async begin() { begun += 1; return { id: 'operation-activate', status: 'completed' as const, receipt: { result: {} }, errorCode: null, execute: false } },
    async resolve() { throw new Error('activate_skill must not resolve a Task operation') },
  }
  const activated = { id: 'skill-report', name: 'report', version: '1.0.0', instructions: '按说明运行脚本汇总表格。', resourceDirectory: null, dependencies: [], pythonEntries: [], contentSha256: 'a'.repeat(64) }
  for (const callId of ['call-1', 'call-retry']) {
    const bridge = await createPlatformToolBridge({ activate_skill: {
      contract: platformToolContracts.activate_skill,
      async handler() { activations += 1; return activated },
    } }, 5, undefined, operations)
    try {
      assert.equal((await call(bridge.socket, 'activate_skill', { name: 'report' }, callId)).status, 200)
    } finally {
      await bridge.close()
    }
  }
  assert.equal(activations, 2)
  assert.equal(begun, 0)
})
