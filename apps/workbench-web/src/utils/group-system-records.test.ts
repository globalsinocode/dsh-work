import { describe, expect, it } from 'vitest'

import { joinsSystemGroup, systemGroupSummary, type SystemTimelineItem } from './group-system-records'

function system(overrides: Partial<SystemTimelineItem> = {}): SystemTimelineItem {
  return {
    kind: 'system',
    id: 'a:1',
    at: '2026-12-10T08:11:00.000Z',
    activityKind: 'member_added',
    actorId: 'U1',
    actorName: '林岚',
    subjectName: '周航',
    safeMetadata: {},
    ...overrides,
  }
}

const created = system({ id: 'w:ws', activityKind: 'workspace_created', subjectName: null })

describe('群组系统消息合并（SM7、SM8）', () => {
  it('建群、添加成员与 Agent：同一操作人、5 分钟内可以合并', () => {
    expect(joinsSystemGroup(created, system())).toBe(true)
    expect(joinsSystemGroup(created, system({ activityKind: 'agent_member_added', at: '2026-12-10T08:16:00.000Z' }))).toBe(true)
  })

  it('超过 5 分钟、操作人不同、或不是这三种时不合并', () => {
    expect(joinsSystemGroup(created, system({ at: '2026-12-10T08:16:01.000Z' }))).toBe(false)
    expect(joinsSystemGroup(created, system({ actorId: 'U2' }))).toBe(false)
    expect(joinsSystemGroup(created, system({ activityKind: 'member_removed' }))).toBe(false)
    expect(joinsSystemGroup(system({ activityKind: 'workspace_archived' }), system())).toBe(false)
  })

  it('写明自动回复的“群助手 加入了群组”单独一行（GC-S5）', () => {
    const joined = system({ activityKind: 'agent_member_added', subjectName: '群助手', safeMetadata: { autoReplyMode: 'idle' } })
    expect(joinsSystemGroup(created, joined)).toBe(false)
    expect(joinsSystemGroup(joined, system())).toBe(false)
  })

  it('按操作人 id 区分重名的人；没有 id 的旧数据按名称', () => {
    expect(joinsSystemGroup(system({ actorId: 'U1' }), system({ actorId: 'U9', actorName: '林岚' }))).toBe(false)
    expect(joinsSystemGroup(system({ actorId: null }), system({ actorId: null }))).toBe(true)
  })
})

describe('合并行文案（SM1）', () => {
  it('建群并添加成员与多个 Agent', () => {
    expect(systemGroupSummary([
      created,
      system({ id: 'a:2', subjectName: '周航' }),
      system({ id: 'a:3', subjectName: '林夕' }),
      system({ id: 'a:4', activityKind: 'agent_member_added', subjectName: '群助手' }),
      system({ id: 'a:5', activityKind: 'agent_member_added', subjectName: '风险分析助手' }),
      system({ id: 'a:6', activityKind: 'agent_member_added', subjectName: '文件助手' }),
    ])).toBe('林岚 创建了群组，添加了 周航、林夕 和 群助手 等 3 个 Agent')
  })

  it('成员最多列 3 个名字，其余计入人数；一个 Agent 写出名称', () => {
    const members = ['周航', '林夕', '王五', '赵六'].map((name, index) => system({ id: `a:${index}`, subjectName: name }))
    expect(systemGroupSummary(members)).toBe('林岚 添加了 周航、林夕、王五 等 4 人')
    expect(systemGroupSummary([created, system({ activityKind: 'agent_member_added', subjectName: '群助手' })]))
      .toBe('林岚 创建了群组，添加了 Agent 群助手')
  })

  it('取不到名称的按人数计入', () => {
    expect(systemGroupSummary([system({ subjectName: null }), system({ subjectName: null })])).toBe('林岚 添加了 2 名成员')
    expect(systemGroupSummary([system({ subjectName: '周航' }), system({ subjectName: null })])).toBe('林岚 添加了 周航 等 2 人')
    expect(systemGroupSummary([
      system({ activityKind: 'agent_member_added', subjectName: null }),
      system({ activityKind: 'agent_member_added', subjectName: null }),
    ])).toBe('林岚 添加了 2 个 Agent')
  })
})
