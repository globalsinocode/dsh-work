import { createHash, randomUUID } from 'node:crypto'

import type { DatabaseClient, DatabaseTransaction } from '../../infrastructure/postgres/database.ts'
import type { AuditTrail } from '../../domain/audit-trail.ts'
import { dependencyUnavailable, invalidRequest, notFound, RequestError, stateConflict } from '../../domain/request-errors.ts'
import type { PostgresEncryptedCredentialStore } from '../tool/postgres-encrypted-credential-store.ts'
import {
  countDeletingKnowledgeBases,
  lockKnowledgeTree,
  readKnowledgeConnectionSnapshot,
  sameBaseUrl,
} from './knowledge-connection.ts'
import { WeKnoraClient, WeKnoraRequestError, WeKnoraUnavailableError } from './weknora-client.ts'

/**
 * 知识库删除占位（`status='deleting'`）与受控对账（计划 §6.2–§6.3、§6.5）。
 *
 * 流程固定为：短事务内（树锁 → 连接行锁 → 库行锁）确认是叶子并固定连接修订/加密旧端点/地址摘要/
 * 受管凭据引用与版本，把本库标为 `deleting`；事务外只用**固定的旧客户端**调用 WeKnora 删除；再用固定
 * 旧客户端确认结果后收敛：确定删除或明确的对象不存在契约 → `deleted`；确定失败且旧库仍存在 → 恢复
 * `active`（连接已变则降级 `unavailable`，先清空全部 `deleting_*`）；外部效果未知 → 保持 `deleting`
 * 等待受控对账。绝不用当前（可能已换址）连接推断旧实例状态。
 *
 * 员工端与管理端删除必须共用本模块；调用方只负责操作人权限与个人库树只读等业务校验。
 * `deleting` 只从 `active` 进入；存量 `unavailable` 不进入占位，只能由平台管理员在对账入口提交旧实例
 * 证据后收敛。
 */

const tenantId = 'tenant-dsh-work'
/** `deleting_connection_base_url` 的应用层密封用途（AAD 绑定）；普通诊断只输出地址摘要。 */
export const deletingBaseUrlSealPurpose = 'knowledge-deleting-base-url'
const traceId = () => `trace-knowledge-${randomUUID()}`

export interface KnowledgeBaseDeletionTarget {
  id: string
  externalId: string
  name: string
}

export type KnowledgeBaseDeleteOutcome = 'deleted' | 'active' | 'unavailable' | 'deleting'

export interface KnowledgeBaseDeleteResult {
  outcome: KnowledgeBaseDeleteOutcome
  /** 面向操作人的说明（不含端点、凭据或密文）。 */
  detail: string
}

export interface KnowledgeBaseReconcileInput {
  outcome: 'retry' | 'verified_deleted'
  evidence?: string
  confirmed?: boolean
}

export interface KnowledgeBaseReconcileResult {
  id: string
  status: string
  changed: boolean
  detail: string
}

/** 删除占位行（含固定快照）；`deleting_connection_base_url` 为应用层密封值，不在普通诊断输出。 */
interface DeletingBaseRow {
  id: string
  externalId: string
  name: string
  status: string
  parentId: string | null
  scope: 'department' | 'personal'
  deletingPreviousStatus: string | null
  deletingConnectionRevision: number | null
  deletingConnectionBaseUrl: string | null
  deletingConnectionFingerprint: string | null
  deletingCredentialRef: string | null
  deletingCredentialVersion: number | null
}

/** 进入占位后固定的删除上下文；事务外只使用这里的旧端点/旧 Key 与修订。 */
interface PinnedDeletion {
  target: KnowledgeBaseDeletionTarget
  baseUrl: string
  connectionRevision: number
  fingerprint: string
  credentialRef: string
  credentialVersion: number
  apiKey: string
  client: WeKnoraClient
}

/** 旧实例删除的判定结果：确定删除 / 确定失败 / 外部效果未知。 */
type DeleteAttempt =
  | { outcome: 'deleted'; reason: string }
  | { outcome: 'failed'; reason: string }
  | { outcome: 'unknown'; reason: string }

