import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'

import { addressScope } from '../../infrastructure/network-address.ts'
import { probeMcpAuthentication } from './mcp-authentication-probe.ts'
import { McpOAuthDiscoveryError, McpOAuthProtocol, bearerChallenge, buildAuthorizationUrl, createPkce, parseTokenResponse, requestedScope, type McpOAuthClient, type McpOAuthTransport } from './mcp-oauth-protocol.ts'
import {
  MCP_OAUTH_HTTP_BLOCKED_MESSAGE, McpOAuthTransportError, checkAuthorizationPageUrl, checkOAuthRequestUrl, detectOAuthNetworkScope,
  isMcpOAuthInternalHttpAllowed, oauthNetworkPolicy, sendMcpOAuthRequest, type McpOAuthRequest,
} from './mcp-oauth-transport.ts'

// 公网 IP 字面量作主机名：不发出真实的域名解析；请求由假传输接管。
const endpoint = 'https://8.8.8.8/api/mcp'
const origin = 'https://8.8.8.8'
const issuer = 'https://1.1.1.1/tenant'

type Reply = { status: number; headers?: Record<string, string>; body?: unknown }

function fakeTransport(replies: Record<string, Reply>) {
  const requests: McpOAuthRequest[] = []
  const transport: McpOAuthTransport = async input => {
    requests.push(input)
    const reply = replies[`${input.method} ${input.url}`] ?? { status: 404 }
    return { status: reply.status, headers: reply.headers ?? {}, body: typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body ?? {}) }
  }
  return { transport, requests }
}

const serverMetadata = {
  issuer, authorization_endpoint: 'https://1.1.1.1/authorize', token_endpoint: 'https://1.1.1.1/token',
  registration_endpoint: 'https://1.1.1.1/register', revocation_endpoint: 'https://1.1.1.1/revoke',
  code_challenge_methods_supported: ['plain', 'S256'], scopes_supported: ['everything', 'offline_access'],
  token_endpoint_auth_methods_supported: ['none', 'client_secret_post'],
  authorization_response_iss_parameter_supported: true,
}
const resourceMetadata = { resource: `${origin}/api`, authorization_servers: [issuer], scopes_supported: ['read', 'write'] }

function replies(overrides: { resource?: object; server?: object; challenge?: string } = {}): Record<string, Reply> {
  return {
    [`POST ${endpoint}`]: {
      status: 401,
      headers: { 'www-authenticate': overrides.challenge ?? `Bearer error="invalid_token", resource_metadata="${origin}/meta"` },
    },
    [`GET ${origin}/meta`]: { status: 200, body: { ...resourceMetadata, ...overrides.resource } },
    'GET https://1.1.1.1/.well-known/oauth-authorization-server/tenant': { status: 200, body: { ...serverMetadata, ...overrides.server } },
  }
}

async function discover(table: Record<string, Reply>) {
  return McpOAuthProtocol.discover(endpoint, { transport: fakeTransport(table).transport })
}

const rejectsAs = (kind: 'unsupported' | 'unreachable') => (error: unknown) => error instanceof McpOAuthDiscoveryError && error.kind === kind

test('OAuth 发现：401 给出的元数据地址，再读授权服务器；权限取受保护资源，offline_access 单独记', async () => {
  assert.deepEqual(await discover(replies()), {
    networkScope: 'public', resource: `${origin}/api`, issuer,
    authorizationEndpoint: 'https://1.1.1.1/authorize', tokenEndpoint: 'https://1.1.1.1/token',
    registrationEndpoint: 'https://1.1.1.1/register', revocationEndpoint: 'https://1.1.1.1/revoke',
    issParameterSupported: true, tokenAuthMethods: ['client_secret_post', 'none'],
    scopes: ['read', 'write'], offlineAccess: true,
  })
  // 401 中的 scope 优先。
  const challenged = await discover(replies({ challenge: `Bearer scope="issues:read offline_access", resource_metadata="${origin}/meta"`, server: { scopes_supported: undefined } }))
  assert.deepEqual([challenged.scopes, challenged.offlineAccess], [['issues:read'], true])
  assert.equal(requestedScope(challenged.scopes, true), 'issues:read offline_access')
  assert.equal(requestedScope([], false), '')
})

