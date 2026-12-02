import { nextTick, ref, watch, type Ref } from 'vue'

import { workbenchApi } from '@/api/client'
import type { Workspace, WorkspaceUsageRange, WorkspaceUsageTotals } from '@/types/domain'
import { notifyActionFailure } from '@/utils/feedback'

/** 项目空间用量摘要（7 天）与详情弹窗；只在负责人/管理员可见时请求（TW-09，AC-30）。 */
export function useWorkspaceUsage(options: {
  workspace: Ref<Workspace | null | undefined>
  workspaceId: Ref<string>
  canViewUsage: Ref<boolean>
}) {
  /**
   * 空间用量（TW-09 / 4-T2，口径 §1）：仅团队 + 负责人/管理员可见。摘要固定按 7 天
   * 窗口加载；普通成员／只读成员、角色未解析（名册请求失败）与个人空间一律不渲染、
   * 零请求（AC-30 / AC-23，沿用「宁可漏开不可误开」）。
   */
  const USAGE_SUMMARY_RANGE: WorkspaceUsageRange = '7d'
  const usageSummary = ref<WorkspaceUsageTotals | null>(null)
  const usageLoading = ref(false)
  const usageError = ref(false)
  const usageDialogOpen = ref(false)
  /** 触发「查看详情」的元素：弹窗关闭后把焦点还给它（design §4）。 */
  const usageTrigger = ref<HTMLElement | null>(null)

  /**
   * 空间用量摘要请求的世代号（与 3-T8/3-T9 同一模式）：回写前必须同时比对世代号与
   * 发起时的空间 id，切换空间或连续重试时晚到的旧响应不得写进当前视图。
   */
  let usageRequestSeq = 0

  /** 用量请求是否仍属于当前空间且未被更新的请求取代。 */
  function isCurrentUsageRequest(seq: number, workspaceId: string) {
    return seq === usageRequestSeq && workspaceId === (options.workspace.value?.id ?? '')
  }

  /** 空间切换时作废在途用量请求（即使切回同一个空间也不会落回旧响应）。 */
  function invalidateUsageRequests() {
    usageRequestSeq += 1
  }

  /**
   * 空间用量摘要（固定 7 天窗口）。只在角色门禁内调用；失败时清空摘要并进入错误态，
   * 绝不把失败渲染成「零消耗」（design §2.10）。
   */
  async function loadWorkspaceUsage(workspaceId = options.workspace.value?.id ?? '') {
    if (!workspaceId || !options.canViewUsage.value) return
    const seq = ++usageRequestSeq
    usageLoading.value = true
    try {
      const usage = await workbenchApi.listWorkspaceUsage(workspaceId, { range: USAGE_SUMMARY_RANGE })
      if (!isCurrentUsageRequest(seq, workspaceId)) return
      usageSummary.value = usage.totals
      usageError.value = false
    } catch (error) {
      if (!isCurrentUsageRequest(seq, workspaceId)) return
      usageSummary.value = null
      usageError.value = true
      notifyActionFailure('加载空间用量', `工作空间“${options.workspace.value?.name ?? workspaceId}”`, error, '稍后点击「重试」；若仍失败，请联系工作空间管理员。')
    } finally {
      if (isCurrentUsageRequest(seq, workspaceId)) usageLoading.value = false
    }
  }

  /** 用量摘要加载失败后的原地重试（真的重新请求）。 */
  function retryUsage() {
    void loadWorkspaceUsage()
  }

  /** 打开用量详情弹窗，并记住触发元素用于关闭后恢复焦点（design §4）。 */
  function openUsageDialog(event?: MouseEvent) {
    usageTrigger.value = (event?.currentTarget as HTMLElement | null) ?? null
    usageDialogOpen.value = true
  }

  /** 弹窗关闭后把焦点还给「查看详情」（design §4）。 */
  watch(usageDialogOpen, (open) => {
    if (open) return
    void nextTick(() => {
      const trigger = usageTrigger.value
      if (trigger?.isConnected) trigger.focus()
    })
  })

  /** 作废在途请求并清空摘要与弹窗。 */
  function reset() {
    invalidateUsageRequests()
    usageSummary.value = null
    usageLoading.value = false
    usageError.value = false
    usageDialogOpen.value = false
    usageTrigger.value = null
  }

  /**
   * 空间用量在「角色门禁 + 空间」任一变化时重新判定：先作废在途请求并清空本地状态，
   * 只有 `canViewUsage` 为 true 才加载。角色未解析出来（名册请求仍在途或失败）时这里
   * 拿到的是 false，**不发请求**；名册返回后 computed 变化会自动触发一次加载。
   * 个人空间、成员与只读成员因此天然零请求（AC-30 / AC-23）。
   *
   * 空间切换时这里同时负责作废在途请求与清空状态，空间详情的主 watcher 不再重复重置用量。
   */
  watch(
    () => [options.canViewUsage.value, options.workspaceId.value] as const,
    ([allowed, id]) => {
      reset()
      if (!allowed || !id) return
      void loadWorkspaceUsage(id)
    },
    { immediate: true },
  )

  return { usageSummary, usageLoading, usageError, usageDialogOpen, retryUsage, openUsageDialog }
}