export interface DeleteKnowledgeBaseOptions {
  database: DatabaseClient
  audit: AuditTrail
  credentials: PostgresEncryptedCredentialStore | undefined
  actorId: string
  connectionId: string
  base: KnowledgeBaseDeletionTarget
  /** 管理端个人库：个人库树节点只读，有父库时不允许从管理端删除。 */
  blockIfHasParent?: boolean
  /** 测试注入的 fetch（模拟远端调用期间连接换址/超时）；生产不传。 */
  fetch?: typeof fetch
}

/**
 * 管理员/员工删除知识库的统一入口：叶子检查 + 删除占位 + 旧客户端删除 + 收敛。调用方先完成权限与
 * 个人库治理校验；本函数在树锁内复核状态、叶子关系与连接/凭据快照。
 */
export async function deleteKnowledgeBaseWithPlaceholder(options: DeleteKnowledgeBaseOptions): Promise<KnowledgeBaseDeleteResult> {
  let pinned: PinnedDeletion
  try {
    pinned = await enterDeletingPlaceholder(options)
  } catch (error) {
    const mapped = mapCredentialReferenceConflict(error)
    if (mapped) throw mapped
    throw error
  }
  const attempt = await attemptOldInstanceDelete(pinned, options.fetch)
  return convergeAfterDelete({ ...options, pinned, attempt })
}

/** 占位前必须能按固定引用/版本读取受管凭据；仅部署 env Key 的连接拒绝进入占位（不调用对端）。 */
async function enterDeletingPlaceholder(options: DeleteKnowledgeBaseOptions): Promise<PinnedDeletion> {
  const { database, credentials, base, connectionId } = options
  return database.begin(async transaction => {
    await lockKnowledgeTree(transaction)
    const connection = await readKnowledgeConnectionSnapshot(transaction, { forUpdate: true })
    if (!connection) throw dependencyUnavailable('企业知识库连接尚未配置，不能删除')
    const [row] = await transaction<DeletingBaseRow[]>`
      select id, external_id as "externalId", name, status, parent_id as "parentId",
             case when owner_user_id is not null then 'personal' else 'department' end as scope,
             deleting_previous_status as "deletingPreviousStatus",
             deleting_connection_revision::int as "deletingConnectionRevision",
             deleting_connection_base_url as "deletingConnectionBaseUrl",
             deleting_connection_fingerprint as "deletingConnectionFingerprint",
             deleting_credential_ref as "deletingCredentialRef",
             deleting_credential_version::int as "deletingCredentialVersion"
        from external_knowledge_bases
       where tenant_id = ${tenantId} and id = ${base.id} and connection_id = ${connectionId}
       for update
    `
    if (!row || row.status === 'deleted') throw notFound('知识库不存在')
    if (row.status === 'deleting') throw stateConflict('该知识库正在删除处理中，请等待受控对账完成')
    // deleting 只从 active 进入；存量 unavailable 没有可信旧端点，不自动调用对端。
    if (row.status !== 'active') {
      throw stateConflict('只有有效状态的知识库可以删除；原连接已更换的存量知识库请由平台管理员在对账入口提交旧实例证据')
    }
    if (options.blockIfHasParent && row.parentId) {
      throw stateConflict('个人库树中的知识库只能由员工本人删除或调整上级')
    }
    const [{ count } = { count: 0 }] = await transaction<{ count: number }[]>`
      select count(*)::int as count from external_knowledge_bases
       where tenant_id = ${tenantId} and parent_id = ${row.id} and status <> 'deleted'
    `
    if (count > 0) throw stateConflict(`该知识库下还有 ${count} 个子库，请先删除或移出子库`)
    // env-only（部署配置 Key）没有受管凭据版本可固定，占位期间无法保证不被新 Key 覆盖：先迁入受管凭据。
    if (!connection.credentialRef) {
      throw stateConflict('该连接使用部署配置的 API Key，请先把 API Key 迁入受管凭据并验证可读，再删除知识库')
    }
    if (!credentials) throw stateConflict('服务未配置 DSH_CREDENTIAL_MASTER_KEY，不能安全固定删除快照')
    const [secret] = await transaction<{ version: number }[]>`
      select version::int as version from credential_secrets
       where tenant_id = ${tenantId} and credential_ref_id = ${connection.credentialRef}
    `
    if (!secret) throw stateConflict('企业知识库 API Key 的受管凭据不存在，不能进入删除占位')
    let apiKey: string
    try {
      apiKey = await credentials.readBearerTokenAtVersion(tenantId, connection.credentialRef, secret.version)
    } catch {
      throw stateConflict('企业知识库 API Key 的受管凭据当前版本不可读，不能进入删除占位')
    }
    const fingerprint = knowledgeBaseAddressFingerprint(connection.baseUrl)
    const sealedBaseUrl = credentials.sealValue(tenantId, deletingBaseUrlSealPurpose, connection.baseUrl)
    const updated = await transaction`
      update external_knowledge_bases
         set status = 'deleting', deleting_previous_status = 'active',
             deleting_connection_revision = ${connection.configurationRevision},
             deleting_connection_base_url = ${sealedBaseUrl},
             deleting_connection_fingerprint = ${fingerprint},
             deleting_credential_ref = ${connection.credentialRef},
             deleting_credential_version = ${secret.version},
             updated_by = ${options.actorId}, updated_at = now()
       where tenant_id = ${tenantId} and id = ${row.id} and status = 'active'
    `
    if (updated.count !== 1) throw stateConflict('知识库状态已变化，请刷新后重试')
    return {
      target: { id: row.id, externalId: row.externalId, name: row.name },
      baseUrl: connection.baseUrl,
      connectionRevision: connection.configurationRevision,
      fingerprint,
      credentialRef: connection.credentialRef,
      credentialVersion: secret.version,
      apiKey,
      client: new WeKnoraClient({ baseUrl: connection.baseUrl, apiKey }),
    }
  })
}

