import { tenantId } from '../../domain/tenant.ts'
import type { DatabaseClient } from '../../infrastructure/postgres/database.ts'
import { defaultPlatformSettings, type PlatformSettingKey, type PlatformSettingsReader } from '../../domain/platform-settings.ts'

const PURGE_BATCH = 5_000

export interface DataRetentionResult {
  loginSessions: number
  modelRequests: number
  dataProtectionEvents: number
  runtimeAudit: number
  mcpAuthorizationRequests: number
  speechSessions: number
}

/**
 * 高频大表的保留期清理（审核第 41 项，保留期 2026-11-29 定）：每天按运行参数删除到期行，每批最多 5,000 行。
 * 运行事件与工具审计不在此列：旧对话页面靠它们显示执行过程与结果核验。
 * 审计只清运行期复权（authorization.runtime）：其他审计还被页面用来显示上传人、最后修改人。
 */
export class PostgresDataRetentionService {
  private readonly database: DatabaseClient
  private readonly settings: PlatformSettingsReader

  constructor(database: DatabaseClient, options: { settings?: PlatformSettingsReader } = {}) {
    this.database = database
    this.settings = options.settings ?? defaultPlatformSettings
  }

  async purgeExpired(): Promise<DataRetentionResult> {
    const sql = this.database
    const cutoff = (key: PlatformSettingKey) => sql`now() - make_interval(days => ${this.settings.get(key)})`
    // 登录会话：已过期或已退出、且结束满保留期的记录；仍有效的会话不会被选中。
    const loginSessions = await this.purge(() => sql`
      delete from authentication_sessions where session_hash in (
        select session_hash from authentication_sessions
         where tenant_id = ${tenantId}
           and least(coalesce(revoked_at, 'infinity'::timestamptz), expires_at) < ${cutoff('login_sessions.retention_days')}
         limit ${PURGE_BATCH}
      )
    `)
    const modelRequests = await this.purge(() => sql`
      delete from model_gateway_requests where id in (
        select id from model_gateway_requests
         where tenant_id = ${tenantId} and started_at < ${cutoff('model_requests.retention_days')}
         limit ${PURGE_BATCH}
      )
    `)
    const dataProtectionEvents = await this.purge(() => sql`
      delete from data_protection_gateway_events where id in (
        select id from data_protection_gateway_events
         where tenant_id = ${tenantId} and created_at < ${cutoff('data_protection_events.retention_days')}
         limit ${PURGE_BATCH}
      )
    `)
    const runtimeAudit = await this.purge(() => sql`
      delete from audit_events where id in (
        select id from audit_events
         where tenant_id = ${tenantId} and action = 'authorization.runtime'
           and occurred_at < ${cutoff('runtime_audit.retention_days')}
         limit ${PURGE_BATCH}
      )
    `)
    // 员工 OAuth 的授权请求过期后只剩结果可查，多留一天供原页面读取，不设运行参数。
    const mcpAuthorizationRequests = await this.purge(() => sql`
      delete from mcp_oauth_authorization_requests where id in (
        select id from mcp_oauth_authorization_requests
         where tenant_id = ${tenantId} and expires_at < now() - interval '1 day'
         limit ${PURGE_BATCH}
      )
    `)
    // 语音用量记录（语音输入方案 4.3）：只有时长与结束原因，按运行参数清理。
    const speechSessions = await this.purge(() => sql`
      delete from speech_sessions where id in (
        select id from speech_sessions
         where tenant_id = ${tenantId} and created_at < ${cutoff('speech_sessions.retention_days')}
         limit ${PURGE_BATCH}
      )
    `)
    return { loginSessions, modelRequests, dataProtectionEvents, runtimeAudit, mcpAuthorizationRequests, speechSessions }
  }

  private async purge(batch: () => Promise<{ count: number }>): Promise<number> {
    let removed = 0
    for (;;) {
      const result = await batch()
      removed += result.count
      if (result.count < PURGE_BATCH) return removed
      await new Promise(resolve => setImmediate(resolve))
    }
  }
}