test('OAuth 发现：没有元数据地址时读固定路径；没有 RFC 8414 时读 OpenID Connect 元数据', async () => {
  const table = replies({ challenge: 'Bearer' })
  table[`GET ${origin}/.well-known/oauth-protected-resource`] = table[`GET ${origin}/meta`]!
  table['GET https://1.1.1.1/tenant/.well-known/openid-configuration'] = table['GET https://1.1.1.1/.well-known/oauth-authorization-server/tenant']!
  delete table['GET https://1.1.1.1/.well-known/oauth-authorization-server/tenant']
  assert.equal((await discover(table)).issuer, issuer)
})

test('OAuth 发现：资源、签发者不符，不支持 PKCE，地址不是 HTTPS 或在内网时视为没有可用的 OAuth；暂时不可用另报', async () => {
  for (const [name, overrides] of Object.entries({
    '资源不同源': { resource: { resource: 'https://9.9.9.9/api' } },
    '资源路径不是前缀': { resource: { resource: `${origin}/ap` } },
    '没有授权服务器': { resource: { authorization_servers: [] } },
    '授权服务器在内网': { resource: { authorization_servers: ['https://10.0.0.8'] } },
    '签发者不符': { server: { issuer: 'https://1.1.1.1/other' } },
    '不支持 PKCE': { server: { code_challenge_methods_supported: ['plain'] } },
    '没有声明 PKCE': { server: { code_challenge_methods_supported: undefined } },
    '令牌地址不是 HTTPS': { server: { token_endpoint: 'http://1.1.1.1/token' } },
    '授权地址不是 HTTPS': { server: { authorization_endpoint: 'javascript:alert(1)' } },
    '令牌地址在回环': { server: { token_endpoint: 'https://127.0.0.1/token' } },
    '客户端认证方式不支持': { server: { token_endpoint_auth_methods_supported: ['private_key_jwt'] } },
  })) await assert.rejects(discover(replies(overrides)), rejectsAs('unsupported'), name)
  await assert.rejects(discover({}), rejectsAs('unsupported'), '没有受保护资源元数据')
  const down = replies()
  down[`GET ${origin}/meta`] = { status: 503 }
  await assert.rejects(discover(down), rejectsAs('unreachable'))
})

test('OAuth 动态注册：带回调地址与权限，认证方式以授权服务器登记的为准；被拒时报错', async () => {
  const discovery = await discover(replies())
  const register = async (reply: Reply) => {
    const { transport, requests } = fakeTransport({ 'POST https://1.1.1.1/register': reply })
    const protocol = new McpOAuthProtocol('public', { transport })
    return { requests, result: await protocol.register(discovery, { clientName: 'dsh-work', redirectUri: 'https://work.example/cb', scopes: ['read'] }) }
  }
  const { requests, result } = await register({ status: 201, body: { client_id: 'c1', client_secret: 's1' } })
  assert.deepEqual(result, { clientId: 'c1', clientSecret: 's1', tokenAuthMethod: 'client_secret_post' })
  assert.deepEqual(JSON.parse(requests[0]!.body!), {
    client_name: 'dsh-work', redirect_uris: ['https://work.example/cb'], grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'], token_endpoint_auth_method: 'client_secret_post', scope: 'read offline_access',
  })
  assert.deepEqual((await register({ status: 201, body: { client_id: 'c2' } })).result, { clientId: 'c2', clientSecret: null, tokenAuthMethod: 'none' })
  await assert.rejects(register({ status: 400, body: { error: 'invalid_redirect_uri' } }), rejectsAs('unsupported'))
  await assert.rejects(register({ status: 502 }), rejectsAs('unreachable'))
})

