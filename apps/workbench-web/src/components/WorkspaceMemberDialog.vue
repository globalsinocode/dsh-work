<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { Plus, Search } from '@element-plus/icons-vue'

import { workbenchApi } from '@/api/client'
import type {
  TeamMemberRole,
  WorkspaceMember,
} from '@/types/domain'
import { notifyActionFailure } from '@/utils/feedback'
import { knowledgePauseNotice } from '@/utils/knowledge-pause'

const props = withDefaults(
  defineProps<{
    open: boolean
    workspaceId: string
    workspaceName?: string
    /** 当前操作人的空间身份；无法判定时传 `null`，此时员工段只读、不渲染写入口。 */
    currentUserRole?: TeamMemberRole | null
    /** 员工成员列表：需要 `GET /workspaces/:id/members`（T6 报告的后端缺口）。 */
    members?: WorkspaceMember[]
    /** 员工成员列表不可用时的说明（例如后端尚未提供列表接口）。 */
    membersWarning?: string
    /**
     * 空间是否已归档。归档属执行轨（3-T1/3-T2）：成员的**所有写入口**
     * 必须隐藏——服务端会 403，渲染出来只是让用户走进死路（design §2.7/§3）。
     * 例外：移除成员（紧急收权）仍可用，服务端显式 allowArchived。
     */
    archived?: boolean
  }>(),
  {
    workspaceName: '',
    currentUserRole: null,
    members: () => [],
    membersWarning: '',
    archived: false,
  },
)

const emit = defineEmits<{
  'update:open': [value: boolean]
  refresh: []
}>()

const employeeSearch = ref<{
  open: boolean
  loading: boolean
  query: string
  items: Array<{ id: string; displayName: string; department: string }>
  nextCursor: string | null
}>({ open: false, loading: false, query: '', items: [], nextCursor: null })
const addingEmployee = ref('')

/**
 * 空间身份只有创建人与成员两类，成员权限相同（方案 14.6）：任一成员都可添加同事、
 * 移除除创建人以外的成员。归档空间不渲染添加入口；移除仍保留（紧急收权）。
 */
const isMember = computed(() => props.currentUserRole !== null)
const canManageEmployees = computed(() => !props.archived && isMember.value)

function canRemove(member: WorkspaceMember) {
  return isMember.value && member.role !== 'owner'
}

watch(() => props.members, () => {
  if (employeeSearch.value.open) void ensureEmployeeCandidates()
})

/**
 * M-R5 操作世代：空间切换、弹窗关闭都会递增——旧确认框在 A→B→A 或
 * 关闭重开后不得复活；仅比对 workspaceId 不够（回到同一空间时仍相等）。
 * 候选搜索另用 searchSeq 保证同空间乱序响应「后到先输」不覆盖新结果。
 */
let dialogGeneration = 0
let candidateSearchSeq = 0
// 组件直接卸载（离开整个空间页）时 props.open 未必先变 false——watcher 停了
// 但挂起的确认 Promise 还活着，没有 disposed 守卫旧操作仍会发写请求（四审）。
let disposed = false
const generationAlive = (gen: number) => !disposed && gen === dialogGeneration && props.open

watch(() => props.workspaceId, () => {
  dialogGeneration += 1
})
watch(() => props.open, (open) => {
  if (!open) dialogGeneration += 1
})

/** 已加入者按服务端口径排除，前端再按本地成员列表兜底去重。 */
async function ensureEmployeeCandidates(reset = true) {
  if (!canManageEmployees.value || !props.workspaceId || !props.open) return
  const workspaceId = props.workspaceId
  const gen = dialogGeneration
  const seq = ++candidateSearchSeq
  const query = employeeSearch.value.query
  if (reset) {
    employeeSearch.value.items = []
    employeeSearch.value.nextCursor = null
  }
  employeeSearch.value.loading = true
  try {
    const page = await workbenchApi.listMemberCandidates(workspaceId, {
      ...(query ? { query } : {}),
      ...(reset ? {} : employeeSearch.value.nextCursor ? { cursor: employeeSearch.value.nextCursor } : {}),
      limit: 10,
    })
    if (!generationAlive(gen) || props.workspaceId !== workspaceId || seq !== candidateSearchSeq) return
    const joined = new Set(props.members.map(member => member.userId))
    const merged = reset ? page.items : [...employeeSearch.value.items, ...page.items]
    employeeSearch.value.items = merged.filter(item => !joined.has(item.id))
    employeeSearch.value.nextCursor = page.nextCursor
  } catch (error) {
    if (!generationAlive(gen) || props.workspaceId !== workspaceId || seq !== candidateSearchSeq) return
    notifyActionFailure('搜索员工', '企业员工目录', error, '稍后重试；仍失败请联系管理员检查员工目录权限。')
  } finally {
    if (generationAlive(gen) && props.workspaceId === workspaceId && seq === candidateSearchSeq) {
      employeeSearch.value.loading = false
    }
  }
}

