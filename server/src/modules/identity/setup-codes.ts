import { randomBytes } from 'node:crypto'

import { hashOpaque } from './secure-values.ts'

/**
 * 浏览器初始化首位管理员的一次性初始化码：三组四位 Crockford Base32，约 60 位熵。
 * 去掉易混的 I、L、O、U；输入时忽略大小写、空格与连字符，并把 O 当 0、I/L 当 1。
 */
const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
const codeLength = 12

export const SETUP_CODE_TTL_MINUTES = 30

export function generateSetupCode(random: (size: number) => Buffer = randomBytes): string {
  const bytes = random(codeLength)
  const raw = Array.from(bytes, byte => alphabet[byte & 31]).join('')
  return raw.match(/.{4}/g)!.join('-')
}

/** 规范化用户输入的初始化码；格式不对时返回 null。 */
export function normalizeSetupCode(input: unknown): string | null {
  if (typeof input !== 'string' || input.length > 64) return null
  const code = input.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1')
  if (code.length !== codeLength || [...code].some(char => !alphabet.includes(char))) return null
  return code
}

export function hashSetupCode(normalized: string): string {
  return hashOpaque(`setup-code:${normalized}`)
}

/** 管理端的初始化链接：初始化码放在 URL 片段里，浏览器不会把它发给服务器或写进访问日志。 */
export function setupLink(adminOrigin: string, code: string): string {
  return `${new URL('/setup', adminOrigin).toString()}#code=${code}`
}
