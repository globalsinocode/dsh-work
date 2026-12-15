/**
 * WeKnora v0.9.0 HTTP 客户端（功能规则第 11 节）。只调用检索、文档元数据与知识库
 * 管理接口；WeKnora 的问答、Agent 与 MCP 一律不用（WK5）。API Key 只在这里进入请求头，
 * 错误信息不带 Key、请求正文或响应正文。
 */

import { WeKnoraUnavailableError, WeKnoraRequestError } from './weknora-errors.ts'
import { KnowledgeRetrievalResilience, type RetrievalBudget } from './knowledge-retrieval-resilience.ts'
export { WeKnoraUnavailableError, WeKnoraRequestError, type WeKnoraFailureReason } from './weknora-errors.ts'
export type { RetrievalBudget } from './knowledge-retrieval-resilience.ts'

export interface WeKnoraSearchResult {
  id: string
  content: string
  knowledge_id: string
  knowledge_base_id?: string
  knowledge_title: string
  knowledge_filename: string
  score: number
}

export interface WeKnoraSearchResponse {
  results: WeKnoraSearchResult[]
  /**
   * 重排序结果（响应 `meta.rerank.outcome`，WeKnora v0.9.0 `types.RerankOutcome`）：ok、threshold_degraded、
   * fallback_top1、all_below_threshold、model_error、model_unavailable、no_model、disabled、no_candidates。
   * 缺失或格式不符时为 null。
   */
  rerankOutcome: string | null
}

export interface WeKnoraKnowledge {
  id: string
  knowledge_base_id: string
  title: string
  file_name: string
  updated_at: string
  parse_status?: string
}

export interface WeKnoraKnowledgeBase {
  id: string
  name: string
}

export interface WeKnoraKnowledgeBaseStats {
  id: string
  knowledgeCount: number
  processingCount: number
  updatedAt: string | null
  /** WeKnora 中为该知识库配置的摘要模型；平台建库不设置，非空表示有人在 WeKnora 中修改过（功能规则第 11 节）。 */
  summaryModelId: string | null
}

export interface WeKnoraDocument {
  id: string
  knowledgeBaseId: string
  title: string
  fileName: string
  fileSize: number | null
  /** pending、processing、finalizing、completed、failed、deleting、cancelled */
  parseStatus: string
  errorMessage: string | null
  /** WeKnora 文档列表按创建时间倒序。 */
  createdAt: string | null
  updatedAt: string | null
}

export interface WeKnoraClientConfig {
  baseUrl: string
  apiKey: string
  /** 检索及元数据共享整轮20秒期限，整轮最多一次网络/5xx退避重试（R07，2026-12-15用户确认）。 */
  timeoutMs?: number
  /** 平台配置“知识库检索超时 / 知识库上传下载超时”（毫秒），每次请求时读取；`timeoutMs` 显式给出时检索以它为准（测试用）。 */
  timeouts?: () => { searchMs: number; uploadMs: number }
  fetch?: typeof fetch
}

export const weknoraSearchTimeoutMs = 20000
/** 员工端管理操作不在执行链路上，可以多等一会儿；上传与下载按文件大小再放宽。 */
const managementTimeoutMs = 15000
export const uploadTimeoutMs = 120000

/**
 * WeKnora 服务根地址：去掉末尾斜杠与 `/api/v1`（WeKnora 文档给出的地址常带这一段，客户端自己拼接）。
 * 按路径处理，大小写不敏感，重复出现也一并去掉；无法解析的地址按字符串处理。
 */
