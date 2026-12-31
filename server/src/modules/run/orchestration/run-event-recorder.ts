import type { AttemptModelUsageLine } from '../model-usage-meter-port.ts'
import type { RuntimeEvent, RuntimeManifest } from '../../runtime/runtime-types.ts'
import type { AttemptState, JsonObject, RunRecord, StoredRunEvent } from '../run-types.ts'
import type { AttemptBudget } from './attempt-budget.ts'
import { tenantId, type OrchestrationDependencies } from './orchestration-dependencies.ts'
import { isRunTerminalState } from '../run-state-machine.ts'
import { ConnectionLossRetry, isConnectionLoss } from '../../../infrastructure/postgres/connection-loss-retry.ts'
import { stripCitationFooters } from '../../../domain/citation-footer.ts'

/** Events that change state, messages or budget; deltas and tool progress are log-only. */
const CONSEQUENTIAL_EVENTS = new Set([
  'run.started', 'run.waiting', 'assistant.completed', 'run.cancel_requested', 'run.cancelled', 'run.failed', 'run.completed',
])

/**
 * 落库后还有后续处理分支的事件：上面的终态/状态事件，加上会写审计的 approval.resolved。
 * 其余纯展示事件（assistant.delta、工具过程等）落库即结束，不需要写后复查 getRun。
 */
const EVENTS_WITH_SIDE_EFFECTS = new Set([...CONSEQUENTIAL_EVENTS, 'approval.resolved'])

/** 终态事件写入后 Attempt 应处的状态。 */
const TERMINAL_STATES: Readonly<Record<string, AttemptState>> = {
  'run.completed': 'succeeded', 'run.failed': 'failed', 'run.cancelled': 'cancelled',
}

/**
 * Persists Runtime events first, then applies their consequences: Run/Attempt state,
 * assistant messages with citations, budget settlement, model usage, and audit. Events of one Run are written strictly in order.
 * When the database connection is lost the event is applied again from the start once it is back, so every write here must be repeatable.
 */
export class RunEventRecorder {
  private readonly eventWrites = new Map<string, Promise<void>>()
  private readonly assistantOutputs = new Map<string, string>()
  /** 模型原始回复（不含平台追加的知识/记忆引用页脚），交给档案员整理用。 */
  private readonly modelOutputs = new Map<string, string>()
  private readonly deps: OrchestrationDependencies
  private readonly budget: AttemptBudget
  private readonly retry = new ConnectionLossRetry()

  constructor(deps: OrchestrationDependencies, budget: AttemptBudget) {
    this.deps = deps
    this.budget = budget
  }

  /** Waits until every event queued so far for the Run has been written. */
  async flush(runId: string): Promise<void> {
    await this.eventWrites.get(runId)
  }

  /**
   * Drops the in-memory traces of a finished Attempt once its event chain settled.
   * eventWrites is keyed by Run and serializes all its Attempts: a retry started right
   * after a cancel appends to the same key, so only the chain tail this call observed
   * may be removed; a newer chain must stay or the new Attempt's writes are cut off.
   */
  async release(runId: string, attemptId: string): Promise<void> {
    const settledEventWrites = this.eventWrites.get(runId)
    await settledEventWrites
    if (settledEventWrites !== undefined && this.eventWrites.get(runId) === settledEventWrites) {
      this.eventWrites.delete(runId)
    }
    this.assistantOutputs.delete(attemptId)
    this.modelOutputs.delete(attemptId)
  }

  /** Service shutdown: pending writes get one more try, but no longer wait for the database to return. */
  stopRetrying(): void {
    this.retry.stop()
  }

  /** Waits for every pending event write (service shutdown). */
  async drain(): Promise<void> {
    await Promise.all(this.eventWrites.values())
  }

  /** Queues a Runtime event; writes for one Run are applied strictly in order. */
  record(run: RunRecord, event: RuntimeEvent, purpose?: string) {
    const previous = this.eventWrites.get(run.id) ?? Promise.resolve()
    const progress = { applying: false }
    const next = previous.then(() => this.retry.run(`写入 ${event.event_type}（${run.id}）`, () => this.persistEvent(run, event, progress, purpose))).catch((error: unknown) => {
      console.error('persist runtime event failed', error)
    })
    this.eventWrites.set(run.id, next)
  }

  /**
   * D2 截断方案 A：与 record() 共用同一个 Run 的串行事件写入队列，但等待本次落库结果，
   * 只有成功持久化才返回 true。截断事件必须先确认落库；返回值不改变后续事件的排队顺序，
   * 失败也不会让队列进入 rejected 状态（其他事件仍照常写入）。
   */
  recordConfirmed(run: RunRecord, event: RuntimeEvent, purpose?: string): Promise<boolean> {
    const previous = this.eventWrites.get(run.id) ?? Promise.resolve()
    const progress = { applying: false }
    const confirmed = previous.then(async () => {
      try {
        await this.retry.run(`写入 ${event.event_type}（${run.id}）`, () => this.persistEvent(run, event, progress, purpose))
        return true
      } catch (error) {
        console.error('persist confirmed runtime event failed', error)
        return false
      }
    })
    this.eventWrites.set(run.id, confirmed.then(() => undefined))
    return confirmed
  }

