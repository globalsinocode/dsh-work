/** 员工端“知识库”（功能规则第 11 节，WK-S2），与工作台 OpenAPI 的 Knowledge* 结构一致。 */
export type KnowledgeLevel = 'none' | 'view' | 'bases'

export interface KnowledgeStatus {
  enabled: boolean
  level: KnowledgeLevel
}

export interface KnowledgeDepartmentOption {
  id: string
  name: string
  primary: boolean
}

export interface KnowledgeGrant {
  id: string
  departmentId: string
  departmentName: string
  includeDescendants: boolean
  grantedVia: 'employee' | 'admin'
}

export type KnowledgeBaseScope = 'department' | 'personal'

/** 可见祖先（从根到直接父库）；隐藏祖先不返回，避免泄露库名。 */
export interface KnowledgeBaseAncestor {
  id: string
  name: string
}

/**
 * D1 平台级父子库视图字段（功能规则第 11 节 / 知识库层级方案）：
 * - `parentId` 仅在上层知识库可见时返回；隐藏祖先下的子库作为顶层展示（`parentId` 为 null）。
 * - `depth` 是当前用户可见链长度，只用于展示；`trueDepth` 才是真实深度。
 * - `canCreateChild` 由服务端按真实深度与 `requireManage` 计算，前端不可用 `depth < 2` 推断。
 * - `visibleChildCount` 是当前用户可见的直接子库数。
 * - `includedCount`（D2 检索展开）是自身 + 全部当前可见 `active` 后代数，最小为 1；只在服务端启用展开时返回。
 */
export interface KnowledgeBase {
  id: string
  name: string
  description: string
  scope: KnowledgeBaseScope
  ownerDepartmentId: string | null
  ownerDepartmentName: string | null
  ownerUserId: string | null
  ownerName: string | null
  canManageDocuments: boolean
  canManageBase: boolean
  /** 当前库直属文档数；不含子库。 */
  documentCount: number
  /** 自身及全部可浏览 active 后代的汇总；未取统计或统计缺失时为 null。 */
  subtreeDocumentCount: number | null
  subtreeProcessingCount: number | null
  processingCount: number
  updatedAt: string | null
  grants: KnowledgeGrant[]
  parentId: string | null
  parentName: string | null
  hasHiddenParent: boolean
  ancestors: KnowledgeBaseAncestor[]
  depth: number
  trueDepth: number
  canCreateChild: boolean
  visibleChildCount: number
  /** D2 检索展开：自身 + 当前可见 active 后代数（最小 1）；未启用展开的旧服务端不返回。 */
  includedCount?: number
}

export interface KnowledgeBaseCreateInput {
  name: string
  description?: string
  ownerDepartmentId?: string
  includeDescendants?: boolean
  /** 可选父库：用于新建子库（管理端也有同名可选字段）。 */
  parentId?: string
}

export interface KnowledgeBaseMoveInput {
  /** null = 设为顶级知识库。 */
  parentId: string | null
}

export type KnowledgeDocumentStatus = 'parsing' | 'completed' | 'failed'

export interface KnowledgeDocument {
  id: string
  title: string
  fileName: string
  fileSize: number | null
  status: KnowledgeDocumentStatus
  /** Read-only chunk sample; images_only is advisory, unknown includes unavailable sampling. */
  retrievalState?: 'text' | 'images_only' | 'unknown'
  errorMessage: string | null
  uploadedBy: string | null
  updatedAt: string | null
}

export interface KnowledgeDocumentPage {
  items: KnowledgeDocument[]
  total: number
  page: number
  pageSize: number
}

/**
 * 会话已选知识库（D2 检索展开，知识库层级方案 §6.4/§6.6）：
 * - `includedCount`：自身 + 当前可见 `active` 后代数，最小 1（叶子为 1）；服务端 D2 起始终返回。
 *   芯片“含 N 个可见子库”取 `includedCount - 1`，绝不把自身计为子库。
 * - `truncated`：仅在该次读取的展开结果超过 20 个可见库、检索按前 20 个截断时为 true；同一次响应各 item 一致。
 * - `hiddenParentSkipped`：该选中库当前不可见/不可用，执行时整棵子树跳过；只提示通用文案，不返回隐藏祖先名称。
 * - `available` 语义不变：active + 可见 + 当前连接可用。
 */
export interface SessionKnowledgeBase {
  id: string
  name: string
  available: boolean
  includedCount: number
  /** 展开后超过 20 个可见库、检索范围被截断：UI 只提醒，不阻止现有选择。 */
  truncated?: boolean
  /** 选中库当前不可见，执行时跳过其整棵子树（含仍可见的子库）。 */
  hiddenParentSkipped?: boolean
}

/** 删除受理结果：外部 WeKnora 删除异步收敛时可能先返回 `deleting`（后台处理中）。 */
export interface KnowledgeDeleteResult {
  deleted: true
  status?: 'deleting' | 'deleted'
}

/** 群里的知识库（GC-S4）。`paused`：有成员看不到，暂停检索。 */
export interface WorkspaceKnowledgeBase {
  id: string
  name: string
  paused: boolean
}

export interface WorkspaceKnowledgeBases {
  items: WorkspaceKnowledgeBase[]
  /** 本人看不到的个数：必然处于暂停，不给名称。 */
  hiddenCount: number
}

/** 可以添加到群里的知识库；`available` 为 false 时有成员看不到。 */
export interface WorkspaceKnowledgeCandidate {
  id: string
  name: string
  available: boolean
}