/** 只用固定旧端点/旧 Key 调用删除；404 必须是明确的对象不存在契约，不能把任意 404 当删除证明。 */
async function attemptOldInstanceDelete(pinned: PinnedDeletion, fetchImpl?: typeof fetch): Promise<DeleteAttempt> {
  const notFoundState = { contract: false }
  const baseFetch = fetchImpl ?? fetch
  const client = new WeKnoraClient({
    baseUrl: pinned.baseUrl,
    apiKey: pinned.apiKey,
    fetch: (input, init) => detectObjectNotFoundContract(baseFetch, notFoundState, input, init),
  })
  try {
    await client.deleteKnowledgeBase(pinned.target.externalId)
    return { outcome: 'deleted', reason: '固定旧实例删除成功' }
  } catch (error) {
    if (error instanceof WeKnoraRequestError && error.status === 404 && notFoundState.contract) {
      return { outcome: 'deleted', reason: '固定旧实例返回明确的对象不存在契约' }
    }
    if (isUnknownExternalEffect(error)) {
      return { outcome: 'unknown', reason: `固定旧实例删除结果未知（${describeWeKnoraFailure(error)}）` }
    }
    return { outcome: 'failed', reason: `固定旧实例拒绝删除（${describeWeKnoraFailure(error)}）` }
  }
}

/** 包装 fetch：仅在 404 时额外核对响应体/错误码是否符合 WeKnora 的对象不存在契约（1003）。 */
function detectObjectNotFoundContract(
  baseFetch: typeof fetch,
  state: { contract: boolean },
  input: Parameters<typeof fetch>[0],
  init: Parameters<typeof fetch>[1],
): ReturnType<typeof fetch> {
  return baseFetch(input, init).then(async response => {
    if (response.status === 404) {
      const body = await response.clone().json().catch(() => null)
      state.contract = isObjectNotFoundContract(body)
    }
    return response
  })
}

/** WeKnora v0.9.0 的对象不存在契约：`success:false` 且 `error.code = 1003`。 */
export function isObjectNotFoundContract(body: unknown): boolean {
  if (!body || typeof body !== 'object') return false
  const record = body as { success?: unknown; error?: { code?: unknown } }
  return record.success === false && record.error?.code === 1003
}

