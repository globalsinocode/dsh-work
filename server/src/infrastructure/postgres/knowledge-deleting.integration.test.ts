import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { after, before, mock, test } from 'node:test'

import type { DatabaseClient } from '../../infrastructure/postgres/database.ts'
import { createThrowawayDatabase, type ThrowawayDatabase } from './test-database.ts'
import { PostgresOperationsService } from '../../modules/admin/application/postgres-operations-service.ts'
import { PostgresKnowledgeAdminService } from '../../modules/knowledge/postgres-knowledge-admin-service.ts'
import { PostgresKnowledgeBaseService } from '../../modules/knowledge/postgres-knowledge-base-service.ts'
import {
  knowledgeConnectionId,
  knowledgeCredentialRefId,
  PostgresKnowledgeConnection,
} from '../../modules/knowledge/knowledge-connection.ts'
import {
  deletingBaseUrlSealPurpose,
  mapCredentialReferenceConflict,
} from '../../modules/knowledge/knowledge-deleting.ts'
import { PostgresEncryptedCredentialStore } from '../../modules/tool/postgres-encrypted-credential-store.ts'
import { WeKnoraDouble } from '../../testing/weknora-double.ts'

// D1（工作流 D）：删除占位（deleting）、固定连接修订/加密旧端点/受管凭据版本、连接配置修订与守卫、
// 受控对账、存量 unavailable 人工证据路径、复合 FK 与只读诊断脚本。用按 WeKnora v0.9.0 接口实现的测试替身。

const tenantId = 'tenant-dsh-work'
const ADMIN = 'U00008'
const EMPLOYEE = 'U00001'

let throwaway: ThrowawayDatabase
let database: DatabaseClient
let double: WeKnoraDouble
let doubleUrl = ''
let credentials: PostgresEncryptedCredentialStore
let connection: PostgresKnowledgeConnection
let admin: PostgresKnowledgeAdminService
let operations: PostgresOperationsService
/** 仅本套件用：删除/对账访问固定旧实例时注入的 fetch（模拟远端调用期间连接换址）。 */
let injectedFetch: typeof fetch | undefined

function status(error: unknown): number | undefined {
  return (error as { status?: number } | undefined)?.status
}

async function rejectsWithStatus(operation: Promise<unknown>, expected: number, message?: string) {
  await assert.rejects(operation, (error: unknown) => {
    assert.equal(status(error), expected, message ?? String(error))
    return true
  })
}

/** 数据库约束/外键违例（postgres.js PostgresError.code）。 */
async function rejectsWithPgCode(operation: Promise<unknown>, code: string, message?: string) {
  await assert.rejects(operation, (error: unknown) => {
    assert.equal((error as { code?: string }).code, code, message ?? String(error))
    return true
  })
}

/** 创建一个部门库并以“外部效果未知”进入删除占位（WeKnora 删除与列表同时失败）。 */
async function createUnconvergedDeletingBase(name: string, ownerDepartmentId = 'dept-supply') {
  const list = await admin.createBase(ADMIN, { name, ownerDepartmentId })
  const base = list.items.find(item => item.name === name)
  assert.ok(base, `created base ${name}`)
  double.failWith = 503
  try {
    const afterDelete = await admin.deleteBase(ADMIN, base.id)
    assert.ok(!afterDelete.items.some(item => item.id === base.id), 'deleting base is excluded from the admin list')
  } finally {
    double.failWith = null
  }
  return base
}

async function connectionRow() {
  const [row] = await database<{ baseUrl: string; credentialRef: string | null; revision: number }[]>`
    select base_url as "baseUrl", credential_ref as "credentialRef", configuration_revision::int as revision
      from external_knowledge_connections where tenant_id = ${tenantId} and id = ${knowledgeConnectionId}
  `
  assert.ok(row)
  return row
}

async function baseRow(id: string) {
  const [row] = await database<{
    status: string
    previous: string | null
    revision: number | null
    sealedUrl: string | null
    fingerprint: string | null
    credentialRef: string | null
    credentialVersion: number | null
    parentId: string | null
  }[]>`
    select status, deleting_previous_status as previous,
           deleting_connection_revision::int as revision,
           deleting_connection_base_url as "sealedUrl",
           deleting_connection_fingerprint as fingerprint,
           deleting_credential_ref as "credentialRef",
           deleting_credential_version::int as "credentialVersion",
           parent_id as "parentId"
      from external_knowledge_bases where tenant_id = ${tenantId} and id = ${id}
  `
  assert.ok(row, `base row ${id}`)
  return row
}

