<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue'
import { useRoute } from 'vue-router'
import { Search, UserFilled } from '@element-plus/icons-vue'
import { ElMessage, ElMessageBox } from 'element-plus'

import { adminApi, AdminApiError } from '@/api/client'
import { useListPagination } from '@/composables/use-list-pagination'
import { useAuthStore } from '@/stores/auth'
import DingTalkBindingPanel from '@/components/dingtalk/DingTalkBindingPanel.vue'
import RolePermissionEditor from '@/components/RolePermissionEditor.vue'
import VisibleResourceTable from '@/components/VisibleResourceTable.vue'
import { permissionTags, permissionsBeyond } from '@/utils/admin-modules'
import { dingtalkBoundBy, dingtalkRevokeReason, dingtalkStatusLabel, dingtalkStatusTag } from '@/utils/dingtalk'
import type {
  DingTalkBindingStatus,
  IdentityRoleSummary,
  IdentityUserPage,
  IdentityUserSummary,
  VisibleResource,
  LocalPermissionDefinition,
  OrganizationDepartment,
} from '@/types/domain'

interface DepartmentOption {
  value: string
  label: string
  children: DepartmentOption[]
}

const authStore = useAuthStore()
// 单元测试中可能没有路由。
const route = useRoute() as ReturnType<typeof useRoute> | undefined
const localAccountsEnabled = ref(false)
const accountDialogOpen = ref(false)
const accountTarget = ref<IdentityUserSummary>()
const resettingPassword = ref(false)
const accountForm = reactive({ username: '', password: '', name: '', departmentId: '', email: '' })
// 新建账号时从组织架构部门树选择部门（成为主部门），可以不选。
const departmentOptions = ref<DepartmentOption[]>([])
const departmentLoadError = ref('')
const accountPasswordError = ref('')
const accountUsernameError = ref('')
const accountNameError = ref('')
const accountError = ref('')
const checkingAccount = ref(false)
let accountCheckVersion = 0
let pendingAccountCheck: { value: string; promise: Promise<boolean> } | undefined
const users = ref<IdentityUserSummary[]>([])
const roles = ref<IdentityRoleSummary[]>([])
const permissionDefinitions = ref<LocalPermissionDefinition[]>([])
const loading = ref(false)
const saving = ref(false)
const error = ref('')
const query = ref(typeof route?.query.query === 'string' ? route.query.query : '')
const statusFilter = ref<'all' | 'active' | 'disabled'>('all')
const dingtalkFilter = ref<'all' | 'bound' | 'unbound' | 'invalid'>('all')
const currentPage = ref(1)
const userPageSize = 20
const userTotal = ref(0)
const userSummary = ref<IdentityUserPage['summary']>({ synchronized: 0, active: 0, authorized: 0 })
const activeTab = ref<'users' | 'roles'>('users')
const selectedUser = ref<IdentityUserSummary>()
const userDrawerOpen = ref(false)
const selectedRoleId = ref('')
const roleDialogOpen = ref(false)
const editingRole = ref<IdentityRoleSummary>()
const roleForm = reactive({
  code: '',
  name: '',
  description: '',
  status: 'active' as 'active' | 'disabled',
  permissions: [] as string[],
})

/** 内置角色（RO-S4）：平台管理员与员工；员工由系统自动持有，不分配也不移除。 */
const EMPLOYEE_ROLE = 'role-employee'
const assignableRoles = computed(() => roles.value.filter(role => (
  role.status === 'active'
  && role.id !== EMPLOYEE_ROLE
  && !selectedUser.value?.roles.some(assigned => assigned.id === role.id)
  // 只列出不超过操作人自身的角色（功能规则第 13 节），服务端同样复核。
  && (authStore.platformAdmin || permissionsBeyond(role.permissions, authStore.permissions).length === 0)
)))
const permissionNames = computed(() => Object.fromEntries(permissionDefinitions.value.map(permission => [permission.code, permission.name])))
/**
 * 防提权（功能规则第 13 节）的前端提示：服务端逐次复核，这里只决定按钮是否可用与说明文案。
 * 平台管理员角色只有平台管理员能改；含操作人没有的权限的角色只读。
 */
function roleLockReason(role: IdentityRoleSummary) {
  if (role.system) return '内置'
  if (!authStore.canManageIdentity || authStore.platformAdmin) return ''
  return permissionsBeyond(role.permissions, authStore.permissions).length ? '含你没有的权限' : ''
}
const editingRoleLocked = computed(() => !authStore.canManageIdentity || Boolean(editingRole.value && roleLockReason(editingRole.value)))
/** 不能操作自己、平台管理员或权限比自己高的账号（AP13 ③④）。 */
function userLockReason(user: IdentityUserSummary | undefined) {
  if (!user || authStore.platformAdmin) return ''
  if (user.id === authStore.user.id) return '不能操作自己的账号'
  // 与服务端 assertCanManageUser 同一口径：本地授予的任一角色含 admin:* 即为平台管理员；只看启用的角色。
  const localIds = new Set(user.roles.map(role => role.id))
  const heldRoles = roles.value.filter(role => localIds.has(role.id) && role.status === 'active')
  if (localIds.has('role-platform-admin') || heldRoles.some(role => localIds.has(role.id) && role.permissions.includes('admin:*'))) {
    return '平台管理员的账号只有平台管理员可以操作'
  }
  const held = heldRoles.flatMap(role => role.permissions)
  return permissionsBeyond(held, authStore.permissions).length ? '对方的权限比你高，不能操作这个账号' : ''
}
/** 员工的管理类角色：“员工”人人都有，不单独显示。 */
function managementRoles(user: IdentityUserSummary) {
  return user.roles.filter(role => role.id !== EMPLOYEE_ROLE)
}
const selectedUserLockReason = computed(() => userLockReason(selectedUser.value))
const canManageSelectedUser = computed(() => authStore.canManageIdentity && !selectedUserLockReason.value)
const { currentPage: rolePage, pagedItems: pagedRoles } = useListPagination(roles)