const client: McpOAuthClient = {
  clientId: 'id:1', clientSecret: 'a b&c', tokenAuthMethod: 'client_secret_basic', resource: `${origin}/api`,
  tokenEndpoint: 'https://1.1.1.1/token', revocationEndpoint: 'https://1.1.1.1/revoke',
}

test('OAuth 换取与刷新：带资源标识与客户端认证；没有轮换刷新令牌时沿用原来的', async () => {
  const { transport, requests } = fakeTransport({ 'POST https://1.1.1.1/token': { status: 200, body: { access_token: 'a2', token_type: 'Bearer', expires_in: 3600 } } })
  const protocol = new McpOAuthProtocol('public', { transport })
  await protocol.exchange(client, { code: 'code-1', codeVerifier: 'v', redirectUri: 'https://work.example/cb' })
  const refreshed = await protocol.refresh({ ...client, tokenAuthMethod: 'client_secret_post' }, 'r1')
  assert.equal(requests[0]!.headers?.['Authorization'], `Basic ${Buffer.from('id%3A1:a+b%26c').toString('base64')}`)
  assert.deepEqual(Object.fromEntries(new URLSearchParams(requests[0]!.body)), {
    grant_type: 'authorization_code', code: 'code-1', code_verifier: 'v', redirect_uri: 'https://work.example/cb', resource: `${origin}/api`,
  })
  assert.deepEqual(Object.fromEntries(new URLSearchParams(requests[1]!.body)), {
    grant_type: 'refresh_token', refresh_token: 'r1', resource: `${origin}/api`, client_id: 'id:1', client_secret: 'a b&c',
  })
  assert.ok(refreshed.status === 'ok' && refreshed.grant.refreshToken === 'r1' && refreshed.grant.expiresAt)
})

test('OAuth 令牌响应：区分授权无效、客户端被拒与暂时不可用，含 GitHub 用 200 返回的错误', () => {
  const status = (code: number, body: unknown) => parseTokenResponse({ status: code, body: JSON.stringify(body) }, 0, null).status
  assert.equal(status(400, { error: 'invalid_grant' }), 'invalid_grant')
  assert.equal(status(200, { error: 'bad_refresh_token' }), 'invalid_grant')
  assert.equal(status(401, { error: 'invalid_client' }), 'invalid_client')
  assert.equal(status(401, {}), 'invalid_client')
  assert.equal(status(200, { error: 'incorrect_client_credentials' }), 'invalid_client')
  for (const code of [302, 429, 500, 503]) assert.equal(status(code, {}), 'unreachable', String(code))
  assert.equal(status(400, { error: 'invalid_scope' }), 'rejected')
  assert.equal(status(200, { access_token: 'a', token_type: 'mac' }), 'rejected')
  assert.equal(status(200, { access_token: 'a b' }), 'rejected')
  assert.equal(status(200, { access_token: 'a'.repeat(8193) }), 'token_too_large')
  assert.equal(status(200, { access_token: 'a', refresh_token: 'r'.repeat(8193) }), 'token_too_large')
  assert.deepEqual(parseTokenResponse({ status: 200, body: '{"access_token":"a","token_type":"bearer","expires_in":60}' }, 1_000, 'r'),
    { status: 'ok', grant: { accessToken: 'a', refreshToken: 'r', expiresAt: new Date(61_000) } })
  assert.deepEqual(parseTokenResponse({ status: 200, body: '{"access_token":"a"}' }, 0, null),
    { status: 'ok', grant: { accessToken: 'a', refreshToken: null, expiresAt: null } })
  // 空的 refresh_token、error 当作没有，不丢掉刚签发的令牌。
  for (const extra of ['"refresh_token":""', '"refresh_token":null', '"error":null', '"error":""']) {
    assert.deepEqual(parseTokenResponse({ status: 200, body: `{"access_token":"a",${extra}}` }, 0, 'r'),
      { status: 'ok', grant: { accessToken: 'a', refreshToken: 'r', expiresAt: null } }, extra)
  }
})