  /**
   * A consequential event for an Attempt that is no longer current, or that the platform
   * already ended (revoked authorization, system cancel, timeout, restart convergence).
   * `applying`: an earlier try got as far as applying this event, so finding the Attempt in
   * the state this very event leads to is that try's own work, not a late arrival.
   */
  private async isLateEvent(run: RunRecord, event: RuntimeEvent, applying: boolean): Promise<boolean> {
    const eventRun = await this.deps.runs.getRun(tenantId, run.id)
    if (eventRun?.currentAttemptId !== event.attempt_id) return true
    if (!CONSEQUENTIAL_EVENTS.has(event.event_type)) return false
    const attempt = await this.deps.runs.getAttempt(tenantId, event.attempt_id)
    if (!attempt || !isRunTerminalState(attempt.status)) return false
    return !(applying && attempt.status === TERMINAL_STATES[event.event_type])
  }

  private async persistEvent(run: RunRecord, event: RuntimeEvent, progress: { applying: boolean }, purpose?: string) {
    // Late events stay in the event log, marked `late` so projections and the live stream
    // skip them: a run.completed arriving after the platform failed the Attempt must not
    // read as success.
    const markedLate = CONSEQUENTIAL_EVENTS.has(event.event_type) && await this.isLateEvent(run, event, progress.applying)
    const stored: StoredRunEvent = {
      id: event.event_id,
      tenantId,
      runId: event.run_id,
      attemptId: event.attempt_id,
      sequence: event.sequence,
      eventType: event.event_type,
      displayMessage: purpose === 'prompt-enhancement' && (event.event_type === 'assistant.completed' || event.event_type === 'assistant.delta')
        ? '提示词增强结果已生成'
        : event.display_message,
      safeMetadata: { ...(JSON.parse(JSON.stringify(event.safe_metadata)) as JsonObject), ...(markedLate ? { late: true } : {}) },
      traceId: event.trace_id,
      occurredAt: event.occurred_at,
    }
    const appended = await this.deps.runs.appendEvent(stored)
    // A late event has no consequences: no answer appended to the conversation, no budget
    // settlement, no state change. Checked again after the write: the Attempt may have
    // ended meanwhile, and then the stored event is marked late too.
    if (markedLate) {
      // An earlier try stored the event before the Attempt ended; the stored row wins, without the mark.
      if (appended.safeMetadata['late'] !== true) await this.deps.runs.markEventLate(tenantId, appended.id)
      return
    }
    if (!EVENTS_WITH_SIDE_EFFECTS.has(event.event_type)) return
    if (await this.isLateEvent(run, event, progress.applying)) {
      if (CONSEQUENTIAL_EVENTS.has(event.event_type)) await this.deps.runs.markEventLate(tenantId, appended.id)
      return
    }
    progress.applying = true
    if (event.event_type === 'run.started') {
      await this.deps.runs.transitionAttempt(tenantId, event.attempt_id, 'running')
      await this.deps.runs.transitionRun(tenantId, run.id, 'running')
    } else if (event.event_type === 'run.waiting') {
      const approvalId = event.safe_metadata['approval_id']
      if (this.deps.persistentWait && typeof approvalId === 'string') {
        const activated = await this.deps.persistentWait.activateWaiting({
          approvalId, runId: run.id, attemptId: event.attempt_id,
        })
        if (!activated) return
      } else {
        await this.deps.runs.transitionAttempt(tenantId, event.attempt_id, 'waiting')
        await this.deps.runs.transitionRun(tenantId, run.id, 'waiting')
      }
      await this.deps.operations?.appendAudit(run.requestedBy, 'run.waiting', run.id, 'success', event.trace_id, 'Worker 已释放，等待动作审批')
    } else if (event.event_type === 'assistant.completed' && event.display_message) {
      // 模型照抄历史写在末尾的资料页脚先去掉，再由平台追加本次的页脚，避免出现两段（domain/citation-footer）。
      const answer = stripCitationFooters(event.display_message)
      let assistantContent = this.deps.knowledge
        ? await this.deps.knowledge.addCitationFooter(event.attempt_id, answer)
        : answer
      if (this.deps.memory) assistantContent = await this.deps.memory.addCitationFooter(event.attempt_id, assistantContent)
      if (!assistantContent.trim()) assistantContent = event.display_message
      this.assistantOutputs.set(event.attempt_id, assistantContent)
      this.modelOutputs.set(event.attempt_id, event.display_message)
      if (run.sessionId) {
        await this.deps.conversations.appendMessage({
          sessionId: run.sessionId,
          runId: run.id,
          role: 'assistant',
          content: assistantContent,
          messageId: `message-assistant-${event.event_id}`,
        })
      }
    } else if (event.event_type === 'run.cancel_requested') {
      await this.transitionIfNeeded(run.id, event.attempt_id, 'cancel_requested')
    } else if (event.event_type === 'run.cancelled') {
      const gatewayUsage = await this.meteredUsage(event.attempt_id, true)
      await this.budget.settle(event, 'cancelled', this.assistantOutputs.get(event.attempt_id) ?? '', gatewayUsage)
      await this.transitionIfNeeded(run.id, event.attempt_id, 'cancelled')
      // 取消前已在网关上发生的消耗照实记录；没有网关记录时与以前一样不记用量。
      if (gatewayUsage.length > 0) {
        const attempt = await this.deps.runs.getAttempt(tenantId, event.attempt_id)
        if (attempt) await this.deps.operations?.recordModelUsage({
          run,
          attempt,
          prompt: '',
          output: this.assistantOutputs.get(event.attempt_id) ?? '',
          status: 'cancelled',
          traceId: event.trace_id,
          gatewayUsage,
        })
      }
      await this.deps.persistentWait?.cancelPreparingForAttempt({ runId: run.id, attemptId: event.attempt_id })
      if (!run.sessionId) await this.onSystemRunTerminal(run, 'cancelled', '')
    } else if (event.event_type === 'run.failed') {
      const code = typeof event.safe_metadata['error_code'] === 'string'
        ? event.safe_metadata['error_code']
        : 'RUNTIME_EXECUTION_FAILED'
      const gatewayUsage = await this.meteredUsage(event.attempt_id)
      await this.budget.settle(event, 'failed', this.assistantOutputs.get(event.attempt_id) ?? '', gatewayUsage)
      await this.deps.runs.transitionAttempt(tenantId, event.attempt_id, 'failed', code)
      await this.deps.runs.transitionRun(tenantId, run.id, 'failed')
      await this.deps.persistentWait?.cancelPreparingForAttempt({ runId: run.id, attemptId: event.attempt_id })
      const attempt = await this.deps.runs.getAttempt(tenantId, event.attempt_id)
      if (attempt) await this.deps.operations?.recordModelUsage({
        run,
        attempt,
        prompt: await this.getRunPrompt(run, event.attempt_id),
        output: this.assistantOutputs.get(event.attempt_id) ?? '',
        status: 'failed',
        traceId: event.trace_id,
        gatewayUsage,
      })
      await this.deps.operations?.appendAudit('system', 'run.failed', run.id, 'failed', event.trace_id, code)
      if (!run.sessionId) await this.onSystemRunTerminal(run, 'failed', '')
      // 项目空间 S4：任务对话中的执行失败累计，连续失败时暂停定时执行（非任务对话时无操作）。
      else void this.deps.projectTasks?.noteTaskRunTerminal?.(run.sessionId, 'failed', { id: run.id, requestedBy: run.requestedBy, errorCode: code })
    } else if (event.event_type === 'run.completed') {
      const attempt = await this.deps.runs.getAttempt(tenantId, event.attempt_id)
      const assistantOutput = this.assistantOutputs.get(event.attempt_id) ?? ''
      const gatewayUsage = await this.meteredUsage(event.attempt_id)
      await this.budget.settle(event, 'succeeded', assistantOutput, gatewayUsage)
      await this.deps.runs.transitionAttempt(tenantId, event.attempt_id, 'succeeded')
      await this.deps.runs.transitionRun(tenantId, run.id, 'succeeded')
      await this.deps.persistentWait?.cancelPreparingForAttempt({ runId: run.id, attemptId: event.attempt_id })
      if (attempt) await this.deps.operations?.recordModelUsage({
        run,
        attempt,
        prompt: await this.getRunPrompt(run, event.attempt_id),
        output: assistantOutput,
        status: 'success',
        traceId: event.trace_id,
        inputTokens: event.safe_metadata['token_usage_source'] === 'dsh-session-log'
          && typeof event.safe_metadata['input_tokens'] === 'number' ? event.safe_metadata['input_tokens'] : undefined,
        outputTokens: event.safe_metadata['token_usage_source'] === 'dsh-session-log'
          && typeof event.safe_metadata['output_tokens'] === 'number' ? event.safe_metadata['output_tokens'] : undefined,
        gatewayUsage,
      })
      await this.deps.operations?.appendAudit('system', 'run.completed', run.id, 'success', event.trace_id, 'DSH Runtime 执行完成')
      // EX-02：会话 Run 结束后按需在后台生成摘要；无 Session 的 Run 可能就是摘要运行本身。
      if (run.sessionId) {
        void this.deps.sessionSummaries?.scheduleAfterRun(run)
        void this.deps.projectTasks?.noteTaskRunTerminal?.(run.sessionId, 'succeeded', {
          id: run.id, requestedBy: run.requestedBy, output: this.modelOutputs.get(event.attempt_id) ?? assistantOutput,
        })
      } else await this.onSystemRunTerminal(run, 'succeeded', assistantOutput, this.modelOutputs.get(event.attempt_id))
      this.assistantOutputs.delete(event.attempt_id)
      this.modelOutputs.delete(event.attempt_id)
    } else if (event.event_type === 'approval.resolved') {
      if (event.safe_metadata['tool_name'] === 'prepare_skill_installation') {
        await this.deps.operations?.appendAudit(run.requestedBy, 'skill.installation.tool.approval', run.id, event.safe_metadata['decision'] === 'allow_once' ? 'success' : 'blocked', event.trace_id, '安装预览工具权限检查；此授权不代表确认安装')
        return
      }
      if (['activate_skill', 'python_execute'].includes(String(event.safe_metadata['tool_name'] ?? ''))) {
        await this.deps.operations?.appendAudit(run.requestedBy, `skill.runtime.${event.safe_metadata['tool_name']}`, run.id, event.safe_metadata['decision'] === 'allow_once' ? 'success' : 'blocked', event.trace_id, '平台内置 Skill 运行工具审批')
        return
      }
      if (['inspect_admin_state', 'propose_admin_task', 'prepare_admin_action'].includes(String(event.safe_metadata['tool_name'] ?? ''))) {
        await this.deps.operations?.appendAudit(run.requestedBy, `admin.assistant.${event.safe_metadata['tool_name']}`, run.id, event.safe_metadata['decision'] === 'allow_once' ? 'success' : 'blocked', event.trace_id, '平台内置管理助手工具审批；工具本身不执行待确认写入')
        return
      }
      const decision = event.safe_metadata['decision']
      await this.deps.operations?.recordToolAudit({
        runId: run.id,
        attemptId: event.attempt_id,
        traceId: event.trace_id,
        metadata: event.safe_metadata,
        result: decision === 'allow_once' ? 'success' : 'blocked',
      })
    }
  }