async function load() {
  loading.value = true
  error.value = ''
  try {
    const response = await fetch('/auth/admin/configuration', { credentials: 'same-origin' })
    if (!response.ok) throw new Error('登录配置加载失败，请重试')
    const configuration = await response.json() as { localEnabled: boolean }
    localAccountsEnabled.value = configuration.localEnabled === true
    const [nextUsers, nextRoles, nextPermissions] = await Promise.all([
      adminApi.getIdentityUsers(userListRequest()),
      adminApi.getIdentityRoles(),
      adminApi.getLocalPermissions(),
    ])
    applyUserPage(nextUsers)
    roles.value = nextRoles
    permissionDefinitions.value = nextPermissions
    refreshSelectedUser()
    // “钉钉集成 › 未绑定名单 › 代为绑定”带员工 ID 跳转：直接打开该员工的配置抽屉。
    const requested = typeof route?.query.user === 'string' ? users.value.find(user => user.id === route.query.user) : undefined
    if (requested) openUser(requested)
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '身份与权限数据加载失败'
  } finally {
    loading.value = false
  }
}

function openAccount(user?: IdentityUserSummary, reset = false) {
  accountTarget.value = user
  resettingPassword.value = reset
  accountPasswordError.value = ''
  accountNameError.value = ''
  accountError.value = ''
  clearAccountUsernameError()
  Object.assign(accountForm, { username: user?.username ?? '', password: '', name: user?.name ?? '', departmentId: '', email: user?.email ?? '' })
  accountDialogOpen.value = true
  if (!user) void loadDepartmentOptions()
}

async function loadDepartmentOptions() {
  departmentLoadError.value = ''
  try {
    const organization = await adminApi.getOrganization()
    const children = new Map<string | null, OrganizationDepartment[]>()
    for (const department of organization.departments) {
      children.set(department.parentId, [...(children.get(department.parentId) ?? []), department])
    }
    const build = (parentId: string | null): DepartmentOption[] => (children.get(parentId) ?? [])
      .sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name, 'zh-CN'))
      .map(department => ({ value: department.id, label: department.name, children: build(department.id) }))
    departmentOptions.value = build(null)
  } catch (cause) {
    departmentOptions.value = []
    departmentLoadError.value = cause instanceof Error ? cause.message : '部门列表加载失败'
  }
}

function clearAccountUsernameError() {
  accountCheckVersion++
  pendingAccountCheck = undefined
  checkingAccount.value = false
  accountUsernameError.value = ''
}

function checkAccountUsername(): Promise<boolean> {
  const value = accountForm.username
  if (pendingAccountCheck?.value === value) return pendingAccountCheck.promise
  const version = ++accountCheckVersion
  accountUsernameError.value = ''
  if (!value.trim()) {
    accountUsernameError.value = '请输入手机号或邮箱'
    return Promise.resolve(false)
  }
  checkingAccount.value = true
  const promise = (async () => {
    try {
      const result = await adminApi.checkLocalLoginAccount(value)
      if (version !== accountCheckVersion) return false
      if (!result.available) accountUsernameError.value = '登录账号已存在，请使用其他手机号或邮箱'
      return result.available
    } catch (cause) {
      if (version === accountCheckVersion) accountUsernameError.value = cause instanceof Error ? cause.message : '账号检查失败，请重试'
      return false
    } finally {
      if (version === accountCheckVersion) {
        checkingAccount.value = false
        pendingAccountCheck = undefined
      }
    }
  })()
  pendingAccountCheck = { value, promise }
  return promise
}

async function saveAccount() {
  if (!authStore.canManageIdentity || saving.value) return
  accountError.value = ''
  accountNameError.value = !resettingPassword.value && !accountForm.name.trim() ? '请输入姓名' : ''
  accountPasswordError.value = !accountForm.password ? '请输入初始密码'
    : [...accountForm.password].length < 8 || [...accountForm.password].length > 64 ? '密码需为 8–64 个字符' : ''
  if (!resettingPassword.value && !accountForm.username.trim()) accountUsernameError.value = '请输入手机号或邮箱'
  if (accountNameError.value || accountPasswordError.value || (!resettingPassword.value && !accountForm.username.trim())) return
  saving.value = true
  try {
    if (!resettingPassword.value && !await checkAccountUsername()) return
    if (accountTarget.value) {
      const confirmed = await ElMessageBox.confirm(
        `重置密码后，${accountTarget.value.name} 的旧登录会话将失效，首次登录需修改密码。原有角色和业务数据保留。`,
        '确认重置密码',
        { type: 'warning', confirmButtonText: '确认', cancelButtonText: '取消' },
      ).then(() => true).catch(() => false)
      if (!confirmed) return
    }
    if (resettingPassword.value && accountTarget.value) {
      await adminApi.resetLocalPassword(accountTarget.value.id, accountForm.password)
    } else {
      const { departmentId, ...account } = accountForm
      await adminApi.createLocalAccount({ ...account, ...(departmentId ? { departmentId } : {}) })
    }
    accountDialogOpen.value = false
    accountForm.password = ''
    await load()
    ElMessage.success(resettingPassword.value ? '密码已重置，请通过安全渠道交付初始密码' : '账号已开通，请配置角色并通过安全渠道交付初始密码')
  } catch (cause) {
    if (cause instanceof AdminApiError && ['local_account_exists', 'invalid_username'].includes(cause.code)) {
      accountUsernameError.value = cause.message
    } else {
      accountError.value = cause instanceof Error ? cause.message : '账号操作失败，请重试'
    }
  } finally {
    saving.value = false
  }
}

