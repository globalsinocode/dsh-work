import { createHash, randomBytes } from 'node:crypto'

import type { McpOAuthTokens } from './postgres-encrypted-credential-store.ts'
import {
  MCP_OAUTH_HTTP_BLOCKED_MESSAGE, McpOAuthTransportError, checkAuthorizationPageUrl, checkOAuthRequestAddresses, checkOAuthRequestUrl,
  detectOAuthNetworkScope,
  oauthNetworkPolicy, sendMcpOAuthRequest,
  type McpOAuthNetworkOverrides, type McpOAuthNetworkPolicy, type McpOAuthNetworkScope, type McpOAuthRequest, type McpOAuthResponse,
  type McpOAuthUrlVerdict,
} from './mcp-oauth-transport.ts'

/**
 * MCP 员工个人授权方案 5.3 的 OAuth 协议部分：发现、动态注册、换取、刷新与撤销。只发请求、解析与校验响应，
 * 不读写数据库；发往提供方的内容（授权码、令牌、密钥）不出现在任何错误消息里。
 */

export type McpOAuthTokenAuthMethod = 'none' | 'client_secret_basic' | 'client_secret_post'

/** 登记时从服务与授权服务器的元数据读到的信息。 */
export interface McpOAuthDiscovery {
  /** 登记地址所在的范围，随客户端保存；之后的请求按它限制，不再按域名重新判断。 */
  networkScope: McpOAuthNetworkScope
  resource: string
  issuer: string
  authorizationEndpoint: string
  tokenEndpoint: string
  registrationEndpoint: string | null
  revocationEndpoint: string | null
  userinfoEndpoint?: string | null
  issParameterSupported: boolean
  /** 平台支持且授权服务器接受的客户端认证方式，按优先顺序。 */
  tokenAuthMethods: McpOAuthTokenAuthMethod[]
  /** 服务列出的权限范围（UA15），不含 `offline_access`；空表示没有列出。 */
  scopes: string[]
  offlineAccess: boolean
}

export interface McpOAuthClientCredentials {
  clientId: string
  clientSecret: string | null
  tokenAuthMethod: McpOAuthTokenAuthMethod
}

/** 换取、刷新与撤销所需的客户端信息。 */
export interface McpOAuthClient extends McpOAuthClientCredentials {
  resource: string
  tokenEndpoint: string
  revocationEndpoint: string | null
  userinfoEndpoint?: string | null
}

export interface McpOAuthTokenGrant extends McpOAuthTokens {
  /** 提供方没有给有效期时为空。 */
  expiresAt: Date | null
}

/**
 * `invalid_grant`：授权码或刷新令牌无效；`invalid_client`：客户端被拒；`unreachable`：连不上或提供方暂时出错；
 * `token_too_large`：令牌超过保存上限；`rejected`：其余拒绝与不符合规范的响应。已经签发、但平台不能保存的令牌在
 * `unsaved`，供调用方撤销。
 */
export type McpOAuthTokenResult =
  | { status: 'ok'; grant: McpOAuthTokenGrant }
  | { status: 'invalid_grant' | 'invalid_client' | 'unreachable' | 'token_too_large' | 'rejected'; error: string; unsaved?: McpOAuthTokens }

/** `unsupported`：服务没有可用的 OAuth；`unreachable`：暂时连不上，可以重试；`blocked_http`：OAuth 地址是 HTTP，内网 HTTP 开关未开启。 */
export class McpOAuthDiscoveryError extends Error {
  readonly kind: 'unsupported' | 'unreachable' | 'blocked_http'

  constructor(kind: 'unsupported' | 'unreachable' | 'blocked_http', message: string) {
    super(message)
    this.kind = kind
  }
}

export type McpOAuthTransport = typeof sendMcpOAuthRequest

export interface McpOAuthProtocolOptions {
  transport?: McpOAuthTransport
  /** 单次请求的时限。 */
  timeoutMs?: number
  /** 内网 HTTP 开关（UA22），按启动配置。 */
  allowInternalHttp?: boolean
  /** 只有测试替换。 */
  network?: McpOAuthNetworkOverrides
}

const DEFAULT_REQUEST_TIMEOUT_MS = 10_000
const MAX_TOKEN_BYTES = 8192
const JSON_HEADERS = { Accept: 'application/json' }