async function latestAudit(action: string, objectId: string) {
  const [row] = await database<{ result: string; detail: string }[]>`
    select result, safe_context->>'detail' as detail from audit_events
     where tenant_id = ${tenantId} and action = ${action} and object_id = ${objectId}
     order by occurred_at desc limit 1
  `
  return row
}

before(async () => {
  throwaway = await createThrowawayDatabase({ namePrefix: 'dsh_work_knowledge_deleting_test', maxConnections: 8 })
  database = throwaway.client
  double = new WeKnoraDouble()
  doubleUrl = await double.start()
  credentials = new PostgresEncryptedCredentialStore(database, { masterKeyBase64: randomBytes(32).toString('base64') })
  connection = new PostgresKnowledgeConnection(database, {
    credentials,
    bootstrap: { baseUrl: doubleUrl, apiKey: double.apiKey, embeddingModelId: 'embed-1' },
  })
  await connection.ensureBootstrap()
  operations = new PostgresOperationsService(database)
  admin = new PostgresKnowledgeAdminService(
    database,
    operations,
    connection,
    credentials,
    { deleting: { fetch: (input, init) => (injectedFetch ?? fetch)(input, init) } },
  )
  // 受管凭据连接（管理端保存 Key）：删除占位要求固定受管凭据引用与版本。
  await admin.updateConnection(ADMIN, { baseUrl: doubleUrl, apiKey: double.apiKey, embeddingModelId: 'embed-1', enabled: true })
  const rootDepartment = `dept-root-${tenantId}`
  await database`
    insert into org_departments (id, tenant_id, parent_id, name, path, status) values
      ('dept-supply', ${tenantId}, ${rootDepartment}, '供应链部', ${`/${rootDepartment}/dept-supply/`}, 'active'),
      ('dept-plan', ${tenantId}, 'dept-supply', '计划组', ${`/${rootDepartment}/dept-supply/dept-plan/`}, 'active')
  `
})

after(async () => {
  await double?.stop()
  await throwaway?.dispose()
})

test('0183（原 0150）迁移：状态联合含 deleting、占位快照约束、自引用/跨租户 FK 与连接修订默认值', async () => {
  // 根库与子库（parent_id 自引用）可用；同一行不能同时 id/parent_id 相同。
  await database`
    insert into external_knowledge_bases (id, tenant_id, connection_id, external_id, name, owner_department_id, created_by, parent_id)
    values ('kb-constraint-root', ${tenantId}, ${knowledgeConnectionId}, 'ext-constraint-root', '约束根库', 'dept-supply', ${ADMIN}, null)
  `
  await rejectsWithPgCode(database`
    update external_knowledge_bases set parent_id = 'kb-constraint-root' where tenant_id = ${tenantId} and id = 'kb-constraint-root'
  `, '23514', 'parent_not_self 约束')
  // deleting 必须有完整快照；非 deleting 不得残留快照。
  await rejectsWithPgCode(database`
    update external_knowledge_bases set status = 'deleting', deleting_previous_status = 'active' where tenant_id = ${tenantId} and id = 'kb-constraint-root'
  `, '23514', 'deleting_snapshot_check')
  await rejectsWithPgCode(database`
    update external_knowledge_bases set status = 'active', deleting_previous_status = 'active', deleting_connection_revision = 1
     where tenant_id = ${tenantId} and id = 'kb-constraint-root'
  `, '23514', '非 deleting 不得保留占位快照')
  await rejectsWithPgCode(database`
    update external_knowledge_bases set status = 'bogus' where tenant_id = ${tenantId} and id = 'kb-constraint-root'
  `, '23514', 'status CHECK')
  // 连接配置修订默认 1 且必须为正。
  const [connectionDefault] = await database<{ revision: number }[]>`
    select configuration_revision::int as revision from external_knowledge_connections where tenant_id = ${tenantId} and id = ${knowledgeConnectionId}
  `
  assert.ok((connectionDefault?.revision ?? 0) >= 1)
  await rejectsWithPgCode(database`
    update external_knowledge_connections set configuration_revision = 0 where tenant_id = ${tenantId} and id = ${knowledgeConnectionId}
  `, '23514', 'configuration_revision > 0')
  // 跨租户父库被自引用 FK 拒绝。
  await database`insert into tenants (id, name, status) values ('tenant-other', '其他租户', 'active')`
  await rejectsWithPgCode(database`
    insert into external_knowledge_bases (id, tenant_id, connection_id, external_id, name, owner_department_id, created_by, parent_id)
    values ('kb-cross-tenant', ${tenantId}, ${knowledgeConnectionId}, 'ext-cross-tenant', '跨租户父库', 'dept-supply', ${ADMIN}, 'kb-other-tenant')
  `, '23503', 'parent FK')
  await database`
    insert into external_knowledge_bases (id, tenant_id, connection_id, external_id, name, owner_department_id, created_by, status)
    values ('kb-unavailable-stock', ${tenantId}, ${knowledgeConnectionId}, 'ext-unavailable-stock', '存量原连接已更换', 'dept-supply', ${ADMIN}, 'unavailable')
  `
})

