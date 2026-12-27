import type { RunClientTerminal } from '../../domain/usage-analytics.ts'
import type { JsonObject, JsonValue, RunState } from '../../domain/run-state.ts'
import type { KnowledgeCitation } from '../knowledge/knowledge-provider.ts'

export type { JsonObject, JsonValue, RunState }
import type { TaskBudgetInput } from '../task/task-budget-types.ts'

export type AttemptState = RunState

export interface RunRecord {
  id: string
  tenantId: string
  /** PF-01 stable business task envelope. */
  taskId: string
  /** Product conversation context. Null for API/event/system Task execution. */
  sessionId: string | null
  requestedBy: string
  idempotencyKey: string
  status: RunState
  currentAttemptId: string | null
  createdAt: string
  updatedAt: string
}

export interface RunAttemptRecord {
  id: string
  tenantId: string
  runId: string
  attemptNo: number
  runtimeId: string | null
  manifest: JsonObject
  manifestSha256: string
  modelRouteSnapshot: JsonObject
  status: AttemptState
  startedAt: string | null
  endedAt: string | null
  errorCode: string | null
  createdAt: string
}

export interface StoredRunEvent {
  id: string
  tenantId: string
  runId: string
  attemptId: string
  sequence: number
  eventType: string
  displayMessage: string | null
  safeMetadata: JsonObject
  traceId: string
  occurredAt: string
  streamPosition?: number
}

export interface CreateRunInput {
  tenantId: string
  sessionId: string | null
  requestedBy: string
  idempotencyKey: string
  /** Existing callers omit this and receive an idempotent session-backed Task. */
  taskId?: string
  taskSourceType?: 'session' | 'automation' | 'api' | 'event' | 'system' | 'delegation' | 'agent_routine'
  taskSourceRef?: string | null
  taskCorrelationKey?: string
  taskRequestDigest?: string | null
  taskBudget?: TaskBudgetInput | null
  /** Required when sessionId is null; checked against the Task owner workspace. */
  workspaceId?: string | null
  /**
   * 项目空间任务线程：同一 Session 同一时间只允许一个活动 Run。在 Session 行锁内复核，
   * 有其他活动 Run 时以 conflictMessage 拒绝（幂等重放不受影响）。
   */
  requireIdleSession?: { conflictMessage: string }
  /**
   * 发起这次运行的终端（运营概览改版方案 UO4）。员工从员工端或安卓 App 发起时由 HTTP 层判定后传入；
   * 不传按 `none`（定时任务、主动任务、按计划自动执行的项目任务与系统运行）。
   */
  clientTerminal?: RunClientTerminal
  /**
   * 原提问者（GC-S2）：由别人代为发起时（如他人重试）传入，与发起人相同则不记。只用于通知接收人与
   * 发问人名称，不参与授权。
   */
  originalAskerId?: string
  /** 群聊讨论里直接 @ Agent 的提问：与同一人、同一 Agent 的前后提问合并或排队。`fileIds` 只含这条自己选的附件。 */
  groupQuestion?: { agentMemberId: string; fileIds: string[] }
}

/** 同一段讨论里、同一人向同一 Agent 提出的更早一次、还没结束的执行。 */
export interface EarlierGroupQuestion {
  id: string
  status: RunState
  /** 第一次执行，且事件里没有调用过工具；Runtime 里是否刚开始调用由停止时再判断。 */
  mergeable: boolean
  supersededByRunId: string | null
}

export interface CreateAttemptInput {
  attemptId?: string
  tenantId: string
  runId: string
  runtimeId?: string
  manifest: JsonObject
  manifestSha256: string
  modelRouteSnapshot: JsonObject
  /** 企业知识引用快照（功能规则第 11 节）。 */
  knowledgeCitations?: KnowledgeCitation[]
  memorySources?: Array<{
    memoryVersionId: string
    relevanceScore: number
    excerpt: string
  }>
  inputFiles?: Array<{
    fileId: string
    /** Null for a binary artifact mounted only as its original file (execution isolation 2b-4). */
    extractionId: string | null
    mountPath: string
  }>
  /**
   * 只在 Run 仍是“无 Attempt 的 queued”时创建：后台派发（审核报告 2.4.4）期间 Run 可能已被取消或
   * 已有 Attempt，此时拒绝而不是把已取消的 Run 重新拉起。
   */
  requireUndispatched?: boolean
}