export class McpOAuthProtocol {
  private readonly transport: McpOAuthTransport
  private readonly timeoutMs: number
  private readonly policy: McpOAuthNetworkPolicy
  private readonly networkScope: McpOAuthNetworkScope
  private readonly network: McpOAuthNetworkOverrides

  constructor(networkScope: McpOAuthNetworkScope, options: McpOAuthProtocolOptions = {}) {
    this.networkScope = networkScope
    this.policy = oauthNetworkPolicy(networkScope, options.allowInternalHttp === true)
    this.transport = options.transport ?? sendMcpOAuthRequest
    this.timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    this.network = options.network ?? {}
  }

  /** 检查授权方式与登记时：按登记地址确定范围并读取授权信息。 */
  static async discover(endpoint: string, options: McpOAuthProtocolOptions = {}): Promise<McpOAuthDiscovery> {
    const networkScope = await detectOAuthNetworkScope(endpoint, {
      timeoutMs: options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS, ...options.network,
    })
    return new McpOAuthProtocol(networkScope, options).discover(endpoint)
  }

  private async discover(endpoint: string): Promise<McpOAuthDiscovery> {
    const { metadata: resourceMetadata, challengeScope } = await this.discoverResource(endpoint)
    const resource = resourceMetadata['resource']
    if (typeof resource !== 'string' || !coversEndpoint(resource, endpoint)) {
      throw new McpOAuthDiscoveryError('unsupported', '服务的授权信息与登记地址不符')
    }
    const issuers = stringList(resourceMetadata['authorization_servers'])
    if (!issuers.length) throw new McpOAuthDiscoveryError('unsupported', '服务没有说明使用哪个授权服务器')
    let failure: unknown
    for (const issuer of issuers) {
      try {
        const server = await this.discoverAuthorizationServer(issuer, new URL(endpoint).hostname)
        // 授权服务器的 scopes_supported 是提供方全部服务共用的，不用来列权限，只用来判断是否支持 offline_access。
        const listed = challengeScope.length ? challengeScope : stringList(resourceMetadata['scopes_supported'])
        return {
          networkScope: this.networkScope,
          resource,
          ...server.discovery,
          scopes: [...new Set(listed)].filter(scope => scope !== 'offline_access'),
          offlineAccess: server.offlineAccess || listed.includes('offline_access'),
        }
      } catch (cause) {
        // 只因开关未开启的优先报出：否则管理员只看到“不支持”，不知道开启开关即可。
        const blockedHttp = cause instanceof McpOAuthDiscoveryError && cause.kind === 'blocked_http'
        if (blockedHttp && !(failure instanceof McpOAuthDiscoveryError && failure.kind === 'blocked_http')) failure = cause
        else failure ??= cause
      }
    }
    throw failure
  }

