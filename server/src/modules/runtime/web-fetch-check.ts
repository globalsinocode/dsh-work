import { isIP } from 'node:net'
import { domainToUnicode } from 'node:url'

import { withoutLinks } from '../../domain/user-question-answer.ts'
import { isPublicAddress } from '../../infrastructure/network-address.ts'
import type { RuntimeManifest } from './runtime-types.ts'

/**
 * 读取网页方案（精简版）6.2：`web_fetch` 每次调用前的服务端复核。
 *
 * DSH 的取页请求不经模型网关，网址本身可能把数据带出去；因此只放行来源可信的网址（员工消息与本 Attempt
 * 联网搜索结果中的网址），并对网址做数据防护检测、次数上限与 IP 字面量检查。当前授权由平台工具通道在
 * 调用本函数之前复核。函数本身不发请求、不读数据库，便于单测。
 */

/** 每个 Attempt 最多放行的读取次数的默认值；实际值来自运行参数 `web_fetch.max_per_attempt`，在 Attempt 开始时固定。 */
export const WEB_FETCH_MAX_PER_ATTEMPT = 10

export function webFetchLimitReason(limit: number) {
  return `本次运行读取网页已达 ${limit} 次上限，请基于已读取的内容作答`
}

/** 与 DSH `dsh-web-fetch-http` 的 URL 安全上限一致。 */
const MAX_URL_LENGTH = 2048

export type DataProtectionCategoryName = 'secret' | 'personal' | 'term'

export interface WebFetchCheckInput {
  url: unknown
  manifest: Pick<RuntimeManifest, 'input'>
  /** 本 Attempt 经网关的联网搜索回复中结构化结果条目的网址。 */
  searchResultUrls: ReadonlySet<string>
  /** 本 Attempt 已放行的读取次数。 */
  allowedSoFar: number
  /** 本 Attempt 的读取上限（Attempt 开始时固定）；省略时按默认值。 */
  limit?: number
  /** 对网址文本做数据防护检测，返回命中的类别；不可用时抛错（调用方按拒绝处理）。 */
  detectCategories: (texts: string[]) => Promise<readonly DataProtectionCategoryName[]>
}

export type WebFetchDecision =
  | { allowed: true; url: string }
  | { allowed: false; code: WebFetchDenialCode; reason: string }

export type WebFetchDenialCode =
  | 'invalid_url'
  | 'data_protection'
  | 'source_not_allowed'
  | 'limit_reached'
  | 'non_public_address'

const categoryLabels: Record<DataProtectionCategoryName, string> = {
  secret: '密钥',
  personal: '个人信息',
  term: '保密词',
}

export async function checkWebFetch(input: WebFetchCheckInput): Promise<WebFetchDecision> {
  const parsed = parseFetchUrl(input.url)
  if (!parsed) return deny('invalid_url', '网址无效：只能打开不带账号密码、长度不超过 2048 个字符的 http 或 https 网址')

  // 数据防护先于来源检查：命中时原因只写类别，不回显网址。检测原样、百分号解码、`+` 视为空格，
  // 以及国际化域名（xn--）的 Unicode 形式，避免编码绕过。
  const categories = await input.detectCategories(detectionTexts(parsed))
  if (categories.length) {
    const labels = [...new Set(categories)].map(category => categoryLabels[category] ?? category).join('、')
    return deny('data_protection', `网址中包含${labels}，为防止数据外流，平台拒绝打开该网址`)
  }

  if (!allowedSources(input).has(normalizeUrl(parsed))) {
    return deny('source_not_allowed', '只能打开用户在对话中给出的网址或本次联网搜索结果中的网址，请原样使用这些网址，不要猜测、拼接或改写；需要打开其他网页时请用户把链接发在对话中')
  }

  const limit = input.limit ?? WEB_FETCH_MAX_PER_ATTEMPT
  if (input.allowedSoFar >= limit) {
    return deny('limit_reached', webFetchLimitReason(limit))
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, '')
  if (isIP(host) && !isPublicAddress(host)) {
    return deny('non_public_address', '只能打开公网网页，内网与本机地址不能打开；请用户改为上传附件或使用知识库')
  }

  return { allowed: true, url: parsed.href }
}

