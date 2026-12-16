import { randomUUID } from 'node:crypto'

import { isAuthorizationDenial } from '../../domain/authorization-errors.ts'
import {
  egressTargets,
  normalizeEgressHost,
  normalizeEgressNote,
  parseEgressPorts,
  type EgressAllowlistEntry,
  type EgressTarget,
} from '../../domain/execution-egress.ts'
import { accessDenied, notFound, stateConflict } from '../../domain/request-errors.ts'
import { tenantId } from '../../domain/tenant.ts'
import type { DatabaseClient, DatabaseTransaction } from '../../infrastructure/postgres/database.ts'
import { requireAdminModuleActor, requirePlatformAdminOnly } from '../authorization/admin-actor.ts'

/** 代理日志中的一行（`egress_proxy.py` 写入），导入时逐字段校验。 */
export interface EgressConnectionRecord {
  recordId: string
  host: string | null
  port: number | null
  ip: string | null
  bytesUp: number
  bytesDown: number
  result: 'allowed' | 'denied' | 'closed'
  reason: string | null
  startedAt: Date
  endedAt: Date
}

export interface EgressAttemptSession {
  attemptId: string
  allowlist: EgressTarget[]
  uploadLimitBytes: number
  uploadedBytes: number
  connections: Array<Omit<EgressConnectionRecord, 'recordId' | 'startedAt' | 'endedAt'> & { startedAt: string; endedAt: string }>
}

interface EntryRow {
  id: string
  host: string
  ports: number[]
  note: string
  created_by: string
  created_at: Date
  updated_by: string
  updated_by_name?: string | null
  updated_at: Date
}

const PLATFORM_ADMIN_ONLY = '出站白名单只有平台管理员可以修改'

/**
 * 出站白名单（执行容器出站白名单方案 5.4、5.5）：查看按“平台配置”查看权限，修改只认平台管理员
 * （`requirePlatformAdminOnly`），每次修改写审计并通知执行侧重写代理读取的白名单文件。
 */
export class PostgresEgressAllowlistService {
  private readonly database: DatabaseClient
  private readonly onChanged: (targets: EgressTarget[]) => void | Promise<void>
  private notifying: Promise<void> = Promise.resolve()

  constructor(database: DatabaseClient, options: { onChanged?: (targets: EgressTarget[]) => void | Promise<void> } = {}) {
    this.database = database
    this.onChanged = options.onChanged ?? (() => undefined)
  }

  async list(actorId: string): Promise<EgressAllowlistEntry[]> {
    await denyAsAccess(requireAdminModuleActor(this.database, actorId, 'config', 'read'))
    return this.entries(this.database)
  }

  /** 当前管理员能否修改（只用于页面显示按钮；修改时服务层仍复核）。 */
  async canEdit(actorId: string): Promise<boolean> {
    return requirePlatformAdminOnly(this.database, actorId).then(() => true, error => {
      if (isAuthorizationDenial(error)) return false
      throw error
    })
  }

  /**
   * 运行详情的出站连接（方案 5.4）：该运行的各 Attempt（按序号），每个附带出站会话；没有出站网络的为 null。
   * 调用方（错误记录路由）已按运维模块判定权限。
   */
  async runEgress(runId: string): Promise<Array<{ attemptId: string; attemptNo: number; egress: EgressAttemptSession | null }>> {
    const attempts = await this.database<{ id: string; attempt_no: number }[]>`
      select id, attempt_no from run_attempts where tenant_id = ${tenantId} and run_id = ${runId} order by attempt_no
    `
    return Promise.all(attempts.map(async attempt => ({
      attemptId: attempt.id, attemptNo: attempt.attempt_no, egress: await this.attemptSession(attempt.id),
    })))
  }

  /** 执行侧读取当前白名单（Attempt 快照、代理文件），不经权限判定。 */
  async currentTargets(): Promise<EgressTarget[]> {
    return egressTargets(await this.entries(this.database))
  }

