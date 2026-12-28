import { createHash } from 'node:crypto'

import { invalidRequest, stateConflict } from './request-errors.ts'

/** 全局规则（docs/design/global-rules-plan.md）：平台管理员写下、所有 AI 同事共同遵守的企业规则。字数一律按码点计。 */
export const globalRuleLimits = { name: 40, content: 2000, enabledTotal: 4000, count: 20 } as const

export interface AgentGlobalRule {
  id: string
  name: string
  content: string
  enabled: boolean
  updatedByName: string | null
  updatedAt: string
}

/** 保存时只提示、不拦截的内容（GR9）：个人信息、企业词表。 */
export type GlobalRuleWarning = 'personal' | 'term'

/** 固定进 Manifest 的规则快照；没有启用的规则时不带。 */
export interface PlatformRules {
  revision: number
  sha256: string
  items: Array<{ id: string; content: string }>
}

export function ruleLength(text: string): number {
  return [...text].length
}

/** PostgreSQL 的 text 与 jsonb 存不了 NUL 和半个代理对。 */
function assertStorable(text: string, label: string): void {
  if (text.includes('\0') || /\p{Surrogate}/u.test(text)) throw invalidRequest(`${label}含有无法保存的字符`)
}

export function normalizeRuleName(value: unknown): string {
  const name = typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : ''
  if (!name) throw invalidRequest('请填写规则名称')
  assertStorable(name, '规则名称')
  if (ruleLength(name) > globalRuleLimits.name) throw invalidRequest(`规则名称不能超过 ${globalRuleLimits.name} 字`)
  return name
}

export function normalizeRuleContent(value: unknown): string {
  const content = typeof value === 'string' ? value.replaceAll('\r\n', '\n').trim() : ''
  if (!content) throw invalidRequest('请填写规则内容')
  assertStorable(content, '规则内容')
  if (ruleLength(content) > globalRuleLimits.content) throw invalidRequest(`规则内容不能超过 ${globalRuleLimits.content} 字`)
  return content
}

/** 修改后的整组规则须满足条数与合计字数上限；停用的规则不计合计。 */
export function assertGlobalRuleLimits(rules: ReadonlyArray<{ content: string; enabled: boolean }>): void {
  if (rules.length > globalRuleLimits.count) throw stateConflict(`最多 ${globalRuleLimits.count} 条规则`)
  const total = rules.reduce((sum, rule) => sum + (rule.enabled ? ruleLength(rule.content) : 0), 0)
  if (total > globalRuleLimits.enabledTotal) throw stateConflict(`已启用规则合计 ${total} 字，不能超过 ${globalRuleLimits.enabledTotal} 字`)
}

export function platformRulesSha256(items: PlatformRules['items']): string {
  return createHash('sha256').update(JSON.stringify(items.map(item => [item.id, item.content]))).digest('hex')
}

/**
 * 哪些运行带全局规则：员工对话（个人与项目空间，没有 purpose）、定时任务、主动任务与发布试运行。
 * 白名单，新增运行目的默认不带：管理运行、会话摘要、群助手自动回复都不带。
 */
export function carriesGlobalRules(purpose: string | undefined): boolean {
  return purpose === undefined || purpose === 'automation' || purpose === 'agent-routine' || purpose === 'agent-release-trial'
}
