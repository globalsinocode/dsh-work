import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { AttemptDispatcher } from './attempt-dispatcher.ts'
import { MergedRunStarter } from './merged-run-starter.ts'
import type { OrchestrationDependencies } from './orchestration-dependencies.ts'

test('群里回答提问或“交给它”：对话选定的 Skill 随执行复核并固定；没有选定时不带', async () => {
  for (const selected of ['skill-report@1.0.0', null]) {
    const authorized: Array<Record<string, unknown>> = []
    const dispatched: Array<Record<string, unknown>> = []
    const deps = {
      agentMembers: { requireAvailableAgentMemberVersion: async () => ({ agentVersionId: 'agent-version-1' }) },
      authorization: { authorizeRuntime: async (input: Record<string, unknown>) => { authorized.push(input); return {} } },
      runtime: {},
      runs: {},
      conversations: { appendMessage: async () => undefined },
    } as unknown as OrchestrationDependencies
    const dispatcher = {
      failUndispatchedRun: async (_run: unknown, action: () => Promise<void>) => action(),
      dispatch: async (_run: unknown, input: Record<string, unknown>) => { dispatched.push(input) },
    } as unknown as AttemptDispatcher

    await new MergedRunStarter(deps, dispatcher).start(
      { id: 'session-1', workspaceId: 'ws-1', selectedSkillReference: selected },
      { userId: 'U00001' },
      {
        key: 'answer-1', agentMemberId: 'member-1', prompt: '按月汇总', sourceRunId: 'run-0', askerUserId: 'U00001',
        senderUserId: 'U00001', replyToMessageId: null, audit: '回答提问',
        accept: async () => ({ id: 'run-1' }) as never,
      },
      async () => ({ history: [], summary: undefined }) as never,
    )

    const references = selected ? [selected] : []
    assert.deepEqual([authorized[0]!.selectedSkillReference, authorized[0]!.additionalSkillReferences], [selected ?? undefined, references])
    assert.deepEqual([dispatched[0]!.selectedSkillReference, dispatched[0]!.additionalSkillReferences], [selected, references])
  }
})
