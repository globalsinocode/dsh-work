/**
 * 判定 Provider 是否为 DeepSeek 官方（按 base_url 主机名，模型路由方案 4.3、数据防护方案 D12 补充）。
 *
 * MR-S1 之后 provider_type 只表示接入协议，不能区分厂商；DeepSeek 官方专有的行为按此判定：
 * 只有官方路由默认启用推理并声明官方容量。提示词增强和预测也可以为中转的 DeepSeek 模型指定思考档位。
 */
export const DEEPSEEK_OFFICIAL_HOST = 'api.deepseek.com'

/** DSH `web-search-deepseek` 插件使用的搜索模型（插件默认值，网关对搜索接口只放行此模型）。 */
export const DEEPSEEK_WEB_SEARCH_MODEL = 'deepseek-v4-flash'

export function isDeepSeekOfficialBaseUrl(baseUrl: string): boolean {
  try {
    const url = new URL(baseUrl)
    return url.protocol === 'https:' && url.hostname.toLowerCase() === DEEPSEEK_OFFICIAL_HOST
  } catch {
    return false
  }
}

/**
 * 联网搜索是否可用（数据防护方案 D12 补充）：默认路由是 DeepSeek 官方，或默认路由的模型是 DeepSeek 模型
 * （如公司内部中转站转到 DeepSeek）。可用时网关把搜索请求透传到该路由地址下的 Anthropic 兼容接口，
 * 使用该路由 Provider 的平台加密密钥；中转站须转发此接口，否则搜索请求由上游报错。
 */
export function supportsDeepSeekWebSearch(route: { baseUrl: string; modelKey: string }): boolean {
  return isDeepSeekRoute(route)
}

/** 兼容公司中转站的 DeepSeek 模型名称。 */
export function isDeepSeekRoute(route: { baseUrl: string; modelKey: string }): boolean {
  if (isDeepSeekOfficialBaseUrl(route.baseUrl)) return true
  try {
    new URL(route.baseUrl)
  } catch {
    return false
  }
  return route.modelKey.trim().toLowerCase().startsWith('deepseek')
}

/**
 * Anthropic 兼容搜索接口地址。DeepSeek 官方固定为 `https://api.deepseek.com/anthropic/v1/messages`
 * （DSH 插件默认值，不随路由地址的路径变化）；其他（中转站）为路由地址去掉末尾的 `/v1` 后接 `/anthropic/v1/messages`。
 */
export function deepSeekSearchEndpoint(baseUrl: string): string {
  const url = new URL(baseUrl)
  if (isDeepSeekOfficialBaseUrl(baseUrl)) return `${url.protocol}//${url.host}/anthropic/v1/messages`
  const path = url.pathname.replace(/\/+$/, '').replace(/\/v1$/i, '')
  return `${url.protocol}//${url.host}${path}/anthropic/v1/messages`
}