test('OAuth 撤销：先刷新令牌后访问令牌；没有撤销端点时不发请求', async () => {
  const { transport, requests } = fakeTransport({ 'POST https://1.1.1.1/revoke': { status: 200 } })
  const protocol = new McpOAuthProtocol('public', { transport })
  assert.equal(await protocol.revoke(client, { accessToken: 'a', refreshToken: 'r' }), true)
  assert.deepEqual(requests.map(request => new URLSearchParams(request.body).get('token')), ['r', 'a'])
  assert.equal(await protocol.revoke({ ...client, revocationEndpoint: null }, { accessToken: 'a', refreshToken: null }), true)
  assert.equal(requests.length, 2)
  // 刷新令牌已撤销、只是不支持单独撤销访问令牌：不算失败；只有访问令牌时没有撤销成，算失败。
  const refreshOnly: McpOAuthTransport = async input => new URLSearchParams(input.body).get('token_type_hint') === 'refresh_token'
    ? { status: 200, headers: {}, body: '' } : { status: 400, headers: {}, body: '{"error":"unsupported_token_type"}' }
  const partial = new McpOAuthProtocol('public', { transport: refreshOnly })
  assert.equal(await partial.revoke(client, { accessToken: 'a', refreshToken: 'r' }), true)
  assert.equal(await partial.revoke(client, { accessToken: 'a', refreshToken: null }), false)
  const failing = new McpOAuthProtocol('public', { transport: fakeTransport({}).transport })
  assert.equal(await failing.revoke(client, { accessToken: 'a', refreshToken: null }), false)
})

test('WWW-Authenticate 的 Bearer 参数：带引号、转义与其他方案在前', () => {
  assert.deepEqual(bearerChallenge('Basic realm="x", Bearer realm="a, b", scope="r \\"w\\"", error=invalid_token'), { realm: 'a, b', scope: 'r "w"', error: 'invalid_token' })
  assert.deepEqual(bearerChallenge('Bearer'), {})
  assert.deepEqual(bearerChallenge(undefined), {})
})

test('地址范围：公网、内网、回环与保留地址；登记地址在内网或回环时才允许对应的地址', async () => {
  for (const [address, scope] of [
    ['8.8.8.8', 'public'], ['2606:4700::1111', 'public'], ['10.1.2.3', 'internal'], ['172.31.0.1', 'internal'], ['192.168.1.1', 'internal'],
    ['100.64.0.1', 'internal'], ['fd00::1', 'internal'], ['127.0.0.1', 'loopback'], ['::1', 'loopback'], ['169.254.169.254', 'reserved'],
    ['198.18.0.5', 'reserved'], ['0.0.0.0', 'reserved'], ['fe80::1', 'reserved'], ['::ffff:127.0.0.1', 'reserved'], ['::ffff:8.8.8.8', 'reserved'],
    ['2002:7f00:1::1', 'reserved'], ['64:ff9b:1::1', 'reserved'], ['64:ff9b::7f00:1', 'reserved'], ['fec0::1', 'reserved'], ['::7f00:1', 'reserved'],
    ['2001:0:7f00:1::1', 'reserved'], ['2001:4860:4860::8888', 'public'], ['nope', 'reserved'],
  ] as const) assert.equal(addressScope(address), scope, address)

  const scopeOf = (...addresses: string[]) => detectOAuthNetworkScope('https://mcp.example/mcp', {
    timeoutMs: 1_000, resolve: async () => addresses.map(address => ({ address, family: address.includes(':') ? 6 : 4 })),
  })
  assert.equal(await scopeOf('8.8.8.8'), 'public')
  assert.equal(await scopeOf('10.0.0.1', '192.168.0.1'), 'internal')
  assert.equal(await scopeOf('127.0.0.1', '::1'), 'loopback')
  // 公网服务的域名另外解析到本机或内网时不放宽。
  assert.equal(await scopeOf('8.8.8.8', '127.0.0.1'), 'public')
  assert.equal(await scopeOf('10.0.0.1', '127.0.0.1'), 'public')
  assert.equal(await scopeOf('169.254.169.254'), 'public')
  assert.equal(await scopeOf(), 'public')
  assert.equal(await detectOAuthNetworkScope('https://mcp.example/', { timeoutMs: 50, resolve: () => new Promise(() => undefined) }), 'public', '解析卡住按公网')

  const publicOnly = oauthNetworkPolicy('public')
  const withLoopback = oauthNetworkPolicy('loopback')
  for (const check of [checkOAuthRequestUrl, (url: unknown, policy: typeof publicOnly) => checkAuthorizationPageUrl(url, policy, 'auth.example')]) {
    assert.equal(check('https://auth.example/token', publicOnly), 'ok')
    for (const url of ['http://auth.example/token', 'https://u:p@auth.example', 'https://10.0.0.1', 'http://127.0.0.1:1', 'file:///etc', 7]) {
      assert.equal(check(url, publicOnly), 'blocked', String(url))
    }
    assert.equal(check('http://127.0.0.1:1/token', withLoopback), 'ok')
    assert.equal(check('http://auth.example/token', withLoopback), 'blocked')
  }
})