/** 超时/网络/协议/限流/5xx 无法确认对端是否已执行；认证与 4xx 是明确拒绝。 */
function isUnknownExternalEffect(error: unknown): boolean {
  if (!(error instanceof WeKnoraUnavailableError)) return !(error instanceof WeKnoraRequestError)
  return error.reason !== 'auth'
}

function describeWeKnoraFailure(error: unknown): string {
  if (error instanceof WeKnoraUnavailableError) return error.reason
  if (error instanceof WeKnoraRequestError) return `http_${error.status}`
  if (error instanceof RequestError) return error.code
  return 'unknown'
}

/** 用固定旧实例核对库是否仍存在；无法访问时返回 undefined（不能据此猜测已删除）。 */
async function oldInstanceStillHasBase(pinned: PinnedDeletion, fetchImpl?: typeof fetch): Promise<boolean | undefined> {
  try {
    const client = new WeKnoraClient({
      baseUrl: pinned.baseUrl,
      apiKey: pinned.apiKey,
      ...(fetchImpl ? { fetch: fetchImpl } : {}),
    })
    const items = await client.listKnowledgeBases()
    return items.some(item => item.id === pinned.target.externalId)
  } catch {
    return undefined
  }
}

/** 收敛删除占位：只依据固定旧实例的确定结果；不确认时保持 deleting 等待对账。 */
async function convergeAfterDelete(input: {
  database: DatabaseClient
  audit: AuditTrail
  actorId: string
  pinned: PinnedDeletion
  attempt: DeleteAttempt
  fetch?: typeof fetch
}): Promise<KnowledgeBaseDeleteResult> {
  const { database, audit, actorId, pinned, attempt } = input
  const present = attempt.outcome === 'failed' ? await oldInstanceStillHasBase(pinned, input.fetch) : undefined
  const converged = await database.begin(async transaction => {
    await lockKnowledgeTree(transaction)
    const connection = await readKnowledgeConnectionSnapshot(transaction, { forUpdate: true })
    const [row] = await transaction<{ status: string; pinnedRevision: number | null }[]>`
      select status, deleting_connection_revision::int as "pinnedRevision"
        from external_knowledge_bases
       where tenant_id = ${tenantId} and id = ${pinned.target.id}
       for update
    `
    if (!row || row.status !== 'deleting') {
      // 占位已被其它入口收敛（例如对账先完成）：按当前状态返回，不再重复改动。
      return { outcome: (row?.status === 'deleted' ? 'deleted' : 'deleting') as KnowledgeBaseDeleteOutcome, detail: '删除占位已由其它入口收敛' }
    }
    if (attempt.outcome === 'deleted') {
      await releasePlaceholder(transaction, pinned.target.id, 'deleted', actorId)
      return { outcome: 'deleted' as const, detail: attempt.reason }
    }
    if (attempt.outcome === 'failed' && present === true && connection) {
      const connectionUnchanged = connection.configurationRevision === pinned.connectionRevision
        && sameBaseUrl(connection.baseUrl, pinned.baseUrl)
      // 先清空 deleting_* 再决定收敛状态：unavailable 不是“删除前原状态”，不能保留占位快照。
      await releasePlaceholder(transaction, pinned.target.id, connectionUnchanged ? 'active' : 'unavailable', actorId)
      return connectionUnchanged
        ? { outcome: 'active' as const, detail: `${attempt.reason}；固定旧实例中仍存在该库且连接未变，已恢复有效` }
        : { outcome: 'unavailable' as const, detail: `${attempt.reason}；固定旧实例中仍存在该库但连接已更换，已降级为原连接已更换` }
    }
    return {
      outcome: 'deleting' as const,
      detail: attempt.outcome === 'unknown'
        ? `${attempt.reason}；外部效果未知，保持删除占位等待受控对账`
        : `${attempt.reason}；无法确认固定旧实例中的库仍在，保持删除占位等待受控对账`,
    }
  })
  await audit.appendAudit(
    actorId,
    'knowledge.base.delete',
    pinned.target.id,
    converged.outcome === 'deleted' ? 'success' : converged.outcome === 'deleting' ? 'blocked' : 'failed',
    traceId(),
    `删除知识库“${pinned.target.name}”：${converged.detail}`,
    'knowledge_base',
  )
  return converged
}

