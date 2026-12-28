import { invalidRequest } from '../../../domain/request-errors.ts'

/**
 * 协作模式的对话对象（项目空间方案 12.6，D24～D26）：列表的一行是一个对话对象——与某个
 * AI 同事的单聊（本人的个人会话按 Agent 聚合）或一个群组（本人所在的项目空间）——而不是
 * 一个 Session。只读取本人可读的内容；续写与开启会话仍走既有 createSession / startRun。
 */

export type ConversationTargetType = 'agent' | 'group'

export interface ConversationMessagePreview {
  role: 'user' | 'assistant'
  /** 人员消息为发送者姓名，Agent 回复为 Agent 名称。 */
  authorName: string
  /** 截断后的纯文本，最长 120 字。 */
  text: string
  sentAt: string
}

export interface ConversationTarget {
  type: ConversationTargetType
  /** 单聊为 Agent ID，群组为项目空间 ID。 */
  id: string
  name: string
  /** 单聊：AI 同事的岗位说明；群组：空间说明。 */
  description: string
  /** 头像拼图用的名称（群组为最多 4 位员工），单聊为 AI 同事名称。 */
  avatarNames: string[]
  lastMessage: ConversationMessagePreview | null
  lastActiveAt: string
  /** 单聊：AI 同事当前是否可用（不可用时历史仍可读）；群组恒为 true。 */
  available: boolean
  /** 已读位置之后他人发送的消息数（本人发送的不计），最多计到 `unreadCountCap`（S5e）。 */
  unreadCount: number
  /** 群组已按空间静音（3.7）：未读照常计数，列表以弱化样式显示；单聊恒为 false。 */
  muted: boolean
  /** D38：群组中有 @ 本人的未读提醒（不受静音影响）；单聊恒为 false。 */
  mentioned: boolean
  /** GC-S2：群组中有本人未读的 Agent 执行结果通知（已回复、等待确认、失败）；单聊恒为 false。 */
  agentNotice: boolean
  /** 对话删除：本人与这位 AI 同事有运行在途的对话（此时不能删除全部对话）；群组恒为 false。 */
  hasActiveRun: boolean
}

export const unreadCountCap = 100

export interface ConversationReadState {
  type: ConversationTargetType
  id: string
  lastReadAt: string
}

/** D38：本人未读 @ 提醒，按空间与讨论汇总（只含本人当前可读的项目空间）。 */
export interface MentionSummary {
  workspaceId: string
  sessionId: string
  count: number
  latestAt: string
}

export interface ConversationTargetPage {
  items: ConversationTarget[]
  nextCursor: string | null
}

export interface AgentConversationSegment {
  sessionId: string
  title: string
  createdAt: string
  lastActiveAt: string
  /** 会话固定的 Agent 版本号（一个 Session 固定一个 Agent 版本）。 */
  agentVersion: string
  runCount: number
  latestRun: { id: string; status: string } | null
}

export interface AgentConversation {
  agent: {
    id: string
    name: string
    description: string
    /** 当前发布版本号；AI 同事已不可用时为最近一次对话使用的版本。 */
    version: string
    available: boolean
  }
  items: AgentConversationSegment[]
  nextCursor: string | null
  /**
   * 发送消息时续写的会话：只有最近一段会话且其 Agent 版本等于当前版本时给出；
   * null 表示发送时由平台开启新会话（首次对话、版本已变化），AI 同事不可用时不能发送。
   */
  continueSessionId: string | null
}

export type ConversationLocation =
  | { type: 'agent'; agentId: string; sessionId: string }
  | { type: 'group'; workspaceId: string; sessionId: string }

export interface ConversationTargetStore {
  listTargets(input: { userId: string; roleIds: string[]; query?: string; cursor?: string; limit?: number }): Promise<ConversationTargetPage>
  getAgentConversation(input: { userId: string; roleIds: string[]; agentId: string; cursor?: string; limit?: number }): Promise<AgentConversation>
  resolveConversation(input: { userId: string; conversationId: string }): Promise<ConversationLocation>
  /** 把本人在该对话对象的已读位置前进到 `upTo`（缺省或晚于当前时间按当前时间），只进不退。 */
  markRead(input: { userId: string; type: ConversationTargetType; id: string; upTo?: Date }): Promise<ConversationReadState>
  /** D38：本人未读的 @ 提醒；读取时重查成员身份。 */
  listMentions(input: { userId: string }): Promise<{ items: MentionSummary[] }>
  /** D38：把本人在该空间（或其中一个讨论）的 @ 提醒标为已读；无权空间按 404。 */
  markMentionsRead(input: { userId: string; workspaceId: string; sessionId?: string }): Promise<{ workspaceId: string; sessionId: string | null; read: number }>
}

export const previewLength = 120

/** 预览是单行纯文本：去掉 Markdown 标记（标题、列表、引用、表格、强调、行内代码、链接）再压缩空白并截断。 */
export function previewText(content: string) {
  const text = markdownToPlainText(content).replace(/\s+/g, ' ').trim()
  return text.length > previewLength ? `${text.slice(0, previewLength - 1)}…` : text
}

export function markdownToPlainText(content: string) {
  return content.split(/\r?\n/).flatMap(line => {
    if (/^\s*(```|~~~)/.test(line)) return []
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) return []
    if (/^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(line)) return []
    const stripped = line
      .replace(/^\s*>+\s?/, '')
      .replace(/^\s*#{1,6}\s+/, '')
      .replace(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, '')
      .replace(/^\s*\|(.*)\|\s*$/, '$1')
      .replace(/\s*\|\s*/g, ' ')
    return [stripped]
  }).join('\n')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`+([^`]+)`+/g, '$1')
    .replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, '$2')
    .replace(/~~(?=\S)([\s\S]*?\S)~~/g, '$1')
    .replace(/(^|[^\w*])\*(?=\S)([^*\n]*?\S)\*(?![\w*])/g, '$1$2')
}

export function parseTargetLimit(raw: string | null, fallback: number): number {
  if (raw === null || raw === '') return fallback
  if (!/^[0-9]{1,3}$/.test(raw)) throw invalidRequest('limit 必须是 1 到 100 之间的整数')
  const value = Number(raw)
  if (value < 1 || value > 100) throw invalidRequest('limit 必须是 1 到 100 之间的整数')
  return value
}

export function parseTargetQuery(raw: string | null): string | undefined {
  const query = raw?.trim() ?? ''
  if (query.length > 100) throw invalidRequest('搜索关键词不能超过 100 个字符')
  return query || undefined
}

/** 游标：最近活动时间（微秒精度的 UTC 文本）+ 对象类型 + ID，按 (时间 desc, 类型, ID) 排序。 */
export function encodeTargetCursor(lastActiveAt: string, type: string, id: string) {
  return Buffer.from(JSON.stringify([lastActiveAt, type, id]), 'utf8').toString('base64url')
}

export function decodeTargetCursor(cursor: string): { lastActiveAt: string; type: string; id: string } {
  try {
    const value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown
    if (Array.isArray(value) && value.length === 3 && value.every(item => typeof item === 'string')
      && !Number.isNaN(Date.parse(value[0] as string))) {
      return { lastActiveAt: value[0] as string, type: value[1] as string, id: value[2] as string }
    }
  } catch {
    // fall through
  }
  throw invalidRequest('cursor 无效，请从第一页重新加载')
}
