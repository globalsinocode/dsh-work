import { randomUUID } from 'node:crypto'

import {
  normalizeAppShortcutDescription,
  normalizeAppShortcutKey,
  normalizeAppShortcutName,
  normalizeAppShortcutUrl,
  type AppShortcutItem,
} from '../../../domain/app-shortcut.ts'
import { RequestError, notFound } from '../../../domain/request-errors.ts'
import { tenantId } from '../../../domain/tenant.ts'
import type { DatabaseClient, DatabaseTransaction } from '../../../infrastructure/postgres/database.ts'
import { redactSensitiveText } from '../../../security/safe-observability.ts'
import { PlatformToolError, toolPreconditionFailed } from '../../runtime/platform-tool-contract.ts'
import type { RuntimeManifest } from '../../runtime/runtime-types.ts'

export type { AppShortcutItem }

interface AppShortcutRow {
  id: string
  appKey: string
  name: string
  url: string
  description: string
  sourceSessionId: string | null
  sourceRunId: string | null
  createdAt: Date
  updatedAt: Date
}

export interface AppShortcutServiceOptions {
  allowLocalhostHttp?: boolean
}

/**
 * 个人应用目录服务（功能规则 5.7）。
 *
 * - 员工 HTTP 读写仅作用于当前登录员工本人的记录；删除他人或不存在的记录一律返回 404。
 * - 工具调用（`app_shortcut_save` / `app_shortcut_remove`）固定从 Run/Manifest 的发起员工
 *   （`principal_context.initiated_by` 对应的人类用户）确定归属，绝不接受模型参数指定用户。
 * - 每次写入与删除均在同一事务内写入审计日志；服务端永不向应用 URL 发起网络请求。
 */
export class PostgresAppShortcutService {
  private readonly database: DatabaseClient
  private readonly allowLocalhostHttp: boolean

  constructor(database: DatabaseClient, options: AppShortcutServiceOptions = {}) {
    this.database = database
    this.allowLocalhostHttp = options.allowLocalhostHttp === true
  }

  async listByOwner(userId: string): Promise<{ items: AppShortcutItem[] }> {
    const rows = await this.database<AppShortcutRow[]>`
      select id, app_key as "appKey", name, url, description,
             source_session_id as "sourceSessionId", source_run_id as "sourceRunId",
             created_at as "createdAt", updated_at as "updatedAt"
        from user_app_shortcuts
       where tenant_id = ${tenantId} and owner_user_id = ${userId}
       order by updated_at desc, id desc
    `
    return { items: rows.map(toItem) }
  }

  async deleteById(userId: string, shortcutId: string): Promise<{ removed: true; id: string }> {
    const targetId = shortcutId.trim()
    if (!targetId) throw notFound('应用入口不存在')
    return this.database.begin(async tx => {
      const [deleted] = await tx<Array<{ id: string; appKey: string; name: string }>>`
        delete from user_app_shortcuts
         where tenant_id = ${tenantId} and owner_user_id = ${userId} and id = ${targetId}
        returning id, app_key as "appKey", name
      `
      if (!deleted) throw notFound('应用入口不存在')
      await writeAudit(tx, {
        actorUserId: userId,
        action: 'app_shortcut.delete',
        objectId: deleted.id,
        traceId: `trace-app-shortcut-delete-${deleted.id}`,
        detail: `移除个人应用入口 ${deleted.appKey}（${deleted.name}）`,
        extra: { appKey: deleted.appKey },
      })
      return { removed: true as const, id: deleted.id }
    })
  }

