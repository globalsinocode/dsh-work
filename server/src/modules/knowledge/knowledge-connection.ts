import { tenantId } from '../../domain/tenant.ts'
import type { DatabaseClient, DatabaseTransaction } from '../../infrastructure/postgres/database.ts'
import type { PostgresEncryptedCredentialStore } from '../tool/postgres-encrypted-credential-store.ts'
import { invalidRequest } from '../../domain/request-errors.ts'
import { WeKnoraClient, weknoraServiceRoot } from './weknora-client.ts'

export const knowledgeConnectionId = 'knowledge-connection-weknora'
export const knowledgeCredentialRefId = 'credential-weknora-api-key'

/** 部署配置（WEKNORA_*）提供的初始连接；管理员在管理端保存 API Key 后不再使用其中的 Key。 */
export interface KnowledgeConnectionBootstrap {
  baseUrl: string
  apiKey: string
  embeddingModelId?: string
  timeoutMs?: number
  fetch?: typeof fetch
}

/**
 * 连接行快照（含单调配置修订）。知识库树/删除占位/部署配置换址共用同一读取口径：
 * 只在树锁 + 连接行锁内读取并据此决定是否提交，不能拿客户端旧 updated_at 当修订值。
 */
export interface KnowledgeConnectionSnapshot {
  id: string
  baseUrl: string
  credentialRef: string | null
  credentialHint: string | null
  embeddingModelId: string | null
  status: string
  updatedBy: string | null
  /** 管理端/部署配置每次修改地址或凭据时在同一连接行事务内 +1；单调递增。 */
  configurationRevision: number
}

type Sql = DatabaseClient | DatabaseTransaction

interface ConnectionRow {
  baseUrl: string
  credentialRef: string | null
  embeddingModelId: string | null
  credentialHint: string | null
  status: string
  updatedBy: string | null
  configurationRevision: number
  updatedAt: Date
}

/**
 * 同租户知识库树写入的唯一串行化边界（计划 §6.3）：创建根库/子库、移动、删除占位、修改归属、
 * 连接换址与凭据轮换共用同一把 advisory 事务锁。固定顺序：先树锁，再连接行，再按 id 锁知识库行。
 */
export async function lockKnowledgeTree(transaction: DatabaseTransaction): Promise<void> {
  await transaction`select pg_advisory_xact_lock(hashtextextended(${`knowledge-tree:${tenantId}`}, 0))`
}

/** 是否存在删除占位（`status='deleting'`）：存在时禁止连接换址/凭据轮换，启动换址跳过并告警。 */
export async function countDeletingKnowledgeBases(sql: Sql): Promise<number> {
  const [row] = await sql<{ count: number }[]>`
    select count(*)::int as count from external_knowledge_bases
     where tenant_id = ${tenantId} and connection_id = ${knowledgeConnectionId} and status = 'deleting'
  `
  return row?.count ?? 0
}

/** 读取连接快照；删除占位/建库提交/换址守卫必须在树锁事务内用 `forUpdate: true` 读取后再判断。 */
export async function readKnowledgeConnectionSnapshot(sql: Sql, options: { forUpdate?: boolean } = {}): Promise<KnowledgeConnectionSnapshot | undefined> {
  const [row] = options.forUpdate
    ? await sql<KnowledgeConnectionSnapshot[]>`
        select id, base_url as "baseUrl", credential_ref as "credentialRef", credential_hint as "credentialHint",
               embedding_model_id as "embeddingModelId", status, updated_by as "updatedBy",
               configuration_revision::int as "configurationRevision"
          from external_knowledge_connections
         where tenant_id = ${tenantId} and id = ${knowledgeConnectionId}
         for update
      `
    : await sql<KnowledgeConnectionSnapshot[]>`
        select id, base_url as "baseUrl", credential_ref as "credentialRef", credential_hint as "credentialHint",
               embedding_model_id as "embeddingModelId", status, updated_by as "updatedBy",
               configuration_revision::int as "configurationRevision"
          from external_knowledge_connections
         where tenant_id = ${tenantId} and id = ${knowledgeConnectionId}
      `
  return row
}

/**
 * 企业知识库连接（功能规则第 11 节，WK-S3）：管理端保存的地址、加密 API Key 与统一嵌入模型
 * 是唯一来源，检索链路与员工端每次调用前读取，保存后立即生效。连接停用、未配置或凭据不可读时没有客户端。
 */
export class PostgresKnowledgeConnection {
  readonly connectionId = knowledgeConnectionId
  private readonly database: DatabaseClient
  private readonly credentials: PostgresEncryptedCredentialStore | undefined
  private readonly bootstrap: KnowledgeConnectionBootstrap | undefined
  private cached: { key: string; client: WeKnoraClient } | null = null
  private readonly timeouts: (() => { searchMs: number; uploadMs: number }) | undefined

