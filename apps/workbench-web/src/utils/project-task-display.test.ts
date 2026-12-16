import { describe, expect, it } from 'vitest'

import type { ProjectTask } from '@/types/domain'
import {
  assignedTo,
  formatTaskDate,
  groupTasks,
  needsAttention,
  taskSecondary,
  taskTimePhrase,
} from './project-task-display'

const now = new Date(2026, 11, 11, 10, 0)

function task(overrides: Partial<ProjectTask> = {}): ProjectTask {
  return {
    id: 't',
    title: '任务',
    description: '',
    createdBy: { userId: 'u1', displayName: '林岚' },
    follower: { userId: 'u1', displayName: '林岚' },
    assignee: { type: 'agent', agentMemberId: 'wam-1', name: '助手' },
    status: 'in_progress',
    sessionId: 's',
    latestRunId: null,
    latestRunStatus: null,
    latestRunAt: null,
    schedule: { kind: 'manual', timezone: 'Asia/Shanghai' },
    scheduleState: 'active',
    scheduleReason: null,
    nextRunAt: null,
    inputFiles: [],
    deliverableFiles: [],
    completionNote: null,
    completedAt: null,
    progress: null,
    progressUpdatedAt: null,
    dueDate: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    allowedActions: [],
    ...overrides,
  }
}

const employee = { type: 'employee' as const, userId: 'u2', displayName: '周衡' }

describe('任务时间短语（TK-S1）', () => {
  it('定时任务写成执行规则，截止写日期，逾期写天数，已完成写完成日期', () => {
    expect(taskTimePhrase(task({ schedule: { kind: 'weekly', timezone: 'Asia/Shanghai', timeOfDay: '09:00', weekdays: [1, 2, 3, 4, 5] } }), now))
      .toEqual({ text: '工作日 09:00 执行', tone: 'muted', icon: 'repeat' })
    expect(taskTimePhrase(task({ assignee: employee, schedule: null, dueDate: '2026-12-18' }), now))
      .toEqual({ text: '12月18日 截止', tone: 'muted', icon: 'calendar' })
    expect(taskTimePhrase(task({ assignee: employee, schedule: null, dueDate: '2026-12-10' }), now))
      .toEqual({ text: '逾期 1 天', tone: 'danger', icon: 'calendar' })
    expect(taskTimePhrase(task({ status: 'done', completedAt: '2026-12-09T08:00:00.000Z' }), now)?.text).toBe('12月9日 完成')
    expect(taskTimePhrase(task(), now)).toBeNull()
  })

  it('定时暂停时去掉重复图标；跨年日期带年份', () => {
    // 定时暂停：重复图标保留但变灰。
    expect(taskTimePhrase(task({ schedule: { kind: 'daily', timezone: 'Asia/Shanghai', timeOfDay: '09:00' }, scheduleState: 'paused' }), now))
      .toEqual({ text: '每天 09:00 执行', tone: 'muted', icon: 'repeat', dimmed: true })
    expect(formatTaskDate('2027-01-05', now)).toBe('2027年1月5日')
  })

  it('逾期的定时任务显示逾期，而不是执行规则', () => {
    expect(taskTimePhrase(task({ schedule: { kind: 'daily', timezone: 'Asia/Shanghai', timeOfDay: '09:00' }, dueDate: '2026-12-08' }), now))
      .toEqual({ text: '逾期 3 天', tone: 'danger', icon: 'calendar' })
  })
})

describe('任务副信息（TK-S1）', () => {
  it('优先级：定时暂停 > 执行中 > 当前进展 > 上次失败；已完成显示完成说明', () => {
    const recurring = { kind: 'daily' as const, timezone: 'Asia/Shanghai', timeOfDay: '09:00' }
    expect(taskSecondary(task({ schedule: recurring, scheduleState: 'paused', scheduleReason: 'consecutive_failures', progress: '进展' }), now))
      .toEqual({ text: '连续失败 3 次，定时已暂停', tone: 'danger' })
    expect(taskSecondary(task({ latestRunStatus: 'running', latestRunAt: new Date(now.getTime() - 5 * 60_000).toISOString(), progress: '进展' }), now))
      .toEqual({ text: '正在执行，已 5 分钟', tone: 'active' })
    expect(taskSecondary(task({ latestRunStatus: 'queued', latestRunAt: new Date(now.getTime() - 20_000).toISOString() }), now)?.text).toBe('正在执行，刚开始')
    expect(taskSecondary(task({ latestRunStatus: 'running', latestRunAt: new Date(now.getTime() - 125 * 60_000).toISOString() }), now)?.text).toBe('正在执行，已 2 小时 5 分钟')
    expect(taskSecondary(task({ latestRunStatus: 'failed', progress: '进展' }), now)).toEqual({ text: '进展', tone: 'muted' })
    expect(taskSecondary(task({ latestRunStatus: 'failed', latestRunAt: '2026-12-10T09:40:00.000Z' }), now)?.text).toMatch(/^昨天 \d{2}:\d{2} 执行失败$/)
    expect(taskSecondary(task({ status: 'done', completionNote: '已交付', progress: '进展' }), now)).toEqual({ text: '已交付', tone: 'muted' })
    // 任务已完成（定时规则因此停止）不算需要处理。
    expect(taskSecondary(task({ schedule: recurring, scheduleState: 'stopped', scheduleReason: 'completed' }), now)).toBeNull()
  })
})

describe('分组与筛选（TK-S1）', () => {
  it('按 进行中 / 未开始 / 已完成 分组，空组不返回，组内需要处理的排在最前', () => {
    const groups = groupTasks([
      task({ id: 'a' }),
      task({ id: 'b', latestRunStatus: 'failed' }),
      task({ id: 'c', status: 'todo', assignee: employee, schedule: null, dueDate: '2026-12-01' }),
      task({ id: 'd', status: 'todo' }),
    ], now)
    expect(groups.map(group => [group.label, group.tasks.map(item => item.id)])).toEqual([
      ['进行中', ['b', 'a']],
      ['未开始', ['c', 'd']],
    ])
    expect(needsAttention(task({ status: 'done', latestRunStatus: 'failed' }), now)).toBe(false)
  })

  it('“我负责的”只匹配负责人是本人的员工任务', () => {
    expect(assignedTo(task({ assignee: employee }), 'u2')).toBe(true)
    expect(assignedTo(task(), 'u2')).toBe(false)
    expect(assignedTo(task({ assignee: employee }), null)).toBe(false)
  })
})