/** 释放占位：清空全部 `deleting_*` 快照并写入目标状态。 */
async function releasePlaceholder(transaction: DatabaseTransaction, baseId: string, status: 'active' | 'unavailable' | 'deleted', actorId: string) {
  await transaction`
    update external_knowledge_bases
       set status = ${status}, updated_by = ${actorId}, updated_at = now(),
           deleting_previous_status = null, deleting_connection_revision = null,
           deleting_connection_base_url = null, deleting_connection_fingerprint = null,
           deleting_credential_ref = null, deleting_credential_version = null
     where tenant_id = ${tenantId} and id = ${baseId} and status = 'deleting'
  `
}

/** 地址摘要（SHA-256 hex，64 位）：普通诊断只输出摘要，不输出可读取的旧端点。 */
export function knowledgeBaseAddressFingerprint(baseUrl: string): string {
  return createHash('sha256').update(baseUrl, 'utf8').digest('hex')
}

/**
 * 受控对账（仅平台管理员，调用方已校验）：`deleting` 占位在连接修订未变时用固定旧实例重试/恢复；
 * 连接已变时禁止用当前连接重试，只有管理员独立核实旧实例已删除（显式证据 + 确认）才收敛为 deleted；
 * 存量 `unavailable` 只能按同样的人工证据路径收敛。不提供通用改状态接口。
 */