async function toggleAccountStatus() {
  const user = selectedUser.value
  if (!user || !authStore.canManageIdentity) return
  const status = user.status === 'active' ? 'disabled' : 'active'
  const confirmed = await ElMessageBox.confirm(
    status === 'disabled' ? `停用 ${user.name} 后，其所有登录会话立即失效，原有业务数据和授权记录保留。` : `重新启用 ${user.name} 后，可使用现有密码和授权登录。`,
    status === 'disabled' ? '确认停用账号' : '确认启用账号',
    { type: 'warning', confirmButtonText: '确认', cancelButtonText: '取消' },
  ).then(() => true).catch(() => false)
  if (!confirmed) return
  saving.value = true
  try {
    await adminApi.setLocalAccountStatus(user.id, status)
    await load()
    ElMessage.success(status === 'disabled' ? '账号已停用' : '账号已启用')
  } catch (cause) {
    showMutationError(cause, '账号状态更新失败')
  } finally {
    saving.value = false
  }
}

// 可以使用（RO-S4b）：打开员工详情时读取经全体员工、本人或所在部门可见的资源。
const usable = ref<VisibleResource[]>([])
const usableLoading = ref(false)
let usableRequest = 0

async function loadUsable(userId: string) {
  const request = ++usableRequest
  usable.value = []
  usableLoading.value = true
  try {
    const items = await adminApi.userUsableResources(userId)
    if (request === usableRequest) usable.value = items
  } catch {
    if (request === usableRequest) usable.value = []
  } finally {
    if (request === usableRequest) usableLoading.value = false
  }
}

function openUser(user: IdentityUserSummary) {
  selectedUser.value = user
  selectedRoleId.value = ''
  userDrawerOpen.value = true
  void loadUsable(user.id)
}

async function grantRole() {
  if (!selectedUser.value || !selectedRoleId.value || !authStore.canManageIdentity) return
  saving.value = true
  try {
    const user = await adminApi.grantIdentityRole(selectedUser.value.id, { roleId: selectedRoleId.value })
    replaceUser(user)
    selectedRoleId.value = ''
    await refreshRoles()
    ElMessage.success('角色已分配，新的本地权限立即生效')
  } catch (cause) {
    showMutationError(cause, '角色分配失败')
  } finally {
    saving.value = false
  }
}

async function revokeRole(role: IdentityUserSummary['roles'][number]) {
  if (!selectedUser.value || !authStore.canManageIdentity) return
  const confirmed = await ElMessageBox.confirm(
    `确定从 ${selectedUser.value.name} 移除“${role.name}”角色？相关 Session 会立即按新权限重新计算。`,
    '移除角色',
    { type: 'warning', confirmButtonText: '移除角色' },
  ).then(() => true).catch(() => false)
  if (!confirmed) return
  saving.value = true
  try {
    const user = await adminApi.revokeIdentityRole(selectedUser.value.id, role.id)
    replaceUser(user)
    await refreshRoles()
    ElMessage.success('角色已移除')
  } catch (cause) {
    showMutationError(cause, '角色移除失败')
  } finally {
    saving.value = false
  }
}

async function revokeSessions() {
  if (!selectedUser.value || !authStore.canManageIdentity) return
  const confirmed = await ElMessageBox.confirm(
    `将撤销 ${selectedUser.value.name} 的全部登录 Session，需要重新登录。是否继续？`,
    '撤销登录 Session',
    { type: 'warning', confirmButtonText: '撤销 Session' },
  ).then(() => true).catch(() => false)
  if (!confirmed) return
  saving.value = true
  try {
    const result = await adminApi.revokeIdentityUserSessions(selectedUser.value.id)
    selectedUser.value.activeSessionCount = 0
    const target = users.value.find(user => user.id === selectedUser.value?.id)
    if (target) target.activeSessionCount = 0
    ElMessage.success(`已撤销 ${result.revokedSessions} 个 Session`)
  } catch (cause) {
    showMutationError(cause, 'Session 撤销失败')
  } finally {
    saving.value = false
  }
}

function openCreateRole() {
  editingRole.value = undefined
  Object.assign(roleForm, {
    code: '', name: '', description: '', status: 'active', permissions: [],
  })
  roleDialogOpen.value = true
}

function openEditRole(role: IdentityRoleSummary) {
  editingRole.value = role
  Object.assign(roleForm, {
    code: role.code,
    name: role.name,
    description: role.description,
    status: role.status,
    permissions: [...role.permissions],
  })
  roleDialogOpen.value = true
}

