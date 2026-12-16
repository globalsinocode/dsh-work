import { computed, ref, type Ref } from 'vue'

import { workbenchApi } from '@/api/client'
import { useAuthStore } from '@/stores/auth'
import { useContentStore } from '@/stores/content'
import type { TeamMemberRole, WorkspaceAgentMember, WorkspaceMember } from '@/types/domain'
import { notifyActionFailure } from '@/utils/feedback'
import { colleagueMentionOptions } from '@/utils/mentions'

/**
 * 项目空间页面的共享状态（项目空间方案 12.4）：空间对象、员工与 Agent 成员、服务端判定的
 * 本人角色、可 @ 的 Agent、文件与成果，以及归档 / 只读等写入口判断。A 的项目空间详情与
 * B 的群组页使用同一份逻辑，两种模式只在布局层不同。
 *
 * 角色只采用服务端给出的值（`roleOverride` 由宿主显式传入，或 `GET /workspaces/:id/members`
 * 返回的 `currentUserRole`）；未知时一律 null，团队写入口不渲染——宁可漏开不可误开。
 * 成员请求带世代号：切换空间后晚到的旧响应不得覆盖新空间的名册与角色。
 */
export function useProjectSpace(options: {
  workspaceId: Ref<string>
  /** 宿主显式给出的角色（管理端嵌入、测试）；undefined 表示以服务端名册为准。 */
  roleOverride?: () => TeamMemberRole | null | undefined
}) {
  const contentStore = useContentStore()
  const authStore = useAuthStore()

  const workspace = computed(() => contentStore.workspaces.find((item) => item.id === options.workspaceId.value))
  const isPersonal = computed(() => workspace.value?.type === 'personal')
  const isTeam = computed(() => workspace.value?.type === 'team')
  /**
   * 归档只读态：仅团队空间在服务端 `status === 'archived'` 时进入（个人空间恒为
   * active，即使夹具强行带上归档状态也不渲染归档提示，AC-23）。
   */
  const isArchived = computed(() => isTeam.value && workspace.value?.status === 'archived')

  const agentMembers = ref<WorkspaceAgentMember[]>([])
  const workspaceMembers = ref<WorkspaceMember[]>([])
  /** 服务端返回的调用者空间身份（创建人转交后不再等于原创建者，不能靠姓名推断）。 */
  const serverUserRole = ref<TeamMemberRole | null>(null)
  const currentUserRole = computed<TeamMemberRole | null>(() => {
    const override = options.roleOverride?.()
    return override !== undefined ? override : serverUserRole.value
  })
  /** 创建人判定来自服务端身份（归档、恢复与转交的唯一依据）。 */
  const isOwner = computed(() => currentUserRole.value === 'owner')

  /** 当前操作人可发起对话的 Agent 成员：与服务端 allowedActions 一致。 */
  const startableAgentMembers = computed(() => agentMembers.value
    .filter(member => member.status === 'available' && member.allowedActions.includes('start_conversation')))
  const startableAgentMemberIds = computed(() => startableAgentMembers.value.map(member => member.id))
  /** TW-10：输入框可 @ 的 Agent 成员（id + 名称），与 startableAgentMemberIds 同一过滤口径。 */
  const startableMentionOptions = computed(() =>
    startableAgentMembers.value.map(member => ({ id: member.id, name: member.name })))
  /** D38：输入框可 @ 的群内同事（现任成员，不含本人）；@ 同事只提醒，不执行。 */
  const colleagueOptions = computed(() => colleagueMentionOptions(workspaceMembers.value, authStore.user.id))

  /** 已加载的空间文件（文件页签、动态文件名解析共用）。 */
  const workspaceFiles = computed(() => workspace.value?.files ?? [])
  const workspaceArtifacts = computed(() =>
    contentStore.artifacts.filter((artifact) => artifact.workspaceId === options.workspaceId.value))

  const canWriteRole = computed(() => currentUserRole.value !== null)
  /**
   * TW-10 共享讨论的写入口径：团队空间成员且空间未归档才可发言/触发执行；
   * 身份未知（名册请求失败）时不给入口。
   */
  const canWriteTeamContent = computed(() => isTeam.value && !isArchived.value && canWriteRole.value)
  /**
   * 上传新版本（执行轨）与写入同一口径：归档空间与身份未知时都不给入口，
   * 避免一个注定 403 的假入口；服务端 403 仍是最终兜底。
   */
  const canUploadFileVersions = canWriteTeamContent
  /** 「引用此版本」与「引用到对话」同口径：归档空间无法发起新对话，不渲染引用入口。 */
  const canReferenceFileVersion = computed(() => isTeam.value && !isArchived.value)
  /** 项目简报：成员在活动空间都可编辑。 */
  const canEditBrief = canWriteTeamContent
  /** 空间用量：团队空间的成员都可查看；归档空间属读取轨，仍可查看。 */
  const canViewUsage = computed(() => isTeam.value && canWriteRole.value)

  let memberRequestSeq = 0
  let agentMemberRequestSeq = 0
  const currentId = () => workspace.value?.id ?? ''

  /** Agent 成员只按既有 T4 接口加载，且严格限定团队空间：个人空间既不发请求也不渲染（AC-23）。 */
  async function loadAgentMembers(workspaceId = currentId()) {
    if (!workspaceId || !isTeam.value) return
    const seq = ++agentMemberRequestSeq
    try {
      const items = await workbenchApi.listWorkspaceAgentMembers(workspaceId)
      if (seq !== agentMemberRequestSeq || workspaceId !== currentId()) return
      agentMembers.value = items
    } catch (error) {
      if (seq !== agentMemberRequestSeq || workspaceId !== currentId()) return
      agentMembers.value = []
      notifyActionFailure('加载 Agent 成员', `工作空间“${workspace.value?.name ?? workspaceId}”`, error, '稍后刷新页面重试。')
    }
  }

  /**
   * 员工名册与服务端判定的调用者角色。团队成员均可读取；个人空间不请求（AC-23）。
   * `syncMemberCount` 把名册人数写回这一空间的摘要，见 refreshTeamMembers。
   */
  async function loadWorkspaceMembers(workspaceId = currentId(), options: { syncMemberCount?: boolean } = {}) {
    if (!workspaceId || !isTeam.value) return
    const seq = ++memberRequestSeq
    try {
      const directory = await workbenchApi.listWorkspaceMembers(workspaceId)
      if (seq !== memberRequestSeq || workspaceId !== currentId()) return
      workspaceMembers.value = directory.items
      serverUserRole.value = directory.currentUserRole
      if (options.syncMemberCount && workspace.value) workspace.value.memberCount = directory.items.length
    } catch (error) {
      if (seq !== memberRequestSeq || workspaceId !== currentId()) return
      workspaceMembers.value = []
      serverUserRole.value = null
      notifyActionFailure('加载员工成员', `工作空间“${workspace.value?.name ?? workspaceId}”`, error, '稍后刷新页面重试。')
    }
  }

  /**
   * 添加或移除成员与 Agent、转交创建人之后重取名册与 Agent 成员。空间摘要的人数（群组头部
   * “N 位成员”）与名册同出 workspace_members：名册取回后写回这一个空间，不为此全量刷新空间列表。
   * 进入页面时摘要刚由空间列表取回，以它为准，不写回。
   */
  function refreshTeamMembers() {
    void loadAgentMembers()
    void loadWorkspaceMembers(currentId(), { syncMemberCount: true })
  }

  /** 空间切换：作废在途成员请求并清空名册与角色（评审 M7）。 */
  function resetMembers() {
    memberRequestSeq += 1
    agentMemberRequestSeq += 1
    agentMembers.value = []
    workspaceMembers.value = []
    serverUserRole.value = null
  }

  return {
    workspace,
    isPersonal,
    isTeam,
    isArchived,
    agentMembers,
    workspaceMembers,
    currentUserRole,
    isOwner,
    startableAgentMemberIds,
    startableMentionOptions,
    colleagueOptions,
    workspaceFiles,
    workspaceArtifacts,
    canWriteTeamContent,
    canUploadFileVersions,
    canReferenceFileVersion,
    canEditBrief,
    canViewUsage,
    loadAgentMembers,
    loadWorkspaceMembers,
    refreshTeamMembers,
    resetMembers,
  }
}
