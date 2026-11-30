import assert from 'node:assert/strict'
import test from 'node:test'

import { PromptEnhancementPurge } from './prompt-enhancement-purge.ts'
import type { PromptEnhancementService } from './postgres-prompt-enhancement-service.ts'

test('提示词增强清理：执行一次并返回删除数，失败不抛错', async () => {
  let calls = 0
  const service = { purgeExpired: async () => { calls += 1; return 3 } } as unknown as PromptEnhancementService
  const purge = new PromptEnhancementPurge(service)
  assert.equal(await purge.run(), 3)
  assert.equal(calls, 1)
  const failing = { purgeExpired: async () => { throw new Error('db down') } } as unknown as PromptEnhancementService
  assert.equal(await new PromptEnhancementPurge(failing).run(), 0)
})
