import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

import { describeWorkspaceActivity, type WorkspaceActivityKind } from '@/utils/workspace-activity-copy'
import type { WorkspaceActivityItem, WorkspaceFile } from '@/types/domain'
import { buildActivityDisplayItems, resolveActivityFileName } from './workspace-activity'

/** 服务端动态 kind 的闭合集合（迁移 0026，0088、0170、0171、0195 扩充），前端必须逐一给出可读文案。 */
const ALL_KINDS: WorkspaceActivityKind[] = [
  'member_added',
  'member_removed',
  'workspace_archived',
  'member_exit',
  'role_changed',
  'owner_transferred',
  'agent_member_added',
  'agent_member_removed',
  'file_uploaded',
  'file_removed',
  'file_version_added',
  'workspace_restored',
  'brief_updated',
  'auto_reply_changed',
  'project_task_created',
  'project_task_completed',
  'project_task_reassigned',
  'project_task_run_succeeded',
  'project_task_run_failed',
  'project_task_progress_updated',
]

function item(overrides: Partial<WorkspaceActivityItem> = {}): WorkspaceActivityItem {
  return {
    id: 'act-1',
    kind: 'file_uploaded',
    actorUserId: 'user/a',
    actorDisplayName: '林岚',
    objectType: 'file',
    objectId: 'wfile-secret-id',
    safeMetadata: {},
    occurredAt: '2026-09-10T08:00:00.000Z',
    ...overrides,
  }
}

const files: WorkspaceFile[] = [
  {
    id: 'file-object-1',
    logicalFileId: 'wfile-1',
    name: '库存明细.xlsx',
    type: 'XLSX',
    size: '12 KB',
    uploadedBy: '林岚',
    uploadedAt: '2026-09-10 08:00',
  },
]

