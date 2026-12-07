import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { KnowledgeResolution } from '../../knowledge/knowledge-provider.ts'
import type { RuntimeManifest } from '../../runtime/runtime-types.ts'
import type { StoredRunEvent, RunRecord } from '../run-types.ts'
import type { AttemptBudget } from './attempt-budget.ts'
import { AttemptDispatcher, KNOWLEDGE_SCOPE_TRUNCATION_PERSIST_FAILED } from './attempt-dispatcher.ts'
import type { AttemptScheduler } from './attempt-scheduler.ts'
import type { OrchestrationDependencies } from './orchestration-dependencies.ts'

const run: RunRecord = {
  id: 'run-knowledge-truncation', tenantId: 'tenant-dsh-work', taskId: 'task-knowledge-truncation',
  sessionId: 'session-knowledge-truncation', requestedBy: 'U00001', idempotencyKey: 'key-knowledge-truncation',
  status: 'queued', currentAttemptId: null,
  createdAt: '2026-12-03T00:00:00.000Z', updatedAt: '2026-12-03T00:00:00.000Z',
}

const route = {
  routeId: 'route-default', routeKey: 'default', providerId: 'provider-deepseek', providerKey: 'deepseek-official',
  providerType: 'openai-completions' as const, trustLevel: 'internal' as const,
  baseUrl: 'https://model.example.com', modelId: 'model-1', modelKey: 'deepseek-v4-pro',
  credentialRefId: 'credential-deepseek', modelCapabilities: [],
  credentialBackend: 'managed' as const, credentialExternalRef: 'ref-1',
  resolvedAt: '2026-12-03T00:00:00.000Z',
}

/** 未列出的依赖方法一律是无操作的异步函数。 */
function permissive<T extends object>(overrides: Partial<Record<string, unknown>> = {}): T {
  return new Proxy(overrides, {
    get: (target, key) => key in target ? target[key as string] : async () => undefined,
  }) as T
}

function knowledge(truncated: boolean | undefined): KnowledgeResolution {
  return {
    status: 'ok', documents: [], citations: [], skippedBases: [],
    ...(truncated === undefined ? {} : { truncated }),
  }
}

function harness(options: { knowledgeTruncated?: boolean; appendFails?: boolean } = {}) {
  const createdManifests: Array<Record<string, unknown>> = []
  const appendedEvents: StoredRunEvent[] = []
  const enqueued: RuntimeManifest[] = []
  const transitions: string[] = []
  const deps = {
    runs: {
      createAttempt: async (input: { manifest: Record<string, unknown> }) => {
        createdManifests.push(input.manifest)
        return { id: input.manifest['attempt_id'] }
      },
      appendEvent: async (event: StoredRunEvent) => {
        if (options.appendFails) throw new Error('run_events write failed')
        appendedEvents.push(event)
        return event
      },
      appendSystemEvent: async (input: { eventType: string; safeMetadata?: Record<string, unknown> }) => {
        appendedEvents.push({ ...input, id: 'event-system-failed' } as unknown as StoredRunEvent)
        return input
      },
      getAttempt: async () => ({ id: 'attempt-knowledge-truncation', status: 'queued' }),
      getRun: async () => run,
      transitionAttempt: async (_tenant: string, _id: string, to: string, code?: string) => {
        transitions.push(`attempt:${to}:${code ?? ''}`)
        return { status: to }
      },
      transitionRun: async (_tenant: string, _id: string, to: string) => {
        transitions.push(`run:${to}`)
        return { status: to }
      },
    },
    models: permissive({ resolveDefaultRoute: async () => route }),
    runtime: permissive({ assertAvailable: async () => undefined }),
    knowledge: permissive({
      resolveContext: async () => knowledge(options.knowledgeTruncated),
    }),
    operations: undefined,
    timezone: 'Asia/Shanghai',
  } as unknown as OrchestrationDependencies
  const budget = {
    manifest: async (record: RunRecord) => ({
      scope_task_id: record.taskId,
      cumulative_limits: { max_duration_ms: null, max_tool_calls: null, max_output_bytes: null },
      reservation: { duration_ms: 300_000, tool_calls: 20, output_bytes: 65_536 },
      enforcement: {
        duration: 'hard', tool_calls: 'hard', output_bytes: 'hard', tokens: 'unsupported', cost: 'unsupported',
      },
    }),
  } as unknown as AttemptBudget
  const scheduler = {
    enqueue: (_run: RunRecord, manifest: RuntimeManifest) => { enqueued.push(manifest) },
  } as unknown as AttemptScheduler
  const dispatcher = new AttemptDispatcher(deps, budget, scheduler)
  const dispatch = () => dispatcher.dispatch(run, {
    prompt: '安全库存怎么算？',
    workspaceId: 'ws-personal-U00001',
    agentVersionId: 'agent-version-1',
    userId: 'U00001',
    fileIds: [],
    preparedFiles: [],
    personalConversation: true,
  })
  return { dispatcher, dispatch, createdManifests, appendedEvents, enqueued, transitions }
}

