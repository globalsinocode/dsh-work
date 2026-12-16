import { isIP } from 'node:net'
import { domainToASCII } from 'node:url'

import { invalidRequest } from './request-errors.ts'

/**
 * 执行容器出站白名单（执行容器出站白名单方案）：条目规则与放行判断的纯函数部分。
 * 代理程序（`server/config/egress-proxy/egress_proxy.py`）按同样的规则比对，两边的用例保持一致。
 */

export interface EgressAllowlistEntry {
  id: string
  /** 规范化后的主机名或 IP（方案 5.5）。 */
  host: string
  /** 升序、去重，至少一个。 */
  ports: number[]
  note: string
  createdBy: string
  createdAt: string
  updatedBy: string
  /** 修改人显示名；账号已删除时为账号 ID。 */
  updatedByName: string
  updatedAt: string
}

/** Attempt 启动时固定的白名单快照（EG6），写入令牌文件，代理按“快照 ∩ 当前白名单”放行。 */
export interface EgressTarget {
  host: string
  ports: number[]
}

export const EGRESS_NOTE_MAX_LENGTH = 200
export const EGRESS_DEFAULT_PORT = 443
const HOSTNAME_LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/

/**
 * 主机规范化（方案 5.5）：主机名转小写、去掉末尾的点、国际化域名转 Punycode；IPv4 原样（须合法），
 * IPv6 用压缩形式（不带方括号）。拒绝通配符、协议、端口、路径与空白。
 */
export function normalizeEgressHost(input: unknown): string {
  if (typeof input !== 'string' || !input.trim()) throw invalidRequest('填写主机')
  const raw = input.trim()
  if (raw.includes('*')) throw invalidRequest('不支持通配符，逐个填写主机')
  const bracketed = /^\[(.+)\]$/.exec(raw)
  const candidate = bracketed ? bracketed[1]! : raw
  if (isIP(candidate) === 6) return new URL(`http://[${candidate}]/`).hostname.slice(1, -1)
  if (bracketed || /[\s/:@?#\\]/.test(raw)) throw invalidRequest('只填主机名或 IP，不带协议、端口和路径')
  if (isIP(candidate) === 4) return candidate
  if (/^[0-9.]+$/.test(candidate)) throw invalidRequest('IP 地址无效')
  const trimmed = candidate.replace(/\.$/, '').toLowerCase()
  const ascii = domainToASCII(trimmed)
  if (!ascii || ascii.length > 253 || !ascii.split('.').every(label => HOSTNAME_LABEL.test(label))) {
    throw invalidRequest('主机名无效')
  }
  return ascii
}

/** 端口列表：接受数组或逗号（含全角）、空白分隔的文本；1～65535，去重升序，至少一个。 */
export function parseEgressPorts(input: unknown): number[] {
  const parts = Array.isArray(input)
    ? input
    : typeof input === 'string' ? input.split(/[,，\s]+/).filter(Boolean) : null
  if (!parts || parts.length === 0) throw invalidRequest('至少填写一个端口')
  const ports = new Set<number>()
  for (const part of parts) {
    const value = typeof part === 'number' ? part : typeof part === 'string' && /^\d+$/.test(part) ? Number(part) : Number.NaN
    if (!Number.isInteger(value) || value < 1 || value > 65535) throw invalidRequest('端口为 1～65535，多个用逗号分隔')
    ports.add(value)
  }
  if (ports.size > 32) throw invalidRequest('每个主机最多 32 个端口')
  return [...ports].sort((left, right) => left - right)
}

export function normalizeEgressNote(input: unknown): string {
  if (input === undefined || input === null) return ''
  if (typeof input !== 'string') throw invalidRequest('备注必须是文本')
  const note = input.trim()
  if (note.length > EGRESS_NOTE_MAX_LENGTH) throw invalidRequest(`备注最多 ${EGRESS_NOTE_MAX_LENGTH} 个字`)
  return note
}

/**
 * EG3：员工交互运行（个人空间与项目空间，`purpose` 为空）、定时任务（`automation`）与主动任务（`agent-routine`）
 * 可以出站；发布验证、管理助手、Skill 安装与测试、会话摘要等系统运行不放行。
 */
export function isEgressEligiblePurpose(purpose: string | undefined): boolean {
  return purpose === undefined || purpose === 'automation' || purpose === 'agent-routine'
}

/** 放行判断第 2 步：主机与端口同时在快照与当前白名单中。主机须已规范化。 */
export function egressTargetAllowed(snapshot: readonly EgressTarget[], current: readonly EgressTarget[], host: string, port: number): boolean {
  const within = (targets: readonly EgressTarget[]) => targets.some(target => target.host === host && target.ports.includes(port))
  return within(snapshot) && within(current)
}

export function egressTargets(entries: readonly Pick<EgressAllowlistEntry, 'host' | 'ports'>[]): EgressTarget[] {
  return entries.map(entry => ({ host: entry.host, ports: [...entry.ports] }))
}
