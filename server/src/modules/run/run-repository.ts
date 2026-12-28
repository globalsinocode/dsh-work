import type { DatabaseTransaction } from '../../infrastructure/postgres/database.ts'
import type { BackgroundLanePurpose } from '../../domain/background-lanes.ts'
import type {
  AttemptState,
  CreateAttemptInput,
  CreateRunInput,
  EarlierGroupQuestion,
  JsonObject,
  RunAttemptRecord,
  RunRecord,
  RunState,
  StoredRunEvent,
} from './run-types.ts'

export interface RestartRecoveryResult {
  failed: Array<{ runId: string; attemptId: string }>
  /** Attempt 已是终态、Run 还没更新时中断：Run 已按 Attempt 的结果收尾。 */
  settled: Array<{ runId: string; attemptId: string; status: 'succeeded' | 'failed' | 'cancelled' }>
  /** 会话 Run 停在“无 Attempt 的 queued”（上一进程准备 Attempt 时中断），已收敛为 failed。 */
  undispatched?: string[]
  /** 群聊提问停在“无 Attempt 的 queued”（在等前一次，或正在准备）：接着派发。 */
  awaiting?: RunRecord[]
  queued: Array<{ run: RunRecord; attempt: RunAttemptRecord }>
}

/** An active run in a team workspace with its session's pinned agent version (1A-T5 sweep). */
/** `dataScopes`：当前 Attempt Manifest 固定的数据范围；尚无 Attempt 时为空。 */
export type WorkspaceActiveRun = RunRecord & { agentVersionId: string; dataScopes: string[] }

export interface AppendSystemEventInput {
  tenantId: string
  runId: string
  attemptId: string
  eventType: string
  displayMessage: string | null
  safeMetadata?: JsonObject
  traceId: string
  occurredAt?: string
}

