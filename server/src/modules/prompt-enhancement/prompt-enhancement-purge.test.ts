import assert from 'node:assert/strict'
import test from 'node:test'

import { PromptEnhancementPurge } from './prompt-enhancement-purge.ts'
import type { PromptEnhancementService } from './postgres-prompt-enhancement-service.ts'

test('提示词增强维护：每轮先收敛超时/崩溃记录，再清理过期终态', async () => {
  const calls: string[] = []
  const service = {
    reconcileActive: async () => { calls.push('reconcile'); return { queueTimedOut: 1, attemptTimedOut: 2, runTerminated: 3 } },
    purgeExpired: async () => { calls.push('purge'); return 4 },
  } as unknown as PromptEnhancementService
  const maintenance = new PromptEnhancementPurge(service)
  assert.equal(await maintenance.run(), 4)
  assert.deepEqual(calls, ['reconcile', 'purge'])
})

test('提示词增强维护：收敛失败时不继续清理且等待下轮，不向启动调用方抛错', async () => {
  let purged = false
  const failing = {
    reconcileActive: async () => { throw new Error('db down') },
    purgeExpired: async () => { purged = true; return 1 },
  } as unknown as PromptEnhancementService
  assert.equal(await new PromptEnhancementPurge(failing).run(), 0)
  assert.equal(purged, false)
})

test('提示词增强维护：close 停止新周期并等待当前收敛结束', async () => {
  let release!: () => void
  const blocked = new Promise<void>(resolve => { release = resolve })
  let entered = false
  let purged = false
  const service = {
    reconcileActive: async () => { entered = true; await blocked; return { queueTimedOut: 0, attemptTimedOut: 0, runTerminated: 0 } },
    purgeExpired: async () => { purged = true; return 0 },
  } as unknown as PromptEnhancementService
  const maintenance = new PromptEnhancementPurge(service, 60_000, 60_000)
  maintenance.start()
  while (!entered) await new Promise(resolve => setImmediate(resolve))

  let closed = false
  const closing = maintenance.close().then(() => { closed = true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(closed, false)
  release()
  await closing
  assert.equal(closed, true)
  assert.equal(purged, true)
})
