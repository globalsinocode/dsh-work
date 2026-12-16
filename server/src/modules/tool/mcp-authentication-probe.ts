/**
 * MCP 员工个人授权方案 5.4“认证判定”：平台不与服务建立 MCP 会话（成功的 MCP 通信仍归 DSH），
 * 只用该员工的凭据发一次无副作用的 `ping`，看 HTTP 结果：
 *
 * - 401、403：凭据无效；
 * - 没有响应、超时、3xx、404、5xx：连不上；
 * - 其他响应（包括有状态服务对不带会话号的请求返回的 400）：凭据已通过认证。
 *
 * 同源的 307、308 跟随（最多 3 次）后再判定：DSH 的 MCP 客户端用默认 `fetch`，同样会跟随，
 * 地址多一个末尾斜杠之类的跳转不应让所有员工都被跳过。跨源跳转与其他 3xx 不跟随、判为连不上，避免把凭据带到别处。
 *
 * 员工 OAuth 另区分 403 的 `insufficient_scope`（`detectInsufficientScope`）：令牌有效、权限不够，重新授权得到的权限相同。
 *
 * 保存个人 Token 时的校验（UA11）与 Worker 启动前检查共用这一判定。
 */
export type McpAuthenticationProbeResult = 'valid' | 'invalid' | 'unreachable'
export type McpOAuthProbeResult = McpAuthenticationProbeResult | 'insufficient_scope'

export type McpProbeFetch = (input: string, init: RequestInit) => Promise<Response>

/** 整次探测（含跟随的跳转）的时限：服务卡住时，个人空间的每次运行启动最多多等这么久。 */
export const MCP_AUTHENTICATION_PROBE_TIMEOUT_MS = 5_000

const MAX_SAME_ORIGIN_REDIRECTS = 3

interface McpProbeOptions { fetch?: McpProbeFetch; timeoutMs?: number }

export async function probeMcpAuthentication(
  endpoint: string, headers: Record<string, string>, options: McpProbeOptions & { detectInsufficientScope: true },
): Promise<McpOAuthProbeResult>
export async function probeMcpAuthentication(
  endpoint: string, headers: Record<string, string>, options?: McpProbeOptions,
): Promise<McpAuthenticationProbeResult>
export async function probeMcpAuthentication(
  endpoint: string,
  headers: Record<string, string>,
  options: McpProbeOptions & { detectInsufficientScope?: boolean } = {},
): Promise<McpOAuthProbeResult> {
  const fetchImpl = options.fetch ?? fetch
  // 自己计时而不用 AbortSignal.timeout：后者的计时器不占住事件循环，没有其他活动时超时永远不会触发。
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new DOMException('MCP 认证探测超时', 'TimeoutError')),
    options.timeoutMs ?? MCP_AUTHENTICATION_PROBE_TIMEOUT_MS)
  try {
    let url = endpoint
    for (let redirects = 0; ; redirects += 1) {
      let response: Response
      try {
        response = await fetchImpl(url, {
          method: 'POST',
          redirect: 'manual',
          headers: {
            ...headers,
            Accept: 'application/json, text/event-stream',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 'dsh-work-auth-probe', method: 'ping' }),
          signal: controller.signal,
        })
      } catch {
        return 'unreachable'
      }
      await response.body?.cancel().catch(() => undefined)
      const next = redirects < MAX_SAME_ORIGIN_REDIRECTS ? sameOriginRedirect(url, response) : undefined
      if (!next && options.detectInsufficientScope && response.status === 403
        && /\berror\s*=\s*"?insufficient_scope\b/i.test(response.headers.get('www-authenticate') ?? '')) return 'insufficient_scope'
      if (!next) return classifyMcpProbeStatus(response.status)
      url = next
    }
  } finally {
    clearTimeout(timer)
  }
}

/** 同源的 307、308（保留方法与请求体）返回跳转目标；其余返回 undefined。 */
function sameOriginRedirect(current: string, response: Response): string | undefined {
  if (response.status !== 307 && response.status !== 308) return undefined
  const location = response.headers.get('location')
  if (!location) return undefined
  try {
    const target = new URL(location, current)
    return target.origin === new URL(current).origin ? target.href : undefined
  } catch {
    return undefined
  }
}

export function classifyMcpProbeStatus(status: number): McpAuthenticationProbeResult {
  if (status === 401 || status === 403) return 'invalid'
  if (status === 0 || (status >= 300 && status < 400) || status === 404 || status >= 500) return 'unreachable'
  return 'valid'
}
