import type { WorkspaceTimelineItem } from '@/types/domain'
import { nameValue } from './workspace-activity-copy'

/**
 * 群组对话的系统消息合并（docs/development/feature-rules.md 3.7，SM1、SM7、SM8）。
 *
 * 建群、添加成员、添加 Agent 这三种系统消息，在中间没有其他条目、操作人相同、
 * 且与该组第一条相隔不超过 5 分钟时合为一行，如
 * “林岚 创建了群组，添加了 周航、林夕 和 群助手 等 3 个 Agent”。其他种类各占一行；写明自动回复的
 * “群助手 加入了群组”也单独一行（GC-S5）。
 */
export type SystemTimelineItem = Extract<WorkspaceTimelineItem, { kind: 'system' }>

const MERGEABLE_KINDS = new Set(['workspace_created', 'member_added', 'agent_member_added'])
const MERGE_WINDOW_MS = 5 * 60_000
const MAX_LISTED_MEMBERS = 3

/** 操作人：按 id 区分重名的两个人；没有 id 的旧数据退回按名称。 */
function actorKey(item: SystemTimelineItem) {
  return item.actorId ? `id:${item.actorId}` : `name:${item.actorName}`
}

function isMergeable(item: SystemTimelineItem) {
  return MERGEABLE_KINDS.has(item.activityKind) && !item.safeMetadata['autoReplyMode']
}

/** `next` 能否并入以 `first` 开头的一组（调用方保证两者之间没有其他条目）。 */
export function joinsSystemGroup(first: SystemTimelineItem, next: SystemTimelineItem): boolean {
  if (!isMergeable(first) || !isMergeable(next)) return false
  if (actorKey(first) !== actorKey(next)) return false
  const gap = Date.parse(next.at) - Date.parse(first.at)
  return Number.isFinite(gap) && gap >= 0 && gap <= MERGE_WINDOW_MS
}

function uniqueNames(entries: SystemTimelineItem[]) {
  return [...new Set(entries.flatMap(entry => nameValue(entry.subjectName) ?? []))]
}

function membersPhrase(entries: SystemTimelineItem[]) {
  if (!entries.length) return ''
  const names = uniqueNames(entries).slice(0, MAX_LISTED_MEMBERS)
  if (!names.length) return `${entries.length} 名成员`
  return names.length === entries.length ? names.join('、') : `${names.join('、')} 等 ${entries.length} 人`
}

function agentsPhrase(entries: SystemTimelineItem[]) {
  if (!entries.length) return ''
  const [name] = uniqueNames(entries)
  if (entries.length === 1) return name ? `Agent ${name}` : '1 个 Agent'
  return name ? `${name} 等 ${entries.length} 个 Agent` : `${entries.length} 个 Agent`
}

/** 合并行的文案（不含时间）。 */
export function systemGroupSummary(entries: SystemTimelineItem[]): string {
  const actor = entries[0]?.actorName?.trim() || '某位成员'
  const parts: string[] = []
  if (entries.some(entry => entry.activityKind === 'workspace_created')) parts.push('创建了群组')
  const added = [
    membersPhrase(entries.filter(entry => entry.activityKind === 'member_added')),
    agentsPhrase(entries.filter(entry => entry.activityKind === 'agent_member_added')),
  ].filter(Boolean).join(' 和 ')
  if (added) parts.push(`添加了 ${added}`)
  return `${actor} ${parts.join('，')}`
}