export interface RunRepository {
  createRun(input: CreateRunInput, tx?: DatabaseTransaction): Promise<RunRecord>
  /** 同一 Session、发起人和幂等键的 Run 是否已经受理。 */
  hasRunForIdempotencyKey(tenantId: string, sessionId: string, requestedBy: string, idempotencyKey: string): Promise<boolean>
  sessionHasRuns(tenantId: string, sessionId: string): Promise<boolean>
  getRun(tenantId: string, runId: string): Promise<RunRecord | null>
  getRunForTask(tenantId: string, taskId: string): Promise<RunRecord | null>
  getAttempt(tenantId: string, attemptId: string): Promise<RunAttemptRecord | null>
  /** One-time PF-02 upgrade for a trusted queued manifest persisted before budget snapshots existed. */
  upgradeQueuedAttemptManifest(
    tenantId: string,
    attemptId: string,
    manifest: JsonObject,
    manifestSha256: string,
  ): Promise<void>
  createAttempt(input: CreateAttemptInput): Promise<RunAttemptRecord>
  claimAttempt(
    tenantId: string,
    attemptId: string,
    runtimeId: string,
    options?: { automationMaxConcurrent?: number },
  ): Promise<boolean>
  /**
   * AG-03 车道占用读数：自动任务有效并发上限（min(配置, capacity-1)，
   * 为交互保留一路）与当前占用（含 cancel_requested 未释放的 Worker）。
   * `exists=false`（Runtime 行缺失）或 `accepting=false`（暂停接活）都是
   * 部署/运维状态——调用方应留队重排而非把排队 Run 收敛为容量失败；
   * 只有 `exists && accepting && allowed <= 0` 才是确定的容量收敛条件。
   */
  /**
   * EX-02, S3 and AG-03 background lanes: effective limit min(configured, capacity - 1) and current use.
   * `backgroundFull`: all background purposes together already hold capacity - 1 Workers.
   */
  backgroundLaneUsage(
    tenantId: string,
    runtimeId: string,
    purpose: 'automation' | BackgroundLanePurpose,
    configuredMax: number,
  ): Promise<{ allowed: number; running: number; exists: boolean; accepting: boolean; backgroundFull: boolean }>
  automationLaneUsage(
    tenantId: string,
    runtimeId: string,
    configuredMax: number,
  ): Promise<{ allowed: number; running: number; exists: boolean; accepting: boolean; backgroundFull: boolean }>
  /**
   * AG-03 条件收敛：仅当 Run 仍停在「无 Attempt 的 queued」时落终态。
   */
  convergeUndispatchedRun(tenantId: string, runId: string, to: 'failed' | 'cancelled'): Promise<boolean>
  /** 这次群聊提问之前、同一人向同一 Agent 提出的未结束执行，按先后排列。 */
  listEarlierGroupQuestions(tenantId: string, runId: string): Promise<EarlierGroupQuestion[]>
  /** 标记并入后一次执行；`byRunId` 为 null 时撤销标记。已结束的执行不改。 */
  setSupersededBy(tenantId: string, runId: string, byRunId: string | null): Promise<boolean>
  /** 清掉标记为并入这次提问、其实没有停下（已调用工具、等待审批或已完成）的执行上的标记。 */
  releaseUnstoppedQuestions(tenantId: string, byRunId: string): Promise<void>
  isSuperseded(tenantId: string, runId: string): Promise<boolean>
  /**
   * AG-03 暂停/停用清理：原子取消 queued Run（含其 queued Attempt）；
   * Attempt 已被领取或 Run 已离开 queued 时返回 false。
   */
  cancelQueuedRun(tenantId: string, runId: string, tx?: DatabaseTransaction): Promise<boolean>
  /**
   * 3-T2: workspace status behind an attempt (attempt → run → session → workspace).
   * Returns null when the chain is missing. Used by the scheduler to converge a
   * queued attempt whose workspace was archived while it waited, instead of
   * rescheduling it forever.
   */
  workspaceStatusForAttempt(tenantId: string, attemptId: string): Promise<'active' | 'archived' | null>
  transitionRun(tenantId: string, runId: string, to: RunState): Promise<RunRecord>
  /** 记录第一个请求停止该 Run 的员工（线程中标注由谁停止）；已有记录时不覆盖。 */
  recordCancelRequester(tenantId: string, runId: string, userId: string): Promise<void>
  transitionAttempt(
    tenantId: string,
    attemptId: string,
    to: AttemptState,
    errorCode?: string,
  ): Promise<RunAttemptRecord>
  appendEvent(event: StoredRunEvent): Promise<StoredRunEvent>
  /** Appends a server-authored event, computing the next per-attempt sequence transactionally. */
  appendSystemEvent(input: AppendSystemEventInput): Promise<StoredRunEvent>
  /** Marks a stored Runtime event as late (safe_metadata.late): kept in the log, hidden from projections. */
  markEventLate(tenantId: string, eventId: string): Promise<void>
  readEvents(tenantId: string, runId: string, afterSequence?: number): Promise<StoredRunEvent[]>
  readEventsAfterEvent(tenantId: string, runId: string, afterEventId?: string): Promise<StoredRunEvent[]>
  /** 单条 SQL 同时读取增量事件与 Run 当前状态，供 SSE 运行流减少一半往返。 */
  readRunStreamBatch?(tenantId: string, runId: string, afterEventId?: string): Promise<{ run: RunRecord | null; events: StoredRunEvent[] }>
  recoverAfterRestart(tenantId: string, runtimeId: string): Promise<RestartRecoveryResult>
  /**
   * Active (queued/running/waiting/cancel_requested) runs of one user in one
   * workspace, joined through sessions (1A-T5 revocation sweep).
   */
  listActiveRunsForWorkspaceUser(tenantId: string, workspaceId: string, userId: string): Promise<RunRecord[]>
  /**
   * Active runs whose session is pinned to the agent version of the given
   * workspace agent member (1A-T5 agent revocation sweep).
   */
  listActiveRunsForAgentMember(tenantId: string, workspaceId: string, agentMemberId: string): Promise<RunRecord[]>
  /** All active runs in a workspace with the session's pinned agent version. */
  listActiveRunsInWorkspace(tenantId: string, workspaceId: string): Promise<WorkspaceActiveRun[]>
}