  /** 平台工具 `app_shortcut_save`：按 `(tenant_id, owner_user_id, app_key)` upsert 本人目录入口。 */
  async saveFromTool(
    manifest: RuntimeManifest,
    input: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ saved: true; created: boolean; shortcut: AppShortcutItem }> {
    assertAlive(signal)
    assertPersonalConversation(manifest)
    let appKey: string
    let name: string
    let url: string
    let description: string
    try {
      appKey = normalizeAppShortcutKey(input['appKey'])
      name = normalizeAppShortcutName(input['name'])
      url = normalizeAppShortcutUrl(input['url'], { allowLocalhostHttp: this.allowLocalhostHttp })
      description = normalizeAppShortcutDescription(input['description'])
    } catch (error) {
      if (error instanceof RequestError) throw toolPreconditionFailed(error.message)
      throw error
    }
    const ownerUserId = await this.resolveInitiatorUserId(manifest)
    await this.assertPersonalSession(manifest.session_id!)
    assertAlive(signal)
    const candidateId = `app-shortcut-${randomUUID()}`
    const traceId = manifest.trace_id ?? `trace-${manifest.run_id}`

    return this.database.begin(async tx => {
      const [row] = await tx<AppShortcutRow[]>`
        insert into user_app_shortcuts (
          id, tenant_id, owner_user_id, app_key, name, url, description,
          source_session_id, source_run_id, created_at, updated_at
        ) values (
          ${candidateId}, ${tenantId}, ${ownerUserId}, ${appKey}, ${name}, ${url}, ${description},
          ${manifest.session_id!}, ${manifest.run_id}, now(), now()
        )
        on conflict (tenant_id, owner_user_id, app_key) do update
          set name = excluded.name,
              url = excluded.url,
              description = excluded.description,
              source_session_id = excluded.source_session_id,
              source_run_id = excluded.source_run_id,
              updated_at = now()
        returning id, app_key as "appKey", name, url, description,
                  source_session_id as "sourceSessionId", source_run_id as "sourceRunId",
                  created_at as "createdAt", updated_at as "updatedAt"
      `
      assertAlive(signal)
      const saved = row!
      const created = saved.id === candidateId
      await writeAudit(tx, {
        actorUserId: ownerUserId,
        executorPrincipalId: manifest.principal_context?.executed_as ?? null,
        agentVersionId: manifest.agent_version_id ?? null,
        action: 'app_shortcut.save',
        objectId: saved.id,
        traceId,
        detail: `${created ? '收录' : '更新'}个人应用入口 ${saved.appKey}（${saved.name}）`,
        extra: {
          appKey: saved.appKey,
          created,
          sourceSessionId: manifest.session_id!,
          sourceRunId: manifest.run_id,
        },
      })
      return { saved: true as const, created, shortcut: toItem(saved) }
    })
  }

  /** 平台工具 `app_shortcut_remove`：按 `(tenant_id, owner_user_id, app_key)` 移除本人目录入口。 */
  async removeFromTool(
    manifest: RuntimeManifest,
    input: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ removed: boolean; appKey: string; id: string | null }> {
    assertAlive(signal)
    assertPersonalConversation(manifest)
    let appKey: string
    try {
      appKey = normalizeAppShortcutKey(input['appKey'])
    } catch (error) {
      if (error instanceof RequestError) throw toolPreconditionFailed(error.message)
      throw error
    }
    const ownerUserId = await this.resolveInitiatorUserId(manifest)
    await this.assertPersonalSession(manifest.session_id!)
    assertAlive(signal)
    const traceId = manifest.trace_id ?? `trace-${manifest.run_id}`

    return this.database.begin(async tx => {
      const [deleted] = await tx<Array<{ id: string; appKey: string; name: string }>>`
        delete from user_app_shortcuts
         where tenant_id = ${tenantId} and owner_user_id = ${ownerUserId} and app_key = ${appKey}
        returning id, app_key as "appKey", name
      `
      assertAlive(signal)
      await writeAudit(tx, {
        actorUserId: ownerUserId,
        executorPrincipalId: manifest.principal_context?.executed_as ?? null,
        agentVersionId: manifest.agent_version_id ?? null,
        action: 'app_shortcut.remove',
        objectId: deleted?.id ?? appKey,
        traceId,
        detail: deleted
          ? `工具移除个人应用入口 ${deleted.appKey}（${deleted.name}）`
          : `工具尝试移除个人应用入口 ${appKey}（目录中不存在）`,
        extra: {
          appKey,
          removed: Boolean(deleted),
          sourceSessionId: manifest.session_id!,
          sourceRunId: manifest.run_id,
        },
      })
      return { removed: Boolean(deleted), appKey, id: deleted?.id ?? null }
    })
  }