test('删除占位固定连接修订、加密旧端点、地址摘要与受管凭据版本，外部效果未知时保持 deleting 并由对账收敛', async () => {
  const list = await admin.createBase(ADMIN, { name: '占位快照库', ownerDepartmentId: 'dept-supply' })
  const base = list.items.find(item => item.name === '占位快照库')!
  const current = await connectionRow()

  double.failWith = 503 // 删除与旧实例列表都失败：外部效果未知，不能盲恢复/标已删除。
  try {
    await admin.deleteBase(ADMIN, base.id)
  } finally {
    double.failWith = null
  }

  const row = await baseRow(base.id)
  assert.equal(row.status, 'deleting')
  assert.equal(row.previous, 'active')
  assert.equal(row.revision, current.revision, '固定删除时的连接修订')
  assert.equal(row.fingerprint, createHash('sha256').update(doubleUrl).digest('hex'), '地址摘要为 SHA-256 hex')
  assert.equal(row.fingerprint?.length, 64)
  assert.equal(row.credentialRef, knowledgeCredentialRefId)
  assert.equal(row.credentialVersion, 1)
  assert.ok(row.sealedUrl && row.sealedUrl !== doubleUrl, '旧端点不是明文')
  assert.equal(credentials.openValue(tenantId, deletingBaseUrlSealPurpose, row.sealedUrl!), doubleUrl, '受控服务可解密读取固定旧端点')
  assert.ok(!JSON.stringify(row).includes(doubleUrl), '普通读取路径不含端点明文')
  const blocked = await latestAudit('knowledge.base.delete', base.id)
  assert.equal(blocked?.result, 'blocked', '未知外部效果记 blocked 审计')
  assert.match(blocked?.detail ?? '', /保持删除占位/)
  assert.ok((await baseRow(base.id)).status === 'deleting')

  // 对账视图（平台管理员）：固定/当前修订与凭据版本匹配可见，不含端点明文。
  const deleting = await admin.listDeletingBases(ADMIN)
  const view = deleting.find(item => item.id === base.id)
  assert.ok(view)
  assert.equal(view.connectionRevisionUnchanged, true)
  assert.equal(view.addressFingerprintMatchesCurrent, true)
  assert.equal(view.credentialVersionPresent, true)
  assert.match(view.suggestedAction, /重试/)
  assert.ok(!JSON.stringify(deleting).includes(doubleUrl), '对账视图不泄露端点')
  assert.ok(!JSON.stringify(deleting).includes(double.apiKey), '对账视图不泄露 Key')
  await rejectsWithStatus(admin.listDeletingBases(EMPLOYEE), 403, '仅平台管理员可查看对账视图')

  // 连接未变时用固定旧实例重试删除 → 确定成功后收敛 deleted 并清空全部 deleting_*。
  const reconciled = await admin.reconcileBase(ADMIN, base.id, { outcome: 'retry' })
  assert.equal(reconciled.status, 'deleted')
  assert.equal(reconciled.changed, true)
  const deleted = await baseRow(base.id)
  assert.equal(deleted.status, 'deleted')
  assert.equal(deleted.previous, null)
  assert.equal(deleted.revision, null)
  assert.equal(deleted.sealedUrl, null)
  assert.equal(deleted.fingerprint, null)
  assert.equal(deleted.credentialRef, null)
  assert.equal(deleted.credentialVersion, null)
  const success = await latestAudit('knowledge.base.delete', base.id)
  assert.equal(success?.result, 'success')
  await rejectsWithStatus(admin.reconcileBase(ADMIN, base.id, { outcome: 'retry' }), 409, '已收敛的库不需要对账')
})

