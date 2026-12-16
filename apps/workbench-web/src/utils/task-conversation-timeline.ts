import type { ProjectTaskEvent, SessionThread, SessionThreadMessage } from '@/types/domain'
import { scheduleLabel, scheduleReasonLabel } from '@/utils/project-task-schedule'

/** 项目任务对话（D37）的时间线：消息、每次执行的记录与任务事件，以及它们的文案。 */

export const ACTIVE_RUN_STATUSES = ['queued', 'running', 'awaiting_approval', 'waiting', 'cancel_requested']

const runStatusLabels: Record<string, string> = {
  queued: '排队中',
  running: '执行中',
  waiting: '等待中',
  awaiting_approval: '等待确认',
  cancel_requested: '正在停止',
  succeeded: '执行完成',
  failed: '执行失败',
  cancelled: '已停止',
}
const taskStatusLabels: Record<string, string> = { todo: '未开始', in_progress: '进行中', done: '已完成' }

export type SessionRunRecord = SessionThread['runs'][number]
export type TimelineItem =
  | { kind: 'message'; key: string; at: string; message: SessionThreadMessage; quiet?: boolean }
  | { kind: 'run'; key: string; at: string; run: SessionRunRecord }
  | { kind: 'event'; key: string; at: string; event: ProjectTaskEvent }

/** S4：定时执行发起的 Run（由 scheduled_run 事件登记）。 */
export function scheduledRunIdsOf(events: readonly ProjectTaskEvent[]): Set<string> {
  return new Set(events
    .filter(event => event.kind === 'scheduled_run' && event.metadata.runId)
    .map(event => String(event.metadata.runId)))
}

/**
 * 消息按原顺序；每次执行的记录紧跟在发起它的那条消息之后；其余执行记录与
 * 任务事件（员工任务的状态推进、完成、改派）按时间插入。
 */
export function buildTaskTimeline(thread: SessionThread, events: readonly ProjectTaskEvent[], scheduled: ReadonlySet<string>): TimelineItem[] {
  const runs = new Map(thread.runs.map(run => [run.runId, run]))
  const placed = new Set<string>()
  const items: TimelineItem[] = []
  for (const message of thread.messages) {
    // 定时执行的固定提示不是成员发言，由“定时执行”记录代替；没有新进展的回复折叠为一行。
    if (message.role === 'user' && message.runId && scheduled.has(message.runId)) continue
    const quiet = message.role !== 'user' && Boolean(message.runId && scheduled.has(message.runId))
      && message.content.trim().startsWith('无变化')
    items.push({ kind: 'message', key: message.id, at: message.sentAt ?? '', message, quiet })
    const run = message.role === 'user' && message.runId ? runs.get(message.runId) : undefined
    if (run && !placed.has(run.runId)) {
      placed.add(run.runId)
      items.push({ kind: 'run', key: `run-${run.runId}`, at: run.createdAt, run })
    }
  }
  const extras: TimelineItem[] = [
    ...thread.runs.filter(run => !placed.has(run.runId))
      .map(run => ({ kind: 'run' as const, key: `run-${run.runId}`, at: run.createdAt, run })),
    ...events
      .filter(event => event.kind !== 'scheduled_run')
      .filter(event => !event.sessionId || event.sessionId === thread.sessionId)
      .map(event => ({ kind: 'event' as const, key: event.id, at: event.createdAt, event })),
  ].sort((left, right) => left.at.localeCompare(right.at))
  for (const extra of extras) {
    const index = items.findIndex(item => item.at !== '' && item.at > extra.at)
    if (index < 0) items.push(extra)
    else items.splice(index, 0, extra)
  }
  return items
}

export function describeRunRecord(run: SessionRunRecord, context: { scheduled: boolean; agentLabel: string }) {
  const status = runStatusLabels[run.status] ?? run.status
  const stopped = run.status === 'cancelled' && run.stoppedByName ? `（${run.stoppedByName} 停止）` : ''
  if (context.scheduled) return `定时执行 · ${status}${stopped}`
  return `${run.requesterName} 交给 ${context.agentLabel} 执行 · ${status}${stopped}`
}

export function runRecordTone(run: SessionRunRecord) {
  if (run.status === 'succeeded') return 'success'
  if (run.status === 'failed') return 'danger'
  if (ACTIVE_RUN_STATUSES.includes(run.status)) return 'active'
  return 'muted'
}

function viaSuffix(event: ProjectTaskEvent) {
  const name = event.metadata.via?.agentName
  return name ? ` · 经 ${name}` : ''
}

export function describeTaskEvent(event: ProjectTaskEvent) {
  if (event.kind === 'completed' && event.metadata.agentJudged && event.metadata.via?.agentName) {
    return `${event.metadata.via.agentName} 判断任务已完成`
  }
  if (event.kind === 'completed') return `${event.actor.displayName} 标记完成${viaSuffix(event)}`
  // S4：执行规则与定时执行的系统记录；定时类记录的 actor 只是归因人，不展示。
  if (event.kind === 'schedule_changed') return `${event.actor.displayName} 将执行规则改为${scheduleLabel(event.metadata.schedule ?? null)}`
  if (event.kind === 'schedule_resumed') return `${event.actor.displayName} 恢复了定时执行`
  if (event.kind === 'schedule_paused') return `定时执行已暂停：${scheduleReasonLabel(event.metadata.reason ?? null)}`
  if (event.kind === 'schedule_stopped') return `定时执行已停止：${scheduleReasonLabel(event.metadata.reason ?? null)}`
  if (event.kind === 'execution_skipped') {
    const prefix = event.metadata.retryOf ? '服务重启中断的定时执行未能重试' : '定时执行跳过'
    return event.metadata.reason === 'busy' ? `${prefix}：上一次执行尚未结束` : `${prefix}：未能受理，下次到点再试`
  }
  if (event.kind === 'execution_missed') return `错过 ${event.metadata.count ?? 1} 次定时执行（服务未运行），不补跑`
  if (event.kind === 'progress_updated') {
    const progress = `“${event.metadata.progress ?? ''}”`
    return event.metadata.auto ? `当前进展更新为${progress}` : `${event.actor.displayName} 将当前进展更新为${progress}`
  }
  if (event.kind === 'follower_changed') return `${event.actor.displayName} 将跟进人改为${event.metadata.followerName ?? ''}`
  if (event.kind === 'edited') return `${event.actor.displayName} 修改了任务${viaSuffix(event)}`
  if (event.kind === 'reassigned') {
    return `${event.actor.displayName} 将负责人从 ${event.metadata.from || '—'} 改为 ${event.metadata.to || '—'}${viaSuffix(event)}`
  }
  const to = taskStatusLabels[event.metadata.to ?? ''] ?? event.metadata.to ?? ''
  return event.metadata.auto
    ? `${event.actor.displayName} 更新了进度，任务进入${to}${viaSuffix(event)}`
    : `${event.actor.displayName} 将状态改为${to}${viaSuffix(event)}`
}

export function formatTimelineTime(value: string) {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
}
