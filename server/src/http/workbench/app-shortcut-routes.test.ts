import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { test } from 'node:test'

import { notFound } from '../../domain/request-errors.ts'
import { Router } from '../router.ts'
import { registerAppShortcutRoutes } from './app-shortcut-routes.ts'
import { MemoryAppShortcutStore } from '../../testing/p0-smoke/memory-app-shortcuts.ts'
import { createSmokeRouter } from '../../testing/p0-smoke/smoke-router.ts'

async function withServer<T>(router: Router, run: (baseUrl: string) => Promise<T>): Promise<T> {
  const server: Server = createServer((req, res) => { void router.handle(req, res) })
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve) })
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  try {
    return await run(`http://127.0.0.1:${port}`)
  } finally {
    await new Promise<void>(resolve => { server.close(() => resolve()) })
  }
}

test('app shortcut routes isolate records by current workbench user and return 404 for missing or foreign deletions', async () => {
  const store = new MemoryAppShortcutStore()
  const router = new Router({
    authenticateApi: async (request, audience) => {
      const userId = String(request.headers['x-test-user-id'] ?? 'U00001')
      return {
        audience,
        applicationId: 'test-workbench',
        sessionHash: `session-${userId}`,
        userId,
        subject: `test:${userId}`,
        profile: {
          id: userId, name: userId, title: '员工', department: '研发', avatarText: '员',
          role: 'employee', dataScopes: ['enterprise:authorized'],
        },
        roleIds: ['role-employee'],
        permissions: ['workbench:use'],
        dataScopes: ['enterprise:authorized'],
        authorizationVersion: 1,
        identityProvider: 'prototype-sso',
      }
    },
  })
  registerAppShortcutRoutes(router, store, undefined, 'postgres')

  await withServer(router, async baseUrl => {
    const u1List = await fetch(`${baseUrl}/api/workbench/v1/app-shortcuts`, { headers: { 'x-test-user-id': 'U00001' } })
    assert.equal(u1List.status, 200)
    const u1Body = await u1List.json() as { data: { items: Array<{ id: string; appKey: string }> }; meta: { api: string; adapter: string } }
    assert.equal(u1Body.meta.api, 'workbench')
    assert.equal(u1Body.meta.adapter, 'postgres')
    assert.deepEqual(u1Body.data.items.map(item => item.appKey), ['team-signup', 'device-ledger'])

    // 其他员工默认空列表，且尝试删除 U00001 的记录一律返回 404（不暴露存在性）
    const u2List = await fetch(`${baseUrl}/api/workbench/v1/app-shortcuts`, { headers: { 'x-test-user-id': 'U00002' } })
    assert.equal(u2List.status, 200)
    assert.deepEqual((await u2List.json() as { data: { items: unknown[] } }).data.items, [])

    const foreignDelete = await fetch(`${baseUrl}/api/workbench/v1/app-shortcuts/${u1Body.data.items[0]!.id}`, {
      method: 'DELETE',
      headers: { 'x-test-user-id': 'U00002' },
    })
    assert.equal(foreignDelete.status, 404)

    // U00001 删除自己的记录成功，再次删除返回 404
    const ownId = u1Body.data.items[0]!.id
    const ownDelete = await fetch(`${baseUrl}/api/workbench/v1/app-shortcuts/${ownId}`, {
      method: 'DELETE',
      headers: { 'x-test-user-id': 'U00001' },
    })
    assert.equal(ownDelete.status, 200)
    assert.deepEqual((await ownDelete.json() as { data: unknown }).data, { removed: true, id: ownId })

    const secondDelete = await fetch(`${baseUrl}/api/workbench/v1/app-shortcuts/${ownId}`, {
      method: 'DELETE',
      headers: { 'x-test-user-id': 'U00001' },
    })
    assert.equal(secondDelete.status, 404)
  })
})

test('P0 smoke router registers app shortcut routes with 2 seeded shortcuts and supports GET/DELETE', async () => {
  const router = createSmokeRouter()
  const routes = router.listRoutes()
  assert.ok(routes.some(route => route.method === 'GET' && route.path === '/api/workbench/v1/app-shortcuts'))
  assert.ok(routes.some(route => route.method === 'DELETE' && route.path === '/api/workbench/v1/app-shortcuts/:shortcutId'))

  await withServer(router, async baseUrl => {
    const listRes = await fetch(`${baseUrl}/api/workbench/v1/app-shortcuts`)
    assert.equal(listRes.status, 200)
    const listBody = await listRes.json() as {
      data: { items: Array<{ id: string; appKey: string; name: string; url: string; description: string; sourceSessionId: string | null; sourceRunId: string | null; createdAt: string; updatedAt: string }> }
      meta: { api: string; adapter: string }
    }
    assert.equal(listBody.meta.adapter, 'prototype-memory')
    assert.equal(listBody.data.items.length, 2)
    assert.deepEqual(listBody.data.items.map(item => item.appKey), ['team-signup', 'device-ledger'])
    for (const item of listBody.data.items) {
      assert.match(item.url, /^https:\/\//)
      assert.equal(typeof item.description, 'string')
      assert.equal(item.sourceSessionId, null)
      assert.equal(item.sourceRunId, null)
      assert.ok(!Number.isNaN(Date.parse(item.createdAt)))
      assert.ok(!Number.isNaN(Date.parse(item.updatedAt)))
    }

    const target = listBody.data.items[0]!
    const delRes = await fetch(`${baseUrl}/api/workbench/v1/app-shortcuts/${target.id}`, { method: 'DELETE' })
    assert.equal(delRes.status, 200)
    assert.deepEqual((await delRes.json() as { data: unknown }).data, { removed: true, id: target.id })

    const afterList = await (await fetch(`${baseUrl}/api/workbench/v1/app-shortcuts`)).json() as { data: { items: Array<{ id: string }> } }
    assert.equal(afterList.data.items.length, 1)

    const missingDel = await fetch(`${baseUrl}/api/workbench/v1/app-shortcuts/non-existent`, { method: 'DELETE' })
    assert.equal(missingDel.status, 404)
  })
})

test('MemoryAppShortcutStore enforces owner isolation directly', async () => {
  const store = new MemoryAppShortcutStore()
  assert.equal((await store.listByOwner('U00001')).items.length, 2)
  assert.equal((await store.listByOwner('U99999')).items.length, 0)
  await assert.rejects(() => store.deleteById('U99999', 'app-shortcut-smoke-team-signup'), error => {
    assert.equal((error as { status?: number }).status, notFound('x').status)
    return true
  })
})
