import { isConnectionLoss } from '../../../infrastructure/postgres/connection-loss-retry.ts'
import { RequestError } from '../../../domain/request-errors.ts'
import { armRunEventWaiter } from '../run-event-notifier.ts'
import type { EarlierGroupQuestion, RunRecord } from '../run-types.ts'
import type { AttemptDispatcher } from './attempt-dispatcher.ts'
import { tenantId, type OrchestrationDependencies } from './orchestration-dependencies.ts'

/** 与单条消息的上限一致：合并后超出时不合并，改为排队。 */
const maxQuestionLength = 20_000
/** 前一次已被领取、还没登记到 Runtime 时，过一会儿再判断。 */
const startingRetryMs = 200
/** 唤醒信号可能漏掉（例如审批在别处结束），定时再看一次。 */
const fallbackPollMs = 3_000

/** 前一次提问还没有结束，本次要等它：`starting` 表示有的正要开始，很快再判断一次。 */
interface Blocked { waitForRunId: string; starting: boolean }

/**
 * 群聊里同一个人在同一段讨论中连续 @ 同一个 Agent（docs/development/feature-rules.md 第 3 节）：前一次还没调用过工具时停下它，
 * 由后一次一起回答；已经调用过的先执行完，后一次带着它的结果再开始。任何时候都由最早没结束的那次先执行。
 *
 * 等待不另存状态：执行停在“无 Attempt 的 queued”，要等谁按库里的执行判断，服务重启后照样接着等。
 */
export class GroupQuestionQueue {
  private readonly deps: OrchestrationDependencies
  private readonly dispatcher: AttemptDispatcher
  private readonly dispatch: (run: RunRecord) => Promise<void>
  private readonly turns = new Map<string, Promise<unknown>>()
  private readonly closing = new AbortController()

  /** `dispatch`：轮到这次提问时，按当时的授权、附件与对话历史创建 Attempt。 */
  constructor(deps: OrchestrationDependencies, dispatcher: AttemptDispatcher, dispatch: (run: RunRecord) => Promise<void>) {
    this.deps = deps
    this.dispatcher = dispatcher
    this.dispatch = dispatch
  }

  /** 同一人对同一 Agent 的提问逐条受理：后一条合并前一条时，前一条的消息与派发都已就绪。 */
  async serialize<T>(sessionId: string, userId: string, work: () => Promise<T>): Promise<T> {
    const key = `${sessionId}\0${userId}`
    const previous = this.turns.get(key)
    const next = (previous ?? Promise.resolve()).catch(() => undefined).then(work)
    this.turns.set(key, next)
    try {
      return await next
    } finally {
      if (this.turns.get(key) === next) this.turns.delete(key)
    }
  }

  /**
   * 受理后（在 `serialize` 内）调用。前面没有没结束的提问时返回 false，由调用方照常派发；否则先合并能合并的，
   * 其余的在后台等它们结束后派发。合并中途出错（例如数据库断线）时前一次可能已经停下，由后台接着处理，不让这次请求失败。
   */
  async enqueueBehindEarlier(run: RunRecord): Promise<boolean> {
    if (!(await this.deps.runs.listEarlierGroupQuestions(tenantId, run.id)).length) return false
    await this.settleEarlier(run, new Set()).catch(error => {
      console.error('group question merge interrupted, continuing in background', { runId: run.id, error })
    })
    this.resume(run)
    return true
  }

  /** 在后台等到轮到它再派发；重启后恢复的提问也走这里。 */
  resume(run: RunRecord): void {
    this.dispatcher.runInBackground(run, async () => {
      if (await this.waitForTurn(run)) await this.dispatch(run)
    })
  }

  /** 停机：停止等待，提问留在队列，下次启动接着等。 */
  close(): void {
    this.closing.abort()
  }

  /** 轮到这次提问时返回 true；它已被停止、已并入后一次，或正在停机时返回 false。 */
  private async waitForTurn(run: RunRecord): Promise<boolean> {
    const misfits = new Set<string>()
    let waiter: { runId: string; signal: ReturnType<typeof armRunEventWaiter> } | undefined
    try {
      while (!this.closing.signal.aborted) {
        waiter?.signal.reset()
        let blocked: Blocked | 'ready' | 'ended'
        try {
          blocked = await this.serialize(run.sessionId!, run.requestedBy, () => this.settleEarlier(run, misfits))
        } catch (error) {
          if (!isConnectionLoss(error)) throw error
          await delay(fallbackPollMs, this.closing.signal)
          continue
        }
        if (blocked === 'ready') return !this.closing.signal.aborted
        if (blocked === 'ended') return false
        if (waiter?.runId !== blocked.waitForRunId) {
          // 换了要等的执行：先挂上监听再查一遍，不漏掉这之间的结束。
          waiter?.signal.dispose()
          waiter = { runId: blocked.waitForRunId, signal: armRunEventWaiter(blocked.waitForRunId, this.closing.signal) }
          continue
        }
        await waiter.signal.wait(blocked.starting ? startingRetryMs : fallbackPollMs)
      }
      return false
    } finally {
      waiter?.signal.dispose()
    }
  }