  /** 动态注册（RFC 7591）：只在管理员点“登记”或“重新注册”时调用，检查时不注册。 */
  async register(
    discovery: Pick<McpOAuthDiscovery, 'registrationEndpoint' | 'tokenAuthMethods' | 'offlineAccess'>,
    input: { clientName: string; redirectUri: string; scopes: string[] },
  ): Promise<McpOAuthClientCredentials> {
    if (!discovery.registrationEndpoint) throw new McpOAuthDiscoveryError('unsupported', '授权服务器不支持自动注册')
    const method = discovery.tokenAuthMethods[0] ?? 'client_secret_basic'
    const scope = requestedScope(input.scopes, discovery.offlineAccess)
    const response = await this.discoveryRequest({
      url: discovery.registrationEndpoint,
      method: 'POST',
      headers: { ...JSON_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: input.clientName,
        redirect_uris: [input.redirectUri],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: method,
        ...(scope ? { scope } : {}),
      }),
    })
    if (isUnavailable(response.status)) throw new McpOAuthDiscoveryError('unreachable', '授权服务器暂时不可用，没有注册')
    const body = jsonObject(response.body)
    const clientId = body?.['client_id']
    if ((response.status !== 201 && response.status !== 200) || typeof clientId !== 'string' || !clientId || clientId.length > 2048) {
      throw new McpOAuthDiscoveryError('unsupported', '授权服务器拒绝了自动注册')
    }
    const clientSecret = typeof body?.['client_secret'] === 'string' && body['client_secret'] ? body['client_secret'] : null
    // 以授权服务器实际登记的方式为准；没有发密钥的就是公开客户端。
    const registered = body?.['token_endpoint_auth_method'] ?? method
    if (clientSecret === null) return { clientId, clientSecret, tokenAuthMethod: 'none' }
    if (registered === 'none') return { clientId, clientSecret: null, tokenAuthMethod: 'none' }
    if (registered !== 'client_secret_basic' && registered !== 'client_secret_post') {
      throw new McpOAuthDiscoveryError('unsupported', '授权服务器要求平台不支持的客户端认证方式')
    }
    return { clientId, clientSecret, tokenAuthMethod: registered }
  }

  async exchange(client: McpOAuthClient, input: { code: string; codeVerifier: string; redirectUri: string }): Promise<McpOAuthTokenResult> {
    return this.requestTokens(client, {
      grant_type: 'authorization_code', code: input.code, code_verifier: input.codeVerifier, redirect_uri: input.redirectUri,
    }, null)
  }

  /** 提供方没有轮换刷新令牌时沿用原来的。 */
  async refresh(client: McpOAuthClient, refreshToken: string): Promise<McpOAuthTokenResult> {
    return this.requestTokens(client, { grant_type: 'refresh_token', refresh_token: refreshToken }, refreshToken)
  }

  async readSubject(endpoint: string, accessToken: string): Promise<string | null> {
    try {
      const response = await this.transport({
        url: endpoint, method: 'GET', headers: { ...JSON_HEADERS, Authorization: `Bearer ${accessToken}` },
      }, { policy: this.policy, timeoutMs: this.timeoutMs, ...this.network })
      const subject = response.status === 200 ? jsonObject(response.body)?.['sub'] : undefined
      return typeof subject === 'string' && subject.length > 0 && subject.length <= 512 ? subject : null
    } catch (cause) {
      if (!(cause instanceof McpOAuthTransportError)) throw cause
      return null
    }
  }

  /**
   * 撤销（RFC 7009）：先撤销刷新令牌，再撤销访问令牌。没有撤销端点时视为完成；任一失败返回 false。
   * 刷新令牌已撤销、提供方只是不支持单独撤销访问令牌（`unsupported_token_type`）的，不算失败。
   */
  async revoke(client: McpOAuthClient, tokens: McpOAuthTokens): Promise<boolean> {
    if (!client.revocationEndpoint) return true
    let revoked = true
    for (const [hint, token] of [['refresh_token', tokens.refreshToken], ['access_token', tokens.accessToken]] as const) {
      if (!token) continue
      try {
        const response = await this.sendForm(client, client.revocationEndpoint, { token, token_type_hint: hint })
        if (response.status === 200) continue
        const unsupported = jsonObject(response.body)?.['error'] === 'unsupported_token_type'
        if (!(unsupported && hint === 'access_token' && tokens.refreshToken && revoked)) revoked = false
      } catch {
        revoked = false
      }
    }
    return revoked
  }

  private async discoverResource(endpoint: string) {
    // 写法同认证探测（5.4）：不带凭据的一次无副作用 ping，只看 401 给出的授权信息。
    const challenge = await this.discoveryRequest({
      url: endpoint,
      method: 'POST',
      headers: { Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'dsh-work-oauth-discovery', method: 'ping' }),
    })
    const header = challenge.status === 401 ? bearerChallenge(challenge.headers['www-authenticate']) : {}
    const url = new URL(endpoint)
    const path = url.pathname.replace(/\/+$/, '')
    const candidates = header['resource_metadata']
      ? [header['resource_metadata']]
      : [...new Set([`${url.origin}/.well-known/oauth-protected-resource${path}`, `${url.origin}/.well-known/oauth-protected-resource`])]
    const metadata = await this.firstMetadata(candidates)
    if (!metadata) throw new McpOAuthDiscoveryError('unsupported', '服务没有提供 OAuth 授权信息')
    return { metadata, challengeScope: (header['scope'] ?? '').split(/\s+/).filter(Boolean) }
  }

  /** `registeredHost`：登记地址的主机，用于检查浏览器打开的授权页（UA22）。 */
  private async discoverAuthorizationServer(issuer: string, registeredHost: string) {
    requireAllowed(checkOAuthRequestUrl(issuer, this.policy), '授权服务器的地址不允许访问')
    const url = new URL(issuer)
    const path = url.pathname.replace(/\/+$/, '')
    const metadata = await this.firstMetadata([...new Set([
      `${url.origin}/.well-known/oauth-authorization-server${path}`,
      `${url.origin}/.well-known/openid-configuration${path}`,
      `${url.origin}${path}/.well-known/openid-configuration`,
    ])])
    if (!metadata) throw new McpOAuthDiscoveryError('unsupported', '授权服务器没有提供授权信息')
    const declared = metadata['issuer']
    // 只写域名时，末尾有没有斜杠是同一个签发者；其余须完全相同。
    if (typeof declared !== 'string' || !sameUrl(declared, issuer)) {
      throw new McpOAuthDiscoveryError('unsupported', '授权服务器的签发者与地址不符')
    }
    if (!stringList(metadata['code_challenge_methods_supported']).includes('S256')) {
      throw new McpOAuthDiscoveryError('unsupported', '授权服务器不支持 PKCE（S256）')
    }
    const authorizationEndpoint = metadata['authorization_endpoint']
    const tokenEndpoint = metadata['token_endpoint']
    const invalidEndpoint = '授权服务器的授权或令牌地址无效'
    requireAllowed(checkAuthorizationPageUrl(authorizationEndpoint, this.policy, registeredHost), invalidEndpoint)
    const addressOptions = { timeoutMs: this.timeoutMs, ...this.network }
    requireAllowed(await checkOAuthRequestAddresses(tokenEndpoint, this.policy, addressOptions), invalidEndpoint)
    // 无效的可选地址按没有处理；只因开关未开启的照实报错，否则断开时会误显示提供方没有撤销地址。
    const optional = async (name: string) => {
      const value = metadata[name]
      const verdict = await checkOAuthRequestAddresses(value, this.policy, addressOptions)
      if (verdict === 'blocked_http') throw new McpOAuthDiscoveryError('blocked_http', MCP_OAUTH_HTTP_BLOCKED_MESSAGE)
      return verdict === 'ok' ? value as string : null
    }
    const revocationEndpoint = await optional('revocation_endpoint')
    let userinfoEndpoint: string | null = null
    if (metadata['mcp_userinfo_binding_required'] === true) {
      userinfoEndpoint = await optional('userinfo_endpoint')
      const origin = new URL(declared).origin
      if (!userinfoEndpoint || !revocationEndpoint ||
          new URL(userinfoEndpoint).origin !== origin || new URL(revocationEndpoint).origin !== origin ||
          new URL(userinfoEndpoint).protocol !== 'https:') {
        throw new McpOAuthDiscoveryError('unsupported', '身份核对与撤销端点必须使用同一签发者的 HTTPS 地址')
      }
    }
    const declaredMethods = metadata['token_endpoint_auth_methods_supported']
    // RFC 8414：没有声明时默认 client_secret_basic。
    const methods = declaredMethods === undefined ? ['client_secret_basic'] : stringList(declaredMethods)
    const tokenAuthMethods = (['client_secret_basic', 'client_secret_post', 'none'] as const).filter(method => methods.includes(method))
    if (!tokenAuthMethods.length) throw new McpOAuthDiscoveryError('unsupported', '授权服务器要求平台不支持的客户端认证方式')
    return {
      offlineAccess: stringList(metadata['scopes_supported']).includes('offline_access'),
      discovery: {
        issuer: declared,
        authorizationEndpoint: authorizationEndpoint as string,
        tokenEndpoint: tokenEndpoint as string,
        registrationEndpoint: await optional('registration_endpoint'),
        revocationEndpoint,
        ...(userinfoEndpoint ? { userinfoEndpoint } : {}),
        issParameterSupported: metadata['authorization_response_iss_parameter_supported'] === true,
        tokenAuthMethods,
      },
    }
  }

  /** 依次读取，返回第一份有效的 JSON 对象；没有（404 等）时试下一个，暂时不可用则报连不上，不当作“不支持”。 */
  private async firstMetadata(urls: string[]): Promise<Record<string, unknown> | undefined> {
    let unavailable = false
    for (const url of urls) {
      const response = await this.discoveryRequest({ url, method: 'GET', headers: JSON_HEADERS })
      // 有的网站把不存在的地址跳转到登录页：3xx 当作没有。
      if (response.status === 429 || response.status >= 500) unavailable = true
      const metadata = response.status === 200 ? jsonObject(response.body) : undefined
      if (metadata) return metadata
    }
    if (unavailable) throw new McpOAuthDiscoveryError('unreachable', '暂时读不到授权信息')
    return undefined
  }

  private async discoveryRequest(input: McpOAuthRequest): Promise<McpOAuthResponse> {
    try {
      return await this.transport(input, { policy: this.policy, timeoutMs: this.timeoutMs, ...this.network })
    } catch (cause) {
      if (!(cause instanceof McpOAuthTransportError)) throw cause
      throw new McpOAuthDiscoveryError(cause.kind === 'blocked' ? 'unsupported' : cause.kind, cause.message)
    }
  }

  private async requestTokens(
    client: McpOAuthClient,
    parameters: Record<string, string>,
    previousRefreshToken: string | null,
  ): Promise<McpOAuthTokenResult> {
    const requestedAt = Date.now()
    let response: McpOAuthResponse
    try {
      const idempotencyKey = client.userinfoEndpoint && previousRefreshToken
        ? createHash('sha256').update(JSON.stringify([client.clientId, client.resource, previousRefreshToken])).digest('hex')
        : undefined
      response = await this.sendForm(client, client.tokenEndpoint, { ...parameters, resource: client.resource }, idempotencyKey)
    } catch (cause) {
      if (!(cause instanceof McpOAuthTransportError)) throw cause
      return { status: 'unreachable', error: cause.message }
    }
    return parseTokenResponse(response, requestedAt, previousRefreshToken)
  }

  private sendForm(client: McpOAuthClient, url: string, parameters: Record<string, string>, idempotencyKey?: string): Promise<McpOAuthResponse> {
    const form = new URLSearchParams(parameters)
    const headers: Record<string, string> = { ...JSON_HEADERS, 'Content-Type': 'application/x-www-form-urlencoded' }
    if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey
    if (client.tokenAuthMethod === 'client_secret_basic') {
      // RFC 6749 2.3.1：先按表单编码，再做 Basic。
      const encode = (value: string) => new URLSearchParams({ v: value }).toString().slice(2)
      headers['Authorization'] = `Basic ${Buffer.from(`${encode(client.clientId)}:${encode(client.clientSecret ?? '')}`).toString('base64')}`
    } else {
      form.set('client_id', client.clientId)
      if (client.tokenAuthMethod === 'client_secret_post') form.set('client_secret', client.clientSecret ?? '')
    }
    return this.transport({ url, method: 'POST', headers, body: form.toString() }, { policy: this.policy, timeoutMs: this.timeoutMs, ...this.network })
  }
}

