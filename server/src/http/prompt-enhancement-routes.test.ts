import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, beforeEach, test } from 'node:test'

import { registerPromptEnhancementRoutes } from './workbench/prompt-enhancement-routes.ts'
import { Router } from './router.ts'
import type { RequestIdentity } from '../modules/identity/types.ts'

let server: Server
let base: string
let started: string[] = []
let cancelled: string[] = []
let cancelRuns: string[] = []
const records = new Map<string, { id: string; status: string; enhancedText: string | null; failureCode: string | null; createdAt: string; runId: string | null }>()

before(async () => {
  const service = {
    create: async () => {
      const record = { id: `enh-${records.size + 1}`, status: 'pending', enhancedText: null, failureCode: null, createdAt: new Date().toISOString(), runId: null }
      records.set(record.id, record)
      return record
    },
    get: async (input: { id: string }) => {
      const record = records.get(input.id)
      if (!record) throw Object.assign(new Error('not found'), { status: 404, code: 'resource_not_found' })
      return record
    },
    cancel: async (input: { id: string }) => {
      const record = records.get(input.id)
      if (!record) throw Object.assign(new Error('not found'), { status: 404, code: 'resource_not_found' })
      cancelled.push(input.id)
      const next = { ...record, status: 'cancelled', enhancedText: null }
      records.set(next.id, next)
      return next
    },
    fail: async () => undefined,
  }
  const entry = { start: async (input: { enhancementId: string }) => { started.push(input.enhancementId) } }
  const router = new Router({
    authenticateApi: async () => ({
      audience: 'workbench' as const, applicationId: 'app', sessionHash: 'hash', userId: 'U00001', subject: 'U00001',
      profile: { id: 'U00001', displayName: '测试员工' } as never, roleIds: ['role-employee'], permissions: [], dataScopes: [], authorizationVersion: 1,
      identityProvider: 'local-password' as const,
    }) as RequestIdentity,
  })
  registerPromptEnhancementRoutes(router, service as never, entry as never, { authorizeWorkbench: async () => undefined } as never,
    async runId => { cancelRuns.push(runId) })
  server = createServer((request, response) => void router.handle(request, response))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

after(() => new Promise<void>(resolve => server.close(() => resolve())))
beforeEach(() => { records.clear(); started = []; cancelled = []; cancelRuns = [] })

test('提示词增强接口：创建启动系统运行、查询与取消', async () => {
  const created = await fetch(`${base}/api/workbench/v1/prompt-enhancements`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ requestId: 'req-1', draft: '帮我写周报' }),
  })
  assert.equal(created.status, 202)
  const createdBody = await created.json() as { data: { id: string; status: string } }
  assert.equal(createdBody.data.status, 'pending')
  assert.deepEqual(started, [createdBody.data.id])

  const read = await fetch(`${base}/api/workbench/v1/prompt-enhancements/${createdBody.data.id}`)
  assert.equal(read.status, 200)

  const cancel = await fetch(`${base}/api/workbench/v1/prompt-enhancements/${createdBody.data.id}/cancel`, { method: 'POST' })
  assert.equal(cancel.status, 200)
  assert.equal((await cancel.json() as { data: { status: string } }).data.status, 'cancelled')
  assert.deepEqual(cancelled, [createdBody.data.id])
})

test('提示词增强接口：已绑定 Run 的取消转交既有 Run cancellation', async () => {
  records.set('enh-run', {
    id: 'enh-run', status: 'running', enhancedText: null, failureCode: null,
    createdAt: new Date().toISOString(), runId: 'run-enhancement-1',
  })
  const response = await fetch(`${base}/api/workbench/v1/prompt-enhancements/enh-run/cancel`, { method: 'POST' })
  assert.equal(response.status, 200)
  assert.deepEqual(cancelRuns, ['run-enhancement-1'])
  assert.equal((await response.json() as { data: { status: string } }).data.status, 'cancelled')
})
