import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { after, before, test } from 'node:test'

import type { RequestError } from '../../domain/request-errors.ts'
import { PostgresEncryptedCredentialStore } from '../../modules/tool/postgres-encrypted-credential-store.ts'
import type { DatabaseClient } from './database.ts'
import { createThrowawayDatabase, type ThrowawayDatabase } from './test-database.ts'

// D1（发布计划 §6.2/§6.8/§6.9）：删除占位固定 deleting_credential_ref/deleting_credential_version 后，
// 必须能按固定版本读取受管 Bearer Token。版本已被轮换时必须返回可读冲突（409），不能静默使用当前版本，
// 也不能抛出未映射的通用错误（500）。readBearerToken 仍保持“读取当前版本”的既有语义。

const tenantId = 'tenant-dsh-work'
const actorId = 'U00008'
const credentialRefId = 'credential-version-read-test'
const missingCredentialRefId = 'credential-version-read-missing'

let throwaway: ThrowawayDatabase
let database: DatabaseClient
let credentials: PostgresEncryptedCredentialStore

/** 断言失败是带 HTTP 语义的可读冲突（RequestError/409/state_conflict），而不是通用 Error。 */
function rejectsWithReadableConflict(operation: Promise<unknown>, pattern: RegExp) {
  return assert.rejects(operation, (error: unknown) => {
    assert.equal((error as Error)?.name, 'RequestError', `期望 RequestError，实际：${(error as Error)?.name}`)
    const requestError = error as RequestError
    assert.equal(requestError.status, 409, `期望 409，实际：${(error as Error)?.message}`)
    assert.equal(requestError.code, 'state_conflict')
    assert.match(requestError.message, pattern)
    return true
  })
}

before(async () => {
  throwaway = await createThrowawayDatabase({ namePrefix: 'dsh_work_credential_version_test', maxConnections: 3 })
  database = throwaway.client
  credentials = new PostgresEncryptedCredentialStore(database, {
    masterKeyBase64: randomBytes(32).toString('base64'),
    keyId: 'credential-version-test',
  })
  await database`
    insert into credential_refs (id, tenant_id, backend, external_ref, status, updated_by)
    values (${credentialRefId}, ${tenantId}, 'postgres-encrypted', ${credentialRefId}, 'configured', ${actorId})
  `
  await database.begin(transaction => credentials.create(transaction, {
    tenantId,
    credentialRefId,
    bearerToken: 'weknora-key-version-1',
    actorId,
  }))
})

after(async () => {
  await throwaway?.dispose()
})

test('按固定版本读取：v1 可读；轮换到 v2 后按 v1 读取返回可读 409，v2 与当前版本可读', async () => {
  assert.equal(await credentials.readBearerTokenAtVersion(tenantId, credentialRefId, 1), 'weknora-key-version-1')
  // readBearerToken 读取当前版本，未轮换时与固定版本读取一致。
  assert.equal(await credentials.readBearerToken(tenantId, credentialRefId), 'weknora-key-version-1')

  await database.begin(transaction => credentials.rotate(transaction, {
    tenantId,
    credentialRefId,
    bearerToken: 'weknora-key-version-2',
    actorId,
  }))
  const [row] = await database<{ version: number }[]>`
    select version from credential_secrets where tenant_id = ${tenantId} and credential_ref_id = ${credentialRefId}
  `
  assert.equal(row?.version, 2)

  // 删除占位固定的旧版本已被覆盖：必须拒绝，不能回落到当前 v2。
  await rejectsWithReadableConflict(
    credentials.readBearerTokenAtVersion(tenantId, credentialRefId, 1),
    /版本已变化（期望 1，当前 2）/,
  )
  assert.equal(await credentials.readBearerTokenAtVersion(tenantId, credentialRefId, 2), 'weknora-key-version-2')
  // readBearerToken 仍返回当前（最新）版本，不被固定版本读取取代。
  assert.equal(await credentials.readBearerToken(tenantId, credentialRefId), 'weknora-key-version-2')
})

test('凭据引用不存在时按固定版本读取返回可读 409，而不是未映射错误', async () => {
  await rejectsWithReadableConflict(
    credentials.readBearerTokenAtVersion(tenantId, missingCredentialRefId, 1),
    /Bearer 凭据未配置/,
  )
})
