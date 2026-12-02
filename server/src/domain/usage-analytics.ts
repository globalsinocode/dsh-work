/**
 * 使用情况（运营概览，错误记录与使用情况方案 6.5，OBS-S2）的领域类型与查询端口。
 * 只出使用量与功能分布，不含对话标题、消息正文或附件名称。
 */

export const USAGE_RANGE_DAYS = { '7d': 7, '30d': 30, '90d': 90 } as const
export type UsageRange = keyof typeof USAGE_RANGE_DAYS

/** 同一员工同一端同一页面在该窗口内只记一次。 */
export const PAGE_VIEW_DEDUPE_MINUTES = 30
/** 按人明细与未使用名单最多返回的人数。 */
export const USAGE_PEOPLE_LIMIT = 2_000

export type UsageEntry = 'personal' | 'project' | 'automation' | 'routine'

/** 终端类别（运营概览改版方案 UO9）。只存类别，不存完整 User-Agent。 */
export const CLIENT_TERMINALS = ['desktop-browser', 'dingtalk-desktop', 'dingtalk-mobile', 'mobile-browser', 'android-app'] as const
export type ClientTerminal = typeof CLIENT_TERMINALS[number]
/** 运行的终端：不来自终端的运行（定时任务、主动任务、系统运行）为 `none`。 */
export type RunClientTerminal = ClientTerminal | 'none'

/**
 * 终端判定（UO10）：安卓 App 的登录会话（`mobile-app`，原生页面与内嵌网页共用）直接为安卓 App；
 * 其他按 User-Agent：钉钉内按系统分手机端与电脑端，钉钉外的 iOS/Android 为手机浏览器，其余为电脑浏览器。
 * 只用于统计，不参与权限与安全判断。
 */
export function classifyTerminal(identityProvider: string | undefined, userAgent: string | string[] | undefined): ClientTerminal {
  if (identityProvider === 'mobile-app') return 'android-app'
  const ua = (Array.isArray(userAgent) ? userAgent[0] : userAgent)?.slice(0, 512) ?? ''
  // 鸿蒙（HarmonyOS / OpenHarmony）手机与平板按手机端；iPadOS 的 Safari 默认伪装成 Mac，只能判为电脑。
  const mobile = /iPhone|iPad|iPod|Android|OpenHarmony|HarmonyOS/.test(ua)
  if (/DingTalk/i.test(ua)) return mobile ? 'dingtalk-mobile' : 'dingtalk-desktop'
  return mobile ? 'mobile-browser' : 'desktop-browser'
}

export interface UsageFilter {
  range: UsageRange
  /** 部门名称（`users.department_id` 存主部门名称）；不传为全部。 */
  department?: string
}

export interface UsageOverview {
  range: UsageRange
  from: string
  to: string
  totals: {
    employees: number
    activeEmployees: number
    averageDailyActive: number
    newConversations: number
    runs: number
    succeededRuns: number
    finishedRuns: number
    tokens: number
    /** 用过钉钉电脑端或钉钉手机端的员工数（与终端分布同一口径，UO5）。 */
    dingtalkEmployees: number
    /** 不来自终端的员工侧运行次数：定时任务、主动任务与 `none` 的运行（UO4）。 */
    scheduledRuns: number
  }
  daily: Array<{ day: string; activeEmployees: number; runs: number }>
  agents: Array<{ name: string; runs: number; people: number }>
  pages: Array<{ page: string; people: number; views: number }>
  entries: Array<{ entry: UsageEntry; runs: number }>
  /** 各终端的使用人数与运行次数；一人多端时各端都计入（UO4）。 */
  terminals: Array<{ terminal: ClientTerminal; people: number; runs: number }>
  /** 运行失败原因。UO-S2 页面改版后不再显示，届时删除（运营概览改版方案 6.3）。 */
  failures: Array<{ code: string; runs: number }>
  departments: Array<{ name: string; employees: number; activeEmployees: number }>
  departmentOptions: string[]
}

export interface UsagePerson {
  userId: string
  name: string
  department: string
  lastActiveAt: string | null
  activeDays: number
  conversations: number
  runs: number
  succeededRuns: number
  finishedRuns: number
  tokens: number
  topAgent: string | null
  topPage: string | null
}

export interface IdlePerson {
  userId: string
  name: string
  department: string
  createdAt: string
  /** 期间之前最近一次活动；从未使用为 null。 */
  lastActiveAt: string | null
}

export interface UsagePeople {
  active: UsagePerson[]
  idle: IdlePerson[]
}

export interface UsagePersonDetail extends UsagePerson {
  daily: Array<{ day: string; runs: number; failedRuns: number }>
  terminals: Array<{ terminal: ClientTerminal; runs: number }>
  pages: Array<{ page: string; views: number }>
  entries: Array<{ entry: UsageEntry; runs: number }>
}

export interface UsageAnalyticsQueryPort {
  overview(filter: UsageFilter): Promise<UsageOverview>
  people(filter: UsageFilter): Promise<UsagePeople>
  person(userId: string, range: UsageRange): Promise<UsagePersonDetail | null>
}

export function parseUsageFilter(params: URLSearchParams): UsageFilter {
  const range = params.get('range')
  const department = params.get('department')?.trim()
  return {
    range: range && range in USAGE_RANGE_DAYS ? range as UsageRange : '30d',
    ...(department ? { department: department.slice(0, 120) } : {}),
  }
}