  async create(input: { host: unknown; ports: unknown; note?: unknown }, actorId: string, traceId: string): Promise<EgressAllowlistEntry> {
    const host = normalizeEgressHost(input.host)
    const ports = parseEgressPorts(input.ports)
    const note = normalizeEgressNote(input.note)
    const entry = await this.database.begin(async sql => {
      await denyAsAccess(requirePlatformAdminOnly(sql, actorId, PLATFORM_ADMIN_ONLY))
      const id = `egress-${randomUUID()}`
      const inserted = await sql<EntryRow[]>`
        insert into egress_allowlist (tenant_id, id, host, ports, note, created_by, updated_by)
        values (${tenantId}, ${id}, ${host}, ${ports}, ${note}, ${actorId}, ${actorId})
        on conflict (tenant_id, host) do nothing
        returning id, host, ports, note, created_by, created_at, updated_by, updated_at
      `
      if (!inserted[0]) throw stateConflict('该主机已在出站白名单中，请编辑原条目的端口')
      await audit(sql, actorId, traceId, 'egress.allowlist.create', id, { host, ports, note })
      return toEntry(inserted[0])
    })
    await this.notify()
    return entry
  }

  async update(id: string, input: { ports: unknown; note?: unknown }, actorId: string, traceId: string): Promise<EgressAllowlistEntry> {
    const ports = parseEgressPorts(input.ports)
    const entry = await this.database.begin(async sql => {
      await denyAsAccess(requirePlatformAdminOnly(sql, actorId, PLATFORM_ADMIN_ONLY))
      const [before] = await sql<EntryRow[]>`
        select id, host, ports, note, created_by, created_at, updated_by, updated_at
        from egress_allowlist where tenant_id = ${tenantId} and id = ${id} for update
      `
      if (!before) throw notFound('出站白名单条目不存在或已被删除')
      const note = input.note === undefined ? before.note : normalizeEgressNote(input.note)
      const [after] = await sql<EntryRow[]>`
        update egress_allowlist set ports = ${ports}, note = ${note}, updated_by = ${actorId}, updated_at = now()
        where tenant_id = ${tenantId} and id = ${id}
        returning id, host, ports, note, created_by, created_at, updated_by, updated_at
      `
      await audit(sql, actorId, traceId, 'egress.allowlist.update', id, {
        host: before.host, from_ports: before.ports, to_ports: ports, note,
      })
      return toEntry(after!)
    })
    await this.notify()
    return entry
  }

  async remove(id: string, actorId: string, traceId: string): Promise<void> {
    await this.database.begin(async sql => {
      await denyAsAccess(requirePlatformAdminOnly(sql, actorId, PLATFORM_ADMIN_ONLY))
      const [removed] = await sql<{ host: string; ports: number[] }[]>`
        delete from egress_allowlist where tenant_id = ${tenantId} and id = ${id} returning host, ports
      `
      if (!removed) throw notFound('出站白名单条目不存在或已被删除')
      await audit(sql, actorId, traceId, 'egress.allowlist.delete', id, { host: removed.host, ports: removed.ports })
    })
    await this.notify()
  }

  /** Attempt 启动时登记快照与上行上限（EG6、EG7）。 */
  async recordSession(input: { attemptId: string; runId: string; allowlist: EgressTarget[]; uploadLimitBytes: number }): Promise<void> {
    await this.database`
      insert into attempt_egress_sessions (tenant_id, attempt_id, run_id, allowlist, upload_limit_bytes)
      values (${tenantId}, ${input.attemptId}, ${input.runId}, ${this.database.json(input.allowlist as never)}, ${input.uploadLimitBytes})
      on conflict (tenant_id, attempt_id) do nothing
    `
  }

  /** 导入代理日志（Attempt 结束、定期清扫或服务启动时）；按代理生成的行 id 去重，重复导入无副作用。 */
  async importConnections(attemptId: string, records: EgressConnectionRecord[]): Promise<number> {
    if (records.length === 0) return 0
    const [session] = await this.database<{ attempt_id: string }[]>`
      select attempt_id from attempt_egress_sessions where tenant_id = ${tenantId} and attempt_id = ${attemptId}
    `
    if (!session) return 0
    let inserted = 0
    await this.database.begin(async sql => {
      for (const record of records) {
        const result = await sql`
          insert into attempt_egress_connections
            (tenant_id, attempt_id, record_id, host, port, ip, bytes_up, bytes_down, result, reason, started_at, ended_at)
          values (${tenantId}, ${attemptId}, ${record.recordId}, ${record.host}, ${record.port}, ${record.ip},
            ${record.bytesUp}, ${record.bytesDown}, ${record.result}, ${record.reason}, ${record.startedAt}, ${record.endedAt})
          on conflict (tenant_id, attempt_id, record_id) do nothing
        `
        inserted += result.count
      }
    })
    return inserted
  }