export function weknoraServiceRoot(value: string): string {
  const strip = (path: string) => path.replace(/(\/api\/v1)+\/*$/i, '').replace(/\/+$/, '')
  try {
    const url = new URL(value.trim())
    url.pathname = strip(url.pathname.replace(/\/+$/, '')) || '/'
    return url.toString().replace(/\/+$/, '')
  } catch {
    return strip(value.trim().replace(/\/+$/, ''))
  }
}

export class WeKnoraClient {
  private readonly baseUrl: string
  private readonly apiKey: string
  private readonly fixedSearchTimeoutMs: number | undefined
  private readonly timeouts: (() => { searchMs: number; uploadMs: number }) | undefined
  private readonly fetchImpl: typeof fetch
  readonly retrievalHealth = new KnowledgeRetrievalResilience()

  constructor(config: WeKnoraClientConfig) {
    this.baseUrl = weknoraServiceRoot(config.baseUrl)
    this.apiKey = config.apiKey
    this.fixedSearchTimeoutMs = config.timeoutMs
    this.timeouts = config.timeouts
    this.fetchImpl = config.fetch ?? fetch
  }

  /** 检索请求的单次超时（毫秒），供调用方计算整体时限。 */
  get searchTimeoutMs(): number {
    return this.timeoutMs
  }

  /** Commit circuit success only after all required retrieval reads have completed. */
  withRetrieval<T>(budget: RetrievalBudget, signal: AbortSignal | undefined, operation: () => Promise<T>): Promise<T> {
    return this.retrievalHealth.round(budget, signal, operation)
  }

  async search(input: { query: string; knowledgeBaseIds: string[]; matchCount: number; deadline?: number; signal?: AbortSignal; budget?: RetrievalBudget }): Promise<WeKnoraSearchResponse> {
    const budget = input.budget ?? { deadline: input.deadline ?? Date.now() + this.searchTimeoutMs, retried: false }
    return this.retrievalHealth.run(budget, input.signal, async () => {
      // rerank 不传：沿用 WeKnora 工作空间默认的重排序配置（4.3）。
      const body = await this.request('POST', '/api/v1/knowledge-search', {
        query: input.query,
        knowledge_base_ids: input.knowledgeBaseIds,
        match_count: input.matchCount,
      }, this.boundedTimeout(budget.deadline), input.signal)
      const data = arrayData(body)
      const outcome = ((body as { meta?: { rerank?: { outcome?: unknown } } }).meta?.rerank?.outcome)
      const rerankOutcome = typeof outcome === 'string' && /^[a-z0-9_]{1,40}$/.test(outcome) ? outcome : null
      // 上游失败时保留召回顺序，分数已不再是重排序分数，不能沿用平台门槛注入。
      if (rerankOutcome === 'model_error' || rerankOutcome === 'model_unavailable') {
        throw new WeKnoraUnavailableError('server', 'WeKnora 重排序暂不可用，本次未使用检索结果', rerankOutcome)
      }
      const results = data.map(item => {
        const row = item as Record<string, unknown>
        if (typeof row.id !== 'string' || typeof row.content !== 'string' || typeof row.knowledge_id !== 'string'
          || typeof row.score !== 'number') {
          throw new WeKnoraUnavailableError('protocol', 'WeKnora 检索结果缺少必要字段')
        }
        return {
          id: row.id,
          content: row.content,
          knowledge_id: row.knowledge_id,
          ...(typeof row.knowledge_base_id === 'string' ? { knowledge_base_id: row.knowledge_base_id } : {}),
          knowledge_title: typeof row.knowledge_title === 'string' ? row.knowledge_title : '',
          knowledge_filename: typeof row.knowledge_filename === 'string' ? row.knowledge_filename : '',
          score: row.score,
        }
      })
      return { results, rerankOutcome }
    })
  }

  /** Read-only bounded text-chunk sample. No chunk contents leave the server. */
  async listChunks(id: string, input: { page: number; pageSize: number; deadline?: number }): Promise<{ contents: string[]; total: number }> {
    const query = new URLSearchParams({ page: String(input.page), page_size: String(input.pageSize) })
    for (const type of ['text', 'image_ocr', 'image_caption']) query.append('chunk_type', type)
    const body = await this.request('GET', `/api/v1/chunks/${encodeURIComponent(id)}?${query}`, undefined, this.boundedTimeout(input.deadline)) as { data?: unknown; total?: unknown }
    if (!Array.isArray(body.data) || !Number.isInteger(body.total) || (body.total as number) < 0) {
      throw new WeKnoraUnavailableError('protocol', 'WeKnora 分块响应无效')
    }
    const contents = body.data.map(item => {
      const row = item as Record<string, unknown> | null
      if (!row || typeof row.content !== 'string' || (row.knowledge_id !== undefined && row.knowledge_id !== id)) {
        throw new WeKnoraUnavailableError('protocol', 'WeKnora 分块不属于当前文档')
      }
      return row.content
    })
    return { contents, total: body.total as number }
  }

  async knowledgeBatch(ids: string[], options: { deadline?: number; signal?: AbortSignal; budget?: RetrievalBudget } = {}): Promise<WeKnoraKnowledge[]> {
    if (!ids.length) return []
    const budget = options.budget ?? { deadline: options.deadline ?? Date.now() + this.searchTimeoutMs, retried: false }
    return this.retrievalHealth.run(budget, options.signal, async () => {
      const query = new URLSearchParams()
      for (const id of ids) query.append('ids', id)
      const body = await this.request('GET', `/api/v1/knowledge/batch?${query.toString()}`, undefined, this.boundedTimeout(budget.deadline), options.signal)
      return arrayData(body).map(item => {
        const row = item as Record<string, unknown>
        if (typeof row.id !== 'string' || typeof row.knowledge_base_id !== 'string' || typeof row.updated_at !== 'string'
          || Number.isNaN(Date.parse(row.updated_at))) {
          throw new WeKnoraUnavailableError('protocol', 'WeKnora 文档元数据缺少必要字段')
        }
        return {
          id: row.id,
          knowledge_base_id: row.knowledge_base_id,
          title: typeof row.title === 'string' ? row.title : '',
          file_name: typeof row.file_name === 'string' ? row.file_name : '',
          updated_at: row.updated_at,
          ...(typeof row.parse_status === 'string' ? { parse_status: row.parse_status } : {}),
        }
    })
    })
  }

  /** 新建文档型知识库并带上统一嵌入模型（4.6）。 */
  async createKnowledgeBase(input: { name: string; description: string; embeddingModelId: string }): Promise<WeKnoraKnowledgeBase> {
    const body = await this.request('POST', '/api/v1/knowledge-bases', {
      name: input.name,
      description: input.description,
      type: 'document',
      embedding_model_id: input.embeddingModelId,
    }, managementTimeoutMs)
    const data = (body as { data?: Record<string, unknown> }).data
    if (!data || typeof data.id !== 'string') throw new WeKnoraUnavailableError('protocol', 'WeKnora 新建知识库响应缺少 ID')
    return { id: data.id, name: typeof data.name === 'string' ? data.name : input.name }
  }

  async deleteKnowledgeBase(id: string): Promise<void> {
    await this.request('DELETE', `/api/v1/knowledge-bases/${encodeURIComponent(id)}`, undefined, managementTimeoutMs)
  }

  /** 平台创建的知识库在 WeKnora 中的统计（文档数、解析中数量、更新时间），一次读取全部。 */
  async listKnowledgeBases(): Promise<WeKnoraKnowledgeBaseStats[]> {
    const body = await this.request('GET', '/api/v1/knowledge-bases?page=1&page_size=1000', undefined, managementTimeoutMs)
    return arrayData(body).flatMap(item => {
      const row = item as Record<string, unknown>
      if (typeof row.id !== 'string') return []
      return [{
        id: row.id,
        knowledgeCount: typeof row.knowledge_count === 'number' ? row.knowledge_count : 0,
        processingCount: typeof row.processing_count === 'number' ? row.processing_count : 0,
        updatedAt: typeof row.updated_at === 'string' ? row.updated_at : null,
        summaryModelId: typeof row.summary_model_id === 'string' && row.summary_model_id.trim() ? row.summary_model_id : null,
      }]
    })
  }

  async updateKnowledgeBase(id: string, input: { name: string; description: string }): Promise<void> {
    await this.request('PATCH', `/api/v1/knowledge-bases/${encodeURIComponent(id)}`, input, managementTimeoutMs)
  }

  async listDocuments(knowledgeBaseId: string, input: { keyword?: string; parseStatus?: string; page: number; pageSize: number }) {
    const query = new URLSearchParams({ page: String(input.page), page_size: String(input.pageSize) })
    if (input.keyword) query.set('keyword', input.keyword)
    if (input.parseStatus) query.set('parse_status', input.parseStatus)
    const body = await this.request('GET', `/api/v1/knowledge-bases/${encodeURIComponent(knowledgeBaseId)}/knowledge?${query.toString()}`, undefined, managementTimeoutMs)
    const total = (body as { total?: unknown }).total
    return {
      items: arrayData(body).map(toDocument),
      total: typeof total === 'number' ? total : 0,
    }
  }

  /** 上传文件（WK16：只支持文件，不调用网址导入）。重复文件由 WeKnora 返回 409。 */
  async uploadDocument(knowledgeBaseId: string, input: { fileName: string; mimeType: string; bytes: Buffer }): Promise<WeKnoraDocument> {
    const form = new FormData()
    form.append('file', new Blob([new Uint8Array(input.bytes)], { type: input.mimeType }), input.fileName)
    const body = await this.request('POST', `/api/v1/knowledge-bases/${encodeURIComponent(knowledgeBaseId)}/knowledge/file`, form, this.uploadTimeoutMs)
    return toDocument((body as { data?: unknown }).data)
  }

  async updateDocumentTitle(id: string, title: string): Promise<void> {
    await this.request('PUT', `/api/v1/knowledge/${encodeURIComponent(id)}`, { title }, managementTimeoutMs)
  }

  async reparseDocument(id: string): Promise<void> {
    await this.request('POST', `/api/v1/knowledge/${encodeURIComponent(id)}/reparse`, {}, managementTimeoutMs)
  }

  async deleteDocument(id: string): Promise<void> {
    await this.request('DELETE', `/api/v1/knowledge/${encodeURIComponent(id)}`, undefined, managementTimeoutMs)
  }

  async downloadDocument(id: string): Promise<{ bytes: Buffer; mimeType: string }> {
    return this.binary(`/api/v1/knowledge/${encodeURIComponent(id)}/download`)
  }

  async previewDocument(id: string): Promise<{ bytes: Buffer; mimeType: string }> {
    return this.binary(`/api/v1/knowledge/${encodeURIComponent(id)}/preview`)
  }

  private async binary(path: string): Promise<{ bytes: Buffer; mimeType: string }> {
    return this.send('GET', path, undefined, this.uploadTimeoutMs, async response => ({
      bytes: Buffer.from(await response.arrayBuffer()),
      mimeType: response.headers.get('content-type') ?? 'application/octet-stream',
    }))
  }

  /** 单次超时与调用方整体时限（epoch 毫秒）取较小者；时限已到时按超时处理，不再发请求。 */
  private boundedTimeout(deadline: number | undefined): number {
    if (deadline === undefined) return this.timeoutMs
    const remaining = deadline - Date.now()
    if (remaining <= 0) throw new WeKnoraUnavailableError('timeout', 'WeKnora 检索已超出本次时限')
    return Math.min(this.timeoutMs, remaining)
  }

  private get timeoutMs(): number {
    return this.fixedSearchTimeoutMs ?? this.timeouts?.().searchMs ?? weknoraSearchTimeoutMs
  }

  private get uploadTimeoutMs(): number {
    return this.timeouts?.().uploadMs ?? uploadTimeoutMs
  }

  private async request(method: string, path: string, payload?: unknown, timeoutMs = this.timeoutMs, signal?: AbortSignal): Promise<unknown> {
    return this.send(method, path, payload, timeoutMs, async response => {
      const body: unknown = await response.json().catch(() => {
        throw new WeKnoraUnavailableError('protocol', 'WeKnora 响应不是 JSON')
      })
      if (!body || typeof body !== 'object' || (body as { success?: unknown }).success === false) {
        throw new WeKnoraUnavailableError('protocol', 'WeKnora 响应格式不符合约定')
      }
      return body
    }, signal)
  }

  private async send<T>(method: string, path: string, payload: unknown, timeoutMs: number, read: (response: Response) => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted()
    const controller = new AbortController()
    // 超时覆盖连接与读取响应正文，避免慢响应拖住执行。
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    const form = payload instanceof FormData
    try {
      let response: Response
      try {
        response = await this.fetchImpl(`${this.baseUrl}${path}`, {
          method,
          headers: {
            'X-API-Key': this.apiKey,
            accept: 'application/json',
            ...(payload === undefined || form ? {} : { 'content-type': 'application/json' }),
          },
          ...(payload === undefined ? {} : { body: form ? payload : JSON.stringify(payload) }),
          signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
        })
      } catch (error) {
        signal?.throwIfAborted()
        if (controller.signal.aborted) throw new WeKnoraUnavailableError('timeout', 'WeKnora 请求超时')
        throw new WeKnoraUnavailableError('network', `WeKnora 连接失败：${error instanceof Error ? error.name : 'unknown'}`, null, true)
      }
      if (response.status >= 400) await response.body?.cancel().catch(() => undefined)
      if (response.status === 401 || response.status === 403) throw new WeKnoraUnavailableError('auth', `WeKnora 认证失败（${response.status}）`)
      if (response.status === 429) throw new WeKnoraUnavailableError('rate_limited', 'WeKnora 限流（429）')
      if (response.status >= 500) throw new WeKnoraUnavailableError('server', `WeKnora 服务错误（${response.status}）`, null, true)
      if (response.status >= 400) throw new WeKnoraRequestError(response.status, `WeKnora 拒绝请求（${response.status}）`)
      try {
        return await read(response)
      } catch (error) {
        signal?.throwIfAborted()
        if (controller.signal.aborted) throw new WeKnoraUnavailableError('timeout', 'WeKnora 请求超时')
        throw error
      }
    } finally {
      clearTimeout(timer)
    }
  }
}

function toDocument(value: unknown): WeKnoraDocument {
  const row = (value ?? {}) as Record<string, unknown>
  if (typeof row.id !== 'string' || typeof row.knowledge_base_id !== 'string') {
    throw new WeKnoraUnavailableError('protocol', 'WeKnora 文档信息缺少必要字段')
  }
  return {
    id: row.id,
    knowledgeBaseId: row.knowledge_base_id,
    title: typeof row.title === 'string' ? row.title : '',
    fileName: typeof row.file_name === 'string' ? row.file_name : '',
    fileSize: typeof row.file_size === 'number' ? row.file_size : null,
    parseStatus: typeof row.parse_status === 'string' ? row.parse_status : 'pending',
    errorMessage: typeof row.error_message === 'string' && row.error_message ? row.error_message : null,
    createdAt: typeof row.created_at === 'string' ? row.created_at : null,
    updatedAt: typeof row.updated_at === 'string' ? row.updated_at : null,
  }
}

function arrayData(body: unknown): unknown[] {
  const data = (body as { data?: unknown }).data
  if (!Array.isArray(data)) throw new WeKnoraUnavailableError('protocol', 'WeKnora 响应缺少 data 列表')
  return data
}