test('普通列表/管理写路径排除 deleting，restoreBase 不得恢复删除占位', async () => {
  const base = await createUnconvergedDeletingBase('占位排除库')
  assert.equal((await baseRow(base.id)).status, 'deleting')

  assert.ok(!(await admin.listBases(ADMIN)).items.some(item => item.id === base.id), '管理端普通列表排除 deleting')
  await rejectsWithStatus(admin.restoreBase(ADMIN, base.id), 409, 'deleting 不能恢复')
  await rejectsWithStatus(admin.deleteBase(ADMIN, base.id), 409, 'deleting 不能再次删除')
  await rejectsWithStatus(admin.addGrant(ADMIN, base.id, { departmentId: 'dept-plan' }), 404, 'deleting 不出现在管理写路径')
  await rejectsWithStatus(admin.updateOwner(ADMIN, base.id, 'dept-plan'), 404, 'deleting 不能改归属')

  // 连接未变：对账 retry 收敛。
  assert.equal((await admin.reconcileBase(ADMIN, base.id, { outcome: 'retry' })).status, 'deleted')
})

test('删除占位要求受管凭据：仅部署配置 env Key 的连接被阻断且不调用对端', async () => {
  const before = await connectionRow()
  await database`update external_knowledge_connections set credential_ref = null, credential_hint = 'elop' where tenant_id = ${tenantId} and id = ${knowledgeConnectionId}`
  try {
    const list = await admin.createBase(ADMIN, { name: 'env-only 库', ownerDepartmentId: 'dept-supply' })
    const base = list.items.find(item => item.name === 'env-only 库')!
    const requests = double.requests.length
    await rejectsWithStatus(admin.deleteBase(ADMIN, base.id), 409, 'env-only 不得进入删除占位')
    assert.equal((await baseRow(base.id)).status, 'active', '阻断后保持原状态')
    assert.equal(double.requests.length, requests, '未调用 WeKnora 删除')
  } finally {
    await database`update external_knowledge_connections set credential_ref = ${before.credentialRef}, credential_hint = ${double.apiKey.slice(-4)} where tenant_id = ${tenantId} and id = ${knowledgeConnectionId}`
  }
})

test('只删叶子：非 deleted 子库（含 unavailable）返回 409，移出/删除子库后可删父库', async () => {
  const parentList = await admin.createBase(ADMIN, { name: '叶检查父库', ownerDepartmentId: 'dept-supply' })
  const parent = parentList.items.find(item => item.name === '叶检查父库')!
  const childList = await admin.createBase(ADMIN, { name: '叶检查子库', parentId: parent.id })
  const child = childList.items.find(item => item.name === '叶检查子库')!
  assert.equal(child.parentId, parent.id)
  assert.equal(child.ownerDepartmentName, '供应链部', '子库继承父库归属部门')
  assert.equal(child.trueDepth, 1)

  await rejectsWithStatus(admin.deleteBase(ADMIN, parent.id), 409, '有子库时不能删除')
  await database`update external_knowledge_bases set status = 'unavailable' where tenant_id = ${tenantId} and id = ${child.id}`
  await rejectsWithStatus(admin.deleteBase(ADMIN, parent.id), 409, 'unavailable 子库也算未删除子库')
  await database`update external_knowledge_bases set status = 'active' where tenant_id = ${tenantId} and id = ${child.id}`

  await admin.deleteBase(ADMIN, child.id)
  assert.equal((await baseRow(child.id)).status, 'deleted')
  await admin.deleteBase(ADMIN, parent.id)
  assert.equal((await baseRow(parent.id)).status, 'deleted')
})

test('固定旧实例拒绝删除但库仍存在且连接未变：恢复 active 并清空占位快照', async () => {
  const list = await admin.createBase(ADMIN, { name: '删除失败恢复库', ownerDepartmentId: 'dept-supply' })
  const base = list.items.find(item => item.name === '删除失败恢复库')!
  double.failDeleteKnowledgeBaseWith = 409 // 明确拒绝（非 5xx/超时）：删除确定没执行，旧实例列表可读且库仍存在。
  try {
    await admin.deleteBase(ADMIN, base.id)
  } finally {
    double.failDeleteKnowledgeBaseWith = null
  }
  const row = await baseRow(base.id)
  assert.equal(row.status, 'active', 'deleting 只从 active 进入，失败且旧库仍在时恢复 active')
  assert.equal(row.previous, null)
  assert.equal(row.revision, null)
  assert.equal(row.sealedUrl, null)
  const audit = await latestAudit('knowledge.base.delete', base.id)
  assert.equal(audit?.result, 'failed')
  assert.match(audit?.detail ?? '', /恢复有效/)
})