let employeeSearchTimer: ReturnType<typeof setTimeout> | undefined
function onEmployeeSearchInput(value: string) {
  if (value === employeeSearch.value.query) return
  employeeSearch.value.query = value
  if (employeeSearchTimer) clearTimeout(employeeSearchTimer)
  employeeSearchTimer = setTimeout(() => void ensureEmployeeCandidates(), 300)
}

function openEmployeeSearch() {
  employeeSearch.value.open = true
  void ensureEmployeeCandidates()
}

async function addEmployee(candidateUserId: string) {
  if (addingEmployee.value) return
  const workspaceId = props.workspaceId
  const gen = dialogGeneration
  addingEmployee.value = candidateUserId
  try {
    // 会因此暂停检索的知识库在加入前列出（GC-S4），仍可继续添加。
    const notice = await knowledgePauseNotice(workspaceId, [candidateUserId])
    if (notice) {
      try {
        await ElMessageBox.confirm(notice, '添加成员', { confirmButtonText: '添加', cancelButtonText: '取消', type: 'warning' })
      } catch {
        return
      }
    }
    if (!generationAlive(gen) || props.workspaceId !== workspaceId) return
    await workbenchApi.addWorkspaceMember(workspaceId, { userId: candidateUserId, role: 'member' })
    if (!generationAlive(gen) || props.workspaceId !== workspaceId) return
    ElMessage.success('已添加员工成员')
    employeeSearch.value.open = false
    employeeSearch.value.query = ''
    emit('refresh')
  } catch (error) {
    if (!generationAlive(gen) || props.workspaceId !== workspaceId) return
    notifyActionFailure('添加员工', `工作空间“${props.workspaceName}”`, error, '确认该员工在职、有应用访问资格且尚未加入本空间。')
  } finally {
    addingEmployee.value = ''
  }
}

async function removeMember(member: WorkspaceMember) {
  if (!canRemove(member)) return
  // 评审中6+M-R5：确认框打开前捕获空间、目标与世代——确认等待期间
  // 切团队、关闭弹窗或 A→B→A 往返后按「确认」，旧操作一律作废。
  const workspaceId = props.workspaceId
  const memberId = member.userId
  const gen = dialogGeneration
  try {
    await ElMessageBox.confirm(
      `移除后“${member.displayName}”立即失去该空间的后续访问；其已共享的贡献与作者归属保留，下载链接会重新鉴权。`,
      `移除成员“${member.displayName}”？`,
      { confirmButtonText: '移除成员', cancelButtonText: '取消', type: 'warning', confirmButtonClass: 'el-button--danger' },
    )
  } catch {
    return
  }
  if (!generationAlive(gen) || props.workspaceId !== workspaceId) return
  try {
    await workbenchApi.removeWorkspaceMember(workspaceId, memberId)
    if (!generationAlive(gen) || props.workspaceId !== workspaceId) return
    ElMessage.success(`已移除“${member.displayName}”`)
    emit('refresh')
  } catch (error) {
    if (!generationAlive(gen) || props.workspaceId !== workspaceId) return
    notifyActionFailure('移除成员', `成员“${member.displayName}”`, error, '刷新成员列表后重试。')
  }
}

function close() {
  emit('update:open', false)
}

onBeforeUnmount(() => {
  disposed = true
  dialogGeneration += 1
  candidateSearchSeq += 1
  if (employeeSearchTimer) clearTimeout(employeeSearchTimer)
})

defineExpose({ ensureEmployeeCandidates })
</script>