export async function reconcileKnowledgeBase(options: {
  database: DatabaseClient
  audit: AuditTrail
  credentials: PostgresEncryptedCredentialStore | undefined
  actorId: string
  baseId: string
  input: KnowledgeBaseReconcileInput
  fetch?: typeof fetch
}): Promise<KnowledgeBaseReconcileResult> {
  const { database, audit, actorId, baseId, input } = options
  const evidence = normalizeEvidence(input.evidence)
  const [base] = await database<{ id: string; name: string; status: string }[]>`
    select id, name, status from external_knowledge_bases where tenant_id = ${tenantId} and id = ${baseId}
  `
  if (!base) throw notFound('知识库不存在')
  if (base.status === 'unavailable') {
    if (input.outcome !== 'verified_deleted') throw invalidRequest('原连接已更换的存量知识库只能在对账入口提交旧实例证据后收敛为已删除')
    requireVerifiedEvidence(evidence, input.confirmed)
    await database.begin(async transaction => {
      await lockKnowledgeTree(transaction)
      const [row] = await transaction<{ status: string }[]>`
        select status from external_knowledge_bases where tenant_id = ${tenantId} and id = ${baseId} for update
      `
      if (row?.status !== 'unavailable') throw stateConflict('知识库状态已变化，请刷新后重试')
      await transaction`
        update external_knowledge_bases set status = 'deleted', updated_by = ${actorId}, updated_at = now()
         where tenant_id = ${tenantId} and id = ${baseId} and status = 'unavailable'
      `
    })
    await audit.appendAudit(actorId, 'knowledge.base.reconcile', baseId, 'success', traceId(),
      `平台管理员确认旧实例已清理，把原连接已更换的知识库“${base.name}”收敛为已删除；证据：${evidence}`, 'knowledge_base')
    return { id: baseId, status: 'deleted', changed: true, detail: '已按管理员提供的旧实例证据收敛为已删除' }
  }
  if (base.status !== 'deleting') throw stateConflict('只有删除占位（deleting）或原连接已更换（unavailable）的知识库需要删除对账')
  const [row] = await database<DeletingBaseRow[]>`
    select id, external_id as "externalId", name, status, parent_id as "parentId",
           case when owner_user_id is not null then 'personal' else 'department' end as scope,
           deleting_previous_status as "deletingPreviousStatus",
           deleting_connection_revision::int as "deletingConnectionRevision",
           deleting_connection_base_url as "deletingConnectionBaseUrl",
           deleting_connection_fingerprint as "deletingConnectionFingerprint",
           deleting_credential_ref as "deletingCredentialRef",
           deleting_credential_version::int as "deletingCredentialVersion"
      from external_knowledge_bases where tenant_id = ${tenantId} and id = ${baseId}
  `
  if (!row || row.deletingConnectionRevision === null || !row.deletingConnectionBaseUrl
    || !row.deletingConnectionFingerprint || !row.deletingCredentialRef || row.deletingCredentialVersion === null) {
    throw stateConflict('删除占位快照不完整，无法对账；请保留占位并人工核查')
  }
  const connection = await readKnowledgeConnectionSnapshot(database)
  if (input.outcome === 'verified_deleted') {
    requireVerifiedEvidence(evidence, input.confirmed)
    return finishReconcileDeleted(options, base.name, evidence)
  }
  // retry：只有固定旧端点/旧版本凭据可读、且连接修订与地址都未变，才允许用固定旧实例重试，绝不发给新实例。
  let pinnedBaseUrl: string | undefined
  try {
    pinnedBaseUrl = decryptDeletingBaseUrl(options.credentials, row)
  } catch {
    pinnedBaseUrl = undefined
  }
  const connectionUnchanged = Boolean(connection && pinnedBaseUrl)
    && connection!.configurationRevision === row.deletingConnectionRevision
    && sameBaseUrl(connection!.baseUrl, pinnedBaseUrl!)
  if (!connectionUnchanged) {
    await audit.appendAudit(actorId, 'knowledge.base.reconcile', baseId, 'blocked', traceId(),
      `知识库“${base.name}”删除占位期间连接修订/地址已变化或固定旧端点不可读，已拒绝使用当前连接重试；需独立核实旧实例已删除后提交证据`, 'knowledge_base')
    return {
      id: baseId,
      status: 'deleting',
      changed: false,
      detail: '连接配置已变化或固定旧端点不可读：不会对新实例重试删除；请核实旧实例已清理后按“已核实删除”提交证据',
    }
  }
  const pinned = await readPinnedDeletion(options, row)
  if (!pinned) {
    await audit.appendAudit(actorId, 'knowledge.base.reconcile', baseId, 'blocked', traceId(),
      `知识库“${base.name}”删除占位固定的凭据版本不可读，已阻止使用当前凭据重试`, 'knowledge_base')
    return { id: baseId, status: 'deleting', changed: false, detail: '固定的受管凭据版本当前不可读（可能已轮换/密钥变更），已保留占位等待人工处理' }
  }
  const attempt = await attemptOldInstanceDelete(pinned, options.fetch)
  const converged = await convergeAfterDelete({ database, audit, actorId, pinned, attempt, ...(options.fetch ? { fetch: options.fetch } : {}) })
  await audit.appendAudit(actorId, 'knowledge.base.reconcile', baseId,
    converged.outcome === 'deleted' ? 'success' : 'blocked', traceId(),
    `对账知识库“${base.name}”：${converged.detail}`, 'knowledge_base')
  return { id: baseId, status: converged.outcome, changed: converged.outcome !== 'deleting', detail: converged.detail }
}

async function finishReconcileDeleted(options: {
  database: DatabaseClient
  audit: AuditTrail
  actorId: string
  baseId: string
  credentials: PostgresEncryptedCredentialStore | undefined
}, name: string, evidence: string): Promise<KnowledgeBaseReconcileResult> {
  await options.database.begin(async transaction => {
    await lockKnowledgeTree(transaction)
    const [row] = await transaction<{ status: string }[]>`
      select status from external_knowledge_bases where tenant_id = ${tenantId} and id = ${options.baseId} for update
    `
    if (row?.status !== 'deleting') throw stateConflict('知识库状态已变化，请刷新后重试')
    await releasePlaceholder(transaction, options.baseId, 'deleted', options.actorId)
  })
  await options.audit.appendAudit(options.actorId, 'knowledge.base.reconcile', options.baseId, 'success', traceId(),
    `平台管理员独立核实旧实例已删除，把删除占位知识库“${name}”收敛为已删除；证据：${evidence}`, 'knowledge_base')
  return { id: options.baseId, status: 'deleted', changed: true, detail: '已按管理员提供的旧实例证据收敛为已删除' }
}