test('删除期间连接修订变化且固定旧实例仍有库：降级 unavailable 并清空删除快照', async () => {
  const list = await admin.createBase(ADMIN, { name: '删除中换址库', ownerDepartmentId: 'dept-supply' })
  const base = list.items.find(item => item.name === '删除中换址库')!
  // 模拟远端删除调用进行中管理端/部署完成换址：DELETE 请求发出前把连接配置修订 +1，然后返回失败。
  injectedFetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if ((init?.method ?? 'GET').toUpperCase() === 'DELETE' && url.includes('/api/v1/knowledge-bases/')) {
      await database`update external_knowledge_connections set configuration_revision = configuration_revision + 1 where tenant_id = ${tenantId} and id = ${knowledgeConnectionId}`
      return new Response(JSON.stringify({ success: false, error: { code: 1007, message: 'failure' } }), {
        status: 409, headers: { 'content-type': 'application/json' },
      })
    }
    return fetch(input, init)
  }
  try {
    await admin.deleteBase(ADMIN, base.id)
  } finally {
    injectedFetch = undefined
  }
  const row = await baseRow(base.id)
  assert.equal(row.status, 'unavailable', '连接已变化时不得恢复为新连接下的 active')
  assert.equal(row.previous, null)
  assert.equal(row.revision, null)
  assert.equal(row.sealedUrl, null)
  const audit = await latestAudit('knowledge.base.delete', base.id)
  assert.equal(audit?.result, 'failed')
  assert.match(audit?.detail ?? '', /降级为原连接已更换/)
  // 换址后的存量 unavailable 不能直接删除，需人工证据对账。
  await rejectsWithStatus(admin.deleteBase(ADMIN, base.id), 409)
})

test('固定受管凭据版本被轮换后：按版本读取失败，对账被阻止并保留占位', async () => {
  const base = await createUnconvergedDeletingBase('凭据轮换库')
  const row = await baseRow(base.id)
  assert.equal(row.credentialVersion, 1)
  // 直接轮换受管凭据（模拟其他入口/绕过守卫）：固定版本 1 不再可读。
  await database.begin(async transaction => {
    await credentials.rotate(transaction, {
      tenantId, credentialRefId: knowledgeCredentialRefId, bearerToken: 'rotated-weknora-key-2', actorId: ADMIN,
    })
  })
  await assert.rejects(credentials.readBearerTokenAtVersion(tenantId, knowledgeCredentialRefId, 1), /版本已变化/)

  const reconciled = await admin.reconcileBase(ADMIN, base.id, { outcome: 'retry' })
  assert.equal(reconciled.status, 'deleting')
  assert.equal(reconciled.changed, false)
  assert.match(reconciled.detail, /不可读/)
  assert.equal((await baseRow(base.id)).status, 'deleting', '仍保留占位等待人工处理')
  const audit = await latestAudit('knowledge.base.reconcile', base.id)
  assert.equal(audit?.result, 'blocked')
  assert.match(audit?.detail ?? '', /凭据版本不可读/)

  // 平台管理员独立核实旧实例已清理后，才能按 deleted 收敛。
  const verified = await admin.reconcileBase(ADMIN, base.id, {
    outcome: 'verified_deleted', evidence: '旧实例控制台确认该知识库已删除（工单 OPS-1）', confirmed: true,
  })
  assert.equal(verified.status, 'deleted')
  assert.equal((await baseRow(base.id)).status, 'deleted')

  // 恢复受管凭据，供后续用例继续走固定旧客户端流程。
  await admin.updateConnection(ADMIN, { baseUrl: doubleUrl, apiKey: double.apiKey, embeddingModelId: 'embed-1', enabled: true })
})

