import { describe, expect, it } from 'vitest'

import type { ProjectTaskEvent, SessionThread } from '@/types/domain'
import { buildTaskTimeline, describeRunRecord, describeTaskEvent, scheduledRunIdsOf } from './task-conversation-timeline'

const actor: ProjectTaskEvent['actor'] = { userId: 'U1', displayName: '张三' }
function event(partial: Partial<ProjectTaskEvent>): ProjectTaskEvent {
  return { id: 'e1', kind: 'status_changed', actor, metadata: {}, createdAt: '2026-01-01T00:00:05Z', sessionId: null, ...partial } as ProjectTaskEvent
}

describe('task conversation timeline', () => {
  const thread = {
    sessionId: 's1',
    messages: [
      { id: 'm1', role: 'user', content: '请处理', runId: 'r1', sentAt: '2026-01-01T00:00:00Z' },
      { id: 'm2', role: 'assistant', content: '完成', runId: 'r1', sentAt: '2026-01-01T00:00:10Z' },
      { id: 'm3', role: 'user', content: '定时提示', runId: 'r2', sentAt: '2026-01-01T00:00:20Z' },
      { id: 'm4', role: 'assistant', content: '无变化', runId: 'r2', sentAt: '2026-01-01T00:00:21Z' },
    ],
    runs: [
      { runId: 'r1', status: 'succeeded', requesterName: '张三', createdAt: '2026-01-01T00:00:01Z' },
      { runId: 'r2', status: 'succeeded', requesterName: '张三', createdAt: '2026-01-01T00:00:20Z' },
    ],
  } as unknown as SessionThread

  it('places runs after their message, folds quiet scheduled replies and inserts events by time', () => {
    const events = [event({ id: 'sched', kind: 'scheduled_run', metadata: { runId: 'r2' } }), event({ id: 'e1', metadata: { to: 'in_progress' } })]
    const scheduled = scheduledRunIdsOf(events)
    const items = buildTaskTimeline(thread, events, scheduled)
    expect(items.map(item => item.key)).toEqual(['m1', 'run-r1', 'e1', 'm2', 'run-r2', 'm4'])
    expect(items.find(item => item.key === 'm4')).toMatchObject({ quiet: true })
  })

  it('describes run records and task events', () => {
    expect(describeRunRecord(thread.runs[0]!, { scheduled: false, agentLabel: '助理' })).toBe('张三 交给 助理 执行 · 执行完成')
    expect(describeRunRecord(thread.runs[1]!, { scheduled: true, agentLabel: '助理' })).toBe('定时执行 · 执行完成')
    expect(describeTaskEvent(event({ metadata: { to: 'done' } }))).toBe('张三 将状态改为已完成')
    expect(describeTaskEvent(event({ kind: 'follower_changed', metadata: { followerName: '李四' } }))).toBe('张三 将跟进人改为李四')
    expect(describeTaskEvent(event({ kind: 'completed', metadata: { agentJudged: true, via: { agentMemberId: 'wam-1', agentName: '分析助手', runId: 'run-1' } } }))).toBe('分析助手 判断任务已完成')
    expect(describeTaskEvent(event({ kind: 'execution_missed', metadata: { count: 2 } }))).toBe('错过 2 次定时执行（服务未运行），不补跑')
    expect(describeTaskEvent(event({ kind: 'execution_skipped', metadata: { reason: 'busy', retryOf: 'run-1' } })))
      .toBe('服务重启中断的定时执行未能重试：上一次执行尚未结束')
  })
})