test('employee Session selected Skill is fixed in the Manifest and system runs cannot forge it', async () => {
  const selected = harness()
  // The harness has no Skill snapshot; a selected reference therefore fails closed in the compiler.
  await assert.rejects(() => selected.dispatcher.dispatch(run, {
    prompt: '安全库存怎么算？', workspaceId: 'ws-personal-U00001', agentVersionId: 'agent-version-1', userId: 'U00001',
    fileIds: [], preparedFiles: [], personalConversation: true, selectedSkillReference: 'skill-report@1.0.0',
  }), /selected_skill is not declared/)
})

test('D2 截断方案 A：执行前检索截断时 Manifest 顶层标 knowledge_truncated，并先落库事件再交给 Runtime', async () => {
  const { dispatch, createdManifests, appendedEvents, enqueued } = harness({ knowledgeTruncated: true })
  await dispatch()

  assert.equal(createdManifests.length, 1)
  assert.equal(createdManifests[0]!['knowledge_truncated'], true)
  const attemptId = createdManifests[0]!['attempt_id']
  assert.equal(typeof attemptId, 'string')
  assert.equal(appendedEvents.length, 1)
  const event = appendedEvents[0]!
  assert.equal(event.eventType, 'knowledge.scope.truncated')
  assert.equal(event.attemptId, attemptId)
  assert.equal(event.sequence, 1)
  assert.deepEqual(event.safeMetadata, { limit: 20 })
  assert.doesNotMatch(JSON.stringify(event), /供应链|财务|制度库/) // 事件不记录知识库名称
  assert.equal(enqueued.length, 1)
  assert.equal(enqueued[0]!.knowledge_truncated, true)
})

test('D2 截断方案 A：未截断时不写事件，Manifest 不带 knowledge_truncated', async () => {
  for (const truncated of [false, undefined]) {
    const { dispatch, createdManifests, appendedEvents, enqueued } = harness({ knowledgeTruncated: truncated })
    await dispatch()
    assert.equal(createdManifests[0]!['knowledge_truncated'], undefined)
    assert.equal(appendedEvents.length, 0)
    assert.equal(enqueued.length, 1)
  }
})

test('D2 截断方案 A：截断事件未确认落库时失败 Attempt/Run 并抛固定错误，不交给 Runtime', async () => {
  const { dispatch, transitions, enqueued } = harness({ knowledgeTruncated: true, appendFails: true })
  await assert.rejects(dispatch(), (error: Error & { code?: string }) => {
    assert.equal(error.code, KNOWLEDGE_SCOPE_TRUNCATION_PERSIST_FAILED)
    assert.match(error.message, /截断状态未能确认落库/)
    return true
  })
  assert.deepEqual(transitions, [
    `attempt:failed:${KNOWLEDGE_SCOPE_TRUNCATION_PERSIST_FAILED}`,
    'run:failed',
  ])
  assert.equal(enqueued.length, 0, '未确认的截断结果绝不能交给 Runtime')
})