  /** 服务层二次核对会话归属个人空间，避免仅依赖装配阶段拦截团队空间或无效会话。 */
  private async assertPersonalSession(sessionId: string): Promise<void> {
    const [session] = await this.database<Array<{ workspaceType: string | null }>>`
      select w.workspace_type as "workspaceType"
        from sessions s
        left join workspaces w on w.tenant_id = s.tenant_id and w.id = s.workspace_id
       where s.tenant_id = ${tenantId} and s.id = ${sessionId}
    `
    if (!session || session.workspaceType !== 'personal') {
      throw toolPreconditionFailed('个人应用目录工具只用于员工个人对话')
    }
  }

  /**
   * 固定从 Run/Manifest 发起员工解析归属用户 ID：
   * - 有 `principal_context.initiated_by` 时必须指向有效的人类执行主体（`kind = 'human'`），
   *   拒绝 Agent/系统主体（定时任务、主动任务等）写入个人应用目录；
   * - 绝不接受模型入参中的任何用户标识。
   */
  private async resolveInitiatorUserId(manifest: RuntimeManifest): Promise<string> {
    const initiatedBy = manifest.principal_context?.initiated_by
    if (initiatedBy) {
      const [principal] = await this.database<Array<{ humanUserId: string | null }>>`
        select human_user_id as "humanUserId"
          from execution_principals
         where tenant_id = ${tenantId} and id = ${initiatedBy} and kind = 'human'
      `
      if (!principal?.humanUserId) {
        throw toolPreconditionFailed('个人应用目录工具只用于员工本人发起的个人对话')
      }
      if (principal.humanUserId !== manifest.user_context.user_id) {
        throw toolPreconditionFailed('个人应用目录归属用户与发起员工不一致')
      }
      return principal.humanUserId
    }
    const userId = manifest.user_context.user_id?.trim()
    if (!userId) throw toolPreconditionFailed('缺少发起员工身份')
    return userId
  }
}

function assertPersonalConversation(manifest: RuntimeManifest) {
  if (manifest.purpose || !manifest.session_id || !manifest.agent_version_id) {
    throw toolPreconditionFailed('个人应用目录工具只用于员工个人对话')
  }
}

function assertAlive(signal?: AbortSignal) {
  if (signal?.aborted) throw new PlatformToolError({ status: 409, code: 'TOOL_CANCELLED', message: '工具调用已取消' })
}

function toItem(row: AppShortcutRow): AppShortcutItem {
  return {
    id: row.id,
    appKey: row.appKey,
    name: row.name,
    url: row.url,
    description: row.description,
    sourceSessionId: row.sourceSessionId,
    sourceRunId: row.sourceRunId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }
}

/**
 * 写入审计事件：与全仓 `audit_events` 口径一致（`0001_m2_platform.sql` 约束 `actor_type` 仅允许
 * `'user' | 'super_admin' | 'system'`，`0069_authorization_audit_principal.sql` 保留人类发起人为 `actor`，
 * 并在工具调用场景通过 `executor_principal_id` 记录执行 Agent 的独立身份）。
 */
async function writeAudit(
  transaction: DatabaseTransaction,
  input: {
    actorUserId: string
    executorPrincipalId?: string | null
    agentVersionId?: string | null
    action: 'app_shortcut.save' | 'app_shortcut.remove' | 'app_shortcut.delete'
    objectId: string
    traceId: string
    detail: string
    extra?: Record<string, string | boolean>
  },
) {
  await transaction`
    insert into audit_events (
      id, tenant_id, actor_type, actor_id, action, object_type, object_id,
      result, trace_id, safe_context, executor_principal_id
    ) values (
      ${`audit-${randomUUID()}`}, ${tenantId}, 'user', ${input.actorUserId}, ${input.action},
      'app_shortcut', ${input.objectId}, 'success', ${input.traceId},
      ${transaction.json({ detail: redactSensitiveText(input.detail), ...(input.extra ?? {}) })},
      coalesce(
        (select ep.id from execution_principals ep
          where ep.tenant_id = ${tenantId} and ep.id = ${input.executorPrincipalId ?? null}),
        (select ep.id from agent_versions av
           join execution_principals ep
             on ep.tenant_id = av.tenant_id and ep.agent_id = av.agent_id and ep.kind = 'agent'
          where av.tenant_id = ${tenantId} and av.id = ${input.agentVersionId ?? null})
      )
    )
  `
}