test('明确的对象不存在契约（error.code=1003）收敛 deleted；任意 404 不是删除证明', async () => {
  const contractList = await admin.createBase(ADMIN, { name: '对象不存在契约库', ownerDepartmentId: 'dept-supply' })
  const contract = contractList.items.find(item => item.name === '对象不存在契约库')!
  // 明确的对象不存在契约：HTTP 404 且响应体 error.code=1003（不能只看 404 状态）。
  injectedFetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if ((init?.method ?? 'GET').toUpperCase() === 'DELETE' && url.includes('/api/v1/knowledge-bases/')) {
      return new Response(JSON.stringify({ success: false, error: { code: 1003, message: 'not found' } }), {
        status: 404, headers: { 'content-type': 'application/json' },
      })
    }
    return fetch(input, init)
  }
  try {
    await admin.deleteBase(ADMIN, contract.id)
  } finally {
    injectedFetch = undefined
  }
  assert.equal((await baseRow(contract.id)).status, 'deleted')

  const unknownList = await admin.createBase(ADMIN, { name: '任意 404 库', ownerDepartmentId: 'dept-supply' })
  const unknown = unknownList.items.find(item => item.name === '任意 404 库')!
  double.failWith = 404 // 非对象不存在契约（error.code=1007），不能当作已删除。
  try {
    await admin.deleteBase(ADMIN, unknown.id)
  } finally {
    double.failWith = null
  }
  assert.equal((await baseRow(unknown.id)).status, 'deleting', '任意 404 不得收敛为已删除')
  assert.equal((await admin.reconcileBase(ADMIN, unknown.id, { outcome: 'retry' })).status, 'deleted', '连接未变时重试成功收敛')
})

test('存量 unavailable 删除：不进入占位、不调用当前连接，仅凭旧实例证据与管理员确认收敛', async () => {
  const list = await admin.createBase(ADMIN, { name: '存量不可用库', ownerDepartmentId: 'dept-supply' })
  const base = list.items.find(item => item.name === '存量不可用库')!
  await database`update external_knowledge_bases set status = 'unavailable' where tenant_id = ${tenantId} and id = ${base.id}`
  const requests = double.requests.length
  await rejectsWithStatus(admin.deleteBase(ADMIN, base.id), 409, '存量 unavailable 不进入 deleting')
  assert.equal(double.requests.length, requests, '不调用当前连接')
  assert.equal((await baseRow(base.id)).status, 'unavailable')
  // 对账：必须显式证据 + 管理员确认，且只接受 verified_deleted。
  await rejectsWithStatus(admin.reconcileBase(ADMIN, base.id, { outcome: 'retry' }), 422)
  await rejectsWithStatus(admin.reconcileBase(ADMIN, base.id, { outcome: 'verified_deleted', evidence: '旧实例已清理', confirmed: false }), 422)
  await rejectsWithStatus(admin.reconcileBase(ADMIN, base.id, { outcome: 'verified_deleted', evidence: '短', confirmed: true }), 422)
  const verified = await admin.reconcileBase(ADMIN, base.id, {
    outcome: 'verified_deleted', evidence: 'DBA 只读核对旧实例库表确认已删除（工单 OPS-2）', confirmed: true,
  })
  assert.equal(verified.status, 'deleted')
  assert.equal((await baseRow(base.id)).status, 'deleted')
})

