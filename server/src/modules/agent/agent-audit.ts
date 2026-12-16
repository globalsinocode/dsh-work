import { randomUUID } from 'node:crypto'

import { tenantId } from '../../domain/tenant.ts'
import type { DatabaseClient, DatabaseTransaction } from '../../infrastructure/postgres/database.ts'
import { redactSensitiveText } from '../../security/safe-observability.ts'

/**
 * Agent 管理的审计写入（Agent 配置、验证与发布、岗位权限共用）。在业务事务内调用：
 * 审计与业务写入一起提交，审计写入失败时操作一并回滚，不会出现“操作生效却没有审计”。
 */
export async function appendAgentAudit(sql: DatabaseClient | DatabaseTransaction, input: {
  /** 默认是管理员操作；系统自动完成的动作（如自动判定）记为 system。 */
  actorType?: 'user' | 'system'
  actorId: string
  action: string
  agentId: string
  detail: string
  /** 额外的结构化上下文（例如岗位权限的增删明细）。 */
  context?: Record<string, unknown>
}): Promise<void> {
  await sql`
    insert into audit_events (id, tenant_id, actor_type, actor_id, action, object_type, object_id, result, trace_id, safe_context)
    values (${`audit-${randomUUID()}`}, ${tenantId}, ${input.actorType ?? 'user'}, ${input.actorId}, ${input.action}, 'agent', ${input.agentId}, 'success',
            ${`trace-agent-${randomUUID()}`}, ${sql.json({ detail: redactSensitiveText(input.detail), ...input.context } as never)})
  `
}
