import { invalidRequest } from './request-errors.ts'

/**
 * 个人应用目录（App Shortcuts）领域类型与输入校验。
 *
 * 所有校验均为纯函数，服务端永不向应用地址发起任何网络请求（零 SSRF）。
 */

export interface AppShortcutItem {
  id: string
  appKey: string
  name: string
  url: string
  description: string
  sourceSessionId: string | null
  sourceRunId: string | null
  createdAt: string
  updatedAt: string
}

export const APP_SHORTCUT_KEY_MAX_LENGTH = 128
export const APP_SHORTCUT_NAME_MAX_LENGTH = 120
export const APP_SHORTCUT_DESCRIPTION_MAX_LENGTH = 500
export const APP_SHORTCUT_URL_MAX_LENGTH = 2048
export const APP_SHORTCUT_HASH_MAX_LENGTH = 256

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/
// eslint-disable-next-line no-control-regex
const WHITESPACE_OR_CONTROL = /[\s\u0000-\u001f\u007f]/

/**
 * 提取原始 URL authority（`://` 之后到首个 `/`, `?`, `#` 之前），用于拦截
 * WHATWG URL 解析器静默容忍的空 userinfo（如 `https://@example.com`）与缺失 `://` 的畸形地址。
 */
function rawAuthority(raw: string): string | null {
  const schemeEnd = raw.indexOf('://')
  if (schemeEnd < 0) return null
  const start = schemeEnd + 3
  let end = raw.length
  for (const separator of ['/', '?', '#']) {
    const index = raw.indexOf(separator, start)
    if (index >= 0 && index < end) end = index
  }
  return raw.slice(start, end)
}

/**
 * 规范化并严格校验个人应用入口 URL：
 * - 用 `new URL()` 解析并存储规范化 `href`；
 * - 允许所有合法的 `https:` 与 `http:` 地址（含本地与企业内网地址）；
 * - 拒绝非 `http:`/`https:` 协议、空主机名、空白与控制字符、规范化超过 2048 字符、`#` 片段过长、带 username/password（含空 `@`）；
 * - 纯本地解析，绝不发起任何网络请求（零 SSRF）。
 */
export function normalizeAppShortcutUrl(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0) {
    throw invalidRequest('应用地址不能为空')
  }
  if (raw.length > APP_SHORTCUT_URL_MAX_LENGTH) {
    throw invalidRequest(`应用地址不能超过 ${APP_SHORTCUT_URL_MAX_LENGTH} 个字符`)
  }
  if (WHITESPACE_OR_CONTROL.test(raw)) {
    throw invalidRequest('应用地址不能包含空白或控制字符')
  }
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw invalidRequest('应用地址不是有效的网址')
  }
  if (parsed.href.length > APP_SHORTCUT_URL_MAX_LENGTH) {
    throw invalidRequest(`应用地址不能超过 ${APP_SHORTCUT_URL_MAX_LENGTH} 个字符`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw invalidRequest('应用地址仅支持 HTTP 或 HTTPS 协议')
  }
  const authority = rawAuthority(raw)
  if (!authority) {
    throw invalidRequest('应用地址缺少有效主机名')
  }
  if (parsed.username !== '' || parsed.password !== '' || authority.includes('@')) {
    throw invalidRequest('应用地址不允许包含用户名或密码')
  }
  if (parsed.hash.length > APP_SHORTCUT_HASH_MAX_LENGTH) {
    throw invalidRequest(`应用地址片段（#）不能超过 ${APP_SHORTCUT_HASH_MAX_LENGTH} 个字符`)
  }

  const bareHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (!bareHost) {
    throw invalidRequest('应用地址缺少有效主机名')
  }

  return parsed.href
}

export function normalizeAppShortcutKey(raw: unknown): string {
  if (typeof raw !== 'string') throw invalidRequest('应用标识（appKey）不能为空')
  const value = raw.trim()
  if (!value) throw invalidRequest('应用标识（appKey）不能为空')
  if (CONTROL_CHARS.test(value)) throw invalidRequest('应用标识（appKey）不能包含控制字符')
  if (value.length > APP_SHORTCUT_KEY_MAX_LENGTH) {
    throw invalidRequest(`应用标识（appKey）不能超过 ${APP_SHORTCUT_KEY_MAX_LENGTH} 个字符`)
  }
  return value
}

export function normalizeAppShortcutName(raw: unknown): string {
  if (typeof raw !== 'string') throw invalidRequest('应用名称不能为空')
  const value = raw.trim()
  if (!value) throw invalidRequest('应用名称不能为空')
  if (CONTROL_CHARS.test(value)) throw invalidRequest('应用名称不能包含控制字符')
  if (value.length > APP_SHORTCUT_NAME_MAX_LENGTH) {
    throw invalidRequest(`应用名称不能超过 ${APP_SHORTCUT_NAME_MAX_LENGTH} 个字符`)
  }
  return value
}

export function normalizeAppShortcutDescription(raw: unknown): string {
  if (raw === undefined || raw === null) return ''
  if (typeof raw !== 'string') throw invalidRequest('应用说明必须为文本')
  const value = raw.trim()
  if (CONTROL_CHARS.test(value)) throw invalidRequest('应用说明不能包含控制字符')
  if (value.length > APP_SHORTCUT_DESCRIPTION_MAX_LENGTH) {
    throw invalidRequest(`应用说明不能超过 ${APP_SHORTCUT_DESCRIPTION_MAX_LENGTH} 个字符`)
  }
  return value
}