  /** 无 Session 的系统运行（会话摘要、群助手自动回复、提示词增强）结束时，交给对应入口保存结果。 */
  private async onSystemRunTerminal(run: RunRecord, status: 'succeeded' | 'failed' | 'cancelled', output: string, rawOutput = '') {
    if (await this.deps.promptEnhancements?.onRunTerminal(run, status, output)) return
    await this.deps.sessionSummaries?.onRunTerminal(run, status, output)
    await this.deps.autoReplies?.onRunTerminal(run, status, rawOutput)
  }

  /**
   * 网关计量（MR-S3）：读取失败不影响运行收尾，退回会话日志或估算，并在日志中留下原因。
   */
  private async meteredUsage(attemptId: string, afterCancel = false): Promise<readonly AttemptModelUsageLine[]> {
    if (!this.deps.modelUsage) return []
    let lines: readonly AttemptModelUsageLine[]
    try {
      lines = await this.deps.modelUsage.summarizeAttempt(tenantId, attemptId, { afterCancel })
    } catch (error) {
      if (isConnectionLoss(error)) throw error
      console.warn(`模型网关用量汇总失败，按会话日志或估算记录（${attemptId}）：${error instanceof Error ? error.message : String(error)}`)
      return []
    }
    // 有请求成功却没有任何一次带回用量（厂商未返回用量）时，网关数字不可信，退回会话日志或估算。
    // 所有请求都失败或被中止时没有消耗，按网关记录记 0 是真实情况。
    if (lines.some(line => line.succeededRequests > 0) && !lines.some(line => line.usageReported)) return []
    return lines
  }

  private async transitionIfNeeded(runId: string, attemptId: string, state: 'cancel_requested' | 'cancelled') {
    const attempt = await this.deps.runs.getAttempt(tenantId, attemptId)
    const run = await this.deps.runs.getRun(tenantId, runId)
    if (attempt && attempt.status !== state) await this.deps.runs.transitionAttempt(tenantId, attemptId, state)
    if (run && run.status !== state) await this.deps.runs.transitionRun(tenantId, runId, state)
  }

  private async getRunPrompt(run: RunRecord, attemptId: string): Promise<string> {
    if (run.sessionId) return this.deps.conversations.getRunPrompt(run.id)
    const attempt = await this.deps.runs.getAttempt(tenantId, attemptId)
    const manifest = attempt?.manifest as RuntimeManifest | undefined
    if (!manifest?.input?.message) throw new Error(`Run 没有关联的输入：${run.id}`)
    return manifest.input.message
  }
}