  constructor(database: DatabaseClient, options: { credentials?: PostgresEncryptedCredentialStore; bootstrap?: KnowledgeConnectionBootstrap; timeouts?: () => { searchMs: number; uploadMs: number } } = {}) {
    this.database = database
    this.timeouts = options.timeouts
    this.credentials = options.credentials
    this.bootstrap = options.bootstrap
  }

  /**
   * 启动时按部署配置写入连接：还没有连接时新建。Key 仍来自部署配置（管理员没有保存过 Key）时，地址始终跟随
   * 部署配置，保证部署配置的 Key 只发往部署配置的地址；嵌入模型只在管理员从未保存过时同步。
   * 管理员保存过 Key 后，部署配置不再覆盖，重启不会撤销管理端的修改。
   *
   * 存在删除占位（`status='deleting'`）时跳过本次部署配置变更并输出结构化告警，保持原连接不动，待对账收敛后
   * 由下次启动或管理端完成；只有同一树锁/连接行事务内确认无占位才提交换址并标旧库为原连接已更换。
   */
  async ensureBootstrap(): Promise<void> {
    if (!this.bootstrap) return
    let baseUrl: string
    try {
      baseUrl = normalizeBaseUrl(this.bootstrap.baseUrl)
    } catch {
      console.warn('WEKNORA_BASE_URL is invalid; knowledge connection bootstrap skipped')
      return
    }
    const hint = this.bootstrap.apiKey.length > 8 ? this.bootstrap.apiKey.slice(-4) : null
    const embeddingModelId = this.bootstrap.embeddingModelId ?? null
    const result = await this.database.begin(async transaction => {
      await lockKnowledgeTree(transaction)
      const existing = await readKnowledgeConnectionSnapshot(transaction, { forUpdate: true })
      if (!existing) {
        await transaction`
          insert into external_knowledge_connections (id, tenant_id, base_url, credential_hint, embedding_model_id, updated_by)
          values (${this.connectionId}, ${tenantId}, ${baseUrl}, ${hint}, ${embeddingModelId}, 'deployment-config')
          on conflict (tenant_id) do nothing
        `
        return { skipped: false, deleting: 0, moved: 0 }
      }
      // 管理员保存过 Key 后，部署配置不再覆盖连接（重启不会撤销管理端的修改）。
      if (existing.credentialRef) return { skipped: false, deleting: 0, moved: 0 }
      const addressChanged = !sameBaseUrl(existing.baseUrl, baseUrl)
      const credentialChanged = existing.credentialHint !== hint
      const embeddingChanged = existing.updatedBy === 'deployment-config' && existing.embeddingModelId !== embeddingModelId
      if (!addressChanged && !credentialChanged && !embeddingChanged) return { skipped: false, deleting: 0, moved: 0 }
      const deleting = await countDeletingKnowledgeBases(transaction)
      if (deleting > 0) return { skipped: true, deleting, moved: 0 }
      // 功能规则第 11 节：地址/凭据变化与删除占位共用锁边界；只有无占位才提交并单调 +1 配置修订。
      // 嵌入模型只在连接仍由部署配置维护时同步；管理端改过的嵌入模型不因换址被清空。
      await transaction`
        update external_knowledge_connections
           set base_url = ${baseUrl}, credential_hint = ${hint},
               embedding_model_id = case when external_knowledge_connections.updated_by = 'deployment-config'
                 then ${embeddingModelId} else external_knowledge_connections.embedding_model_id end,
               configuration_revision = configuration_revision
                 + case when ${addressChanged || credentialChanged} then 1 else 0 end,
               updated_at = now()
         where tenant_id = ${tenantId} and id = ${this.connectionId} and credential_ref is null
      `
      let moved = 0
      if (addressChanged) {
        // 功能规则第 11 节：部署配置的地址变化与管理端更换地址一样，原有知识库属于原实例，标为“原连接已更换”。
        const unavailable = await transaction`
          update external_knowledge_bases set status = 'unavailable', updated_by = 'deployment-config', updated_at = now()
           where tenant_id = ${tenantId} and connection_id = ${this.connectionId} and status = 'active'
        `
        moved = unavailable.count
      }
      return { skipped: false, deleting: 0, moved }
    })
    if (result.skipped) {
      console.warn('knowledge.connection.bootstrap_skipped', {
        reason: 'deleting_placeholder',
        deletingBases: result.deleting,
        detail: '部署配置的地址/凭据变更暂不提交，保持原连接，等待删除对账收敛',
      })
      return
    }
    if (result.moved) console.warn(`WEKNORA_BASE_URL changed; ${result.moved} knowledge bases marked unavailable`)
  }

