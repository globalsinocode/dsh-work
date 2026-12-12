import type { KnowledgeLevel } from './knowledge-access.ts'

/** 员工端“知识库”的读写端口（功能规则第 11 节，WK-S2）。P0 冒烟服务提供内存实现。 */
export interface KnowledgeStatusView {
  /** WeKnora 已配置、账号为本地身份且具备查看级别时为 true；为 false 时员工端不显示入口。 */
  enabled: boolean
  level: KnowledgeLevel
}

export interface KnowledgeGrantView {
  id: string
  departmentId: string
  departmentName: string
  includeDescendants: boolean
  grantedVia: 'employee' | 'admin'
}

export type KnowledgeBaseScope = 'department' | 'personal'

/** 树形展示用的可见祖先（只包含当前用户可见的上级，避免泄露隐藏父库名称）。 */
export interface KnowledgeBaseAncestorView {
  id: string
  name: string
}

export interface KnowledgeBaseView {
  id: string
  name: string
  description: string
  scope: KnowledgeBaseScope
  ownerDepartmentId: string | null
  ownerDepartmentName: string | null
  ownerUserId: string | null
  ownerName: string | null
  /** 归属部门是本人直接所属部门或本人是所有者，且具备文档管理级别。 */
  canManageDocuments: boolean
  /** 归属部门是本人直接所属部门或本人是所有者，且具备知识库管理级别。 */
  canManageBase: boolean
  /** 当前库直属文档数；不含子库。 */
  documentCount: number
  /** 自身及全部可浏览 active 后代的汇总；未取统计或统计缺失时为 null。 */
  subtreeDocumentCount: number | null
  subtreeProcessingCount: number | null
  processingCount: number
  updatedAt: string | null
  grants: KnowledgeGrantView[]
  /** 直接上级 ID；仅当上级对当前用户可见时返回，否则为 null（用 hasHiddenParent 区分根库与被隐藏的上级）。 */
  parentId: string | null
  /** 直接上级名称；仅当上级可见时返回，绝不返回隐藏上级的名称。 */
  parentName: string | null
  /** 有直接上级但上级对当前用户不可见：员工端按顶层展示并标注“上级库不可见”。 */
  hasHiddenParent: boolean
  /** 可见祖先，从根到直接上级；隐藏祖先被跳过，depth 即其长度。D1 仅用于展示。 */
  ancestors: KnowledgeBaseAncestorView[]
  /** 可见链长度，仅用于展示；不能用来判断能否建子库（见 canCreateChild）。 */
  depth: number
  /** 真实 parent_id 链长度（根 0、子 1、孙 2），不受可见性影响。 */
  trueDepth: number
  /** 服务端按真实深度（< 2）与 requireManage 计算的“可新建子库”，前端只用它决定入口。 */
  canCreateChild: boolean
  /** 当前用户可见的直接子库数量（子库按自己的授权可见，父库授权不下放）。 */
  visibleChildCount: number
}

export type KnowledgeDocumentStatus = 'parsing' | 'completed' | 'failed'
/**
 * 员工删除知识库的收敛结果（与管理员共用删除状态机）：deleted 已删除；deleting 外部删除效果未知、
 * 等待平台管理员受控对账；active 删除确定失败、已恢复有效；unavailable 连接已更换、降级为原连接已更换。
 */
export type KnowledgeDeleteStatus = 'deleted' | 'deleting' | 'active' | 'unavailable'

