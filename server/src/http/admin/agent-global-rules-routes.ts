import { randomUUID } from 'node:crypto'

import { globalRuleLimits, type AgentGlobalRule, type GlobalRuleWarning } from '../../domain/agent-global-rules.ts'
import { envelope, httpResult, readJsonBody, requireRequestIdentity, type RouteContext, type Router } from '../router.ts'

export interface AgentGlobalRulesPort {
  list(actorId: string): Promise<AgentGlobalRule[]>
  canEdit(actorId: string): Promise<boolean>
  create(input: { name: unknown; content: unknown }, actorId: string, traceId: string): Promise<{ id: string; warnings: GlobalRuleWarning[] }>
  update(id: string, input: { name?: unknown; content?: unknown; enabled?: unknown }, actorId: string, traceId: string): Promise<{ id: string; warnings: GlobalRuleWarning[] }>
  remove(id: string, actorId: string, traceId: string): Promise<void>
  reorder(ids: unknown, actorId: string, traceId: string): Promise<void>
}

const root = '/api/admin/v1/agent-global-rules'

/** 全局规则（docs/design/global-rules-plan.md）：查看按 Agent 模块，修改只限平台管理员（GR2，服务层在事务内复核）。 */
export function registerAgentGlobalRulesRoutes(router: Router, service: AgentGlobalRulesPort, source: 'postgres' | 'prototype-memory' = 'postgres') {
  const actor = (context: RouteContext) => requireRequestIdentity(context, 'admin').userId
  const trace = () => `trace-global-rule-${randomUUID()}`
  router.get(root, async (_request, context) => envelope('admin', {
    rules: await service.list(actor(context)),
    canEdit: await service.canEdit(actor(context)),
    limits: globalRuleLimits,
  }, source))
  router.post(root, async (request, context) => {
    const body = await readJsonBody<{ name?: unknown; content?: unknown }>(request) ?? {}
    return httpResult(201, envelope('admin', await service.create({ name: body.name, content: body.content }, actor(context), trace()), source))
  })
  router.put(`${root}/order`, async (request, context) => {
    const body = await readJsonBody<{ ids?: unknown }>(request) ?? {}
    await service.reorder(body.ids, actor(context), trace())
    return envelope('admin', { reordered: true }, source)
  })
  router.patch(`${root}/:ruleId`, async (request, context) => {
    const body = await readJsonBody<{ name?: unknown; content?: unknown; enabled?: unknown }>(request) ?? {}
    return envelope('admin', await service.update(
      context.params.ruleId ?? '', { name: body.name, content: body.content, enabled: body.enabled }, actor(context), trace(),
    ), source)
  })
  router.delete(`${root}/:ruleId`, async (_request, context) => {
    await service.remove(context.params.ruleId ?? '', actor(context), trace())
    return envelope('admin', { deleted: true }, source)
  })
}
