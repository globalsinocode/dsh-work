import assert from 'node:assert/strict'
import test from 'node:test'

import type { RuntimeManifest } from '../../runtime/runtime-types.ts'
import type { RunRecord } from '../run-types.ts'
import type { AttemptBudget } from './attempt-budget.ts'
import type { AttemptDispatcher } from './attempt-dispatcher.ts'
import type { OrchestrationDependencies } from './orchestration-dependencies.ts'
import { PromptEnhancementEntry, PROMPT_ENHANCEMENT_SYSTEM_PROMPT } from './prompt-enhancement-entry.ts'
import { PROMPT_PREDICTION_SYSTEM_PROMPT } from '../../prompt-enhancement/prompt-prediction.ts'

test('增强和预测分别使用中、低思考程度和独立的系统提示词与时限', async () => {
  let submitted: RuntimeManifest | undefined
  let marked = ''
  const run = {
    id: 'run-enhance-entry', tenantId: 'tenant-dsh-work', taskId: 'task-enhance-entry', sessionId: null,
    requestedBy: 'U00001', idempotencyKey: 'prompt-enhancement:enh-1', status: 'queued', currentAttemptId: null,
    createdAt: '2026-11-30T00:00:00.000Z', updatedAt: '2026-11-30T00:00:00.000Z',
  } satisfies RunRecord
  const deps = {
    runs: { createRun: async () => run },
    models: { resolveDefaultRoute: async () => ({ route_id: 'route', route_key: 'default', provider_key: 'p', provider_type: 'openai-completions', model_key: 'm', base_url: 'https://model.example.com', credential_ref_id: 'cred', trust_level: 'internal' }) },
    operations: { getRuntimePolicy: async () => ({ timeoutSeconds: 60 }) },
    timezone: 'Asia/Shanghai',
  } as unknown as OrchestrationDependencies
  const dispatcher = {
    failUndispatchedRun: async (_run: RunRecord, work: () => Promise<void>) => { await work() },
    principalContextForRun: async () => ({ initiated_by: 'system', executed_as: 'system', disclosure_user_id: 'U00001' }),
    submit: async (_run: RunRecord, manifest: RuntimeManifest) => { submitted = manifest },
  } as unknown as AttemptDispatcher
  const budget = { manifest: async () => ({ scope_task_id: run.taskId, cumulative_limits: { max_duration_ms: null, max_tool_calls: null, max_output_bytes: null }, reservation: { duration_ms: 60_000, tool_calls: 0, output_bytes: 131_072 }, enforcement: { duration: 'hard', tool_calls: 'hard', output_bytes: 'hard', tokens: 'unsupported', cost: 'unsupported' } }) } as unknown as AttemptBudget
  const service = {
    markRunning: async (input: { id: string }) => { marked = input.id },
    onRunTerminal: async () => true,
    assertCurrent: async () => true,
  } as never
  const entry = new PromptEnhancementEntry(deps, dispatcher, budget, service)
  await entry.start({ enhancementId: 'enh-1', userId: 'U00001', workspaceId: 'ws-personal-U00001', draft: '帮我写周报' })

  assert.equal(marked, 'enh-1')
  assert.equal(submitted?.purpose, 'prompt-enhancement')
  assert.deepEqual(submitted?.prompt_enhancement_target, { enhancement_id: 'enh-1', reasoning_effort: 'medium' })
  assert.equal(submitted?.session_id, null)
  assert.equal(submitted?.workspace_id, '')
  assert.equal(submitted?.agent_version_id, null)
  assert.deepEqual(submitted?.skills, [])
  assert.deepEqual(submitted?.tools, [])
  assert.equal(submitted?.agent_configuration.system_prompt, PROMPT_ENHANCEMENT_SYSTEM_PROMPT)
  assert.equal(submitted?.limits.timeout_seconds, 60)
  assert.equal(submitted?.limits.max_tool_calls, 0)
  assert.equal(submitted?.input.message, '帮我写周报')

  await entry.start({ enhancementId: 'prediction-1', userId: 'U00001', workspaceId: 'ws-personal-U00001', draft: '本周进展' })
  assert.deepEqual(submitted?.prompt_enhancement_target, { enhancement_id: 'prediction-1', reasoning_effort: 'low' })
  assert.equal(submitted?.agent_configuration.system_prompt, PROMPT_PREDICTION_SYSTEM_PROMPT)
  assert.equal(submitted?.limits.timeout_seconds, 25)
})

test('提示词增强入口：系统运行启动失败时收敛业务记录并释放槽位', async () => {
  const failed: string[] = []
  const run = {
    id: 'run-enhance-fail', tenantId: 'tenant-dsh-work', taskId: 'task-enhance-fail', sessionId: null,
    requestedBy: 'U00001', idempotencyKey: 'prompt-enhancement:enh-fail', status: 'queued', currentAttemptId: null,
    createdAt: '2026-11-30T00:00:00.000Z', updatedAt: '2026-11-30T00:00:00.000Z',
  } satisfies RunRecord
  const deps = {
    runs: { createRun: async () => run },
    models: { resolveDefaultRoute: async () => ({ routeId: 'route', routeKey: 'default', providerKey: 'deepseek', providerType: 'openai-completions', modelKey: 'deepseek-chat', baseUrl: 'https://model.example.com', credentialRefId: 'credential-deepseek', trustLevel: 'internal' }) },
    operations: { getRuntimePolicy: async () => ({ timeoutSeconds: 60 }) },
    timezone: 'Asia/Shanghai',
  } as unknown as OrchestrationDependencies
  const dispatcher = {
    failUndispatchedRun: async () => { throw new Error('dispatcher unavailable') },
  } as unknown as AttemptDispatcher
  const budget = { manifest: async () => ({}) } as unknown as AttemptBudget
  const service = {
    markRunning: async () => undefined,
    fail: async (input: { id: string }) => { failed.push(input.id) },
    onRunTerminal: async () => true,
    assertCurrent: async () => true,
  } as never
  const entry = new PromptEnhancementEntry(deps, dispatcher, budget, service)
  await assert.rejects(entry.start({ enhancementId: 'enh-fail', userId: 'U00001', workspaceId: 'ws-personal-U00001', draft: '失败' }), /dispatcher unavailable/)
  assert.deepEqual(failed, ['enh-fail'])
})
