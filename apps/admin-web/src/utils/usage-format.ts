import type { ClientTerminal, UsageEntry, UsageRange } from '@/types/domain'

/** 运营概览与员工使用共用的显示名称与格式（运营概览改版方案，UO-S2）。 */

export const usageRangeOptions: Array<{ value: UsageRange; label: string }> = [
  { value: '7d', label: '近 7 天' },
  { value: '30d', label: '近 30 天' },
  { value: '90d', label: '近 90 天' },
]

export const entryLabels: Record<UsageEntry, string> = { personal: '个人对话', project: '项目空间', automation: '定时任务', routine: '主动任务' }

/** 终端显示顺序、名称与颜色（颜色取图表 Token，深浅不同，不只靠色相区分）。 */
export const terminalOrder: ClientTerminal[] = ['desktop-browser', 'dingtalk-desktop', 'dingtalk-mobile', 'mobile-browser', 'android-app']
export const terminalLabels: Record<ClientTerminal, string> = {
  'desktop-browser': '电脑浏览器',
  'dingtalk-desktop': '钉钉电脑端',
  'dingtalk-mobile': '钉钉手机端',
  'mobile-browser': '手机浏览器',
  'android-app': '安卓 App',
}
export const terminalColors: Record<ClientTerminal, string> = {
  'desktop-browser': 'var(--color-chart-1)',
  'dingtalk-desktop': 'var(--color-chart-6)',
  'dingtalk-mobile': 'var(--color-chart-2)',
  'mobile-browser': 'var(--color-chart-4)',
  'android-app': 'var(--color-chart-3)',
}

/** 员工端路由名 → 页面名称（只用于展示；未登记的显示路由名）。 */
const pageLabels: Record<string, string> = {
  workbench: '新对话', conversation: '对话', 'session-detail': '对话', history: '历史对话', agents: 'AI 同事',
  'collab-agents': 'AI 同事', 'collab-agent': 'AI 同事', 'collab-agent-chat': '对话', 'collab-chats': '对话',
  'collab-groups': '群组', 'collab-group': '群组', 'collab-group-chat': '群组', 'collab-group-conversation': '群组',
  'collab-group-task': '群组任务', 'collab-group-task-thread': '群组任务', workspaces: '项目空间', 'workspace-detail': '项目空间',
  'workspace-conversation': '项目空间', 'workspace-task': '项目任务', 'workspace-task-thread': '项目任务',
  knowledge: '知识库', 'knowledge-detail': '知识库', automations: '定时任务', skills: 'Skill 广场', 'my-files': '我的文件',
  artifacts: '我的文件', settings: '设置',
}

export function pageName(page: string | null) {
  return page ? pageLabels[page] ?? page : '—'
}

export function formatNumber(value: number) {
  return value.toLocaleString('zh-CN')
}

export function compactNumber(value: number) {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}K`
  return String(value)
}

export function percent(part: number, whole: number) {
  return whole ? `${Math.round(part / whole * 100)}%` : '0%'
}

export function successText(person: { runs: number; succeededRuns: number; finishedRuns: number }) {
  return person.finishedRuns ? `${person.runs}（${Math.round(person.succeededRuns / person.finishedRuns * 100)}%）` : String(person.runs)
}

export function shortTime(value: string | null) {
  if (!value) return '—'
  const date = new Date(value)
  const pad = (item: number) => String(item).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** 横轴刻度间隔（UO3）：近 7 天每天、近 30 天每 5 天、近 90 天每 15 天，并总是标出最后一天。 */
export function trendTickStep(days: number) {
  return days <= 7 ? 1 : days <= 30 ? 5 : 15
}

/** `multiple`：容器太窄时把间隔放宽的倍数。 */
export function isTrendTick(index: number, days: number, multiple = 1) {
  return (days - 1 - index) % (trendTickStep(days) * multiple) === 0
}