<template>
  <el-dialog
    :model-value="open"
    class="member-dialog"
    title="管理成员"
    width="min(600px, calc(100vw - 32px))"
    :append-to-body="false"
    @update:model-value="emit('update:open', $event)"
  >
    <div class="member-dialog__body">
      <section data-testid="member-section-employee" class="member-dialog__section">
        <header class="member-dialog__section-heading">
          <h3>员工</h3>
          <span>{{ members.length }} 位员工</span>
        </header>

        <p v-if="membersWarning" class="member-dialog__warning">{{ membersWarning }}</p>

        <div v-if="members.length" class="member-dialog__list">
          <article
            v-for="member in members"
            :key="member.userId"
            data-testid="member-row"
            class="member-dialog__row"
          >
            <span class="member-dialog__avatar">{{ Array.from(member.displayName)[0] ?? '成' }}</span>
            <div class="member-dialog__copy">
              <strong>{{ member.displayName }}</strong>
              <span v-if="member.department">· {{ member.department }}</span>
            </div>

            <span v-if="member.role === 'owner'" data-testid="member-role-owner" class="member-dialog__role-owner">创建人</span>
            <span v-else />

            <el-button
              v-if="canRemove(member)"
              data-testid="member-remove"
              plain
              @click="removeMember(member)"
            >
              移除
            </el-button>
          </article>
        </div>

        <p v-else data-testid="member-empty" class="member-dialog__empty">尚未添加员工</p>

        <div v-if="canManageEmployees" class="member-dialog__add">
          <el-button data-testid="member-add-employee" :icon="Plus" @click="openEmployeeSearch">添加员工</el-button>
        </div>

        <div v-if="employeeSearch.open" class="member-dialog__picker">
          <el-input
            data-testid="member-candidate-search"
            :model-value="employeeSearch.query"
            :prefix-icon="Search"
            placeholder="输入姓名搜索企业员工"
            clearable
            @update:model-value="onEmployeeSearchInput"
          />
          <p class="member-dialog__picker-note">仅显示在职、有应用访问资格且尚未加入本空间的员工。</p>
          <div v-if="employeeSearch.items.length" class="member-dialog__picker-list">
            <article
              v-for="item in employeeSearch.items"
              :key="item.id"
              data-testid="member-candidate-row"
              class="member-dialog__picker-row"
            >
              <div class="member-dialog__copy">
                <strong>{{ item.displayName }}</strong>
                <span>{{ item.department }}</span>
              </div>
              <el-button :disabled="addingEmployee === item.id" @click="addEmployee(item.id)">加入</el-button>
            </article>
          </div>
          <p v-else-if="!employeeSearch.loading" class="member-dialog__empty">没有可添加的员工</p>
          <el-button
            v-if="employeeSearch.nextCursor"
            data-testid="member-candidate-more"
            text
            @click="ensureEmployeeCandidates(false)"
          >
            加载更多
          </el-button>
        </div>
      </section>

      <footer class="member-dialog__footer">
        <el-button data-testid="member-dialog-close" @click="close">关闭</el-button>
      </footer>
    </div>
  </el-dialog>
</template>

<style scoped>
.member-dialog__footer {
  display: flex;
  justify-content: flex-end;
  padding-top: 4px;
}

.member-dialog__body {
  display: flex;
  flex-direction: column;
  gap: 18px;
  max-height: 62vh;
  overflow-y: auto;
}

.member-dialog__section {
  padding: 13px;
  border: 1px solid #e6e8e5;
  border-radius: 11px;
  background: #fff;
}

.member-dialog__section-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.member-dialog__section-heading h3 {
  margin: 0;
  color: #303430;
  font-size: var(--dsh-font-size-caption);
  font-weight: 650;
}

.member-dialog__section-heading span {
  color: #9ba09c;
  font-size: var(--dsh-font-size-micro);
}

.member-dialog__list {
  margin-top: 9px;
}

.member-dialog__row {
  display: grid;
  grid-template-columns: 32px minmax(0, 1fr) auto auto;
  align-items: center;
  gap: 10px;
  min-height: 54px;
  padding: 7px 0;
  border-bottom: 1px solid #eef0ed;
}

.member-dialog__row:last-child {
  border-bottom: 0;
}

.member-dialog__avatar {
  display: grid;
  width: 30px;
  height: 30px;
  place-items: center;
  border-radius: 50%;
  color: #31443e;
  background: #d9ece3;
  font-size: var(--dsh-font-size-badge);
  font-weight: 650;
}

.member-dialog__copy {
  display: flex;
  min-width: 0;
  flex-direction: column;
}

.member-dialog__copy strong {
  overflow: hidden;
  color: #303530;
  font-size: var(--dsh-font-size-caption);
  font-weight: 630;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.member-dialog__copy span {
  margin-top: 3px;
  overflow: hidden;
  color: #909691;
  font-size: var(--dsh-font-size-micro);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.member-dialog__role-owner {
  color: #6f756f;
  font-size: var(--dsh-font-size-micro);
}

.member-dialog__empty,
.member-dialog__warning,
.member-dialog__picker-note {
  margin: 9px 0 0;
  color: #909691;
  font-size: var(--dsh-font-size-micro);
  line-height: 1.6;
}

.member-dialog__empty {
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.member-dialog__warning {
  color: #a4642a;
}

.member-dialog__add {
  margin-top: 10px;
}

.member-dialog__picker {
  margin-top: 10px;
  padding: 10px;
  border: 1px dashed #d7ded9;
  border-radius: 10px;
  background: #fafbf9;
}

.member-dialog__picker-list {
  margin-top: 8px;
}

.member-dialog__picker-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 7px 0;
  border-bottom: 1px solid #eef0ed;
}

.member-dialog__picker-row:last-child {
  border-bottom: 0;
}

@media (max-width: 640px) {
  .member-dialog__row {
    grid-template-columns: 32px minmax(0, 1fr);
  }

  .member-dialog__role-owner {
    grid-column: 2 / -1;
  }
}
</style>