/** 从固定快照读取旧端点与旧版本 Key；端点用应用层密封存储，凭据按固定版本校验读取。 */
async function readPinnedDeletion(options: {
  credentials: PostgresEncryptedCredentialStore | undefined
  fetch?: typeof fetch
}, row: DeletingBaseRow): Promise<PinnedDeletion | undefined> {
  if (!options.credentials || !row.deletingConnectionBaseUrl || !row.deletingCredentialRef || row.deletingCredentialVersion === null
    || row.deletingConnectionRevision === null) return undefined
  const baseUrl = decryptDeletingBaseUrl(options.credentials, row)
  try {
    const apiKey = await options.credentials.readBearerTokenAtVersion(tenantId, row.deletingCredentialRef, row.deletingCredentialVersion)
    return {
      target: { id: row.id, externalId: row.externalId, name: row.name },
      baseUrl,
      connectionRevision: row.deletingConnectionRevision,
      fingerprint: row.deletingConnectionFingerprint ?? knowledgeBaseAddressFingerprint(baseUrl),
      credentialRef: row.deletingCredentialRef,
      credentialVersion: row.deletingCredentialVersion,
      apiKey,
      client: new WeKnoraClient({ baseUrl, apiKey }),
    }
  } catch {
    return undefined
  }
}

function decryptDeletingBaseUrl(credentials: PostgresEncryptedCredentialStore | undefined, row: DeletingBaseRow): string {
  if (!credentials || !row.deletingConnectionBaseUrl) {
    throw stateConflict('删除占位固定的旧端点不可读，无法对账；请保留占位并人工核查')
  }
  try {
    return credentials.openValue(tenantId, deletingBaseUrlSealPurpose, row.deletingConnectionBaseUrl)
  } catch {
    throw stateConflict('删除占位固定的旧端点无法解密（主密钥可能已变更），无法对账；请保留占位并人工核查')
  }
}

function normalizeEvidence(value: string | undefined): string {
  const evidence = value?.trim() ?? ''
  if (evidence.length > 200) throw invalidRequest('对账证据说明不能超过 200 个字')
  return evidence
}

function requireVerifiedEvidence(evidence: string, confirmed: boolean | undefined) {
  if (confirmed !== true) throw invalidRequest('收敛为已删除需要平台管理员显式确认')
  if (evidence.length < 8) throw invalidRequest('收敛为已删除需要提交可复核的旧实例核实证据（至少 8 个字）')
}

/**
 * 只读诊断：列出删除占位（含个人库）与存量 `unavailable`，给出固定/当前连接修订、凭据版本匹配、
 * 地址摘要是否一致与建议动作；不输出端点、Key 或密文。平台管理员受控对账视图使用。
 */
export interface DeletingKnowledgeBaseView {
  id: string
  name: string
  scope: 'department' | 'personal'
  ownerUserId: string | null
  ownerName: string | null
  parentId: string | null
  parentName: string | null
  pinnedConnectionRevision: number
  currentConnectionRevision: number
  connectionRevisionUnchanged: boolean
  addressFingerprintMatchesCurrent: boolean
  pinnedCredentialRef: string
  pinnedCredentialVersion: number
  credentialVersionPresent: boolean
  suggestedAction: string
  lastAuditAction: string | null
  lastAuditAt: string | null
}

interface DeletingListViewRow {
  id: string
  name: string
  scope: 'department' | 'personal'
  ownerUserId: string | null
  ownerName: string | null
  parentId: string | null
  parentName: string | null
  pinnedConnectionRevision: number
  currentRevision: number | null
  fingerprint: string | null
  pinnedCredentialRef: string
  pinnedCredentialVersion: number
  credentialVersionPresent: boolean
  lastAuditAction: string | null
  lastAuditAt: Date | null
}

