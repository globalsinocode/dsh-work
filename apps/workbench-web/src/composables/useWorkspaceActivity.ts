import { computed, nextTick, ref, watch, type Ref } from 'vue'

import { workbenchApi } from '@/api/client'
import type { Workspace, WorkspaceActivityItem, WorkspaceFile, WorkspaceNotificationState } from '@/types/domain'
import { notifyActionFailure } from '@/utils/feedback'
import { buildActivityDisplayItems } from '@/utils/workspace-activity'
import { describeWorkspaceActivity } from '@/utils/workspace-activity-copy'

/**
 * 项目空间的最近动态、提醒状态与“查看全部”抽屉（TW-08，design §2.9）。
 * 只在团队空间请求；个人空间零请求（AC-23）。切换空间时调用 `reset()`：先作废在途请求再清空状态。
 */
export function useWorkspaceActivity(options: {
  workspace: Ref<Workspace | null | undefined>
  isTeam: Ref<boolean>
  files: Ref<WorkspaceFile[]>
}) {
  /** 摘要固定取最新 3 条；抽屉分页 20 条（design §2.9 / TW-08）。 */
  const ACTIVITY_SUMMARY_LIMIT = 3
  const ACTIVITY_PAGE_SIZE = 20
  /** 最近动态摘要（服务端 limit=3）；个人空间不请求（AC-23）。 */
  const activitySummary = ref<WorkspaceActivityItem[]>([])
  const activityLoading = ref(false)
  const activityError = ref(false)
  /** 调用者本人的未读与静音状态；null 表示尚未加载或加载失败。 */
  const notificationState = ref<WorkspaceNotificationState | null>(null)
  const notificationError = ref(false)
  const activityDrawerOpen = ref(false)
  const activityDrawerItems = ref<WorkspaceActivityItem[]>([])
  const activityDrawerCursor = ref<string | null>(null)
  const activityDrawerLoading = ref(false)
  const activityDrawerLoadingMore = ref(false)
  const activityDrawerError = ref(false)
  /** 触发「查看全部」的元素：抽屉关闭后把焦点还给它（design §4）。 */
  const activityTrigger = ref<HTMLElement | null>(null)

  /**
   * 动态相关请求的世代号（摘要／通知状态／抽屉三条流各自独立）。异步回写前必须同时
   * 比对世代号与发起时的空间 id：切换空间或连续重试时，晚到的旧响应否则会把上一个
   * 空间的动态、未读数与静音标签写进当前视图（评审 P1-2 实测）。
   */
  let summaryRequestSeq = 0
  let notificationRequestSeq = 0
  let drawerRequestSeq = 0
  type ActivityStream = 'summary' | 'notification' | 'drawer'

  function currentRequestSeq(stream: ActivityStream) {
    return stream === 'summary' ? summaryRequestSeq : stream === 'notification' ? notificationRequestSeq : drawerRequestSeq
  }

  function isCurrentActivityRequest(seq: number, workspaceId: string, stream: ActivityStream) {
    return seq === currentRequestSeq(stream) && workspaceId === (options.workspace.value?.id ?? '')
  }

  /** 空间切换时作废所有在途动态请求（即使切回同一个空间也不会落回旧响应）。 */
  function invalidateActivityRequests() {
    summaryRequestSeq += 1
    notificationRequestSeq += 1
    drawerRequestSeq += 1
  }

  const activitySummaryItems = computed(() => buildActivityDisplayItems(activitySummary.value, options.files.value))
  /** 未读计数；静音时按服务端口径视为 0（面板侧再兜一层）。 */
  const activityUnread = computed(() => (notificationState.value?.muted ? 0 : notificationState.value?.unreadCount ?? 0))
  const activityMuted = computed(() => notificationState.value?.muted ?? false)
  /** 「查看全部」抽屉行：文案同样只由 kind + safeMetadata + 演员名生成。 */
  const activityDrawerRows = computed(() => activityDrawerItems.value.map((item) => {
    const [display] = buildActivityDisplayItems([item], options.files.value)
    return {
      ...display!,
      description: describeWorkspaceActivity({
        kind: item.kind,
        actorDisplayName: item.actorDisplayName,
        safeMetadata: item.safeMetadata,
        fileName: display?.fileName,
      }),
    }
  }))

  /**
   * 最近动态摘要（服务端 limit=3）。只在团队分支调用，个人空间不产生任何动态
   * 请求（AC-23）。失败时就地显示错误与「重试」，不清空右栏其它区块。
   */
  async function loadActivitySummary(workspaceId = options.workspace.value?.id ?? '') {
    if (!workspaceId || !options.isTeam.value) return
    const seq = ++summaryRequestSeq
    activityLoading.value = true
    try {
      const page = await workbenchApi.listWorkspaceActivity(workspaceId, { limit: ACTIVITY_SUMMARY_LIMIT })
      if (!isCurrentActivityRequest(seq, workspaceId, 'summary')) return
      const items = Array.isArray(page.items) ? page.items : []
      activitySummary.value = items.slice(0, ACTIVITY_SUMMARY_LIMIT)
      activityError.value = false
    } catch (error) {
      if (!isCurrentActivityRequest(seq, workspaceId, 'summary')) return
      activityError.value = true
      activitySummary.value = []
      notifyActionFailure('加载最近动态', `工作空间“${options.workspace.value?.name ?? workspaceId}”`, error, '稍后点击「重试」；若仍失败，请联系工作空间管理员。')
    } finally {
      if (isCurrentActivityRequest(seq, workspaceId, 'summary')) activityLoading.value = false
    }
  }

  /** 未读计数与静音状态；未读条目本身由抽屉的 activity feed 提供，这里只要状态。 */
  async function loadNotificationState(workspaceId = options.workspace.value?.id ?? '') {
    if (!workspaceId || !options.isTeam.value) return
    const seq = ++notificationRequestSeq
    try {
      const state = await workbenchApi.getWorkspaceNotifications(workspaceId, { limit: 1 })
      if (!isCurrentActivityRequest(seq, workspaceId, 'notification')) return
      notificationState.value = state
      notificationError.value = false
    } catch (error) {
      if (!isCurrentActivityRequest(seq, workspaceId, 'notification')) return
      // 保留旧值/空值并显式进入错误态：不把「加载失败」渲染成「没有未读」。
      notificationError.value = true
      notifyActionFailure('加载提醒状态', `工作空间“${options.workspace.value?.name ?? workspaceId}”`, error, '稍后点击「重试」；若仍失败，请联系工作空间管理员。')
    }
  }

  /** 摘要加载失败后的原地重试（同时重取提醒状态）。 */
  function retryActivity() {
    void loadActivitySummary()
    void loadNotificationState()
  }

  /**
   * 标记全部已读：归档空间同样可用（只写调用者本人的通知状态，属读取轨）。
   * 成功后未读徽标归零并重新渲染。
   */
  async function markActivityRead() {
    const current = options.workspace.value
    if (!current || !options.isTeam.value) return
    const seq = ++notificationRequestSeq
    try {
      const state = await workbenchApi.markWorkspaceNotificationsRead(current.id)
      if (!isCurrentActivityRequest(seq, current.id, 'notification')) return
      notificationState.value = state
      notificationError.value = false
    } catch (error) {
      if (!isCurrentActivityRequest(seq, current.id, 'notification')) return
      notifyActionFailure('标记全部已读', `工作空间“${current.name}”的项目动态`, error, '稍后重试；若仍失败，请联系工作空间管理员。')
    }
  }

  /** 关闭／恢复提醒；静音只影响徽标，绝不过滤动态列表。 */
  async function toggleActivityMute() {
    const current = options.workspace.value
    if (!current || !options.isTeam.value) return
    const muted = notificationState.value?.muted ?? false
    const seq = ++notificationRequestSeq
    try {
      const state = muted
        ? await workbenchApi.unmuteWorkspaceNotifications(current.id)
        : await workbenchApi.muteWorkspaceNotifications(current.id)
      if (!isCurrentActivityRequest(seq, current.id, 'notification')) return
      notificationState.value = state
      notificationError.value = false
    } catch (error) {
      if (!isCurrentActivityRequest(seq, current.id, 'notification')) return
      notifyActionFailure(muted ? '恢复提醒' : '关闭提醒', `工作空间“${current.name}”的项目动态`, error, '稍后重试；若仍失败，请联系工作空间管理员。')
    }
  }

  /** 打开「查看全部」抽屉：首次打开加载第一页，并记住触发元素用于焦点恢复。 */
  function openActivityDrawer(event?: MouseEvent) {
    activityTrigger.value = (event?.currentTarget as HTMLElement | null) ?? null
    activityDrawerOpen.value = true
    if (!activityDrawerItems.value.length && !activityDrawerLoading.value) void loadActivityPage()
  }

  /** 抽屉关闭后把焦点还给「查看全部」（design §4）。 */
  watch(activityDrawerOpen, (open) => {
    if (open) return
    void nextTick(() => {
      const trigger = activityTrigger.value
      if (trigger?.isConnected) trigger.focus()
    })
  })

  /** 抽屉第一页：`limit=20`，游标分页跟随服务端 `nextCursor`。 */
  async function loadActivityPage(workspaceId = options.workspace.value?.id ?? '') {
    if (!workspaceId || !options.isTeam.value) return
    const seq = ++drawerRequestSeq
    activityDrawerLoading.value = true
    try {
      const page = await workbenchApi.listWorkspaceActivity(workspaceId, { limit: ACTIVITY_PAGE_SIZE })
      if (!isCurrentActivityRequest(seq, workspaceId, 'drawer')) return
      const items = Array.isArray(page.items) ? page.items : []
      activityDrawerItems.value = items
      // 空首页即使带游标也视为到底：否则会出现「空列表 + 可加载更多」的死角，点下去还是空页。
      activityDrawerCursor.value = items.length > 0 ? page.nextCursor ?? null : null
      activityDrawerError.value = false
    } catch (error) {
      if (!isCurrentActivityRequest(seq, workspaceId, 'drawer')) return
      activityDrawerError.value = true
      activityDrawerItems.value = []
      activityDrawerCursor.value = null
      notifyActionFailure('加载全部动态', `工作空间“${options.workspace.value?.name ?? workspaceId}”`, error, '稍后点击「重试」；若仍失败，请联系工作空间管理员。')
    } finally {
      if (isCurrentActivityRequest(seq, workspaceId, 'drawer')) activityDrawerLoading.value = false
    }
  }

  /** 追加下一页；失败时保留已加载行与游标，可再次点击「加载更多」。 */
  async function loadMoreActivity() {
    const workspaceId = options.workspace.value?.id ?? ''
    const cursor = activityDrawerCursor.value
    if (!workspaceId || !options.isTeam.value || !cursor || activityDrawerLoadingMore.value) return
    // 不递增世代号：这是对当前页的追加，必须与当前页同世代；但首页重新加载会让它作废。
    const seq = drawerRequestSeq
    activityDrawerLoadingMore.value = true
    try {
      const page = await workbenchApi.listWorkspaceActivity(workspaceId, { cursor, limit: ACTIVITY_PAGE_SIZE })
      if (!isCurrentActivityRequest(seq, workspaceId, 'drawer')) return
      const incoming = Array.isArray(page.items) ? page.items : []
      const known = new Set(activityDrawerItems.value.map(item => item.id))
      const fresh = incoming.filter(item => !known.has(item.id))
      activityDrawerItems.value = [...activityDrawerItems.value, ...fresh]
      const next = page.nextCursor ?? null
      // 服务端重复给出同一游标、或本页没有新条目时视为到底：既避免重复渲染，也避免无限翻页。
      activityDrawerCursor.value = next && fresh.length > 0 && next !== cursor ? next : null
    } catch (error) {
      if (!isCurrentActivityRequest(seq, workspaceId, 'drawer')) return
      notifyActionFailure('加载更多动态', `工作空间“${options.workspace.value?.name ?? workspaceId}”`, error, '稍后点击「加载更多」重试。')
    } finally {
      if (isCurrentActivityRequest(seq, workspaceId, 'drawer')) activityDrawerLoadingMore.value = false
    }
  }

  /** 切换空间：先作废在途请求，再清空本地状态，否则旧响应会在清空之后落回来（评审 P1-2）。 */
  function reset() {
    invalidateActivityRequests()
    activitySummary.value = []
    activityLoading.value = false
    activityError.value = false
    notificationState.value = null
    notificationError.value = false
    activityDrawerOpen.value = false
    activityDrawerItems.value = []
    activityDrawerCursor.value = null
    activityDrawerError.value = false
    activityDrawerLoading.value = false
    activityDrawerLoadingMore.value = false
  }

  return {
    activitySummaryItems,
    activityLoading,
    activityError,
    activityUnread,
    activityMuted,
    notificationError,
    activityDrawerOpen,
    activityDrawerItems,
    activityDrawerRows,
    activityDrawerCursor,
    activityDrawerLoading,
    activityDrawerLoadingMore,
    activityDrawerError,
    loadActivitySummary,
    loadNotificationState,
    retryActivity,
    markActivityRead,
    toggleActivityMute,
    openActivityDrawer,
    loadActivityPage,
    loadMoreActivity,
    reset,
  }
}