test('内网 HTTP 开关（UA22）：只对登记地址在内网的放行 HTTP；未开启时单独报出，不当作不支持', () => {
  assert.equal(isMcpOAuthInternalHttpAllowed({ DSH_WORK_MCP_OAUTH_ALLOW_INTERNAL_HTTP: 'true' }), true)
  for (const value of [undefined, 'false', '1', 'TRUE']) {
    assert.equal(isMcpOAuthInternalHttpAllowed({ DSH_WORK_MCP_OAUTH_ALLOW_INTERNAL_HTTP: value }), false, String(value))
  }
  const off = oauthNetworkPolicy('internal')
  const on = oauthNetworkPolicy('internal', true)
  // 服务端请求：解析之前只看开关；地址是否全在内网在发出前判断。
  assert.equal(checkOAuthRequestUrl('http://ferry.lan:18081/token', off), 'blocked_http')
  assert.equal(checkOAuthRequestUrl('http://192.168.31.46:18081/token', off), 'blocked_http')
  assert.equal(checkOAuthRequestUrl('http://ferry.lan:18081/token', on), 'ok')
  assert.equal(checkOAuthRequestUrl('http://192.168.31.46:18081/token', on), 'ok')
  assert.equal(checkOAuthRequestUrl('https://ferry.lan/token', off), 'ok')
  for (const url of ['http://8.8.8.8/token', 'http://169.254.169.254/', 'http://127.0.0.1:1/token']) {
    assert.equal(checkOAuthRequestUrl(url, on), 'blocked', url)
    assert.equal(checkOAuthRequestUrl(url, off), 'blocked', url)
  }
  // 公网与回环登记不受开关影响。
  for (const scope of ['public', 'loopback'] as const) {
    assert.equal(checkOAuthRequestUrl('http://10.0.0.5/token', oauthNetworkPolicy(scope, true)), 'blocked', scope)
    assert.equal(checkOAuthRequestUrl('http://ferry.lan/token', oauthNetworkPolicy(scope, true)), 'blocked', scope)
  }
  // 浏览器打开的授权页：只认内网 IP 或与登记地址相同的主机。
  assert.equal(checkAuthorizationPageUrl('http://ferry.lan:18081/authorize', on, 'ferry.lan'), 'ok')
  assert.equal(checkAuthorizationPageUrl('http://FERRY.lan/authorize', on, 'ferry.lan'), 'ok')
  assert.equal(checkAuthorizationPageUrl('http://10.0.0.9/authorize', on, 'ferry.lan'), 'ok')
  assert.equal(checkAuthorizationPageUrl('http://login.example/authorize', on, 'ferry.lan'), 'blocked')
  assert.equal(checkAuthorizationPageUrl('http://8.8.8.8/authorize', on, 'ferry.lan'), 'blocked')
  assert.equal(checkAuthorizationPageUrl('http://ferry.lan/authorize', off, 'ferry.lan'), 'blocked_http')
  assert.equal(checkAuthorizationPageUrl('http://login.example/authorize', off, 'ferry.lan'), 'blocked')
})

