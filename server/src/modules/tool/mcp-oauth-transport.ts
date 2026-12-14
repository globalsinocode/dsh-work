import { lookup } from 'node:dns/promises'
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { isIP, type LookupFunction } from 'node:net'

import { addressScope, type AddressScope } from '../../infrastructure/network-address.ts'

/**
 * MCP 员工个人授权方案 5.3“服务端请求的地址限制”：授权服务器的地址由对方返回，发现、注册、换取、刷新与撤销请求
 * 都经这里发出：只走 HTTPS、不跟随重定向，先解析域名并检查全部地址，再按检查过的地址连接（避免校验后再被改指）。
 * 登记地址本身在内网或回环时才允许对应的地址，只在登记时判断一次并随客户端保存；回环可用 HTTP。
 * 链路本地等保留地址一律拒绝。
 *
 * 内网 HTTP 开关（UA22）：开启时，登记地址在内网的 Connector 也可用 HTTP，但服务端请求解析到的全部地址都须在内网；
 * 浏览器打开的授权页不经服务端解析，只认内网 IP 或与登记地址相同的主机。开关按启动配置判断，不随客户端保存。
 */
export type McpOAuthNetworkScope = 'public' | 'internal' | 'loopback'

export interface McpOAuthNetworkPolicy {
  readonly scopes: ReadonlySet<AddressScope>
  /** `allowed`：开关开启且登记地址在内网；`switch_off`：登记地址在内网而开关未开启；`none`：不适用。 */
  readonly internalHttp: 'allowed' | 'switch_off' | 'none'
}

/** 部署开关 `DSH_WORK_MCP_OAUTH_ALLOW_INTERNAL_HTTP`，只认 `true`。 */
export function isMcpOAuthInternalHttpAllowed(env: Record<string, string | undefined>): boolean {
  return env['DSH_WORK_MCP_OAUTH_ALLOW_INTERNAL_HTTP'] === 'true'
}

export function oauthNetworkPolicy(scope: McpOAuthNetworkScope, allowInternalHttp = false): McpOAuthNetworkPolicy {
  return {
    scopes: new Set<AddressScope>(['public', scope]),
    internalHttp: scope !== 'internal' ? 'none' : allowInternalHttp ? 'allowed' : 'switch_off',
  }
}

/** `blocked_http`：只因内网 HTTP 开关未开启而不能访问。 */
export type McpOAuthUrlVerdict = 'ok' | 'blocked' | 'blocked_http'

export const MCP_OAUTH_HTTP_BLOCKED_MESSAGE = '该服务的 OAuth 地址是 HTTP，需开启 DSH_WORK_MCP_OAUTH_ALLOW_INTERNAL_HTTP 或改用 HTTPS'
const BLOCKED_MESSAGE = 'OAuth 地址必须是 HTTPS，且不能指向不允许访问的地址'

export interface McpOAuthRequest {
  url: string
  method: 'GET' | 'POST'
  headers?: Record<string, string>
  body?: string
}

export interface McpOAuthResponse {
  status: number
  headers: IncomingHttpHeaders
  body: string
}

/** `blocked`：地址不允许访问；`blocked_http`：只因内网 HTTP 开关未开启；`unreachable`：解析失败、连不上、超时或响应过大。 */
export class McpOAuthTransportError extends Error {
  readonly kind: 'blocked' | 'blocked_http' | 'unreachable'

  constructor(kind: 'blocked' | 'blocked_http' | 'unreachable', message: string) {
    super(message)
    this.kind = kind
  }
}

const MAX_RESPONSE_BYTES = 256 * 1024

type ResolveAddresses = (hostname: string) => Promise<Array<{ address: string; family: number }>>
type ClassifyAddress = (address: string) => AddressScope

const resolveHost: ResolveAddresses = hostname => lookup(hostname, { all: true, verbatim: true })

/** 域名解析与地址分类；只有测试替换（让本机的假服务器被当作内网）。 */
export interface McpOAuthNetworkOverrides {
  resolve?: ResolveAddresses
  classify?: ClassifyAddress
}

/**
 * 登记地址所在的范围，只在检查授权方式与登记时调用。全部地址同在内网或同在回环时才算；
 * 公网与内网混合、解析不了或超时的都按公网，不放宽。
 */