  /** 运行详情的出站连接区块（EG-S2）：本 Attempt 的快照、上行用量与连接。没有出站网络时为 null。 */
  async attemptSession(attemptId: string): Promise<EgressAttemptSession | null> {
    const [session] = await this.database<{ allowlist: EgressTarget[]; upload_limit_bytes: string | number }[]>`
      select allowlist, upload_limit_bytes from attempt_egress_sessions where tenant_id = ${tenantId} and attempt_id = ${attemptId}
    `
    if (!session) return null
    const rows = await this.database<Array<{
      host: string | null; port: number | null; ip: string | null; bytes_up: string | number; bytes_down: string | number
      result: 'allowed' | 'denied' | 'closed'; reason: string | null; started_at: Date; ended_at: Date
    }>>`
      select host, port, ip, bytes_up, bytes_down, result, reason, started_at, ended_at
      from attempt_egress_connections where tenant_id = ${tenantId} and attempt_id = ${attemptId}
      order by started_at, record_id
    `
    const connections = rows.map(row => ({
      host: row.host, port: row.port, ip: row.ip, bytesUp: Number(row.bytes_up), bytesDown: Number(row.bytes_down),
      result: row.result, reason: row.reason, startedAt: row.started_at.toISOString(), endedAt: row.ended_at.toISOString(),
    }))
    return {
      attemptId,
      allowlist: session.allowlist,
      uploadLimitBytes: Number(session.upload_limit_bytes),
      uploadedBytes: connections.reduce((sum, connection) => sum + connection.bytesUp, 0),
      connections,
    }
  }

  private async entries(sql: DatabaseClient | DatabaseTransaction): Promise<EgressAllowlistEntry[]> {
    const rows = await sql<EntryRow[]>`
      select e.id, e.host, e.ports, e.note, e.created_by, e.created_at, e.updated_by, e.updated_at, u.display_name as updated_by_name
      from egress_allowlist e
      left join users u on u.tenant_id = e.tenant_id and u.id = e.updated_by
      where e.tenant_id = ${tenantId} order by e.host
    `
    return rows.map(toEntry)
  }

  /**
   * 修改提交后通知执行侧。通知排队依次执行，每次都在轮到时重新读取：并发修改时最后一次通知总是最新的白名单，
   * 不会出现较早读到的清单后写入、把刚删除的条目恢复（EG6）。
   */
  private notify(): Promise<void> {
    const next = this.notifying.then(async () => { await this.onChanged(await this.currentTargets()) })
      .catch(error => console.warn(`egress allowlist notify failed: ${error instanceof Error ? error.message : String(error)}`))
    this.notifying = next
    return next
  }
}

function toEntry(row: EntryRow): EgressAllowlistEntry {
  return {
    id: row.id, host: row.host, ports: [...row.ports].sort((left, right) => left - right), note: row.note,
    createdBy: row.created_by, createdAt: row.created_at.toISOString(), updatedBy: row.updated_by,
    updatedByName: row.updated_by_name ?? row.updated_by, updatedAt: row.updated_at.toISOString(),
  }
}

async function denyAsAccess<T>(check: Promise<T>): Promise<T> {
  try {
    return await check
  } catch (error) {
    if (isAuthorizationDenial(error)) throw accessDenied(error instanceof Error ? error.message : PLATFORM_ADMIN_ONLY)
    throw error
  }
}

async function audit(sql: DatabaseTransaction, actorId: string, traceId: string, action: string, objectId: string, context: Record<string, unknown>) {
  await sql`
    insert into audit_events (id, tenant_id, actor_type, actor_id, action, object_type, object_id, result, trace_id, safe_context)
    values (${`audit-${randomUUID()}`}, ${tenantId}, 'user', ${actorId}, ${action}, 'egress_allowlist', ${objectId}, 'success', ${traceId}, ${sql.json(context as never)})
  `
}