describe('团队动态文案（design §2.9 / TW-08）', () => {
  it('群助手自动回复（GC-S5）：加入时写明会回复，开关与换档分别说明', () => {
    const joined = (safeMetadata: Record<string, unknown>) =>
      describeWorkspaceActivity({ kind: 'agent_member_added', actorDisplayName: '林岚', subjectDisplayName: '群助手', safeMetadata })
    expect(joined({ autoReplyMode: 'idle' })).toBe('群助手 加入了群组，没人回应的提问由它回复')
    expect(joined({ autoReplyMode: 'now' })).toBe('群助手 加入了群组，提问由它回复')
    expect(joined({})).toBe('林岚 添加了 Agent 群助手')
    const changed = (mode: string, previousMode: string) =>
      describeWorkspaceActivity({ kind: 'auto_reply_changed', actorDisplayName: '林岚', safeMetadata: { mode, previousMode } })
    expect(changed('off', 'now')).toBe('林岚 关闭了群助手自动回复')
    expect(changed('idle', 'off')).toBe('林岚 开启了群助手自动回复')
    expect(changed('now', 'idle')).toBe('林岚 把群助手自动回复改为“立即”')
  })

  it('全部 kind 都映射为非空且互不相同的描述', () => {
    const descriptions = ALL_KINDS.map(kind => describeWorkspaceActivity({ kind, actorDisplayName: '林岚' }))

    expect(descriptions.every(text => text.length > 0)).toBe(true)
    // 判别性：任何两种 kind 撞成同一句都会让用户分不清发生了什么。
    expect(new Set(descriptions).size).toBe(ALL_KINDS.length)
  })

  it('文件类动态解析不到名称时用中性占位，绝不把 objectId 当名称', () => {
    const text = describeWorkspaceActivity({ kind: 'file_uploaded', actorDisplayName: '林岚' })

    expect(text).toContain('一个文件')
    expect(text).not.toContain('wfile-secret-id')
  })

  it('文件类动态有名称时使用文件列表解析出的名称', () => {
    const text = describeWorkspaceActivity({
      kind: 'file_version_added',
      actorDisplayName: '林岚',
      safeMetadata: { versionNo: 3 },
      fileName: '库存明细.xlsx',
    })

    expect(text).toContain('库存明细.xlsx')
    expect(text).toContain('V3')
  })

  it('角色与版本号只取 safeMetadata 白名单字段，未知角色不渲染原始值', () => {
    const added = describeWorkspaceActivity({
      kind: 'member_added',
      actorDisplayName: '林岚',
      safeMetadata: { userId: 'user-secret', role: 'admin' },
    })
    expect(added).toContain('协管人')
    expect(added).not.toContain('user-secret')

    const changed = describeWorkspaceActivity({
      kind: 'role_changed',
      actorDisplayName: '林岚',
      safeMetadata: { userId: 'user-secret', from: 'member', to: 'viewer' },
    })
    expect(changed).toContain('只读成员')
    expect(changed).not.toContain('user-secret')
  })

  it('SM2：成员与 Agent 动态写出对象名称，取不到时用兜底文案', () => {
    const memberAdded = { kind: 'member_added' as const, actorDisplayName: '林岚', actorUserId: 'U1', safeMetadata: { userId: 'U2', role: 'member' } }
    expect(describeWorkspaceActivity({ ...memberAdded, subjectDisplayName: '周航' })).toBe('林岚 添加了 周航')
    expect(describeWorkspaceActivity(memberAdded)).toBe('林岚 添加了成员')
    expect(describeWorkspaceActivity({ ...memberAdded, safeMetadata: { userId: 'U2', role: 'admin' }, subjectDisplayName: '周航' }))
      .toBe('林岚 添加了 周航（协管人）')
    expect(describeWorkspaceActivity({ ...memberAdded, safeMetadata: { userId: 'U1', role: 'member' }, subjectDisplayName: '林岚' }))
      .toBe('林岚 加入了空间')
    expect(describeWorkspaceActivity({ kind: 'member_removed', actorDisplayName: '林岚', subjectDisplayName: '周航' })).toBe('林岚 移除了 周航')
    expect(describeWorkspaceActivity({ kind: 'owner_transferred', actorDisplayName: '林岚', subjectDisplayName: '周航' })).toBe('林岚 将创建人转交给 周航')
    expect(describeWorkspaceActivity({ kind: 'agent_member_added', actorDisplayName: '林岚', subjectDisplayName: '群助手' })).toBe('林岚 添加了 Agent 群助手')
    expect(describeWorkspaceActivity({ kind: 'agent_member_removed', actorDisplayName: '林岚', subjectDisplayName: '群助手' })).toBe('林岚 移除了 Agent 群助手')
    expect(describeWorkspaceActivity({ kind: 'agent_member_added', actorDisplayName: '林岚', subjectDisplayName: '  ' })).toBe('林岚 添加了 Agent 成员')
    expect(describeWorkspaceActivity({ kind: 'member_removed', actorDisplayName: '林岚', subjectDisplayName: '名'.repeat(50) })).toBe(`林岚 移除了 ${'名'.repeat(40)}…`)
  })

  it('展示项带上对象名称与操作人 id', () => {
    const [row] = buildActivityDisplayItems([item({ kind: 'member_added', objectType: 'member', subjectDisplayName: '周航' })], files)
    expect(row?.subjectDisplayName).toBe('周航')
    expect(row?.actorUserId).toBe('user/a')
    expect(describeWorkspaceActivity(row!)).toBe('林岚 添加了 周航')
  })

  it('缺少演员名称时使用中性称谓而不是 id', () => {
    const text = describeWorkspaceActivity({ kind: 'member_removed', actorDisplayName: '' })

    expect(text).toContain('某位成员')
    expect(text).not.toContain('user/a')
  })

  it('演员名是契约外的非字符串时不得抛错（评审 P2-2：一条坏数据掀翻整块右栏）', () => {
    for (const actor of [null, undefined, 42, { name: 'x' }, ['林岚']]) {
      const text = describeWorkspaceActivity({
        kind: 'member_removed',
        actorDisplayName: actor as unknown as string,
      })
      expect(text).toContain('某位成员')
    }
  })

  it('越界 kind 也要给一句中性文案，不得渲染空白行', () => {
    const text = describeWorkspaceActivity({
      kind: 'message_sent' as never,
      actorDisplayName: '林岚',
    })
    expect(text.length).toBeGreaterThan(0)
    expect(text).toContain('林岚')
  })

  it('版本号只接受正整数：1e21 / -1 / 超长数字串都降级为不带版本号的文案', () => {
    for (const versionNo of [1e21, -1, 0, 2.5, '1e2', '9'.repeat(10000)]) {
      const text = describeWorkspaceActivity({
        kind: 'file_version_added',
        actorDisplayName: '林岚',
        safeMetadata: { versionNo },
      })
      expect(text).not.toContain('e+')
      expect(text.length).toBeLessThan(120)
      expect(text).toContain('新版本')
    }
    expect(describeWorkspaceActivity({
      kind: 'file_version_added',
      actorDisplayName: '林岚',
      safeMetadata: { versionNo: 3 },
    })).toContain('V3')
  })
})