test('内网 HTTP 开关（UA22）：发现时授权页、令牌与可选地址按开关报错，不清空成没有', async () => {
  const lan = 'http://10.0.0.5:18081'
  const table = (server: object = {}): Record<string, Reply> => ({
    [`POST ${lan}/mcp`]: { status: 401, headers: { 'www-authenticate': `Bearer resource_metadata="${lan}/meta"` } },
    [`GET ${lan}/meta`]: { status: 200, body: { resource: `${lan}/mcp`, authorization_servers: [lan] } },
    [`GET ${lan}/.well-known/oauth-authorization-server`]: { status: 200, body: {
      issuer: lan, authorization_endpoint: `${lan}/authorize`, token_endpoint: `${lan}/token`, revocation_endpoint: `${lan}/revoke`,
      code_challenge_methods_supported: ['S256'], ...server,
    } },
  })
  const discoverLan = (replies: Record<string, Reply>, allowInternalHttp: boolean) =>
    McpOAuthProtocol.discover(`${lan}/mcp`, { transport: fakeTransport(replies).transport, allowInternalHttp })
  const blockedHttp = (error: unknown) => error instanceof McpOAuthDiscoveryError && error.kind === 'blocked_http' && error.message === MCP_OAUTH_HTTP_BLOCKED_MESSAGE

  const allowed = await discoverLan(table(), true)
  assert.equal(allowed.networkScope, 'internal')
  assert.equal(allowed.revocationEndpoint, `${lan}/revoke`)
  await assert.rejects(discoverLan(table(), false), blockedHttp)
  // 授权与令牌地址是 HTTPS，只有撤销地址是 HTTP：报开关未开启，而不是当作没有撤销地址。
  const https = 'https://10.0.0.5'
  await assert.rejects(discoverLan(table({ issuer: lan, authorization_endpoint: `${https}/authorize`, token_endpoint: `${https}/token` }), false), blockedHttp)
  // 其余无效的可选地址仍按没有处理。
  const withoutRevoke = await discoverLan(table({ revocation_endpoint: 'http://8.8.8.8/revoke' }), true)
  assert.equal(withoutRevoke.revocationEndpoint, null)
  // 传输层拦下的同样单独报出。
  const refusing: McpOAuthTransport = async () => { throw new McpOAuthTransportError('blocked_http', MCP_OAUTH_HTTP_BLOCKED_MESSAGE) }
  await assert.rejects(McpOAuthProtocol.discover(`${lan}/mcp`, { transport: refusing }), blockedHttp)
})