function requireAllowed(verdict: McpOAuthUrlVerdict, message: string) {
  if (verdict === 'blocked_http') throw new McpOAuthDiscoveryError('blocked_http', MCP_OAUTH_HTTP_BLOCKED_MESSAGE)
  if (verdict !== 'ok') throw new McpOAuthDiscoveryError('unsupported', message)
}

/** 发起授权与注册时的 `scope`；服务没有列出权限时不指定（只在支持时带 `offline_access`）。 */
export function requestedScope(scopes: readonly string[], offlineAccess: boolean): string {
  return [...scopes, ...(offlineAccess ? ['offline_access'] : [])].join(' ')
}

/** PKCE（S256）的校验值与质询。 */
export function createPkce() {
  const verifier = randomBytes(32).toString('base64url')
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') }
}

/** 提供方授权页的地址；保留授权端点自带的查询参数。 */
export function buildAuthorizationUrl(input: {
  authorizationEndpoint: string
  clientId: string
  redirectUri: string
  resource: string
  scope: string
  state: string
  codeChallenge: string
}): string {
  const url = new URL(input.authorizationEndpoint)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('client_id', input.clientId)
  url.searchParams.set('redirect_uri', input.redirectUri)
  url.searchParams.set('state', input.state)
  url.searchParams.set('code_challenge', input.codeChallenge)
  url.searchParams.set('code_challenge_method', 'S256')
  url.searchParams.set('resource', input.resource)
  if (input.scope) url.searchParams.set('scope', input.scope)
  // OpenID Connect：没有 `prompt=consent` 时提供方可以忽略 `offline_access`，不发刷新令牌。
  if (input.scope.split(' ').includes('offline_access')) url.searchParams.set('prompt', 'consent')
  return url.toString()
}