async function saveRole() {
  if (editingRoleLocked.value || !roleForm.name.trim()) return
  saving.value = true
  try {
    if (editingRole.value) {
      await adminApi.updateIdentityRole(editingRole.value.id, {
        name: roleForm.name,
        description: roleForm.description,
        status: roleForm.status,
        permissions: roleForm.permissions,
      })
    } else {
      await adminApi.createIdentityRole({
        name: roleForm.name,
        description: roleForm.description,
        permissions: roleForm.permissions,
      })
    }
    await Promise.all([refreshRoles(), refreshUsers()])
    roleDialogOpen.value = false
    ElMessage.success(editingRole.value ? '角色配置已保存' : '角色已创建')
  } catch (cause) {
    showMutationError(cause, '角色保存失败')
  } finally {
    saving.value = false
  }
}

async function refreshUsers() {
  applyUserPage(await adminApi.getIdentityUsers(userListRequest()))
  refreshSelectedUser()
}

async function reloadUsers(resetPage = false) {
  if (resetPage) currentPage.value = 1
  loading.value = true
  error.value = ''
  try {
    await refreshUsers()
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '员工列表加载失败'
  } finally {
    loading.value = false
  }
}

function userListRequest() {
  return {
    query: query.value.trim(),
    status: statusFilter.value,
    dingtalk: dingtalkFilter.value,
    page: currentPage.value,
    pageSize: userPageSize,
  }
}

function applyUserPage(result: IdentityUserPage) {
  users.value = result.items
  userTotal.value = result.total
  currentPage.value = result.page
  userSummary.value = result.summary
}

function dingtalkRowHint(user: IdentityUserSummary) {
  const dingtalk = user.dingtalk
  if (!dingtalk) return ''
  if (dingtalk.status === 'bound') return dingtalkBoundBy(dingtalk.boundBy)
  if (dingtalk.status === 'invalid') return dingtalkRevokeReason(dingtalk.revokeReason) + (dingtalk.selfRebindLocked ? '，已锁定' : '')
  return '收不到钉钉通知'
}

function changeUserPage(page: number) {
  currentPage.value = page
  void reloadUsers()
}

async function refreshRoles() {
  roles.value = await adminApi.getIdentityRoles()
}

function replaceUser(user: IdentityUserSummary) {
  const index = users.value.findIndex(item => item.id === user.id)
  if (index >= 0) users.value[index] = user
  selectedUser.value = user
}

function refreshSelectedUser() {
  if (!selectedUser.value) return
  selectedUser.value = users.value.find(user => user.id === selectedUser.value?.id)
}

function formatDate(value: string | null | undefined) {
  if (!value) return '—'
  const parsed = new Date(value)
  return Number.isFinite(parsed.getTime()) ? parsed.toLocaleString('zh-CN', { hour12: false }) : '—'
}

function showMutationError(cause: unknown, fallback: string) {
  const message = cause instanceof Error ? cause.message : fallback
  error.value = message
  ElMessage.error(message)
}

onMounted(() => void load())
</script>

