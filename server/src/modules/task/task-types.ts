import type { JsonObject } from '../../domain/run-state.ts'
import type { TaskBudgetInput } from './task-budget-types.ts'

export type TaskSourceType = 'session' | 'automation' | 'api' | 'event' | 'system' | 'delegation' | 'agent_routine'
export type TaskStatus = 'accepted' | 'running' | 'waiting' | 'succeeded' | 'failed' | 'cancelled'
export type TaskOperationStatus = 'accepted' | 'completed' | 'failed' | 'unknown'

export interface TaskRecord {
  id: string
  tenantId: string
  requestedBy: string
  /** Server-derived human or system origin; requestedBy remains the human disclosure owner. */
  initiatedByPrincipalId: string
  /** Pinned by the first Attempt; null while a Task has no Attempt. */
  executedAsPrincipalId: string | null
  /** Reserved for Task-level approval; action approvals are recorded per action. */
  approvedByPrincipalId: string | null
  sourceType: TaskSourceType
  sourceRef: string | null
  correlationKey: string
  requestDigest: string | null
  budgetScopeTaskId: string
  workspaceId: string | null
  sessionId: string | null
  status: TaskStatus
  createdAt: string
  updatedAt: string
}

export interface CreateTaskInput {
  taskId?: string
  tenantId: string
  requestedBy: string
  sourceType: TaskSourceType
  sourceRef?: string | null
  correlationKey: string
  requestDigest?: string | null
  /** Budget account owner; defaults to the Task itself. */
  budgetScopeTaskId?: string
  budget?: TaskBudgetInput | null
  workspaceId?: string | null
  sessionId?: string | null
}

export interface TaskOperationRecord {
  id: string
  tenantId: string
  taskId: string
  runId: string | null
  attemptId: string | null
  operationKey: string
  actionType: string
  actionRef: string
  parameterDigest: string
  status: TaskOperationStatus
  receipt: JsonObject
  errorCode: string | null
  createdAt: string
  updatedAt: string
  resolvedAt: string | null
}

export interface RegisterTaskOperationInput {
  operationId?: string
  tenantId: string
  taskId: string
  runId?: string | null
  attemptId?: string | null
  operationKey: string
  actionType: string
  actionRef: string
  parameterDigest: string
  receipt?: JsonObject
}

/**
 * 管理员核对后登记的操作，回执中由服务端写入的标记。重试只拦截“核对为已生效”的操作：
 * 工具自己正常完成的写入不拦，否则写入成功后超时的运行都不能重试。
 */
export const RECONCILED_RECEIPT_KEY = 'reconciled'

export interface ResolveTaskOperationInput {
  tenantId: string
  operationId: string
  /** accepted records an asynchronous system's acknowledgement without claiming completion. */
  status: TaskOperationStatus
  receipt: JsonObject
  errorCode?: string | null
}
