import type { RuntimeKnowledgeDocument, RuntimeKnowledgeStatus } from '../runtime/runtime-types.ts'

/** One injected chunk, kept as a snapshot so footers and source panels survive document deletion. */
export interface KnowledgeCitation {
  ordinal: number
  externalDocumentId: string
  knowledgeBaseId: string
  knowledgeBaseName: string
  title: string
  fileName: string
  documentUpdatedAt: string
  contentChecksum: string
  excerpt: string
  relevanceScore: number
}

export interface KnowledgeResolution {
  /** not_applicable：员工或 Agent 不具备查看级别（5.1），不进入 Manifest。 */
  status: RuntimeKnowledgeStatus
  documents: RuntimeKnowledgeDocument[]
  citations: KnowledgeCitation[]
  /** Names of selected knowledge bases skipped because they were deleted or are no longer visible. */
  skippedBases: string[]
  /** 所选但因更换连接地址标为“原连接已更换”而跳过的知识库名称（功能规则第 11 节）。 */
  movedBases?: string[]
  /** 功能规则第 11 节：会话添加了知识库，但当前 Agent 不具备查看级别。 */
  skippedReason?: 'agent_not_permitted'
  /** 群聊（GC-S4）：群里有知识库因部分成员无权访问而没有检索；不带名称，回复全群可见。 */
  groupPaused?: true
  /** 不可用原因分类（第 7 节），只在 unavailable 时出现；不含 API Key 与请求正文。 */
  failureReason?: string
  /**
   * D2（计划 6.4）：执行前按会话选择展开（父库 + 当前可见子库）后，可见库总数超过单次对话 20 个上限、
   * 检索范围被稳定截断。只对之后的 Attempt 生效（Manifest 顶层 `knowledge_truncated` 由调用方接线）。
   */
  diagnostics?: { hits: number; topScore: number | null; degradedReason?: 'no_results' | 'below_threshold' | 'filtered_results' }
  truncated?: boolean
}

/** Agent 知识检索工具的返回（功能规则第 11 节）。 */
export interface KnowledgeToolResult {
  documents: Array<{ ordinal: number; title: string; knowledgeBaseName: string; updatedDate: string; excerpt: string }>
  /** 已删除或已无权查看而跳过的知识库名称。 */
  skippedBases: string[]
  /** 因更换连接地址标为“原连接已更换”而跳过的知识库名称（与无权查看分开，避免误导员工）。 */
  movedBases: string[]
  remainingCalls: number
  /** D2（计划 6.4）：本次调用按会话选择展开后可见库总数超过 20，检索范围被稳定截断。 */
  truncated?: boolean
}

/**
 * 企业知识端口（功能规则第 11 节）：执行前检索，回答完成后按引用快照追加页脚。个人对话检索会话所选、员工可见的
 * 知识库；群聊（传入 `workspaceId`）检索群里添加的、在职成员都能看的知识库。任务对话与定时执行不调用。
 */
export interface KnowledgeProvider {
  resolveContext(input: {
    sessionId: string
    observationId?: string
    /** 群聊所在的群（GC-S4）；个人对话不传。 */
    workspaceId?: string
    userId: string
    agentVersionId: string
    /** 本次提问（功能规则第 11 节：先只用它检索）。 */
    query: string
    /** 本次提问没有结果时再试一次的查询词：同一会话上一条提问加本次提问；与 query 相同或缺省时不重试。 */
    fallbackQuery?: string
  }): Promise<KnowledgeResolution>
  addCitationFooter(attemptId: string, answer: string): Promise<string>
  /** Agent 知识检索工具（KO9）：执行前检索为 ok 时装配后调用；范围与执行前检索相同，每次重新计算。 */
  searchForTool?(input: {
    runId: string
    attemptId: string
    sessionId: string
    workspaceId?: string
    userId: string
    agentVersionId: string
    traceId: string
    query: string
    knowledgeBaseNames?: string[]
    callNumber: number
    signal?: AbortSignal
  }): Promise<KnowledgeToolResult>
}