export interface KnowledgeDocumentView {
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

export interface KnowledgeDepartmentOption {
  id: string
  name: string
  primary: boolean
}

export interface SessionKnowledgeBaseView {
  id: string
  name: string
  /** 已删除或对本人已不可见时为 false，执行时跳过。 */
  available: boolean
  /**
   * D2：自身 + 当前可见且 `status = 'active'` 的后代数（叶子为 1，最小 1）；隐藏/已删除/不可用不计。
   * 用于前端“含 N 个可见子库”（N = includedCount - 1）。
   */
  includedCount?: number
  /** D2：所选集合展开后的可见库总数超过单次对话 20 个上限、本次检索范围被稳定截断。同一响应内各 item 取值一致。 */
  truncated?: boolean
  /**
   * D2：该显式选中的库当前不可用（不可见/已删除/原连接已更换），执行时会整棵跳过其子树；
   * 前端据此提示“父库已不可见，已跳过其子库，请重新选择”，不得泄露隐藏祖先名称。
   */
  hiddenParentSkipped?: boolean
}

export interface KnowledgeBaseService {
  status(userId: string): Promise<KnowledgeStatusView>
  listDepartments(userId: string): Promise<KnowledgeDepartmentOption[]>
  /** 员工端列表只返回根库与“上级不可见”的子库；子库由详情页的“子库”页签单独读取。 */
  list(userId: string, options?: { withStats?: boolean }): Promise<KnowledgeBaseView[]>
  /** 当前用户可见的直接子库（父库授权不下放，子库按自己的授权可见）。 */
  listChildren(userId: string, knowledgeBaseId: string, options?: { withStats?: boolean }): Promise<KnowledgeBaseView[]>
  get(userId: string, knowledgeBaseId: string, options?: { withStats?: boolean }): Promise<KnowledgeBaseView>
  create(userId: string, input: { name: string; description?: string; ownerDepartmentId?: string; includeDescendants?: boolean; parentId?: string }): Promise<KnowledgeBaseView>
  /** 调整上级：parentId 为 null 表示设为顶级库。需要同时能管理当前库与目标父库。 */
  move(userId: string, knowledgeBaseId: string, input: { parentId: string | null }): Promise<KnowledgeBaseView>
  update(userId: string, knowledgeBaseId: string, input: { name?: string; description?: string }): Promise<KnowledgeBaseView>
  remove(userId: string, knowledgeBaseId: string): Promise<KnowledgeDeleteStatus | void>
  addGrant(userId: string, knowledgeBaseId: string, input: { departmentId: string; includeDescendants?: boolean }): Promise<KnowledgeBaseView>
  revokeGrant(userId: string, knowledgeBaseId: string, grantId: string): Promise<KnowledgeBaseView>
  listDocuments(userId: string, knowledgeBaseId: string, input: { keyword?: string; status?: string; page?: number; pageSize?: number }): Promise<{ items: KnowledgeDocumentView[]; total: number; page: number; pageSize: number }>
  /** read 在权限与文件名校验通过后才调用，读取请求中的文件内容。 */
  uploadDocument(userId: string, knowledgeBaseId: string, input: { fileName: string; mimeType: string; read: () => Promise<Buffer> }): Promise<KnowledgeDocumentView>
  updateDocument(userId: string, knowledgeBaseId: string, documentId: string, input: { title: string }): Promise<void>
  reparseDocument(userId: string, knowledgeBaseId: string, documentId: string): Promise<void>
  deleteDocument(userId: string, knowledgeBaseId: string, documentId: string): Promise<void>
  downloadDocument(userId: string, knowledgeBaseId: string, documentId: string): Promise<{ fileName: string; mimeType: string; bytes: Buffer }>
  previewDocument(userId: string, knowledgeBaseId: string, documentId: string): Promise<{ text: string; truncated: boolean }>
  sessionKnowledgeBases(userId: string, sessionId: string): Promise<SessionKnowledgeBaseView[]>
  setSessionKnowledgeBases(userId: string, sessionId: string, knowledgeBaseIds: string[]): Promise<SessionKnowledgeBaseView[]>
}

/** 单个上传文件的平台上限，与 WeKnora 的 MAX_FILE_SIZE_MB 默认值一致（4.1）。 */
export const maxKnowledgeUploadBytes = 50 * 1024 * 1024
/** 一个会话最多添加的知识库数量。 */
export const maxSessionKnowledgeBases = 20
/** 平台父子库最多层数（根库、子库、孙库，即真实深度 0～2）。 */
export const maxKnowledgeTreeDepth = 3