describe('任务类动态文案', () => {
  it('带任务标题、负责人与 Agent 名', () => {
    expect(describeWorkspaceActivity({
      kind: 'project_task_reassigned', actorDisplayName: '林岚', taskTitle: '核对库存',
      safeMetadata: { assigneeType: 'agent', assigneeName: '研究助手' },
    })).toBe('林岚 把任务“核对库存”改派给 研究助手')
    expect(describeWorkspaceActivity({
      kind: 'project_task_run_succeeded', actorDisplayName: '林岚', taskTitle: '核对库存',
      safeMetadata: { agentName: '研究助手' },
    })).toBe('研究助手 完成了任务“核对库存”的一次执行')
    expect(describeWorkspaceActivity({
      kind: 'project_task_run_failed', actorDisplayName: '林岚', taskTitle: '核对库存',
      safeMetadata: { agentName: '研究助手' },
    })).toBe('研究助手 执行任务“核对库存”失败')
    expect(describeWorkspaceActivity({
      kind: 'project_task_run_succeeded', actorDisplayName: '林岚', taskTitle: '核对库存',
      safeMetadata: { agentName: '研究助手', progressUpdated: true },
    })).toBe('研究助手 完成了任务“核对库存”的一次执行，进展已更新')
    expect(describeWorkspaceActivity({ kind: 'project_task_progress_updated', actorDisplayName: '林岚', taskTitle: '核对库存' }))
      .toBe('林岚 更新了任务“核对库存”的进展')
    expect(describeWorkspaceActivity({ kind: 'project_task_completed', actorDisplayName: '林岚', taskTitle: '核对库存' }))
      .toBe('林岚 完成了任务“核对库存”')
    expect(describeWorkspaceActivity({
      kind: 'project_task_completed', actorDisplayName: '林岚', taskTitle: '核对库存',
      safeMetadata: { agentJudged: true, viaAgentName: '研究助手' },
    })).toBe('研究助手 判断任务“核对库存”已完成')
  })

  it('任务已移除或名称越界时降级为中性文案', () => {
    expect(describeWorkspaceActivity({
      kind: 'project_task_run_failed', actorDisplayName: '林岚', taskTitle: null, safeMetadata: { agentName: 42 },
    })).toBe('Agent 的一次任务执行失败')
  })
})

describe('团队动态 kind 集合与服务端契约一致', () => {
  it('前端 kind 集合与最新迁移（0195）的 CHECK 约束逐一相等', () => {
    // 判别性：任何一侧加了新 kind 而另一侧没跟上，这条用例都会红——避免只靠
    // 「两处联合类型长得一样」这种人工同步。
    const sql = readFileSync(findMigration('0195_group_auto_reply.sql'), 'utf8')
    const check = sql.match(/workspace_activity_events_kind_check\s+check\s*\(kind\s+in\s*\(([\s\S]*?)\)\)/i)
    expect(check).not.toBeNull()
    const serverKinds = [...check![1]!.matchAll(/'([a-z_]+)'/g)].map(match => match[1]!).sort()

    expect(serverKinds).toEqual([...ALL_KINDS].sort())
  })
})