export function parseTokenResponse(
  response: Pick<McpOAuthResponse, 'status' | 'body'>,
  requestedAt: number,
  previousRefreshToken: string | null,
): McpOAuthTokenResult {
  if (isUnavailable(response.status)) return { status: 'unreachable', error: `HTTP ${response.status}` }
  const body = jsonObject(response.body)
  // 空的字段当作没有：否则会丢掉刚签发的令牌。
  const declared = body?.['error'] || undefined
  // GitHub 用 HTTP 200 返回错误，错误码也与规范不同。
  if (response.status !== 200 || declared !== undefined) {
    const error = typeof declared === 'string' && /^[a-z_]{1,64}$/.test(declared) ? declared : `HTTP ${response.status}`
    if (['invalid_grant', 'bad_refresh_token', 'bad_verification_code'].includes(error)) return { status: 'invalid_grant', error }
    if (['invalid_client', 'unauthorized_client', 'incorrect_client_credentials'].includes(error)
      || (response.status === 401 && declared === undefined)) return { status: 'invalid_client', error }
    if (error === 'temporarily_unavailable' || error === 'server_error') return { status: 'unreachable', error }
    return { status: 'rejected', error }
  }
  const accessToken = body?.['access_token']
  const tokenType = body?.['token_type']
  const refreshToken = body?.['refresh_token'] || previousRefreshToken
  if (typeof accessToken !== 'string' || !accessToken) return { status: 'rejected', error: 'invalid_token_response' }
  const unsaved = { accessToken, refreshToken: typeof refreshToken === 'string' ? refreshToken : null }
  if ((tokenType !== undefined && (typeof tokenType !== 'string' || tokenType.toLowerCase() !== 'bearer'))
    || (refreshToken !== null && (typeof refreshToken !== 'string' || !refreshToken))) {
    return { status: 'rejected', error: 'invalid_token_response', unsaved }
  }
  const tokens = refreshToken === null ? [accessToken] : [accessToken, refreshToken]
  if (tokens.some(token => Buffer.byteLength(token, 'utf8') > MAX_TOKEN_BYTES)) {
    return { status: 'token_too_large', error: 'token_too_large', unsaved }
  }
  // 令牌要放进请求头：只接受可见 ASCII 字符。
  if (tokens.some(token => !/^[\x21-\x7e]+$/.test(token))) return { status: 'rejected', error: 'invalid_token_response', unsaved }
  const seconds = Number(body?.['expires_in'])
  // 有的提供方用 0 表示不过期，按没有给有效期处理：收到 401 时再刷新。
  const expiresAt = Number.isFinite(seconds) && seconds > 0
    ? new Date(requestedAt + Math.min(seconds, 10 * 365 * 24 * 3600) * 1000)
    : null
  return { status: 'ok', grant: { accessToken, refreshToken, expiresAt } }
}