<template>
  <div class="ops-page identity-page">
    <el-alert
      v-if="error"
      :title="error"
      type="error"
      show-icon
      @close="error = ''"
    />
    <el-alert
      type="info"
      :closable="false"
      show-icon
      title="账号由管理员开通；新账号需分配角色后才能使用。初始密码请通过安全渠道交付，首次登录需修改。"
    />

    <section class="content-panel overview-strip" aria-label="员工与权限概况">
      <dl class="overview-strip__stats">
        <div class="overview-stat">
          <dt>员工账号</dt>
          <dd><strong class="overview-stat__value">{{ userSummary.synchronized }}</strong><small>{{ userSummary.active }} 个有效账号</small></dd>
        </div>
        <div class="overview-stat">
          <dt>管理者</dt>
          <dd><strong class="overview-stat__value">{{ userSummary.authorized }}</strong></dd>
        </div>
        <div class="overview-stat">
          <dt>本地角色</dt>
          <dd><strong class="overview-stat__value">{{ roles.length }}</strong><small>{{ roles.filter(role => role.status === 'active').length }} 个启用</small></dd>
        </div>
      </dl>
      <p v-if="localAccountsEnabled && userSummary.dingtalk" class="overview-strip__hint dingtalk-summary" aria-label="钉钉绑定概况">
        钉钉：已绑定 <strong>{{ userSummary.dingtalk.bound }}</strong>（本人登录 {{ userSummary.dingtalk.selfBound }} · 管理员代绑 {{ userSummary.dingtalk.adminBound }}）
        · 未绑定 <strong>{{ userSummary.dingtalk.unbound + userSummary.dingtalk.invalid }}</strong>
        <a v-if="authStore.canRead('dingtalk')" href="/dingtalk?tab=unbound">查看名单</a>
      </p>
      <p class="overview-strip__hint">账号安全：仅管理员可开通账号。</p>
      <div v-if="authStore.identityProvider === 'local-password'" class="overview-strip__actions">
        <el-button tag="a" href="/change-password" link type="primary">修改我的密码</el-button>
      </div>
    </section>

    <el-tabs v-model="activeTab" class="identity-tabs">
      <el-tab-pane label="员工授权" name="users">
        <section class="content-panel filter-panel">
          <div class="filter-bar">
            <el-input v-model="query" :prefix-icon="Search" clearable aria-label="搜索员工" placeholder="搜索账号、姓名、邮箱或部门" @keyup.enter="reloadUsers(true)" @clear="reloadUsers(true)" />
            <el-select v-model="statusFilter" aria-label="筛选员工状态" @change="reloadUsers(true)">
              <el-option label="全部状态" value="all" />
              <el-option label="有效" value="active" />
              <el-option label="已停用" value="disabled" />
            </el-select>
            <el-select v-if="localAccountsEnabled" v-model="dingtalkFilter" aria-label="筛选钉钉绑定" @change="reloadUsers(true)">
              <el-option label="钉钉：全部" value="all" />
              <el-option label="已绑定" value="bound" />
              <el-option label="未绑定" value="unbound" />
              <el-option label="已失效" value="invalid" />
            </el-select>
            <el-button :icon="Search" @click="reloadUsers(true)">查询</el-button>
            <span class="filter-bar__meta">{{ userTotal }} 名员工</span>
            <el-button v-if="localAccountsEnabled && authStore.canManageIdentity" type="primary" @click="openAccount()">新建账号</el-button>
          </div>
        </section>
        <section class="content-panel content-panel--flush">
          <el-table v-loading="loading" class="data-table" :data="users" empty-text="暂无匹配的员工">
            <el-table-column label="员工" min-width="220">
              <template #default="scope">
                <div class="user-cell">
                  <span class="user-cell__avatar">{{ [...scope.row.name][0] ?? '用' }}</span>
                <span><strong>{{ scope.row.name }}</strong><small :title="scope.row.email ?? undefined">{{ scope.row.email || '未提供邮箱' }}</small></span>
                </div>
              </template>
            </el-table-column>
            <el-table-column label="登录账号" min-width="180" show-overflow-tooltip><template #default="scope"><span class="login-account">{{ scope.row.loginAccount || '未提供' }}</span></template></el-table-column>
            <el-table-column v-if="localAccountsEnabled" label="钉钉" min-width="150">
              <template #default="scope">
                <template v-if="scope.row.dingtalk">
                  <el-tag :type="dingtalkStatusTag[scope.row.dingtalk.status as DingTalkBindingStatus]" effect="plain">{{ dingtalkStatusLabel[scope.row.dingtalk.status as DingTalkBindingStatus] }}</el-tag>
                  <div class="dingtalk-hint">{{ dingtalkRowHint(scope.row) }}</div>
                </template>
                <span v-else class="empty-value">—</span>
              </template>
            </el-table-column>
            <el-table-column prop="department" label="组织 / 部门" min-width="140" show-overflow-tooltip />
            <el-table-column label="管理权限" min-width="180">
              <template #default="scope">
                <div v-if="managementRoles(scope.row).length" class="tag-list">
                  <el-tag v-for="role in managementRoles(scope.row)" :key="role.id" effect="plain" :type="role.status === 'active' ? 'primary' : 'info'">{{ role.name }}</el-tag>
                </div>
                <span v-else class="empty-value">尚未授权</span>
              </template>
            </el-table-column>
            <el-table-column label="账号状态" width="105"><template #default="scope"><el-tag :type="scope.row.status === 'active' ? 'success' : 'info'" effect="plain">{{ scope.row.status === 'active' ? '有效' : '已停用' }}</el-tag></template></el-table-column>
            <el-table-column label="最近活跃" width="180">
              <template #default="scope"><div class="activity-cell"><span>{{ scope.row.lastSeenAt ? formatDate(scope.row.lastSeenAt) : '暂无访问记录' }}</span><small>{{ scope.row.activeSessionCount ? `${scope.row.activeSessionCount} 个活动会话` : '暂无活动会话' }}</small></div></template>
            </el-table-column>
            <el-table-column label="操作" width="95" fixed="right"><template #default="scope"><el-button link type="primary" :icon="UserFilled" @click="openUser(scope.row)">{{ authStore.canManageIdentity ? '配置' : '查看' }}</el-button></template></el-table-column>
          </el-table>
          <div class="table-footer identity-pagination">
            <span>第 {{ currentPage }} 页，共 {{ userTotal }} 名员工</span>
            <el-pagination
              v-model:current-page="currentPage"
              background
              layout="prev, pager, next"
              :total="userTotal"
              :page-size="userPageSize"
              @current-change="changeUserPage"
            />
          </div>
        </section>
      </el-tab-pane>

      <el-tab-pane label="角色与权限" name="roles">
        <section class="content-panel role-toolbar">
          <div><strong>本地角色</strong><span>角色权限由 dsh-work 管理，变更后立即重新计算。</span></div>
          <el-button v-if="authStore.canManageIdentity" type="primary" @click="openCreateRole">新建模块管理员角色</el-button>
        </section>
        <section class="content-panel content-panel--flush">
          <el-table v-loading="loading" class="data-table" :data="pagedRoles" empty-text="暂无角色">
            <el-table-column label="角色" min-width="210"><template #default="scope"><div class="role-cell"><strong>{{ scope.row.name }}</strong><code>{{ scope.row.code }}</code></div></template></el-table-column>
            <el-table-column label="功能权限" min-width="300"><template #default="scope"><div class="tag-list"><el-tag v-for="tag in permissionTags(scope.row.permissions, permissionNames)" :key="tag" effect="plain">{{ tag }}</el-tag><span v-if="!scope.row.permissions.length" class="empty-value">未配置</span></div></template></el-table-column>
            <el-table-column label="持有人" width="150"><template #default="scope">{{ scope.row.id === EMPLOYEE_ROLE ? '全部在职员工' : `${scope.row.userCount} 人` }}</template></el-table-column>
            <el-table-column label="类型" width="100"><template #default="scope">{{ scope.row.system ? '内置' : '按需新增' }}</template></el-table-column>
            <el-table-column label="状态" width="90"><template #default="scope"><el-tag :type="scope.row.status === 'active' ? 'success' : 'info'" effect="plain">{{ scope.row.status === 'active' ? '启用' : '停用' }}</el-tag></template></el-table-column>
            <el-table-column label="操作" width="150" fixed="right"><template #default="scope"><div class="role-actions"><el-button v-if="!scope.row.system" link type="primary" @click="openEditRole(scope.row)">{{ authStore.canManageIdentity && !roleLockReason(scope.row) ? '配置' : '查看' }}</el-button><span v-if="roleLockReason(scope.row) && !scope.row.system" class="role-lock-reason">{{ roleLockReason(scope.row) }}</span></div></template></el-table-column>
          </el-table>
          <div class="table-footer identity-pagination">
            <span>第 {{ rolePage }} 页，共 {{ roles.length }} 个角色</span>
            <el-pagination
              v-model:current-page="rolePage"
              background
              layout="prev, pager, next"
              :total="roles.length"
              :page-size="10"
            />
          </div>
        </section>
      </el-tab-pane>
    </el-tabs>

    <el-dialog v-model="accountDialogOpen" :title="resettingPassword ? '重置密码' : '新建账号'" width="min(520px, calc(100vw - 32px))" :close-on-click-modal="false" @closed="accountForm.password = ''">
      <el-alert v-if="accountTarget" :title="`${accountTarget.name} · ${accountTarget.id}`" type="info" :closable="false" />
      <el-alert v-if="accountError" :title="accountError" type="error" :closable="false" show-icon role="alert" />
      <el-form class="account-form" label-position="top" @submit.prevent="saveAccount">
        <template v-if="!resettingPassword">
          <el-form-item label="登录账号" for="account-username" required :error="accountUsernameError"><el-input id="account-username" v-model="accountForm.username" placeholder="请输入手机号或邮箱" autocomplete="off" autocapitalize="none" :maxlength="254" :disabled="saving" required @input="clearAccountUsernameError" @blur="checkAccountUsername" /><span v-if="checkingAccount" role="status">正在检查账号…</span></el-form-item>
          <template v-if="!accountTarget">
            <el-form-item label="姓名" for="account-name" required :error="accountNameError"><el-input id="account-name" v-model="accountForm.name" :maxlength="80" :disabled="saving" required @input="accountNameError = ''" /></el-form-item>
            <el-alert v-if="departmentLoadError" type="warning" :closable="false" show-icon :title="`部门列表加载失败，可先不选部门，之后在“组织架构”中分配：${departmentLoadError}`" />
            <el-form-item v-if="departmentOptions.length" label="部门" for="account-department">
              <el-tree-select id="account-department" v-model="accountForm.departmentId" :data="departmentOptions" node-key="value" check-strictly default-expand-all clearable filterable placeholder="从组织架构选择（可不选）" :disabled="saving" />
              <p>选中的部门即为该员工的主部门；之后可在“组织架构”中调整。</p>
            </el-form-item>
            <el-form-item label="邮箱" for="account-email"><el-input id="account-email" v-model="accountForm.email" type="email" :maxlength="254" /></el-form-item>
          </template>
        </template>
        <el-form-item label="初始密码" for="account-password" required :error="accountPasswordError"><el-input id="account-password" v-model="accountForm.password" type="password" show-password autocomplete="new-password" :minlength="8" :maxlength="64" :disabled="saving" required @input="accountPasswordError = ''" /></el-form-item>
        <p>8–64 个字符，首次登录需修改。请通过安全渠道交付给员工。</p>
      </el-form>
      <template #footer><el-button :disabled="saving" @click="accountDialogOpen = false">取消</el-button><el-button type="primary" :loading="saving" @click="saveAccount">{{ resettingPassword ? '重置密码' : '开通账号' }}</el-button></template>
    </el-dialog>

    <el-drawer v-model="userDrawerOpen" size="min(680px, 100vw)" title="员工授权配置">
      <el-alert v-if="authStore.canManageIdentity && selectedUserLockReason" class="drawer-lock-alert" type="info" :closable="false" :title="`${selectedUserLockReason}；可以查看，不能修改。`" />
      <template v-if="selectedUser">
        <section class="user-detail-hero">
          <span class="user-detail-hero__avatar">{{ [...selectedUser.name][0] ?? '用' }}</span>
          <div><h2>{{ selectedUser.name }}</h2><p>{{ selectedUser.email ?? '未提供邮箱' }} · {{ selectedUser.department }}</p></div>
          <el-tag :type="selectedUser.status === 'active' ? 'success' : 'info'" effect="plain">{{ selectedUser.status === 'active' ? '有效' : '已停用' }}</el-tag>
        </section>
        <el-alert v-if="selectedUser.status === 'disabled'" type="warning" :closable="false" show-icon title="该员工已停用，无法登录；原有授权配置保留，便于审计或恢复。" />

        <section class="drawer-section" aria-label="账号信息">
          <div class="drawer-section__heading"><strong>账号信息</strong></div>
          <el-descriptions :column="1" border class="account-details">
            <el-descriptions-item label="登录账号">{{ selectedUser.loginAccount || '未提供' }}</el-descriptions-item>
            <el-descriptions-item label="最近活跃">{{ selectedUser.lastSeenAt ? formatDate(selectedUser.lastSeenAt) : '暂无访问记录' }}</el-descriptions-item>
            <el-descriptions-item label="活动会话">{{ selectedUser.activeSessionCount }}</el-descriptions-item>
          </el-descriptions>
        </section>

        <section v-if="localAccountsEnabled && canManageSelectedUser && selectedUser.username" class="drawer-section">
          <div class="drawer-section__heading"><div><strong>独立账号</strong><span>{{ selectedUser.username }}</span></div></div>
          <div class="inline-form">
            <el-button v-if="selectedUser.id !== authStore.user.id" :disabled="saving" @click="openAccount(selectedUser, true)">重置密码</el-button>
            <el-button :type="selectedUser.status === 'active' ? 'danger' : 'primary'" :loading="saving" @click="toggleAccountStatus">{{ selectedUser.status === 'active' ? '停用账号' : '启用账号' }}</el-button>
          </div>
        </section>
        <DingTalkBindingPanel
          v-if="localAccountsEnabled && authStore.canRead('dingtalk') && selectedUser.username"
          :user-id="selectedUser.id"
          :user-name="selectedUser.name"
          :can-manage="selectedUser.status === 'active' && authStore.canWrite('dingtalk') && !selectedUserLockReason"
          @changed="void refreshUsers()"
        />

        <section class="drawer-section">
          <div class="drawer-section__heading"><div><strong>角色</strong></div></div>
          <div class="assigned-roles">
            <div class="assigned-role">
              <span><strong>员工</strong></span>
            </div>
            <div v-for="role in managementRoles(selectedUser)" :key="role.id" class="assigned-role">
              <span><strong>{{ role.name }}</strong><code>{{ role.code }}</code></span>
              <el-button v-if="canManageSelectedUser" link type="danger" :disabled="saving" @click="revokeRole(role)">移除</el-button>
            </div>
          </div>
          <div v-if="canManageSelectedUser" class="inline-form">
            <el-select v-model="selectedRoleId" aria-label="选择要分配的角色" filterable placeholder="选择要分配的角色"><el-option v-for="role in assignableRoles" :key="role.id" :label="role.name" :value="role.id" /></el-select>
            <el-button type="primary" :loading="saving" :disabled="!selectedRoleId" @click="grantRole">设为管理者</el-button>
          </div>
        </section>

        <section class="drawer-section" aria-label="可以使用">
          <div class="drawer-section__heading">
            <div><strong>可以使用</strong></div>
            <router-link v-if="authStore.canRead('org')" class="drawer-link" to="/organization">在组织架构中查看所属部门</router-link>
          </div>
          <VisibleResourceTable :items="usable" :loading="usableLoading" mode="user" empty-text="暂无可用资源" />
        </section>

        <section class="drawer-section">
          <div class="drawer-section__heading"><div><strong>登录 Session</strong><span>{{ selectedUser.activeSessionCount }} 个有效 Session · 最近活动 {{ formatDate(selectedUser.lastSeenAt) }}</span></div></div>
          <el-button v-if="canManageSelectedUser" type="danger" plain :disabled="selectedUser.activeSessionCount === 0 || saving" @click="revokeSessions">撤销全部 Session</el-button>
        </section>
      </template>
    </el-drawer>

    <el-dialog v-model="roleDialogOpen" :title="editingRole ? `${editingRoleLocked ? '查看' : '配置'}角色：${editingRole.name}` : '新建模块管理员角色'" width="min(1080px, calc(100vw - 32px))">
      <el-form label-position="top" :disabled="editingRoleLocked">
        <el-alert v-if="authStore.canManageIdentity && editingRole && roleLockReason(editingRole)" class="role-lock-alert" type="info" :closable="false" :title="`${roleLockReason(editingRole)}，只能查看。`" />
        <div class="form-grid">
          <el-form-item label="角色名称" required><el-input v-model="roleForm.name" placeholder="例如 钉钉集成管理员" /></el-form-item>
          <el-form-item label="角色编码">
            <div class="role-code"><code>{{ editingRole ? roleForm.code : '保存后生成' }}</code><span>{{ editingRole ? '系统生成，不可修改' : '系统自动生成，不需要填写' }}</span></div>
          </el-form-item>
        </div>
        <el-form-item label="角色说明"><el-input v-model="roleForm.description" type="textarea" :rows="2" maxlength="500" show-word-limit /></el-form-item>
        <el-form-item label="状态"><el-radio-group v-model="roleForm.status" :disabled="editingRole?.id === 'role-platform-admin'"><el-radio value="active">启用</el-radio><el-radio value="disabled">停用</el-radio></el-radio-group></el-form-item>
        <el-form-item label="功能权限">
          <RolePermissionEditor
            v-model="roleForm.permissions"
            :actor-permissions="authStore.permissions"
            :locked="editingRoleLocked"
            :platform-role="editingRole?.id === 'role-platform-admin'"
          />
        </el-form-item>
      </el-form>
      <template #footer><el-button @click="roleDialogOpen = false">{{ editingRoleLocked ? '关闭' : '取消' }}</el-button><el-button v-if="!editingRoleLocked" type="primary" :loading="saving" :disabled="!roleForm.name.trim()" @click="saveRole">{{ editingRole ? '保存角色' : '创建角色' }}</el-button></template>
    </el-dialog>
  </div>
