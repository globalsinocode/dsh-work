import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, test } from 'node:test'

import type { EgressTarget } from '../../domain/execution-egress.ts'
import { PostgresEgressAllowlistService } from '../../modules/egress/postgres-egress-allowlist-service.ts'
import type { DatabaseClient } from './database.ts'
import { createThrowawayDatabase, type ThrowawayDatabase } from './test-database.ts'

/**
 * 出站白名单（执行容器出站白名单方案 EG1、5.5）：查看按平台配置查看权限、修改只认平台管理员、每次修改写审计；
 * Attempt 快照登记与代理日志按行 id 去重导入。
 */
const tenantId = 'tenant-dsh-work'
let throwaway: ThrowawayDatabase
let database: DatabaseClient

before(async () => {
  throwaway = await createThrowawayDatabase({ namePrefix: 'dsh_work_egress', maxConnections: 4 })
  database = throwaway.client
})

after(async () => {
  await throwaway.dispose()
})

async function adminWith(permission: string) {
  const roleId = `role-egress-${randomUUID().slice(0, 8)}`
  const userId = `user-egress-${randomUUID().slice(0, 8)}`
  await database`insert into roles (id, tenant_id, code, name, permissions) values (${roleId}, ${tenantId}, ${roleId.replaceAll('-', '_')}, ${roleId}, ${database.json([permission])})`
  await database`
    insert into users (id, tenant_id, external_subject, display_name, status, identity_provider, business_user)
    values (${userId}, ${tenantId}, ${`directory:${userId}`}, '出站白名单测试', 'active', 'local', true)
  `
  await database`insert into user_roles (tenant_id, user_id, role_id) values (${tenantId}, ${userId}, ${roleId})`
  return userId
}

async function seedAttempt() {
  const runId = `run-egress-${randomUUID()}`
  const attemptId = `attempt-egress-${randomUUID()}`
  const sessionId = `session-egress-${randomUUID()}`
  await database`
    insert into sessions (id, tenant_id, workspace_id, created_by, agent_version_id, title, status, audience)
    values (${sessionId}, ${tenantId}, 'ws-personal-U00001', 'U00001', 'agent-version-dsh-work-assistant-1', '出站测试', 'active', 'workbench')
  `
  await database`
    insert into runs (id, tenant_id, task_id, session_id, requested_by, idempotency_key, status)
    values (${runId}, ${tenantId}, null, ${sessionId}, 'U00001', ${`idem-${runId}`}, 'running')
  `
  await database`
    insert into run_attempts (id, tenant_id, run_id, attempt_no, manifest, manifest_sha256, model_route_snapshot, status)
    values (${attemptId}, ${tenantId}, ${runId}, 1, ${database.json({ agent_version_id: 'agent-version-dsh-work-assistant-1' })},
            'sha256-test', ${database.json({ routeKey: 'default' })}, 'running')
  `
  return { runId, attemptId }
}

