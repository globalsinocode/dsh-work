import { randomUUID } from 'node:crypto'

import {
  assertGlobalRuleLimits,
  normalizeRuleContent,
  normalizeRuleName,
  type AgentGlobalRule,
} from '../../domain/agent-global-rules.ts'
import { invalidRequest, notFound, stateConflict } from '../../domain/request-errors.ts'
import type { AgentGlobalRulesPort } from '../../http/admin/agent-global-rules-routes.ts'

/** 冒烟环境的全局规则（内存）：上限与规范化和 PostgreSQL 服务共用；不做内容检查，冒烟只有平台管理员一个身份。 */
export class SmokeAgentGlobalRulesService implements AgentGlobalRulesPort {
  private rules: AgentGlobalRule[] = []

  async list() { return this.rules }
  async canEdit() { return true }

  async create(input: { name: unknown; content: unknown }) {
    const rule = {
      id: `agent-rule-${randomUUID()}`, name: normalizeRuleName(input.name), content: normalizeRuleContent(input.content),
      enabled: true, updatedByName: '王敏', updatedAt: new Date().toISOString(),
    }
    this.replace([...this.rules, rule])
    return { id: rule.id, warnings: [] }
  }

  async update(id: string, input: { name?: unknown; content?: unknown; enabled?: unknown }) {
    if (input.enabled !== undefined && typeof input.enabled !== 'boolean') throw invalidRequest('启用状态无效')
    const before = this.find(id)
    const after = {
      ...before,
      ...(input.name === undefined ? {} : { name: normalizeRuleName(input.name) }),
      ...(input.content === undefined ? {} : { content: normalizeRuleContent(input.content) }),
      ...(input.enabled === undefined ? {} : { enabled: input.enabled as boolean }),
      updatedAt: new Date().toISOString(),
    }
    this.replace(this.rules.map(rule => rule.id === id ? after : rule))
    return { id, warnings: [] }
  }

  async remove(id: string) {
    this.find(id)
    this.rules = this.rules.filter(rule => rule.id !== id)
  }

  async reorder(ids: unknown) {
    if (!Array.isArray(ids) || ids.length !== this.rules.length || !this.rules.every(rule => ids.includes(rule.id))) {
      throw stateConflict('规则刚被其他管理员修改，请刷新后重新排序')
    }
    this.rules = ids.map(id => this.find(id as string))
  }

  private replace(rules: AgentGlobalRule[]) {
    assertGlobalRuleLimits(rules)
    this.rules = rules
  }

  private find(id: string) {
    const rule = this.rules.find(item => item.id === id)
    if (!rule) throw notFound('规则不存在或已被删除')
    return rule
  }
}