</template>

<style scoped>
.identity-tabs { width: 100%; }
.dingtalk-hint { margin-top: 2px; font-size: 12px; color: var(--el-text-color-secondary); }
.dingtalk-summary a { margin-left: 6px; }
.filter-bar .el-input { width: 340px; }
.filter-bar .el-select { width: 140px; }
.identity-pagination { justify-content: space-between; padding: 14px var(--spacing-card); }
.user-cell { display: flex; min-width: 0; align-items: center; gap: 10px; }
.user-cell__avatar, .user-detail-hero__avatar { display: grid; flex: 0 0 auto; place-items: center; border-radius: 50%; color: var(--color-primary); background: var(--color-primary-light); font-weight: var(--font-weight-title); }
.user-cell__avatar { width: 34px; height: 34px; }
.user-cell > span:last-child, .role-cell { display: flex; min-width: 0; flex-direction: column; }
.user-cell strong, .role-cell strong { color: var(--color-text-heading); font-size: var(--font-size-caption); }
.user-cell small, .role-cell code { margin-top: 3px; overflow: hidden; color: var(--color-text-muted); font-size: var(--font-size-badge); text-overflow: ellipsis; white-space: nowrap; }
.login-account { color: var(--color-text-heading); font-size: var(--font-size-caption); }
.activity-cell { display: flex; flex-direction: column; font-size: var(--font-size-caption); }
.activity-cell small { color: var(--color-text-muted); font-size: var(--font-size-badge); }
.account-details { overflow-wrap: anywhere; }
.tag-list { display: flex; flex-wrap: wrap; gap: 5px; }
.empty-value { color: var(--color-text-muted); font-size: var(--font-size-badge); }
.role-toolbar { display: flex; align-items: center; justify-content: space-between; gap: 16px; }
.role-toolbar > div { display: flex; flex-direction: column; }
.role-toolbar strong { color: var(--color-text-heading); }
.role-toolbar span { margin-top: 4px; color: var(--color-text-muted); font-size: var(--font-size-badge); }
.user-detail-hero { display: grid; grid-template-columns: auto 1fr auto; align-items: center; gap: 14px; padding: var(--spacing-card); border-radius: var(--radius-card); background: var(--color-bg-subtle); }
.user-detail-hero__avatar { width: 48px; height: 48px; font-size: var(--font-size-heading); }
.user-detail-hero h2 { margin: 0; color: var(--color-text-heading); font-size: var(--font-size-title); }
.user-detail-hero p { margin: 5px 0 0; color: var(--color-text-secondary); font-size: var(--font-size-caption); }
.drawer-section { margin-top: 22px; padding-top: 20px; border-top: 1px solid var(--color-border); }
.drawer-section__heading { display: flex; align-items: center; justify-content: space-between; margin-bottom: 12px; }
.drawer-section__heading > div { display: flex; flex-direction: column; }
.drawer-section__heading strong { color: var(--color-text-heading); }
.drawer-link { color: var(--color-primary); font-size: var(--font-size-badge); text-decoration: none; }
.drawer-link:hover { text-decoration: underline; }
.drawer-section__heading span { margin-top: 3px; color: var(--color-text-muted); font-size: var(--font-size-badge); }
.assigned-roles { display: grid; gap: 8px; }
.assigned-role { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 10px 12px; border: 1px solid var(--color-border); border-radius: var(--radius-tag); }
.assigned-role > span { display: flex; flex-direction: column; }
.assigned-role strong { color: var(--color-text-primary); font-size: var(--font-size-caption); }
.assigned-role code { margin-top: 3px; color: var(--color-text-muted); font-size: var(--font-size-badge); }
.inline-form { display: flex; align-items: center; gap: 10px; margin-top: 12px; }
.inline-form .el-select, .drawer-section > .el-select, .el-dialog .el-select { width: 100%; }
.inline-form .el-select { flex: 1; }
.account-form :deep(.el-form-item__error) { position: static; width: 100%; }
.form-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
.role-code { display: flex; height: 32px; align-items: center; gap: 8px; }
.role-code code { color: var(--color-text-primary); }
.role-code span, .role-lock-reason { color: var(--color-text-secondary); font-size: var(--font-size-badge); }
.role-actions { display: flex; flex-direction: column; align-items: flex-start; }
.role-lock-alert, .drawer-lock-alert { margin-bottom: 12px; }
.permission-groups { display: grid; width: 100%; gap: 12px; }
.permission-groups section { padding: 12px; border: 1px solid var(--color-border); border-radius: var(--radius-tag); }
.permission-groups section > strong { display: block; margin-bottom: 8px; color: var(--color-text-heading); font-size: var(--font-size-caption); }
.permission-groups :deep(.el-checkbox-group) { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 7px 14px; }
.permission-groups :deep(.el-checkbox) { height: auto; margin: 0; align-items: flex-start; }
.permission-groups :deep(.el-checkbox__label) { display: flex; min-width: 0; flex-direction: column; line-height: 1.4; }
.permission-groups small { color: var(--color-text-muted); font-size: var(--font-size-micro); }
@media (max-width: 700px) { .role-toolbar { align-items: stretch; flex-direction: column; } .filter-bar, .filter-bar .el-input, .filter-bar .el-select { width: 100%; } .form-grid, .permission-groups :deep(.el-checkbox-group) { grid-template-columns: 1fr; } .user-detail-hero { grid-template-columns: auto 1fr; } .user-detail-hero > .el-tag { grid-column: 1 / -1; justify-self: start; } }
</style>