export async function detectOAuthNetworkScope(
  endpoint: string, options: { timeoutMs: number } & McpOAuthNetworkOverrides,
): Promise<McpOAuthNetworkScope> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<[]>(resolve => { timer = setTimeout(() => resolve([]), options.timeoutMs) })
  const addresses = await Promise.race([
    timeout, resolveAddresses(new URL(endpoint), options.resolve ?? resolveHost).catch(() => []),
  ]).finally(() => clearTimeout(timer))
  const classify = options.classify ?? addressScope
  const scopes = new Set(addresses.map(item => classify(item.address)))
  const [scope] = scopes
  return scopes.size === 1 && (scope === 'internal' || scope === 'loopback') ? scope : 'public'
}

/**
 * 服务端请求（发现、注册、换取、刷新、撤销）在解析之前的检查。内网 HTTP 在这里只看开关，地址是否全在内网在发出前按解析结果判断。
 * 开关未开启时直接给出 `blocked_http`，不必解析。
 */
export function checkOAuthRequestUrl(value: unknown, policy: McpOAuthNetworkPolicy): McpOAuthUrlVerdict {
  const url = parseOAuthUrl(value)
  if (!url) return 'blocked'
  const host = hostOf(url)
  if (isIP(host) && !policy.scopes.has(addressScope(host))) return 'blocked'
  if (url.protocol === 'https:' || isLoopbackHttp(host, policy)) return 'ok'
  if (policy.internalHttp === 'none' || (isIP(host) && addressScope(host) !== 'internal')) return 'blocked'
  return policy.internalHttp === 'allowed' ? 'ok' : 'blocked_http'
}

/**
 * 浏览器打开的授权页：服务端不解析它，HTTP 只认内网 IP 或与登记地址相同的主机。
 * `registeredHost` 是登记地址（MCP 服务地址）的主机名。
 */
export function checkAuthorizationPageUrl(value: unknown, policy: McpOAuthNetworkPolicy, registeredHost: string): McpOAuthUrlVerdict {
  const url = parseOAuthUrl(value)
  if (!url) return 'blocked'
  const host = hostOf(url)
  if (isIP(host) && !policy.scopes.has(addressScope(host))) return 'blocked'
  if (url.protocol === 'https:' || isLoopbackHttp(host, policy)) return 'ok'
  if (policy.internalHttp === 'none') return 'blocked'
  const known = isIP(host) ? addressScope(host) === 'internal' : host.toLowerCase() === registeredHost.replace(/^\[|\]$/g, '').toLowerCase()
  if (!known) return 'blocked'
  return policy.internalHttp === 'allowed' ? 'ok' : 'blocked_http'
}

/**
 * 登记时校验元数据中服务端要请求的地址（UA22）：在 `checkOAuthRequestUrl` 之外，开关开启时写成主机名的 HTTP 地址
 * 先解析，全部地址在内网才算可用；解析不到或有任一地址不在内网的按不允许，必填的报不支持、可选的按没有。
 */
export async function checkOAuthRequestAddresses(
  value: unknown, policy: McpOAuthNetworkPolicy, options: { timeoutMs: number } & McpOAuthNetworkOverrides,
): Promise<McpOAuthUrlVerdict> {
  const verdict = checkOAuthRequestUrl(value, policy)
  if (verdict !== 'ok') return verdict
  const url = new URL(value as string)
  const host = hostOf(url)
  if (url.protocol !== 'http:' || isIP(host) || isLoopbackHttp(host, policy)) return 'ok'
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<[]>(resolve => { timer = setTimeout(() => resolve([]), options.timeoutMs) })
  const addresses = await Promise.race([
    timeout, resolveAddresses(url, options.resolve ?? resolveHost).catch(() => []),
  ]).finally(() => clearTimeout(timer))
  const classify = options.classify ?? addressScope
  return addresses.length > 0 && addresses.every(item => classify(item.address) === 'internal') ? 'ok' : 'blocked'
}

