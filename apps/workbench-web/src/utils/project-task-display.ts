import type { ProjectTask, ProjectTaskStatus } from '@/types/domain'
import { formatRunMoment, isActiveRunStatus, scheduleLabel, scheduleReasonLabel } from '@/utils/project-task-schedule'

/**
 * TK-S1：任务列表与任务详情的展示规则（docs/development/feature-rules.md 3.9）。
 * 时间写成自述短语（“工作日 09:00 执行”“12月18日 截止”“逾期 1 天”），副信息只取一条。
 */

export const taskStatusLabels: Record<ProjectTaskStatus, string> = {
  todo: '未开始',
  in_progress: '进行中',
  done: '已完成',
}

/** 列表分组顺序：进行中 → 未开始 → 已完成。 */
export const taskGroupOrder: ProjectTaskStatus[] = ['in_progress', 'todo', 'done']

export type TaskTone = 'muted' | 'danger' | 'active' | 'success'

export interface TaskPhrase {
  text: string
  tone: TaskTone
  icon: 'repeat' | 'calendar' | 'check'
  /** 定时暂停或停止：重复图标变灰。 */
  dimmed?: boolean
}

export interface TaskSecondary {
  text: string
  tone: TaskTone
}

function dayStart(value: Date): number {
  return new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime()
}

/** 截止日期（YYYY-MM-DD，本地日期）比今天晚几天；负数表示已过。 */
export function daysUntil(dueDate: string, now = new Date()): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dueDate)
  if (!match) return null
  const due = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
  return Math.round((due.getTime() - dayStart(now)) / 86_400_000)
}

/** “12月18日”；跨年时带年份。 */
export function formatTaskDate(value: string | Date, now = new Date()): string {
  const date = typeof value === 'string'
    ? (/^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T00:00:00`) : new Date(value))
    : value
  if (Number.isNaN(date.getTime())) return ''
  const label = `${date.getMonth() + 1}月${date.getDate()}日`
  return date.getFullYear() === now.getFullYear() ? label : `${date.getFullYear()}年${label}`
}

/** 有定时执行规则的 Agent 任务（不含“手动”）。 */
export function hasRecurringSchedule(task: ProjectTask): boolean {
  return task.assignee.type === 'agent' && Boolean(task.schedule) && task.schedule?.kind !== 'manual'
}

/** 定时执行因故暂停，或非完成原因停止（需要人出手）。 */
export function scheduleHalted(task: ProjectTask): boolean {
  if (!hasRecurringSchedule(task)) return false
  return task.scheduleState === 'paused'
    || (task.scheduleState === 'stopped' && task.scheduleReason !== 'completed')
}

export function isOverdue(task: ProjectTask, now = new Date()): boolean {
  if (task.status === 'done' || !task.dueDate) return false
  const days = daysUntil(task.dueDate, now)
  return days !== null && days < 0
}

export function isRunning(task: ProjectTask): boolean {
  return task.assignee.type === 'agent' && isActiveRunStatus(task.latestRunStatus)
}

export function lastRunFailed(task: ProjectTask): boolean {
  return task.assignee.type === 'agent' && task.latestRunStatus === 'failed'
}

/** 组内排在最前：定时暂停 / 停止、上次执行失败、逾期。 */
export function needsAttention(task: ProjectTask, now = new Date()): boolean {
  if (task.status === 'done') return false
  return scheduleHalted(task) || lastRunFailed(task) || isOverdue(task, now)
}

/** 列表行与详情共用的时间短语：执行规则、截止或完成日期。 */
export function taskTimePhrase(task: ProjectTask, now = new Date()): TaskPhrase | null {
  if (task.status === 'done') {
    return task.completedAt ? { text: `${formatTaskDate(task.completedAt, now)} 完成`, tone: 'muted', icon: 'check' } : null
  }
  const days = task.dueDate ? daysUntil(task.dueDate, now) : null
  // 逾期优先于执行规则：定时任务过了截止日期同样要看得出逾期。
  if (days !== null && days < 0) return { text: `逾期 ${-days} 天`, tone: 'danger', icon: 'calendar' }
  if (hasRecurringSchedule(task)) {
    const phrase: TaskPhrase = { text: `${scheduleLabel(task.schedule)} 执行`, tone: 'muted', icon: 'repeat' }
    return task.scheduleState === 'active' ? phrase : { ...phrase, dimmed: true }
  }
  if (task.dueDate) return { text: `${formatTaskDate(task.dueDate, now)} 截止`, tone: 'muted', icon: 'calendar' }
  return null
}

/** 标题下唯一一行副信息：定时暂停 > 执行中 > 当前进展 > 上次失败；已完成显示完成说明。 */
export function taskSecondary(task: ProjectTask, now = new Date()): TaskSecondary | null {
  if (task.status === 'done') return task.completionNote ? { text: task.completionNote, tone: 'muted' } : null
  if (scheduleHalted(task)) {
    const reason = scheduleReasonLabel(task.scheduleReason)
    const state = task.scheduleState === 'paused' ? '定时已暂停' : '定时已停止'
    return { text: reason ? `${reason}，${state}` : state, tone: 'danger' }
  }
  if (isRunning(task)) return { text: runningText(task.latestRunAt, now), tone: 'active' }
  if (task.progress) return { text: task.progress, tone: 'muted' }
  if (lastRunFailed(task)) {
    const moment = formatRunMoment(task.latestRunAt, now)
    return { text: moment ? `${moment} 执行失败` : '上次执行失败', tone: 'danger' }
  }
  return null
}

/** “正在执行，已 5 分钟”；不到 1 分钟为“刚开始”，没有开始时间时只写“正在执行”。 */
export function runningText(startedAt: string | null, now = new Date()): string {
  const start = startedAt ? new Date(startedAt).getTime() : Number.NaN
  if (Number.isNaN(start)) return '正在执行'
  const minutes = Math.floor(Math.max(0, now.getTime() - start) / 60_000)
  if (minutes < 1) return '正在执行，刚开始'
  if (minutes < 60) return `正在执行，已 ${minutes} 分钟`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return `正在执行，已 ${hours} 小时${rest ? ` ${rest} 分钟` : ''}`
}

export interface TaskGroup {
  status: ProjectTaskStatus
  label: string
  tasks: ProjectTask[]
}

/** 按状态分组；组内需要人出手的排在最前，其余保持服务端顺序。空组不返回。 */
export function groupTasks(tasks: ProjectTask[], now = new Date()): TaskGroup[] {
  return taskGroupOrder
    .map(status => {
      const items = tasks.filter(task => task.status === status)
      const flagged = items.filter(task => needsAttention(task, now))
      const rest = items.filter(task => !needsAttention(task, now))
      return { status, label: taskStatusLabels[status], tasks: [...flagged, ...rest] }
    })
    .filter(group => group.tasks.length > 0)
}

/** “我负责的”：负责人是本人的员工任务。 */
export function assignedTo(task: ProjectTask, userId: string | null | undefined): boolean {
  return Boolean(userId) && task.assignee.type === 'employee' && task.assignee.userId === userId
}