function deny(code: WebFetchDenialCode, reason: string): WebFetchDecision {
  return { allowed: false, code, reason }
}

function parseFetchUrl(value: unknown): URL | undefined {
  if (typeof value !== 'string' || !value.trim() || value.length > MAX_URL_LENGTH) return undefined
  let url: URL
  try { url = new URL(value.trim()) } catch { return undefined }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
  if (url.username || url.password) return undefined
  return url
}

function safeDecode(value: string): string {
  try { return decodeURIComponent(value) } catch { return value }
}

function detectionTexts(url: URL): string[] {
  const unicodeHost = domainToUnicode(url.hostname)
  return [...new Set([
    url.href,
    safeDecode(url.href),
    safeDecode(url.href.replace(/\+/g, ' ')),
    ...(unicodeHost && unicodeHost !== url.hostname ? [unicodeHost] : []),
  ])]
}

/** 规范化只做主机名小写（URL 解析已完成）与去掉片段，不做模糊匹配。 */
function normalizeUrl(url: URL): string {
  const copy = new URL(url.href)
  copy.hash = ''
  return copy.href
}

/** 文本中的网址：遇到空白、引号、尖括号与常见中文标点即结束，去掉句末标点。 */
const URL_PATTERN = /https?:\/\/[^\s<>"'`，。；：！？、（）【】《》「」『』“”‘’]+/gi

export function urlsInText(text: string): string[] {
  const urls: string[] = []
  for (const match of text.matchAll(URL_PATTERN)) {
    // 原样匹配与去掉句末标点后的形式都收入：两者都是员工原文中的子串，不放宽来源；
    // 这样 `https://en.wikipedia.org/wiki/Mercury_(planet)` 这类以括号结尾的网址也能匹配。
    let candidate = match[0]
    if (candidate.length > 8) urls.push(candidate)
    while (/[.,;:!?)\]}'"]$/.test(candidate)) candidate = candidate.slice(0, -1)
    if (candidate.length > 8 && candidate !== match[0]) urls.push(candidate)
  }
  return urls
}

/** 员工本轮消息、它引用的员工消息与近期历史中员工的消息（对话摘要由模型生成，不算来源），加上本 Attempt 的搜索结果网址。 */
function allowedSources(input: WebFetchCheckInput): Set<string> {
  return normalizedUrls([...employeeUrls(input.manifest), ...input.searchResultUrls])
}

function employeeUrls(manifest: Pick<RuntimeManifest, 'input'>): string[] {
  const quoted = manifest.input.quoted_message
  return [
    manifest.input.message,
    ...(quoted && !('unavailable' in quoted) && quoted.role === 'user' ? [quoted.content] : []),
    ...(manifest.input.conversation_history ?? []).filter(item => item.role === 'user').map(item => item.content),
  ].flatMap(urlsInText)
}

function normalizedUrls(urls: string[]): Set<string> {
  return new Set(urls.flatMap((raw) => {
    const parsed = parseFetchUrl(raw)
    return parsed ? [normalizeUrl(parsed)] : []
  }))
}

/**
 * 断开 `text` 里员工没有说过的网址。Agent 写好、由员工发出的文字（群里推荐时预填进单聊的问题，GC-S4）会成为员工消息，
 * 而 `web_fetch` 把员工消息里的网址当作员工给出的：不断开的话，Agent 受附件或网页内容诱导写进去的网址也会放行。
 */
export function withoutUnmentionedLinks(text: string, manifest: Pick<RuntimeManifest, 'input'>): string {
  const mentioned = normalizedUrls(employeeUrls(manifest))
  let result = ''
  let end = 0
  for (const match of text.matchAll(URL_PATTERN)) {
    const known = [...normalizedUrls(urlsInText(match[0]))].some(url => mentioned.has(url))
    result += withoutLinks(text.slice(end, match.index)) + (known ? match[0] : withoutLinks(match[0]))
    end = match.index + match[0].length
  }
  return result + withoutLinks(text.slice(end))
}
