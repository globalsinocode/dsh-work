import { computed, ref, type Ref } from 'vue'

import { workbenchApi } from '@/api/client'
import type { Workspace, WorkspaceActivityItem, WorkspaceFile } from '@/types/domain'
import { buildActivityDisplayItems } from '@/utils/workspace-activity'

/**
 * 群信息里的“最近动态”（最新 3 条）。只在团队空间请求；个人空间零请求（AC-23）。
 * 切换空间时调用 `reset()`：先作废在途请求再清空状态；加载失败时不显示该区块。
 */
export function useWorkspaceActivity(options: {
  workspace: Ref<Workspace | null | undefined>
  isTeam: Ref<boolean>
  files: Ref<WorkspaceFile[]>
}) {
  const ACTIVITY_SUMMARY_LIMIT = 3
  const activitySummary = ref<WorkspaceActivityItem[]>([])

  /**
   * 请求世代号：异步回写前同时比对世代号与发起时的空间 id，切换空间或重复加载时
   * 晚到的旧响应不会写进当前视图（评审 P1-2）。
   */
  let requestSeq = 0

  const activitySummaryItems = computed(() => buildActivityDisplayItems(activitySummary.value, options.files.value))

  async function loadActivitySummary(workspaceId = options.workspace.value?.id ?? '') {
    if (!workspaceId || !options.isTeam.value) return
    const seq = ++requestSeq
    const isCurrent = () => seq === requestSeq && workspaceId === (options.workspace.value?.id ?? '')
    try {
      const page = await workbenchApi.listWorkspaceActivity(workspaceId, { limit: ACTIVITY_SUMMARY_LIMIT })
      if (!isCurrent()) return
      const items = Array.isArray(page.items) ? page.items : []
      activitySummary.value = items.slice(0, ACTIVITY_SUMMARY_LIMIT)
    } catch {
      if (isCurrent()) activitySummary.value = []
    }
  }

  function reset() {
    requestSeq += 1
    activitySummary.value = []
  }

  return { activitySummaryItems, loadActivitySummary, reset }
}