  /** 有效连接的客户端；未配置、已停用或凭据不可读时为 null。按连接版本缓存，保存前不重复解密 Key。 */
  async client(): Promise<WeKnoraClient | null> {
    const row = await this.row()
    if (!row || row.status !== 'active') return null
    const key = `${row.baseUrl}|${row.credentialRef ?? 'deployment'}|${row.configurationRevision}|${row.updatedAt.toISOString()}`
    if (this.cached?.key === key) return this.cached.client
    const apiKey = await this.apiKey(row)
    if (!apiKey) return null
    this.cached = {
      key,
      client: new WeKnoraClient({ baseUrl: row.baseUrl, apiKey, timeoutMs: this.bootstrap?.timeoutMs, timeouts: this.timeouts, fetch: this.bootstrap?.fetch }),
    }
    return this.cached.client
  }

  async embeddingModelId(): Promise<string | undefined> {
    return (await this.row())?.embeddingModelId ?? undefined
  }

  /**
   * 用给定的地址与 Key（缺省为已保存的）建立一次性客户端，供“测试连接”使用。已保存的 Key 只发往已保存的地址：
   * 测试其他地址必须同时填写 Key，避免把只写不读的 Key 发到输错或不受信任的主机。
   */
  async probeClient(input: { baseUrl?: string; apiKey?: string }): Promise<{ client: WeKnoraClient } | { reason: 'not_configured' | 'api_key_required' }> {
    const row = await this.row()
    const baseUrl = input.baseUrl ?? row?.baseUrl
    if (!baseUrl) return { reason: 'not_configured' }
    if (!input.apiKey && row && !sameBaseUrl(baseUrl, row.baseUrl)) return { reason: 'api_key_required' }
    const apiKey = input.apiKey ?? (row ? await this.apiKey(row) : undefined)
    if (!apiKey) return { reason: 'not_configured' }
    return { client: new WeKnoraClient({ baseUrl, apiKey, timeoutMs: this.bootstrap?.timeoutMs, timeouts: this.timeouts, fetch: this.bootstrap?.fetch }) }
  }

  /** 已保存的地址（规范化后，规则调整前保存的旧格式与现行格式可直接比较）；用于判断测试的是否是已保存的连接。 */
  async savedBaseUrl(): Promise<string | undefined> {
    const saved = (await this.row())?.baseUrl
    return saved === undefined ? undefined : comparableBaseUrl(saved)
  }

  private async row(): Promise<ConnectionRow | undefined> {
    const [row] = await this.database<ConnectionRow[]>`
      select base_url as "baseUrl", credential_ref as "credentialRef", embedding_model_id as "embeddingModelId",
             credential_hint as "credentialHint", status, updated_by as "updatedBy",
             configuration_revision::int as "configurationRevision", updated_at as "updatedAt"
        from external_knowledge_connections where tenant_id = ${tenantId} and id = ${this.connectionId}
    `
    return row
  }

  private async apiKey(row: ConnectionRow): Promise<string | undefined> {
    if (!row.credentialRef) return this.bootstrap?.apiKey
    if (!this.credentials) return undefined
    try {
      return await this.credentials.readBearerToken(tenantId, row.credentialRef)
    } catch {
      // 凭据缺失或无法解密时按未配置处理，不把错误细节带到检索链路。
      console.warn('WeKnora API Key cannot be read from the credential store')
      return undefined
    }
  }
}

/** 规范化 WeKnora 地址：只允许 http/https，不能带账号或密码，去掉末尾斜杠和 WeKnora 文档常带的 /api/v1。 */
export function normalizeBaseUrl(value: string): string {
  let url: URL
  try {
    url = new URL(value.trim())
  } catch {
    throw invalidRequest('WeKnora 地址无效')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw invalidRequest('WeKnora 地址必须以 http 或 https 开头')
  if (url.username || url.password) throw invalidRequest('WeKnora 地址不能包含账号或密码')
  if (url.search || url.hash) throw invalidRequest('WeKnora 地址不能包含查询参数或锚点')
  return weknoraServiceRoot(url.toString())
}

/** API Key 去掉首尾空白；中间含空白时视为填写错误（HTTP 头不能携带），返回 400。 */
export function normalizeApiKey(value: string | undefined): string | undefined {
  const apiKey = value?.trim() || undefined
  if (apiKey && /\s/.test(apiKey)) throw invalidRequest('API Key 不能包含空格或换行')
  return apiKey
}

/** 规范化后比较，避免规则调整前保存的地址（如带 /api/v1）被当成“更换了地址”。 */
export function sameBaseUrl(left: string, right: string): boolean {
  return comparableBaseUrl(left) === comparableBaseUrl(right)
}

function comparableBaseUrl(value: string): string {
  try {
    return normalizeBaseUrl(value)
  } catch {
    return value
  }
}