test('连接配置修订：地址/凭据变化单调 +1，仅启停或嵌入模型变化不加修订；存在删除占位时管理端 409、部署换址跳过并告警', async () => {
  const start = await connectionRow()
  // 未变化保存不加修订。
  await admin.updateConnection(ADMIN, { baseUrl: doubleUrl, embeddingModelId: 'embed-1', enabled: true })
  assert.equal((await connectionRow()).revision, start.revision)
  // 只改嵌入模型或启停不加修订。
  await admin.updateConnection(ADMIN, { baseUrl: doubleUrl, embeddingModelId: 'embed-2', enabled: false })
  await admin.updateConnection(ADMIN, { baseUrl: doubleUrl, embeddingModelId: 'embed-2', enabled: true })
  assert.equal((await connectionRow()).revision, start.revision)
  // 凭据轮换 +1。
  await admin.updateConnection(ADMIN, { baseUrl: doubleUrl, apiKey: double.apiKey, embeddingModelId: 'embed-2', enabled: true })
  const rotated = await connectionRow()
  assert.equal(rotated.revision, start.revision + 1)

  // 存在 deleting 占位时：管理端换址/凭据变更 409；部署配置换址跳过并告警，保持原连接。
  const base = await createUnconvergedDeletingBase('连接守卫库')
  const pinnedRevisions = rotated.revision
  await rejectsWithStatus(admin.updateConnection(ADMIN, { baseUrl: 'http://127.0.0.1:9', apiKey: double.apiKey, enabled: true }), 409)
  assert.equal((await connectionRow()).revision, pinnedRevisions, '守卫拒绝后连接修订不变')
  assert.equal((await connectionRow()).baseUrl, doubleUrl)

  // 部署配置 Key 的连接（credential_ref 为空）遇到占位时不得提交换址：直接构造该部署状态验证守卫与告警。
  await database`update external_knowledge_connections set credential_ref = null where tenant_id = ${tenantId} and id = ${knowledgeConnectionId}`
  const warnings: unknown[][] = []
  const warn = mock.method(console, 'warn', (...args: unknown[]) => { warnings.push(args) })
  try {
    await new PostgresKnowledgeConnection(database, { bootstrap: { baseUrl: 'http://127.0.0.1:9', apiKey: 'deployment-key-rotated', embeddingModelId: 'embed-1' } }).ensureBootstrap()
  } finally {
    warn.mock.restore()
    await database`update external_knowledge_connections set credential_ref = ${knowledgeCredentialRefId} where tenant_id = ${tenantId} and id = ${knowledgeConnectionId}`
  }
  assert.equal((await connectionRow()).baseUrl, doubleUrl, '部署配置换址被跳过，保持原连接')
  assert.equal((await connectionRow()).revision, pinnedRevisions, '跳过后不加修订')
  assert.ok(warnings.some(args => args[0] === 'knowledge.connection.bootstrap_skipped'), '输出结构化告警')

  // 收敛后可正常保存（规范化后相同地址不算换址，不增加修订）。
  await admin.reconcileBase(ADMIN, base.id, { outcome: 'retry' })
  await admin.updateConnection(ADMIN, { baseUrl: `${doubleUrl}/api/v1/`, embeddingModelId: 'embed-2', enabled: true })
  const changed = await connectionRow()
  assert.equal(changed.baseUrl, doubleUrl, '规范化后相同地址不算换址')
  assert.equal(changed.revision, pinnedRevisions, '规范化相同地址且未换 Key 不增加修订')
})

test('员工删除走同一删除状态机：叶子检查、成功收敛、外部效果未知保持 deleting 并由管理端对账', async () => {
  await database`update roles set permissions = '["workbench:use","knowledge:view","knowledge:bases"]'::jsonb where id = 'role-employee'`
  await database`
    insert into org_department_members (tenant_id, department_id, user_id, is_primary)
    values (${tenantId}, 'dept-supply', ${EMPLOYEE}, true)
    on conflict do nothing
  `
  const employeeService = new PostgresKnowledgeBaseService(database, operations, connection, credentials)
  const parentList = await admin.createBase(ADMIN, { name: '员工删除父库', ownerDepartmentId: 'dept-supply' })
  const parent = parentList.items.find(item => item.name === '员工删除父库')!
  const childList = await admin.createBase(ADMIN, { name: '员工删除子库', parentId: parent.id })
  const child = childList.items.find(item => item.name === '员工删除子库')!

  // 叶子检查与管理端一致：有子库时 409，不调用对端。
  const requests = double.requests.length
  await rejectsWithStatus(employeeService.remove(EMPLOYEE, parent.id), 409)
  assert.equal(double.requests.length, requests)

  // 成功：员工删除自己部门的叶子库与管理端共用 deleted 收敛。
  assert.equal(await employeeService.remove(EMPLOYEE, child.id), 'deleted')
  assert.equal((await baseRow(child.id)).status, 'deleted')
  assert.equal((await latestAudit('knowledge.base.delete', child.id))?.result, 'success')
  assert.equal(await employeeService.remove(EMPLOYEE, parent.id), 'deleted')
  assert.equal((await baseRow(parent.id)).status, 'deleted')

  // 个人库本人可删。
  await database`
    insert into external_knowledge_bases (id, tenant_id, connection_id, external_id, name, owner_user_id, embedding_model_id, created_by)
    values ('kb-employee-personal', ${tenantId}, ${knowledgeConnectionId}, 'ext-employee-personal', '员工个人删除库', ${EMPLOYEE}, 'embed-2', ${EMPLOYEE})
  `
  assert.equal(await employeeService.remove(EMPLOYEE, 'kb-employee-personal'), 'deleted')
  assert.equal((await baseRow('kb-employee-personal')).status, 'deleted')

  // 外部效果未知：保持 deleting，员工不能恢复/再次删除（管理写路径 404），平台管理员对账收敛。
  const unknownList = await admin.createBase(ADMIN, { name: '员工删除未知库', ownerDepartmentId: 'dept-supply' })
  const unknown = unknownList.items.find(item => item.name === '员工删除未知库')!
  double.failWith = 503
  try {
    assert.equal(await employeeService.remove(EMPLOYEE, unknown.id), 'deleting')
  } finally {
    double.failWith = null
  }
  assert.equal((await baseRow(unknown.id)).status, 'deleting')
  await rejectsWithStatus(employeeService.remove(EMPLOYEE, unknown.id), 404, 'deleting 不在员工可见列表，不能再次删除')
  assert.equal((await admin.reconcileBase(ADMIN, unknown.id, { outcome: 'retry' })).status, 'deleted')
})