async function withServer(handler: Parameters<typeof createServer>[1], run: (base: string) => Promise<void>) {
  const server: Server = createServer(handler)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  try { await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`) } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
}

test('内网 HTTP 开关（UA22）：发现时写成主机名的 HTTP 地址按解析结果判断；多个授权服务器时优先报开关未开启', async () => {
  const lan = 'http://10.0.0.5:18081'
  const corp = 'http://auth.corp'
  const table = (server: object = {}, issuers = [lan]): Record<string, Reply> => ({
    [`POST ${lan}/mcp`]: { status: 401, headers: { 'www-authenticate': `Bearer resource_metadata="${lan}/meta"` } },
    [`GET ${lan}/meta`]: { status: 200, body: { resource: `${lan}/mcp`, authorization_servers: issuers } },
    [`GET ${lan}/.well-known/oauth-authorization-server`]: { status: 200, body: {
      issuer: lan, authorization_endpoint: `${lan}/authorize`, token_endpoint: `${lan}/token`,
      code_challenge_methods_supported: ['S256'], ...server,
    } },
  })
  // auth.corp 解析到哪里由各用例给出。
  const discoverWith = (replies: Record<string, Reply>, addresses: string[], allowInternalHttp = true) => McpOAuthProtocol.discover(`${lan}/mcp`, {
    transport: fakeTransport(replies).transport, allowInternalHttp,
    network: { resolve: async () => addresses.map(address => ({ address, family: 4 })) },
  })
  const internal = await discoverWith(table({ token_endpoint: `${corp}/token`, revocation_endpoint: `${corp}/revoke` }), ['10.0.0.7'])
  assert.deepEqual([internal.tokenEndpoint, internal.revocationEndpoint], [`${corp}/token`, `${corp}/revoke`])
  // 解析到公网、混有公网或解析不到：必填的令牌地址报不支持，可选的撤销地址按没有。
  for (const addresses of [['8.8.8.8'], ['10.0.0.7', '8.8.8.8'], []]) {
    await assert.rejects(discoverWith(table({ token_endpoint: `${corp}/token` }), addresses), rejectsAs('unsupported'), addresses.join(','))
    const withoutRevoke = await discoverWith(table({ revocation_endpoint: `${corp}/revoke` }), addresses)
    assert.equal(withoutRevoke.revocationEndpoint, null, addresses.join(','))
  }

  // 第一个授权服务器不支持 PKCE，第二个只因开关未开启：报开关。
  const other = 'https://10.0.0.6'
  const twoServers = {
    ...table({}, [other, lan]),
    [`GET ${other}/.well-known/oauth-authorization-server`]: { status: 200, body: {
      issuer: other, authorization_endpoint: `${other}/authorize`, token_endpoint: `${other}/token`, code_challenge_methods_supported: ['plain'],
    } },
  }
  await assert.rejects(discoverWith(twoServers, [], false), (error: unknown) => error instanceof McpOAuthDiscoveryError && error.kind === 'blocked_http')
})

test('OAuth 传输：不跟随重定向；域名解析到不允许的地址时不发请求；超时与响应过大视为连不上', async () => {
  const policy = oauthNetworkPolicy('loopback')
  const kind = (expected: string) => (error: unknown) => error instanceof McpOAuthTransportError && error.kind === expected
  let hits = 0
  await withServer((request, response) => {
    hits += 1
    if (request.url === '/slow') return
    if (request.url === '/large') { response.end('x'.repeat(300 * 1024)); return }
    response.writeHead(302, { Location: '/elsewhere' }).end('moved')
  }, async base => {
    const response = await sendMcpOAuthRequest({ url: `${base}/redirect`, method: 'POST', body: 'a=1' }, { policy, timeoutMs: 2_000 })
    assert.deepEqual([response.status, response.body, hits], [302, 'moved', 1])
    await assert.rejects(sendMcpOAuthRequest({ url: `${base}/slow`, method: 'GET' }, { policy, timeoutMs: 100 }), kind('unreachable'))
    await assert.rejects(sendMcpOAuthRequest({ url: `${base}/large`, method: 'GET' }, { policy, timeoutMs: 2_000 }), kind('unreachable'))
    hits = 0
    const port = new URL(base).port
    // 域名任一地址不允许即拒绝：不挑其中的公网地址。
    for (const address of ['127.0.0.1', '10.0.0.1', '169.254.169.254', '::ffff:127.0.0.1']) {
      await assert.rejects(sendMcpOAuthRequest({ url: `https://auth.example:${port}/token`, method: 'GET' }, {
        policy: oauthNetworkPolicy('public'), timeoutMs: 2_000,
        resolve: async () => [{ address: '8.8.8.8', family: 4 }, { address, family: address.includes(':') ? 6 : 4 }],
      }), kind('blocked'), address)
    }
    assert.equal(hits, 0)
  })
  await assert.rejects(sendMcpOAuthRequest({ url: 'https://auth.example/', method: 'GET' }, {
    policy, timeoutMs: 100, resolve: () => new Promise(() => undefined),
  }), kind('unreachable'), '解析卡住同样受时限约束')
})

