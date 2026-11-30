import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, test } from 'node:test'

import type { DatabaseClient } from './database.ts'
import { createThrowawayDatabase, type ThrowawayDatabase } from './test-database.ts'
import { PromptEnhancementService } from '../../modules/prompt-enhancement/postgres-prompt-enhancement-service.ts'

const tenantId = 'tenant-dsh-work'
const suffix = randomUUID().slice(0, 8)
const userId = `U-prompt-service-${suffix}`
const workspaceId = `ws-personal-${userId}`
let throwaway: ThrowawayDatabase
let database: DatabaseClient
let service: PromptEnhancementService

before(async () => {
  throwaway = await createThrowawayDatabase({ namePrefix: 'dsh_work_prompt_service', maxConnections: 3 })
  database = throwaway.client
  await database`insert into tenants (id, name, status) values (${tenantId}, '测试租户', 'active') on conflict (id) do nothing`
  await database`insert into users (id, tenant_id, external_subject, display_name, status) values (${userId}, ${tenantId}, ${userId}, '测试员工', 'active')`
  service = new PromptEnhancementService(database, 'test-prompt-enhancement-digest-key')
})

after(async () => {
  await throwaway?.dispose()
})

test('提示词增强：幂等、在途槽位、取消与成功终态', async () => {
  const first = await service.create({ userId, workspaceId, requestId: 'req-1', draft: '帮我写一个周报' })
  assert.equal(first.status, 'pending')
  assert.equal((await service.create({ userId, workspaceId, requestId: 'req-1', draft: '帮我写一个周报' })).id, first.id)
  await assert.rejects(service.create({ userId, workspaceId, requestId: 'req-1', draft: '不同的草稿' }), /不一致/)
  await assert.rejects(service.create({ userId, workspaceId, requestId: 'req-2', draft: '另一个草稿' }), /正在处理/)

  const cancelled = await service.cancel({ userId, workspaceId, id: first.id })
  assert.equal(cancelled.status, 'cancelled')
  assert.equal((await service.cancel({ userId, workspaceId, id: first.id })).status, 'cancelled')

  const second = await service.create({ userId, workspaceId, requestId: 'req-2', draft: '另一个草稿' })
  await database`update prompt_enhancements set status = 'running', started_at = now() where id = ${second.id}`
  await service.complete({ id: second.id, text: '请帮我写一份结构清晰的周报，包含进展、风险和下周计划。' })
  const succeeded = await service.get({ userId, workspaceId, id: second.id })
  assert.equal(succeeded.status, 'succeeded')
  assert.match(succeeded.enhancedText ?? '', /周报/)
  assert.equal((await service.cancel({ userId, workspaceId, id: second.id })).status, 'succeeded')
})

test('提示词增强：跨用户不可读，失败终态释放槽位后可再次创建', async () => {
  const created = await service.create({ userId, workspaceId, requestId: 'req-3', draft: '再试一次' })
  await service.fail({ id: created.id, code: 'PROMPT_ENHANCEMENT_FAILED' })
  const failed = await service.get({ userId, workspaceId, id: created.id })
  assert.equal(failed.status, 'failed')
  assert.equal(failed.failureCode, 'PROMPT_ENHANCEMENT_FAILED')
  assert.equal(failed.enhancedText, null)
  await assert.rejects(service.get({ userId: 'U-other', workspaceId, id: created.id }), /不存在/)
  const fourth = await service.create({ userId, workspaceId, requestId: 'req-4', draft: '槽位已释放' })
  assert.equal(fourth.status, 'pending')
  await service.cancel({ userId, workspaceId, id: fourth.id })
})

test('提示词增强：只清理终态满 7 天的记录，不删在途记录', async () => {
  const old = await service.create({ userId, workspaceId, requestId: 'req-6', draft: '将被清理' })
  await service.fail({ id: old.id, code: 'PROMPT_ENHANCEMENT_FAILED' })
  const active = await service.create({ userId, workspaceId, requestId: 'req-5', draft: '仍在处理' })
  await database`update prompt_enhancements set finished_at = now() - interval '8 days' where id = ${old.id}`
  await database`update prompt_enhancements set created_at = now() - interval '8 days' where id = ${old.id}`
  assert.equal(await service.purgeExpired(), 1)
  await assert.rejects(service.get({ userId, workspaceId, id: old.id }), /不存在/)
  assert.equal((await service.get({ userId, workspaceId, id: active.id })).status, 'pending')
  await service.cancel({ userId, workspaceId, id: active.id })
})
