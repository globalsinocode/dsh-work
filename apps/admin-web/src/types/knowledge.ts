/** 管理端“企业知识库”（功能规则第 11 节，WK-S3），与管理端 OpenAPI 的 KnowledgeAdmin* 结构一致。 */
export interface KnowledgeAdminConnection {
  configured: boolean
  baseUrl: string | null
  credentialHint: string | null
  credentialExpiresAt: string | null
  credentialSource: 'admin' | 'deployment' | null
  embeddingModelId: string | null
  enabled: boolean
  lastSuccessAt: string | null
  lastFailureAt: string | null
  lastFailureReason: string | null
  /** 最近一次检索的重排序结果（WeKnora meta.rerank.outcome，功能规则第 11 节）与时间。 */
  lastRerankOutcome: string | null
  lastRerankAt: string | null
}

export interface KnowledgeAdminOverview {
  connection: KnowledgeAdminConnection & { credentialReadable: boolean }
  health: { retrievals24h: number; unavailable24h: number; resilience?: { state: 'closed' | 'open' | 'half_open'; consecutiveFailures: number; nextProbeAt: string | null; requests: number; retries: number; rejected: number; startedAt: string } | null }
}

export interface KnowledgeAdminGrant {
  id: string
  departmentId: string
  departmentName: string
  includeDescendants: boolean
  grantedVia: 'employee' | 'admin'
}

export interface KnowledgeAdminBase {
  id: string
  name: string
  description: string
  scope: 'department' | 'personal'
  ownerDepartmentId: string | null
  ownerDepartmentName: string | null
  ownerDepartmentActive: boolean | null
  ownerUserId: string | null
  ownerName: string | null
  grants: KnowledgeAdminGrant[]
  /** 授给全体员工（RO-S2）。部门授权在 grants 中。 */
  allEmployees: boolean
  /** 直接授给的人员（RO-S2）。 */
  users: Array<{ id: string; name: string; active: boolean }>
  /** 维护人（RO-S5b）：在员工端管理本知识库的文档。 */
  maintainers: Array<{ id: string; name: string; active: boolean }>
  documentCount: number | null
  updatedAt: string | null
  embeddingModelId: string | null
  /** 嵌入模型与当前配置不同；仍按原模型检索，原模型从 WeKnora 删除后才失效（功能规则第 11 节）。 */
  needsRebuild: boolean
  /** unavailable：原连接已更换，不参与检索、员工端不显示，可恢复（功能规则第 11 节）。 */
  status: 'active' | 'unavailable' | 'deleting'
  /** WeKnora 中为该知识库配置了摘要模型（功能规则第 11 节）；WeKnora 不可用时为 null。 */
  summaryModelConfigured: boolean | null
  /** 平台级父子库（知识库层级方案 D1）。管理端只维护部门库树。 */
  parentId: string | null
  parentName: string | null
  /** 可见链长度，仅展示；真实深度用 `trueDepth`。 */
  depth: number
  trueDepth: number
  /** 直接子库数（含 unavailable，不含 deleted）。有子库时不能删除。 */
  childCount: number
}

export interface KnowledgeAdminBaseList {
  items: KnowledgeAdminBase[]
  statsAvailable: boolean
}

export interface KnowledgeAdminBaseInput {
  name: string
  description?: string
  ownerDepartmentId: string
  /** 可选父库：只能建在部门父库下；管理端不能给个人库建子库。 */
  parentId?: string
}

export interface KnowledgeAdminMoveInput {
  /** null = 设为顶级（部门）知识库。 */
  parentId: string | null
}

export interface KnowledgeAdminDepartment {
  id: string
  label: string
  root: boolean
}

export interface KnowledgeConnectionInput {
  baseUrl: string
  apiKey?: string
  credentialExpiresAt?: string | null
  embeddingModelId?: string | null
  enabled: boolean
}