export async function sendMcpOAuthRequest(
  input: McpOAuthRequest,
  options: { policy: McpOAuthNetworkPolicy; timeoutMs: number } & McpOAuthNetworkOverrides,
): Promise<McpOAuthResponse> {
  const verdict = checkOAuthRequestUrl(input.url, options.policy)
  if (verdict !== 'ok') {
    throw new McpOAuthTransportError(verdict, verdict === 'blocked_http' ? MCP_OAUTH_HTTP_BLOCKED_MESSAGE : BLOCKED_MESSAGE)
  }
  const url = new URL(input.url)
  const classify = options.classify ?? addressScope
  const controller = new AbortController()
  let timer: NodeJS.Timeout | undefined
  // 域名解析不支持取消，与计时竞争：整次请求（含解析）不超过时限。
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort()
      reject(new McpOAuthTransportError('unreachable', 'OAuth 请求超时'))
    }, options.timeoutMs)
  })
  try {
    return await Promise.race([timeout, (async () => {
      const addresses = await resolveAddresses(url, options.resolve ?? resolveHost)
        .catch(() => { throw new McpOAuthTransportError('unreachable', `无法解析 ${url.hostname}`) })
      if (!addresses.length) throw new McpOAuthTransportError('unreachable', `无法解析 ${url.hostname}`)
      const scopes = addresses.map(item => classify(item.address))
      // HTTP 只在解析到的全部地址都在回环（回环登记）或都在内网（开关开启的内网登记）时放行，不能借 HTTP 访问公网。
      const httpAllowed = scopes.every(scope => scope === 'loopback')
        || (options.policy.internalHttp === 'allowed' && scopes.every(scope => scope === 'internal'))
      if (scopes.some(scope => !options.policy.scopes.has(scope)) || (url.protocol === 'http:' && !httpAllowed)) {
        throw new McpOAuthTransportError('blocked', `${url.hostname} 指向内网、回环或保留地址，不允许访问`)
      }
      return send(url, input, addresses, controller.signal)
    })()])
  } finally {
    clearTimeout(timer)
  }
}

/** HTTP 与 HTTPS、不带账号密码与片段、长度有限的地址。 */
function parseOAuthUrl(value: unknown): URL | undefined {
  if (typeof value !== 'string' || value.length > 2048) return undefined
  let url: URL
  try { url = new URL(value) } catch { return undefined }
  if (url.username || url.password || url.hash) return undefined
  return url.protocol === 'https:' || url.protocol === 'http:' ? url : undefined
}

function hostOf(url: URL) {
  return url.hostname.replace(/^\[|\]$/g, '')
}

function isLoopbackHttp(host: string, policy: McpOAuthNetworkPolicy) {
  return policy.scopes.has('loopback') && (host === 'localhost' || (isIP(host) > 0 && addressScope(host) === 'loopback'))
}

async function resolveAddresses(url: URL, resolve: ResolveAddresses) {
  const host = url.hostname.replace(/^\[|\]$/g, '')
  const family = isIP(host)
  return family ? [{ address: host, family }] : resolve(host)
}

function send(
  url: URL,
  input: McpOAuthRequest,
  addresses: Array<{ address: string; family: number }>,
  signal: AbortSignal,
): Promise<McpOAuthResponse> {
  const pinned: LookupFunction = (_hostname, options, callback) => {
    if (options.all) callback(null, addresses)
    else callback(null, addresses[0]!.address, addresses[0]!.family)
  }
  return new Promise((resolve, reject) => {
    const unreachable = (message: string) => reject(new McpOAuthTransportError('unreachable', message))
    const request = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, {
      method: input.method,
      // 不复用连接：复用的连接可能是按另一个 Connector 的地址范围建立的。
      agent: false,
      lookup: pinned,
      signal,
      headers: {
        'User-Agent': 'dsh-work',
        ...input.headers,
        ...(input.body === undefined ? {} : { 'Content-Length': String(Buffer.byteLength(input.body)) }),
      },
    }, response => {
      const chunks: Buffer[] = []
      let size = 0
      response.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > MAX_RESPONSE_BYTES) {
          unreachable('OAuth 响应过大')
          request.destroy()
          return
        }
        chunks.push(chunk)
      })
      response.on('end', () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks).toString('utf8') }))
      response.on('error', () => unreachable(`${url.hostname} 连接中断`))
    })
    request.on('error', () => unreachable(`${url.hostname} 连不上`))
    request.end(input.body)
  })
}
