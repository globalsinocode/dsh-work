import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { Router } from './router.ts'
import { decideAdminRouteAccess, registeredAdminRouteSegments } from '../domain/admin-permissions.ts'

// Route registration guards: main.ts registers routes only through register*Routes functions,
// every route lives under /api/{admin,workbench}/v1 or /auth, and every admin route has a
// permission owner. Health probes (/health*) are operational endpoints registered inline.

const mainSource = readFileSync(new URL('../main.ts', import.meta.url), 'utf8')

/** Callable, chainable stand-in for every service: registration only stores handlers. */
const stub: unknown = new Proxy(function () {}, {
  get: (_target, property) => (property === 'then' ? undefined : stub),
  apply: () => stub,
})

async function applicationRouter() {
  const router = new Router()
  const registrations = [...mainSource.matchAll(/import \{([^}]*)\} from '\.\/http\/([^']+)'/g)]
  for (const [, names, file] of registrations) {
    const module = await import(new URL(`./${file}`, import.meta.url).href) as Record<string, (...args: unknown[]) => void>
    for (const name of names!.split(',').map(item => item.trim()).filter(item => /^register\w+Routes$/.test(item))) {
      module[name]!(router, ...Array.from({ length: 12 }, () => stub))
    }
  }
  return router
}

async function applicationRoutes() {
  return (await applicationRouter()).listRoutes()
}

test('no static route is shadowed by a dynamic route registered before it', async () => {
  const router = await applicationRouter()
  const shadowed = router.listRoutes()
    .filter(route => !route.path.includes(':'))
    .map(route => ({ ...route, matched: router.matchTemplate(route.method, route.path) }))
    .filter(route => route.matched !== route.path)
  assert.deepEqual(shadowed, [])
})

test('main.ts registers routes only through register*Routes functions, apart from health probes', () => {
  const inline = [...mainSource.matchAll(/router\.(?:get|post|put|patch|delete)\(\s*['`]([^'`]+)/g)].map(match => match[1]!)
  assert.ok(inline.length > 0)
  assert.deepEqual(inline.filter(path => !path.startsWith('/health')), [])
})

test('every registered route lives under the admin, workbench or auth prefixes', async () => {
  const routes = await applicationRoutes()
  assert.ok(routes.length > 200, `only ${routes.length} routes registered; route discovery is broken`)
  const other = routes
    .filter(({ path }) => !path.startsWith('/api/admin/v1/') && !path.startsWith('/api/workbench/v1/') && !path.startsWith('/auth/'))
    .map(({ method, path }) => `${method} ${path}`)
  assert.deepEqual(other, [], 'routes outside /api/{admin,workbench}/v1 and /auth')
})

test('every registered admin-audience route has a permission owner (功能规则第 13 节：未登记路径默认拒绝)', async () => {
  const unowned = (await applicationRoutes())
    .filter(({ path }) => path.startsWith('/api/admin/v1/'))
    .filter(({ method, path }) => !decideAdminRouteAccess(['admin:*'], path.replace(/:[A-Za-z_]\w*/g, 'x'), method).allowed)
    .map(({ method, path }) => `${method} ${path}`)
  assert.deepEqual(unowned, [])
})

test('MCP connector enable/disable route is registered and requires connector write permission', async () => {
  const path = '/api/admin/v1/connectors/mcp/status'
  const route = (await applicationRoutes()).find(({ method, path: candidate }) => method === 'PATCH' && candidate === path)
  assert.ok(route, 'PATCH /connectors/mcp/status 未注册')
  assert.equal(decideAdminRouteAccess(['admin:write'], path, 'PATCH').allowed, true)
  assert.equal(decideAdminRouteAccess(['admin:read'], path, 'PATCH').allowed, false)
  assert.equal(decideAdminRouteAccess([], path, 'PATCH').allowed, false)
})

test('D1 knowledge tree routes are registered and admin writes require knowledge permission', async () => {
  const routes = await applicationRoutes()
  const registered = (method: string, path: string) => routes.some(route => route.method === method && route.path === path)
  assert.ok(registered('POST', '/api/workbench/v1/knowledge-bases'), '员工建根库/子库路由未注册')
  assert.ok(registered('POST', '/api/workbench/v1/knowledge-bases/:knowledgeBaseId/move'), '员工移动路由未注册')
  assert.ok(registered('GET', '/api/workbench/v1/knowledge-bases/:knowledgeBaseId/children'), '员工子库列表路由未注册')
  assert.ok(registered('POST', '/api/admin/v1/knowledge/bases'), '管理端建根库/子库路由未注册')
  assert.ok(registered('POST', '/api/admin/v1/knowledge/bases/:knowledgeBaseId/move'), '管理端移动路由未注册')
  assert.ok(registered('POST', '/api/admin/v1/knowledge/bases/:knowledgeBaseId/reconcile'), '管理端删除对账路由未注册')
  for (const path of ['/api/admin/v1/knowledge/bases', '/api/admin/v1/knowledge/bases/:knowledgeBaseId/move', '/api/admin/v1/knowledge/bases/:knowledgeBaseId/reconcile']) {
    assert.equal(decideAdminRouteAccess(['admin:write'], path.replace(/:[A-Za-z_]\w*/g, 'x'), 'POST').allowed, true, path)
    assert.equal(decideAdminRouteAccess(['admin:read'], path.replace(/:[A-Za-z_]\w*/g, 'x'), 'POST').allowed, false, path)
  }
})

test('every admin permission route segment still has a registered route (删除接口时一并删除权限条目)', async () => {
  const used = new Set((await applicationRoutes())
    .filter(({ path }) => path.startsWith('/api/admin/v1/'))
    .map(({ path }) => path.slice('/api/admin/v1/'.length).split('/')[0]))
  assert.deepEqual(registeredAdminRouteSegments().filter(segment => !used.has(segment)), [])
})
