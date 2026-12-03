/** 员工端“知识库”（功能规则第 11 节，WK-S2），与工作台 OpenAPI 的 Knowledge* 结构一致。 */
export type KnowledgeLevel = 'none' | 'view' | 'docs' | 'bases'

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
 * - `visibleChildCount` 是当前用户可见的直接子库数；D1 不提供 `includedCount`（检索展开属于 D2）。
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
  documentCount: number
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

export interface SessionKnowledgeBase {
  id: string
  name: string
  available: boolean
}

/** 删除受理结果：外部 WeKnora 删除异步收敛时可能先返回 `deleting`（后台处理中）。 */
export interface KnowledgeDeleteResult {
  deleted: true
  status?: 'deleting' | 'deleted'
}
