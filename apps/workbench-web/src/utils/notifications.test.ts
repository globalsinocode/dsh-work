import { describe, expect, it } from 'vitest'

import type { UserNotification } from '@/types/domain'
import { notificationGlyph, notificationLocation, notificationPlainText, readOnGroupOpen } from './notifications'

function notification(overrides: Partial<UserNotification>): UserNotification {
  return {
    id: 'n', kind: 'mention', createdAt: new Date().toISOString(), read: false, visible: true,
    actor: null, workspace: null, objectName: null, detail: null, target: null, ...overrides,
  }
}

describe('notification text and destination (NC-S3)', () => {
  it('describes a paused or stopped schedule with its reason and opens the task', () => {
    const paused = notification({
      kind: 'task_schedule_stopped', objectName: '每日舆情汇总', workspace: { id: 'ws-1', name: '品牌舆情监测' },
      detail: { state: 'paused', reason: 'consecutive_failures' }, target: { type: 'project_task', id: 'ptask-1', sessionId: null },
    })
    expect(notificationPlainText(paused)).toBe('任务 「每日舆情汇总」 的定时执行已暂停：连续多次执行失败')
    expect(notificationLocation(paused)).toEqual({ name: 'collab-group-task', params: { id: 'ws-1', taskId: 'ptask-1' } })
    expect(notificationPlainText({ ...paused, detail: { state: 'stopped', reason: 'workspace_archived' } }))
      .toBe('任务 「每日舆情汇总」 的定时执行已停止：项目已归档')
  })

  it('names how a scheduled automation run did not succeed and opens its conversation', () => {
    const failed = notification({
      kind: 'automation_failed', objectName: '周一销售周报', workspace: { id: 'ws-personal', name: '我的空间' },
      detail: { outcome: 'failed' }, target: { type: 'automation', id: 'auto-1', sessionId: 'session-9' },
    })
    expect(notificationPlainText(failed)).toBe('定时任务 「周一销售周报」 本次执行失败')
    expect(notificationLocation(failed)).toEqual({ name: 'session-detail', params: { id: 'session-9' } })
    for (const [outcome, text] of [['skipped', '本次执行被跳过'], ['missed', '因服务停机错过了执行'], ['interrupted', '本次执行未能开始'], ['paused', '连续 3 次未能执行，已自动暂停']]) {
      expect(notificationPlainText({ ...failed, detail: { outcome: outcome! } })).toContain(text!)
    }
    // 没有对话（错过、未能开始）时打开定时任务页。
    expect(notificationLocation({ ...failed, target: { type: 'automation', id: 'auto-1', sessionId: null } })).toEqual({ path: '/automations' })
  })

  it('reports a Skill review result without the reason and opens the submitting conversation', () => {
    const approved = notification({
      kind: 'skill_review_result', objectName: '销售周报整理', actor: { id: 'admin', name: '管理员' },
      detail: { result: 'approved' }, target: { type: 'skill_submission', id: 'sub-1', sessionId: 'session-3' },
    })
    expect(notificationPlainText(approved)).toBe('你提交的 Skill 「销售周报整理」 已发布到 Skill 广场')
    expect(notificationPlainText({ ...approved, detail: { result: 'rejected' } })).toBe('你提交的 Skill 「销售周报整理」 未通过审核')
    expect(notificationLocation(approved)).toEqual({ name: 'session-detail', params: { id: 'session-3' } })
  })

  it('GC-S2：Agent 的回复、等待确认与执行失败写明 Agent 与群，打开群聊并定位到那次执行', () => {
    const replied = notification({
      kind: 'agent_replied', objectName: '定价助手', workspace: { id: 'ws-1', name: '新品报价' },
      target: { type: 'run', id: 'run-1', sessionId: 'session-1' },
    })
    expect(notificationPlainText(replied)).toBe('定价助手 在 「新品报价」 中回复了你')
    expect(notificationPlainText({ ...replied, kind: 'agent_waiting' })).toBe('定价助手 在 「新品报价」 中等你确认')
    expect(notificationPlainText({ ...replied, kind: 'agent_run_failed' })).toBe('定价助手 在 「新品报价」 中的执行没有完成')
    expect(notificationPlainText({ ...replied, objectName: null })).toBe('Agent 在 「新品报价」 中回复了你')
    expect((['agent_replied', 'agent_waiting', 'agent_run_failed'] as const).map(kind => notificationGlyph({ ...replied, kind }))).toEqual(['复', '问', '败'])
    expect(notificationLocation(replied)).toEqual({ name: 'collab-group-chat', params: { id: 'ws-1' }, query: { run: 'run-1' } })
    expect([replied, notification({ kind: 'mention' }), notification({ kind: 'task_assigned' })].map(readOnGroupOpen)).toEqual([true, true, false])
  })

  it('has no destination once the content is no longer visible', () => {
    expect(notificationLocation(notification({ kind: 'automation_failed', visible: false }))).toBeNull()
  })

  it('describes DingTalk binding changes by an administrator and opens personal settings › 钉钉', () => {
    const target = { type: 'dingtalk_binding' as const, id: 'binding-1', sessionId: null }
    const bound = notification({ kind: 'dingtalk_bound_by_admin', actor: { id: 'admin', name: '陈默' }, objectName: '赵宁', target })
    expect(notificationPlainText(bound)).toBe('管理员 陈默 已为你绑定钉钉账号（赵宁）；如果不是你本人的钉钉账号，请立即解除并联系管理员')
    expect(notificationLocation(bound)).toEqual({ path: '/settings', query: { section: 'dingtalk' } })
    const rebound = notification({ kind: 'dingtalk_binding_revoked', objectName: '赵宁', detail: { reason: 'rebound_to_other' }, target })
    expect(notificationPlainText(rebound)).toBe('你的钉钉绑定已由管理员改绑到其他员工（赵宁），钉钉内的登录已失效')
    expect(notificationPlainText({ ...rebound, detail: { reason: 'admin_unbind' } })).toBe('管理员已解除你的钉钉绑定（赵宁），钉钉内的登录已失效')
    expect(notificationPlainText(notification({ kind: 'dingtalk_bind_reminder', target }))).toContain('用账号密码登录一次即可绑定钉钉')
  })
})