  /** `misfits`：已知放不下的前几次。提问只会越并越多，放不下就一直放不下，不随前一次的每个事件重新核对。 */
  private async settleEarlier(run: RunRecord, misfits: Set<string>): Promise<Blocked | 'ready' | 'ended'> {
    await this.deps.runs.releaseUnstoppedQuestions(tenantId, run.id)
    const current = await this.deps.runs.getRun(tenantId, run.id)
    if (!current || current.status !== 'queued' || current.currentAttemptId) return 'ended'
    let starting = false
    // 从最近的一次往前合并，遇到不能合并的就停：不越过中间的提问去并更早的，回答顺序不变。
    for (const earlier of (await this.deps.runs.listEarlierGroupQuestions(tenantId, run.id)).reverse()) {
      // 已经在停下的不挡住更早的，等它收尾即可。
      if (earlier.status === 'cancel_requested') continue
      if (!earlier.mergeable || misfits.has(earlier.id)) break
      if (!await this.fitsTogether(run, earlier.id)) {
        misfits.add(earlier.id)
        break
      }
      const outcome = await this.merge(run, earlier)
      starting = outcome === 'starting'
      if (outcome !== 'merged') break
    }
    // 停下的执行也要等它收尾：它的结果与状态都已写完，才轮到这一次。
    const [blocking] = await this.deps.runs.listEarlierGroupQuestions(tenantId, run.id)
    return blocking ? { waitForRunId: blocking.id, starting } : 'ready'
  }

  /**
   * 先标记再停止，时间线不会闪过“已停止”；没停下来时撤销标记，撤销时断线的由下一轮 `releaseUnstoppedQuestions` 清掉。
   * 后一次已被停止时标记不上，前一次不受影响。
   */
  private async merge(run: RunRecord, earlier: EarlierGroupQuestion): Promise<'merged' | 'starting' | 'tool_used'> {
    const { runs, runtime, operations } = this.deps
    if (!await runs.setSupersededBy(tenantId, earlier.id, run.id)) return 'starting'
    let outcome: 'cancelled' | 'tool_used' | 'not_running' = 'not_running'
    try {
      if (await runs.cancelQueuedRun(tenantId, earlier.id)) outcome = 'cancelled'
      else outcome = await runtime.cancelBeforeToolUse?.(earlier.id, run.requestedBy) ?? 'tool_used'
    } finally {
      if (outcome !== 'cancelled') await runs.setSupersededBy(tenantId, earlier.id, null)
    }
    if (outcome !== 'cancelled') return outcome === 'not_running' ? 'starting' : 'tool_used'
    // 停下还没写完时会再走到这里，只记一次。
    if (earlier.supersededByRunId === run.id) return 'merged'
    await operations?.appendAudit(run.requestedBy, 'run.superseded', earlier.id, 'success', `trace-${earlier.id}`, `连续提问，并入后一次执行 ${run.id}`)
    return 'merged'
  }

  /** 合并后仍在单次提问的上限内：文字、附件，引用最多一条。放不下时不合并，各自回答。 */
  private async fitsTogether(run: RunRecord, earlierId: string): Promise<boolean> {
    const { conversations, content } = this.deps
    const [own, earlier] = await Promise.all([conversations.getGroupQuestion(run.id), conversations.getGroupQuestion(earlierId)])
    if (!own || !earlier) return false
    if (own.textLength + earlier.textLength > maxQuestionLength) return false
    if (new Set([...own.quotedMessageIds, ...earlier.quotedMessageIds]).size > 1) return false
    if (!content || !own.fileIds.length || !earlier.fileIds.length) return true
    const fileIds = [...new Set([...earlier.fileIds, ...own.fileIds])]
    try {
      await content.prepareRuntimeFiles({ sessionId: run.sessionId!, userId: run.requestedBy, fileIds })
      return true
    } catch (error) {
      if (error instanceof RequestError) return false
      throw error
    }
  }
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal.aborted) return resolve()
    const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve() }
    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', done, { once: true })
  })
}
