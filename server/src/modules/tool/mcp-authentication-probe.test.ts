import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'

import { classifyMcpProbeStatus, probeMcpAuthentication, type McpProbeFetch } from './mcp-authentication-probe.ts'

test('认证判定：401/403 无效；无响应、3xx、404、5xx 连不上；400 等其余响应通过（UA-S1 5.4）', () => {
  assert.equal(classifyMcpProbeStatus(401), 'invalid')
  assert.equal(classifyMcpProbeStatus(403), 'invalid')
  for (const status of [0, 301, 302, 307, 308, 404, 500, 502, 503]) assert.equal(classifyMcpProbeStatus(status), 'unreachable', String(status))
  // 有状态的 MCP 服务对不带会话号的 ping 返回 400：凭据已通过认证。
  for (const status of [200, 202, 400, 405, 406, 415, 422]) assert.equal(classifyMcpProbeStatus(status), 'valid', String(status))
})

test('认证判定发一次带员工凭据的 ping，不跟随重定向；请求失败或超时视为连不上', async () => {
  const requests: Array<{ url: string; init: RequestInit }> = []
  const fetchOk: McpProbeFetch = async (url, init) => {
    requests.push({ url, init })
    return new Response('{"jsonrpc":"2.0","id":"x","error":{"code":-32600,"message":"Bad Request: No valid session ID"}}', { status: 400 })
  }
  assert.equal(await probeMcpAuthentication('https://mcp.example.test/', { Authorization: 'Bearer t' }, { fetch: fetchOk }), 'valid')
  const [request] = requests
  assert.equal(request?.url, 'https://mcp.example.test/')
  assert.equal(request?.init.method, 'POST')
  assert.equal(request?.init.redirect, 'manual')
  assert.equal((request?.init.headers as Record<string, string>)['Authorization'], 'Bearer t')
  assert.deepEqual(JSON.parse(String(request?.init.body)), { jsonrpc: '2.0', id: 'dsh-work-auth-probe', method: 'ping' })

  const failing: McpProbeFetch = async () => { throw new TypeError('fetch failed') }
  assert.equal(await probeMcpAuthentication('https://mcp.example.test/', {}, { fetch: failing }), 'unreachable')

  const hanging: McpProbeFetch = (_url, init) => new Promise((_resolve, reject) => {
    init.signal?.addEventListener('abort', () => reject(init.signal?.reason))
  })
  assert.equal(await probeMcpAuthentication('https://mcp.example.test/', {}, { fetch: hanging, timeoutMs: 20 }), 'unreachable')
})

test('认证判定跟随同源 307/308（最多 3 次），跨源跳转与 301/302 判为连不上，不把凭据带到别处', async () => {
  const seen: Array<{ server: string; path: string; authorization: string | undefined; method: string | undefined }> = []
  const start = (name: string, route: (path: string, origin: string) => { status: number; location?: string }) => {
    const server = createServer((request, response) => {
      seen.push({ server: name, path: request.url ?? '', authorization: request.headers.authorization, method: request.method })
      request.resume()
      const { status, location } = route(request.url ?? '', `http://127.0.0.1:${(server.address() as AddressInfo).port}`)
      response.writeHead(status, location ? { Location: location } : {}).end()
    })
    return new Promise<Server>(resolveListen => server.listen(0, '127.0.0.1', () => resolveListen(server)))
  }
  const other = await start('other', () => ({ status: 200 }))
  const otherOrigin = `http://127.0.0.1:${(other.address() as AddressInfo).port}`
  const main = await start('main', path => {
    if (path === '/mcp/') return { status: 307, location: '/mcp' }
    if (path === '/v1') return { status: 308, location: '/v2' }
    if (path === '/v2') return { status: 307, location: '/mcp-auth' }
    if (path === '/mcp-auth') return { status: 401 }
    if (path === '/mcp') return { status: 400 }
    if (path === '/moved') return { status: 302, location: '/mcp' }
    if (path === '/away') return { status: 307, location: `${otherOrigin}/mcp` }
    if (path.startsWith('/loop')) return { status: 307, location: `/loop${path.length}` }
    return { status: 404 }
  })
  const base = `http://127.0.0.1:${(main.address() as AddressInfo).port}`
  const headers = { Authorization: 'Bearer employee-token' }
  try {
    assert.equal(await probeMcpAuthentication(`${base}/mcp/`, headers), 'valid')
    assert.deepEqual(seen.map(request => [request.path, request.method, request.authorization]), [
      ['/mcp/', 'POST', 'Bearer employee-token'], ['/mcp', 'POST', 'Bearer employee-token'],
    ])
    assert.equal(await probeMcpAuthentication(`${base}/v1`, headers), 'invalid', 'two same-origin hops, then judged on the final status')
    assert.equal(await probeMcpAuthentication(`${base}/moved`, headers), 'unreachable', '302 would turn the POST into a GET')
    seen.length = 0
    assert.equal(await probeMcpAuthentication(`${base}/away`, headers), 'unreachable')
    assert.deepEqual(seen.map(request => request.server), ['main'], 'the token never reaches another origin')
    seen.length = 0
    assert.equal(await probeMcpAuthentication(`${base}/loop`, headers), 'unreachable')
    assert.equal(seen.length, 4, 'follows at most three redirects')
  } finally {
    await Promise.all([main, other].map(server => new Promise<void>(resolveClose => server.close(() => resolveClose()))))
  }
})