/** `WWW-Authenticate` 中 Bearer 质询的参数（带引号或不带引号的值）。 */
export function bearerChallenge(header: string | undefined): Record<string, string> {
  const start = header ? /(?:^|,)\s*Bearer\s+/i.exec(header) : null
  if (!header || !start) return {}
  const parameters: Record<string, string> = {}
  const pattern = /\s*([A-Za-z0-9_-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s,"]+))\s*(?:,|$)/y
  pattern.lastIndex = start.index + start[0].length
  for (let match = pattern.exec(header); match; match = pattern.exec(header)) {
    parameters[match[1]!.toLowerCase()] ??= match[2] === undefined ? match[3]! : match[2].replace(/\\(.)/g, '$1')
  }
  return parameters
}

/** 5.3：`resource` 与登记地址同源，且其路径是登记地址路径的前缀（有的服务只写域名）。 */
function coversEndpoint(resource: string, endpoint: string): boolean {
  let url: URL
  try { url = new URL(resource) } catch { return false }
  const target = new URL(endpoint)
  if (url.origin !== target.origin || url.hash || url.search || url.username || url.password) return false
  const prefix = url.pathname.replace(/\/+$/, '')
  return target.pathname === prefix || target.pathname.startsWith(`${prefix}/`)
}

function sameUrl(left: string, right: string): boolean {
  if (left === right) return true
  try {
    const [a, b] = [new URL(left), new URL(right)]
    return a.pathname === '/' && a.href === b.href
  } catch {
    return false
  }
}

/** 3xx（不跟随）、429 与 5xx：提供方暂时不可用，不据此判断授权或客户端无效。 */
function isUnavailable(status: number) {
  return status < 200 || (status >= 300 && status < 400) || status === 429 || status >= 500
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item.length > 0 && item.length <= 2048) : []
}

function jsonObject(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text)
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
  } catch {
    return undefined
  }
}