/** 从当前工作目录向上找迁移文件（vitest 的 cwd 是包目录，也兼容仓库根目录运行）。 */
function findMigration(name: string): string {
  let directory = process.cwd()
  for (let depth = 0; depth < 6; depth += 1) {
    const candidate = resolve(directory, `server/migrations/${name}`)
    if (existsSync(candidate)) return candidate
    directory = resolve(directory, '..')
  }
  throw new Error(`未找到迁移 ${name}：无法校验 kind 契约`)
}

describe('团队动态展示项装配', () => {
  it('按 logicalFileId 解析文件名，解析不到时保留中性占位', () => {
    expect(resolveActivityFileName('wfile-1', files)).toBe('库存明细.xlsx')
    expect(resolveActivityFileName('wfile-unknown', files)).toBeUndefined()

    const [resolved] = buildActivityDisplayItems([item({ objectId: 'wfile-1' })], files)
    expect(resolved?.fileName).toBe('库存明细.xlsx')

    const [unresolved] = buildActivityDisplayItems([item({ objectId: 'wfile-unknown' })], [])
    expect(unresolved?.fileName).toBeUndefined()
    // 装配出的展示项不得把 objectId 当成名称带出来。
    const text = describeWorkspaceActivity({
      kind: unresolved!.kind,
      actorDisplayName: unresolved!.actorDisplayName,
      safeMetadata: unresolved!.safeMetadata,
      fileName: unresolved!.fileName,
    })
    expect(text).not.toContain('wfile-unknown')
  })

  it('兼容以 file_objects.id 为 objectId 的历史移除动态', () => {
    expect(resolveActivityFileName('file-object-1', files)).toBe('库存明细.xlsx')
  })

  it('items 越界（非数组）时返回空列表，而不是在渲染期抛错', () => {
    expect(buildActivityDisplayItems(undefined as unknown as never[], files)).toEqual([])
    expect(buildActivityDisplayItems('nope' as unknown as never[], files)).toEqual([])
  })

  it('同一次 Agent 执行连续新建的任务合为一条“经 群助手 新建了 N 个任务”', () => {
    const created = (id: string, runId: string | undefined) => item({
      id, kind: 'project_task_created', objectType: 'project_task', objectId: id, taskTitle: `任务${id}`,
      safeMetadata: { assigneeType: 'employee', ...(runId ? { viaRunId: runId, viaAgentName: '群助手' } : {}) },
    })
    const rows = buildActivityDisplayItems([
      created('t3', 'run-1'), created('t2', 'run-1'), created('t1', 'run-1'), created('t0', undefined),
    ], files)
    expect(rows).toHaveLength(2)
    expect(rows[0]!.safeMetadata['batchCount']).toBe(3)
    expect(rows[0]!.taskTitle).toBeUndefined()
    expect(describeWorkspaceActivity({ ...rows[0]!, actorDisplayName: '周衡' })).toBe('周衡 经 群助手 新建了 3 个任务')
    expect(describeWorkspaceActivity(rows[1]!)).toContain('任务t0')
  })

  it('展示项带上原始 ISO 时间，供 <time datetime> 使用', () => {
    const [row] = buildActivityDisplayItems([item({})], files)
    expect(row?.occurredAt).toBe('2026-09-10T08:00:00.000Z')
  })

  it('只为文件类动态解析名称，并生成时间文案', () => {
    const [member] = buildActivityDisplayItems(
      [item({ kind: 'member_added', objectType: 'member', objectId: 'user/a' })],
      files,
    )
    expect(member?.fileName).toBeUndefined()
    expect(member?.time).toBeTruthy()
    expect(member?.time).not.toBe('2026-09-10T08:00:00.000Z')
  })
})
