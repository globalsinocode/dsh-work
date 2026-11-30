import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, test } from 'node:test'

import { createSmokeRouter } from './smoke-router.ts'

let server: Server
let base: string

before(async () => {
  const router = createSmokeRouter()
  server = createServer((request, response) => void router.handle(request, response))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

after(() => new Promise<void>(resolve => server.close(() => resolve())))

function post(path: string, body: unknown) {
  return fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
}

test('P0 冒烟：提示词增强创建、查询与取消', async () => {
  const created = await post('/api/workbench/v1/prompt-enhancements', { requestId: 'p0-test-1', draft: '帮我写周报' })
  assert.equal(created.status, 202)
  const body = await created.json() as { data: { id: string; status: string; enhancedText: string } }
  assert.equal(body.data.status, 'succeeded')
  assert.match(body.data.enhancedText, /请补充目标/)

  const read = await fetch(`${base}/api/workbench/v1/prompt-enhancements/${body.data.id}`)
  assert.equal(read.status, 200)
  assert.equal((await read.json() as { data: { status: string } }).data.status, 'succeeded')

  const cancelled = await post(`/api/workbench/v1/prompt-enhancements/${body.data.id}/cancel`, {})
  assert.equal(cancelled.status, 200)
  assert.equal((await cancelled.json() as { data: { status: string } }).data.status, 'cancelled')
})