test('复合 FK：删除占位固定的受管凭据引用不能被删除，违例映射为可读 409', async () => {
  const base = await createUnconvergedDeletingBase('FK 保护库')
  const row = await baseRow(base.id)
  assert.equal(row.credentialRef, knowledgeCredentialRefId)
  // MCP Connector 删除路径会对 credential_refs 执行 delete；固定引用仍在时必须被复合 FK 拒绝。
  await assert.rejects(
    database`delete from credential_refs where tenant_id = ${tenantId} and id = ${knowledgeCredentialRefId}`,
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, '23503')
      assert.match(String((error as { constraint_name?: string }).constraint_name ?? ''), /deleting_credential_ref/)
      return true
    },
  )
  const mapped = mapCredentialReferenceConflict({ code: '23503', constraint_name: 'external_knowledge_bases_deleting_credential_ref_fk' })
  assert.equal(mapped?.status, 409)
  assert.match(mapped?.message ?? '', /删除对账/)
  assert.equal(mapCredentialReferenceConflict({ code: '23503', constraint_name: 'other_fk' }), undefined)
  // 收敛后可删除该引用（释放占位后才允许；删除路径在 MCP Connector 服务，本次只在知识库侧验证 FK 与映射）。
  assert.equal((await admin.reconcileBase(ADMIN, base.id, { outcome: 'retry' })).status, 'deleted')
  await database`delete from credential_refs where tenant_id = ${tenantId} and id = ${knowledgeCredentialRefId}`
  // 恢复受管凭据供后续诊断脚本用例使用（保存 Key 会重建 credential_refs 与密文）。
  await admin.updateConnection(ADMIN, { baseUrl: doubleUrl, apiKey: double.apiKey, embeddingModelId: 'embed-2', enabled: true })
})

test('只读诊断脚本：列可执行、区分 deleting 与存量 unavailable，不输出端点或 Key', async () => {
  const script = await readFile(new URL('../../../../scripts/ops/knowledge-deleting-reconcile.sql', import.meta.url), 'utf8')
  for (const forbidden of ['base_url', 'deleting_connection_base_url', 'credential_hint', 'ciphertext', 'api_key']) {
    assert.ok(!script.includes(forbidden), `诊断脚本不得引用 ${forbidden}`)
  }
  for (const column of [
    'pinned_connection_revision', 'current_connection_revision', 'connection_revision_matches',
    'credential_ref_matches_current', 'pinned_credential_version', 'credential_version_present',
    'pinned_address_fingerprint', 'last_audit_action', 'last_audit_at', 'suggested_action',
  ]) {
    assert.ok(script.includes(column), `诊断脚本缺少列 ${column}`)
  }
  const base = await createUnconvergedDeletingBase('诊断脚本库')
  const result = await database.unsafe(script) as unknown as Array<Array<Record<string, unknown>>>
  assert.equal(result.length, 2, '删除占位与存量 unavailable 两段结果')
  const deletingRows = result[0]!
  assert.ok(deletingRows.some(item => item.knowledge_base_id === base.id))
  const text = JSON.stringify(result)
  assert.ok(!text.includes(doubleUrl), '诊断结果不含端点明文')
  assert.ok(!text.includes(double.apiKey), '诊断结果不含 Key')
  assert.ok(!text.includes('postgres://'), '诊断结果不含连接串')
  // 存量 unavailable 单独一段（第一个约束用例插入了 kb-unavailable-stock）。
  assert.ok(result[1]!.some(item => item.knowledge_base_id === 'kb-unavailable-stock'))
  assert.equal((await admin.reconcileBase(ADMIN, base.id, { outcome: 'retry' })).status, 'deleted')
})