export async function listDeletingKnowledgeBases(database: DatabaseClient, connectionId: string): Promise<DeletingKnowledgeBaseView[]> {
  const connection = await readKnowledgeConnectionSnapshot(database)
  const rows = await database<DeletingListViewRow[]>`
    select kb.id, kb.name,
           case when kb.owner_user_id is not null then 'personal' else 'department' end as scope,
           kb.owner_user_id as "ownerUserId", u.display_name as "ownerName",
           kb.parent_id as "parentId", p.name as "parentName",
           kb.deleting_connection_revision::int as "pinnedConnectionRevision",
           coalesce(conn.configuration_revision::int, 0) as "currentRevision",
           kb.deleting_connection_fingerprint as fingerprint,
           kb.deleting_credential_ref as "pinnedCredentialRef",
           kb.deleting_credential_version::int as "pinnedCredentialVersion",
           (select count(*)::int > 0 from credential_secrets cs
             where cs.tenant_id = kb.tenant_id and cs.credential_ref_id = kb.deleting_credential_ref
               and cs.version = kb.deleting_credential_version) as "credentialVersionPresent",
           a.action as "lastAuditAction", a.occurred_at as "lastAuditAt"
      from external_knowledge_bases kb
      left join users u on u.tenant_id = kb.tenant_id and u.id = kb.owner_user_id
      left join external_knowledge_bases p on p.tenant_id = kb.tenant_id and p.id = kb.parent_id
      left join external_knowledge_connections conn on conn.tenant_id = kb.tenant_id and conn.id = kb.connection_id
      left join lateral (
        select action, occurred_at from audit_events ae
         where ae.tenant_id = kb.tenant_id and ae.object_id = kb.id and ae.action like 'knowledge.base.%'
         order by ae.occurred_at desc limit 1
      ) a on true
     where kb.tenant_id = ${tenantId} and kb.connection_id = ${connectionId} and kb.status = 'deleting'
     order by kb.created_at, kb.id
  `
  return rows.map(row => {
    const connectionRevisionUnchanged = Boolean(connection) && connection!.configurationRevision === row.pinnedConnectionRevision
    const addressFingerprintMatchesCurrent = Boolean(connection && row.fingerprint)
      && knowledgeBaseAddressFingerprint(connection!.baseUrl) === row.fingerprint
    const credentialVersionPresent = row.credentialVersionPresent
    const suggestedAction = !connectionRevisionUnchanged || !addressFingerprintMatchesCurrent
      ? '连接已变更：不得用当前连接重试；核实旧实例已清理后按“已核实删除”提交证据'
      : !credentialVersionPresent
        ? '固定的凭据版本已不可读：保留占位并人工核查；不得轮换/吊销该引用'
        : '连接未变：可用固定旧实例重试删除，确定成功/对象不存在后收敛为已删除'
    return {
      id: row.id,
      name: row.name,
      scope: row.scope,
      ownerUserId: row.ownerUserId,
      ownerName: row.ownerName,
      parentId: row.parentId,
      parentName: row.parentName,
      pinnedConnectionRevision: row.pinnedConnectionRevision,
      currentConnectionRevision: row.currentRevision ?? 0,
      connectionRevisionUnchanged,
      addressFingerprintMatchesCurrent,
      pinnedCredentialRef: row.pinnedCredentialRef,
      pinnedCredentialVersion: row.pinnedCredentialVersion,
      credentialVersionPresent,
      suggestedAction,
      lastAuditAction: row.lastAuditAction,
      lastAuditAt: row.lastAuditAt?.toISOString() ?? null,
    }
  })
}

/** 连接配置守卫：存在删除占位时管理端换址/轮换凭据直接 409，启动换址跳过并告警。 */
export async function assertNoDeletingKnowledgeBases(sql: DatabaseClient | DatabaseTransaction): Promise<void> {
  const deleting = await countDeletingKnowledgeBases(sql)
  if (deleting > 0) throw stateConflict('存在正在删除的知识库，请先完成删除对账后再修改连接配置或轮换凭据')
}

/** 把复合 FK（删除占位固定的受管凭据引用）违例映射为可读 409，避免 500。 */
export function mapCredentialReferenceConflict(error: unknown): RequestError | undefined {
  if (!error || typeof error !== 'object') return undefined
  const record = error as { code?: unknown; constraint_name?: unknown; constraint?: unknown }
  if (record.code !== '23503') return undefined
  const constraint = String(record.constraint_name ?? record.constraint ?? '')
  if (constraint.includes('deleting_credential_ref') || constraint.includes('credential_refs')) {
    return stateConflict('该受管凭据仍被删除中的知识库固定引用，不能删除；请先完成删除对账')
  }
  return undefined
}