test('内网 HTTP 开关（UA22）：开启后解析到的地址须全在内网才发出 HTTP 请求；未开启时不解析也不发出', async () => {
  const kind = (expected: string) => (error: unknown) => error instanceof McpOAuthTransportError && error.kind === expected
  let hits = 0
  await withServer((_request, response) => { hits += 1; response.end('ok') }, async base => {
    const port = new URL(base).port
    const url = `http://ferry.lan:${port}/token`
    // 本机的假服务器当作内网：解析到 127.0.0.1，并把它分类为内网。
    const asInternal = { resolve: async () => [{ address: '127.0.0.1', family: 4 }], classify: () => 'internal' as const }
    const on = oauthNetworkPolicy('internal', true)
    const response = await sendMcpOAuthRequest({ url, method: 'GET' }, { policy: on, timeoutMs: 2_000, ...asInternal })
    assert.deepEqual([response.status, response.body, hits], [200, 'ok', 1])
    let resolved = 0
    await assert.rejects(sendMcpOAuthRequest({ url, method: 'GET' }, {
      policy: oauthNetworkPolicy('internal'), timeoutMs: 2_000, resolve: async () => { resolved += 1; return [] },
    }), (error: unknown) => kind('blocked_http')(error) && (error as Error).message === MCP_OAUTH_HTTP_BLOCKED_MESSAGE)
    assert.equal(resolved, 0)
    // 开启后也不能借 HTTP 访问公网：任一地址在公网或保留地址即拒绝。
    for (const addresses of [['8.8.8.8'], ['10.0.0.1', '8.8.8.8'], ['169.254.169.254']]) {
      await assert.rejects(sendMcpOAuthRequest({ url, method: 'GET' }, {
        policy: on, timeoutMs: 2_000, resolve: async () => addresses.map(address => ({ address, family: 4 })),
      }), kind('blocked'), addresses.join(','))
    }
    assert.equal(hits, 1)
  })
})

test('认证判定：只有 OAuth 区分 403 的 insufficient_scope', async () => {
  const fetch = (status: number, header: string) => async () => new Response('', { status, headers: { 'WWW-Authenticate': header } })
  const scope = fetch(403, 'Bearer error="insufficient_scope", scope="write"')
  assert.equal(await probeMcpAuthentication(endpoint, {}, { fetch: scope, detectInsufficientScope: true }), 'insufficient_scope')
  assert.equal(await probeMcpAuthentication(endpoint, {}, { fetch: scope }), 'invalid')
  assert.equal(await probeMcpAuthentication(endpoint, {}, { fetch: fetch(403, 'Bearer error="invalid_token"'), detectInsufficientScope: true }), 'invalid')
  assert.equal(await probeMcpAuthentication(endpoint, {}, { fetch: fetch(401, 'Bearer error="insufficient_scope"'), detectInsufficientScope: true }), 'invalid')
})

test('OAuth 授权地址：保留端点自带的参数；没有权限时不带 scope，带 offline_access 时要求确认', () => {
  const input = {
    authorizationEndpoint: 'https://auth.example/authorize?tenant=a', clientId: 'c 1', redirectUri: 'https://work.example/oauth/mcp/callback',
    resource: 'https://mcp.example/mcp', state: 's1', codeChallenge: 'ch',
  }
  const plain = new URL(buildAuthorizationUrl({ ...input, scope: '' }))
  assert.deepEqual(Object.fromEntries(plain.searchParams), {
    tenant: 'a', response_type: 'code', client_id: 'c 1', redirect_uri: 'https://work.example/oauth/mcp/callback', state: 's1',
    code_challenge: 'ch', code_challenge_method: 'S256', resource: 'https://mcp.example/mcp',
  })
  const offline = new URL(buildAuthorizationUrl({ ...input, scope: 'read offline_access' }))
  assert.equal(offline.searchParams.get('scope'), 'read offline_access')
  assert.equal(offline.searchParams.get('prompt'), 'consent')
  const { verifier, challenge } = createPkce()
  assert.match(verifier, /^[A-Za-z0-9_-]{43}$/)
  assert.equal(challenge, createHash('sha256').update(verifier).digest('base64url'))
})
