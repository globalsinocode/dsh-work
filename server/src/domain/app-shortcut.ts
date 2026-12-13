import { isIP } from 'node:net'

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

/** 仅用于显式开启的本地开发开关，生产环境默认关闭。 */
export function isLocalhostHttpAllowed(env: Record<string, string | undefined> = process.env): boolean {
  return env['DSH_WORK_APP_SHORTCUT_ALLOW_LOCALHOST_HTTP'] === 'true'
}

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/
// eslint-disable-next-line no-control-regex
const WHITESPACE_OR_CONTROL = /[\s\u0000-\u001f\u007f]/

/**
 * 提取原始 URL authority（`://` 之后到首个 `/`, `?`, `#` 之前），用于拦截
 * WHATWG URL 解析器静默容忍的空 userinfo（如 `https://@example.com`）和混淆 IP 形式。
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

function rawHostWithoutPort(authority: string): string {
  if (authority.startsWith('[')) {
    const closing = authority.indexOf(']')
    return closing > 0 ? authority.slice(0, closing + 1).toLowerCase() : authority.toLowerCase()
  }
  const colon = authority.indexOf(':')
  return (colon >= 0 ? authority.slice(0, colon) : authority).toLowerCase()
}

function isAllowedLocalhostSubdomain(host: string): boolean {
  if (!host.endsWith('.localhost') || host.length > 253) return false
  const prefix = host.slice(0, -'.localhost'.length)
  if (!prefix) return false
  return prefix.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
}

/**
 * 规范化并严格校验个人应用入口 URL：
 * - 用 `new URL()` 解析并存储规范化 `href`；
 * - 拒绝空白与控制字符、超过 2048 字符、`#` 片段过长、带 username/password（含空 `@`）；
 * - 仅允许 `https:` 且拒绝所有 IP 字面量（IPv4/IPv6 及十进制/十六进制变形）；
 * - 仅在显式开启开发环境开关时放行 `http://localhost`、`http://*.localhost` 与 `http://127.0.0.1`；
 * - 纯本地解析，绝不发起任何网络请求。
 */
export function normalizeAppShortcutUrl(
  raw: unknown,
  options: { allowLocalhostHttp?: boolean } = {},
): string {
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

  const normalizedHost = parsed.hostname.toLowerCase()
  const bareHost = normalizedHost.replace(/^\[|\]$/g, '')
  if (!bareHost) {
    throw invalidRequest('应用地址缺少有效主机名')
  }

  if (parsed.protocol === 'https:') {
    if (isIP(bareHost) !== 0) {
      throw invalidRequest('应用地址不允许使用 IP 地址')
    }
    return parsed.href
  }

  if (parsed.protocol === 'http:') {
    if (options.allowLocalhostHttp === true) {
      const rawHost = rawHostWithoutPort(authority)
      if ((normalizedHost === 'localhost' && rawHost === 'localhost')
        || (normalizedHost === '127.0.0.1' && rawHost === '127.0.0.1')
        || (normalizedHost === rawHost && isAllowedLocalhostSubdomain(normalizedHost))) {
        return parsed.href
      }
      if (isIP(bareHost) !== 0) {
        throw invalidRequest('应用地址不允许使用该 IP 地址')
      }
    }
    throw invalidRequest('应用地址仅支持 HTTPS 协议')
  }

  throw invalidRequest('应用地址仅支持 HTTPS 协议')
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
