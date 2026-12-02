import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, test } from 'node:test'

import type { DatabaseClient } from './database.ts'
import { createThrowawayDatabase, type ThrowawayDatabase } from './test-database.ts'

const tenantId = 'tenant-dsh-work'
const suffix = randomUUID().slice(0, 8)
const userId = `U-prompt-enhancement-${suffix}`
const workspaceId = `ws-personal-${userId}`
let throwaway: ThrowawayDatabase
let database: DatabaseClient

before(async () => {
  throwaway = await createThrowawayDatabase({ namePrefix: 'dsh_work_prompt_enhancement', maxConnections: 3 })
  database = throwaway.client
  await database`insert into tenants (id, name, status) values (${tenantId}, '测试租户', 'active') on conflict (id) do nothing`
  await database`insert into users (id, tenant_id, external_subject, display_name, status) values (${userId}, ${tenantId}, ${userId}, '测试员工', 'active') on conflict (id) do nothing`
})

after(async () => {
  await throwaway?.dispose()
})

test('0146：增强记录、请求幂等、终态约束与在途槽位', async () => {
  const digest = 'a'.repeat(64)
  await database`
    insert into prompt_enhancements (
      id, tenant_id, user_id, workspace_id, request_id, request_digest, draft_chars, status
    ) values ('enh-1', ${tenantId}, ${userId}, ${workspaceId}, 'request-1', ${digest}, 10, 'pending')
  `
  await assert.rejects(database`
    insert into prompt_enhancements (
      id, tenant_id, user_id, workspace_id, request_id, request_digest, draft_chars, status
    ) values ('enh-2', ${tenantId}, ${userId}, ${workspaceId}, 'request-1', ${'b'.repeat(64)}, 10, 'pending')
  `, /prompt_enhancements_tenant_id_user_id_request_id_key/)
  await assert.rejects(database`
    update prompt_enhancements set status = 'succeeded', enhanced_text = '结果' where id = 'enh-1'
  `, /prompt_enhancements_check/)
  await database`
    update prompt_enhancements set status = 'succeeded', enhanced_text = '结果', enhanced_chars = 2, finished_at = now()
     where id = 'enh-1'
  `
  await database`
    insert into prompt_enhancement_slots (tenant_id, user_id, enhancement_id, lease_expires_at)
    values (${tenantId}, ${userId}, 'enh-1', now() + interval '90 seconds')
  `
  const [slot] = await database<{ userId: string }[]>`select user_id as "userId" from prompt_enhancement_slots where tenant_id = ${tenantId}`
  assert.equal(slot?.userId, userId)
})