test('平台管理员维护条目并写审计；平台配置管理员只能查看；变更通知执行侧', async () => {
  const notified: EgressTarget[][] = []
  const service = new PostgresEgressAllowlistService(database, { onChanged: targets => { notified.push(targets) } })
  const platformAdmin = await adminWith('admin:*')
  const configWriter = await adminWith('admin:config:write')
  const configReader = await adminWith('admin:config:read')
  const outsider = await adminWith('admin:ops:read')

  const created = await service.create({ host: 'Ferry.Corp.Example.', ports: '8443, 443', note: ' Ferry 发布 ' }, platformAdmin, 'trace-1')
  assert.deepEqual({ host: created.host, ports: created.ports, note: created.note }, { host: 'ferry.corp.example', ports: [443, 8443], note: 'Ferry 发布' })
  await assert.rejects(service.create({ host: 'ferry.corp.example', ports: [80] }, platformAdmin, 'trace-2'), /已在出站白名单中/)
  await assert.rejects(service.create({ host: 'git.corp.example', ports: [443] }, configWriter, 'trace-3'), /只有平台管理员/)
  await assert.rejects(service.update(created.id, { ports: [443] }, configWriter, 'trace-4'), /只有平台管理员/)
  await assert.rejects(service.remove(created.id, configWriter, 'trace-5'), /只有平台管理员/)

  const listed = await service.list(configReader)
  assert.deepEqual(listed.map(entry => [entry.host, entry.updatedByName]), [['ferry.corp.example', '出站白名单测试']])
  await assert.rejects(service.list(outsider), /平台配置/)
  assert.equal(await service.canEdit(platformAdmin), true)
  assert.equal(await service.canEdit(configWriter), false)

  const updated = await service.update(created.id, { ports: '443' }, platformAdmin, 'trace-6')
  assert.deepEqual({ ports: updated.ports, note: updated.note }, { ports: [443], note: 'Ferry 发布' })
  await assert.rejects(service.update(created.id, { ports: '' }, platformAdmin, 'trace-7'), /至少/)
  await service.remove(created.id, platformAdmin, 'trace-8')
  await assert.rejects(service.remove(created.id, platformAdmin, 'trace-9'), /不存在/)

  assert.deepEqual(notified, [[{ host: 'ferry.corp.example', ports: [443, 8443] }], [{ host: 'ferry.corp.example', ports: [443] }], []])
  const audits = await database<{ action: string; context: Record<string, unknown> }[]>`
    select action, safe_context as context from audit_events
     where tenant_id = ${tenantId} and object_type = 'egress_allowlist' and object_id = ${created.id} order by occurred_at
  `
  assert.deepEqual(audits.map(row => row.action), ['egress.allowlist.create', 'egress.allowlist.update', 'egress.allowlist.delete'])
  assert.deepEqual(audits[1]!.context, { host: 'ferry.corp.example', from_ports: [443, 8443], to_ports: [443], note: 'Ferry 发布' })
})

test('Attempt 快照与连接记录：按行 id 去重，没有会话的 Attempt 不导入', async () => {
  const service = new PostgresEgressAllowlistService(database)
  const { runId, attemptId } = await seedAttempt()
  const record = (id: string, overrides: Record<string, unknown> = {}) => ({
    recordId: id.repeat(32), host: 'ferry.corp.example', port: 443, ip: '10.0.0.8', bytesUp: 100, bytesDown: 20,
    result: 'allowed' as const, reason: null, startedAt: new Date('2026-12-10T01:00:00Z'), endedAt: new Date('2026-12-10T01:00:02Z'), ...overrides,
  })
  assert.equal(await service.importConnections(attemptId, [record('a')]), 0, '没有会话')
  await service.recordSession({ attemptId, runId, allowlist: [{ host: 'ferry.corp.example', ports: [443] }], uploadLimitBytes: 100 * 1024 * 1024 })
  assert.equal(await service.importConnections(attemptId, [record('a'), record('b', { result: 'denied', reason: 'not_in_allowlist', port: 22, bytesUp: 0, bytesDown: 0 })]), 2)
  assert.equal(await service.importConnections(attemptId, [record('a'), record('c', { bytesUp: 50 })]), 1, '重复的行跳过')
  const session = await service.attemptSession(attemptId)
  assert.ok(session)
  assert.deepEqual(session.allowlist, [{ host: 'ferry.corp.example', ports: [443] }])
  assert.equal(session.uploadLimitBytes, 100 * 1024 * 1024)
  assert.equal(session.uploadedBytes, 150)
  assert.equal(session.connections.length, 3)
  assert.ok(session.connections.some(connection => connection.result === 'denied' && connection.reason === 'not_in_allowlist'))
  assert.equal(await service.attemptSession('attempt-without-egress'), null)
  const [attempt] = await service.runEgress(runId)
  assert.deepEqual({ id: attempt!.attemptId, no: attempt!.attemptNo, connections: attempt!.egress?.connections.length }, { id: attemptId, no: 1, connections: 3 })
  assert.deepEqual(await service.runEgress('run-missing'), [])
})
