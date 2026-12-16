import { randomUUID } from 'node:crypto'

import {
  normalizeEgressHost,
  normalizeEgressNote,
  parseEgressPorts,
  type EgressAllowlistEntry,
} from '../../domain/execution-egress.ts'
import { notFound, stateConflict } from '../../domain/request-errors.ts'
import type { EgressAllowlistPort } from '../../http/admin/egress-allowlist-routes.ts'
import type { EgressAttemptSession } from '../../modules/egress/postgres-egress-allowlist-service.ts'
import { SMOKE_RUN_ID } from './error-records-service.ts'

/**
 * 冒烟环境的出站白名单（内存）：规则与 PostgreSQL 服务共用 `domain/execution-egress.ts`；
 * 冒烟只有一个平台管理员身份，`canEdit` 为 true。运行 `SMOKE_RUN_ID` 有两个带出站网络的 Attempt。
 */
export class SmokeEgressAllowlistService implements EgressAllowlistPort {
  private readonly entries = new Map<string, EgressAllowlistEntry>()

  constructor() {
    const at = '2026-12-10T01:12:00.000Z'
    this.entries.set('egress-smoke-1', {
      id: 'egress-smoke-1', host: 'ferry.corp.example', ports: [443], note: 'Ferry 应用发布',
      createdBy: 'U00008', createdAt: at, updatedBy: 'U00008', updatedByName: '王敏', updatedAt: at,
    })
  }

  async list(): Promise<EgressAllowlistEntry[]> {
    return [...this.entries.values()].sort((left, right) => left.host.localeCompare(right.host))
  }

  async canEdit(): Promise<boolean> {
    return true
  }

  async create(input: { host: unknown; ports: unknown; note?: unknown }, actorId: string): Promise<EgressAllowlistEntry> {
    const host = normalizeEgressHost(input.host)
    const ports = parseEgressPorts(input.ports)
    const note = normalizeEgressNote(input.note)
    if ([...this.entries.values()].some(entry => entry.host === host)) throw stateConflict('该主机已在出站白名单中，请编辑原条目的端口')
    const at = new Date().toISOString()
    const entry = { id: `egress-${randomUUID()}`, host, ports, note, createdBy: actorId, createdAt: at, updatedBy: actorId, updatedByName: actorId, updatedAt: at }
    this.entries.set(entry.id, entry)
    return entry
  }

  async update(id: string, input: { ports: unknown; note?: unknown }, actorId: string): Promise<EgressAllowlistEntry> {
    const before = this.entries.get(id)
    if (!before) throw notFound('出站白名单条目不存在或已被删除')
    const entry = {
      ...before, ports: parseEgressPorts(input.ports), note: input.note === undefined ? before.note : normalizeEgressNote(input.note),
      updatedBy: actorId, updatedByName: actorId, updatedAt: new Date().toISOString(),
    }
    this.entries.set(id, entry)
    return entry
  }

  async remove(id: string): Promise<void> {
    if (!this.entries.delete(id)) throw notFound('出站白名单条目不存在或已被删除')
  }

  async runEgress(runId: string): Promise<Array<{ attemptId: string; attemptNo: number; egress: EgressAttemptSession | null }>> {
    if (runId !== SMOKE_RUN_ID) return [{ attemptId: `${runId}-attempt-1`, attemptNo: 1, egress: null }]
    const allowlist = [{ host: 'ferry.corp.example', ports: [443] }]
    const limit = 100 * 1024 * 1024
    const connection = (time: string, overrides: Partial<EgressAttemptSession['connections'][number]>) => ({
      host: 'ferry.corp.example', port: 443, ip: '10.0.0.8', bytesUp: 0, bytesDown: 0, result: 'allowed' as const, reason: null,
      startedAt: `2026-12-10T02:${time}.000Z`, endedAt: `2026-12-10T02:${time}.500Z`, ...overrides,
    })
    const second = [
      connection('21:04', { bytesUp: 1.2 * 1024 * 1024, bytesDown: 3 * 1024 }),
      connection('22:37', { host: 'registry.npmjs.org', ip: null, result: 'denied', reason: 'not_in_allowlist' }),
      connection('25:52', { bytesUp: 98.8 * 1024 * 1024, bytesDown: 1024, result: 'closed', reason: 'upload_limit' }),
      connection('26:03', { ip: null, result: 'denied', reason: 'upload_limit' }),
    ].map(item => ({ ...item, bytesUp: Math.round(item.bytesUp) }))
    return [
      { attemptId: `${runId}-attempt-1`, attemptNo: 1, egress: {
        attemptId: `${runId}-attempt-1`, allowlist, uploadLimitBytes: limit, uploadedBytes: 2048,
        connections: [connection('10:00', { bytesUp: 2048, bytesDown: 4096 })],
      } },
      { attemptId: `${runId}-attempt-2`, attemptNo: 2, egress: {
        attemptId: `${runId}-attempt-2`, allowlist, uploadLimitBytes: limit,
        uploadedBytes: second.reduce((sum, item) => sum + item.bytesUp, 0), connections: second,
      } },
    ]
  }
}
