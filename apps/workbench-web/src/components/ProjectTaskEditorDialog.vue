<script setup lang="ts">
import { computed, ref } from 'vue'
import { ElMessage } from 'element-plus'

import { workbenchApi } from '@/api/client'
import type { ProjectTask, WorkspaceAgentMember, WorkspaceFile, WorkspaceMember } from '@/types/domain'
import { notifyActionFailure } from '@/utils/feedback'
import {
  defaultScheduleDraft,
  draftFromSchedule,
  scheduleInputFromDraft,
  scheduleModeLabels,
  weekdayOptions,
  type ScheduleDraft,
  type ScheduleMode,
} from '@/utils/project-task-schedule'

/** 项目任务的新建 / 编辑对话框（项目空间方案第 5 节；S4 执行规则见第 11 节）。 */
const props = defineProps<{
  workspaceId: string
  workspaceName: string
  members: WorkspaceMember[]
  agentMembers: WorkspaceAgentMember[]
  files: WorkspaceFile[]
}>()
const emit = defineEmits<{
  /** 保存成功：新建时带上新任务与是否“保存并立即执行”，编辑时为 null。 */
  saved: [created: ProjectTask | null, startNow: boolean]
  /** 写入被拒绝，由任务面板决定是否刷新空间状态。 */
  'write-failed': [error: unknown]
}>()

const editor = ref<{
  open: boolean
  taskId: string | null
  title: string
  description: string
  assignee: string
  inputFileIds: string[]
  dueDate: string | null
  /** S4：Agent 任务的执行规则。 */
  schedule: ScheduleDraft
}>({ open: false, taskId: null, title: '', description: '', assignee: '', inputFileIds: [], dueDate: null, schedule: defaultScheduleDraft() })
const saving = ref(false)

/** 负责人选项：非只读员工成员 + 可用 Agent 成员；值编码为 `employee:<id>` / `agent:<id>`。 */
const employeeOptions = computed(() => props.members
  .filter(member => member.role !== 'viewer')
  .map(member => ({ value: `employee:${member.userId}`, label: member.displayName })))
const agentOptions = computed(() => props.agentMembers
  .filter(member => member.status === 'available')
  .map(member => ({ value: `agent:${member.id}`, label: member.name })))
const editorAssigneeIsAgent = computed(() => editor.value.assignee.startsWith('agent:'))
/** Agent 任务可引用已解析成功的共享文件（当前展示版本）。 */
const referenceableFiles = computed(() => props.files.filter(file => file.canReference === true))

function openCreate() {
  editor.value = {
    open: true, taskId: null, title: '', description: '', assignee: '', inputFileIds: [], dueDate: null,
    schedule: defaultScheduleDraft(),
  }
}

const scheduleModes = Object.entries(scheduleModeLabels).map(([value, label]) => ({ value: value as ScheduleMode, label }))

function openEdit(task: ProjectTask) {
  editor.value = {
    open: true,
    taskId: task.id,
    title: task.title,
    description: task.description,
    assignee: task.assignee.type === 'agent' ? `agent:${task.assignee.agentMemberId}` : `employee:${task.assignee.userId}`,
    inputFileIds: task.inputFiles.map(file => file.fileObjectId),
    dueDate: task.dueDate,
    schedule: draftFromSchedule(task.schedule),
  }
}

/** 保存任务；新建 Agent 任务时可“保存并立即执行”。 */
async function saveTask(startNow = false) {
  if (saving.value) return
  const title = editor.value.title.trim()
  if (!title) {
    ElMessage.warning('请填写任务标题')
    return
  }
  const [type, id] = editor.value.assignee.split(/:(.*)/s)
  if ((type !== 'employee' && type !== 'agent') || !id) {
    ElMessage.warning('请选择负责人')
    return
  }
  const input = {
    title,
    description: editor.value.description.trim(),
    assignee: { type, id } as const,
    inputFileIds: type === 'agent' ? editor.value.inputFileIds : [],
    dueDate: editor.value.dueDate || null,
    ...(type === 'agent' ? { schedule: scheduleInputFromDraft(editor.value.schedule) } : {}),
  }
  if (type === 'agent' && editor.value.schedule.mode === 'weekly' && !editor.value.schedule.weekdays.length) {
    ElMessage.warning('请选择每周执行的星期')
    return
  }
  saving.value = true
  try {
    if (editor.value.taskId) {
      await workbenchApi.updateProjectTask(props.workspaceId, editor.value.taskId, input)
      ElMessage.success('任务已更新')
      editor.value.open = false
      emit('saved', null, false)
    } else {
      const created = await workbenchApi.createProjectTask(props.workspaceId, { ...input, ...(startNow ? { startNow: true } : {}) })
      ElMessage.success(startNow ? '任务已创建并开始执行' : '任务已创建')
      editor.value.open = false
      emit('saved', created, startNow)
    }
  } catch (error) {
    // 保存失败保留表单输入。
    notifyActionFailure(editor.value.taskId ? '更新任务' : '创建任务', `项目空间“${props.workspaceName}”`, error, '检查负责人与引用文件后重试。')
    emit('write-failed', error)
  } finally {
    saving.value = false
  }
}

function close() {
  editor.value.open = false
}

defineExpose({ openCreate, openEdit, close })
</script>

<template>
  <el-dialog
    v-model="editor.open"
    :title="editor.taskId ? '编辑任务' : '新建任务'"
    width="min(560px, calc(100vw - 32px))"
    :close-on-click-modal="false"
    :append-to-body="false"
  >
    <form class="project-tasks__form" @submit.prevent="saveTask()">
      <div class="project-tasks__field">
        <span>任务标题</span>
        <el-input v-model="editor.title" data-testid="project-task-title" maxlength="120" show-word-limit aria-label="任务标题" />
      </div>
      <div class="project-tasks__field">
        <span>任务说明（可选）</span>
        <el-input
          v-model="editor.description"
          data-testid="project-task-description"
          type="textarea"
          :rows="4"
          maxlength="4000"
          placeholder="期望的交付物、注意事项"
          aria-label="任务说明"
        />
      </div>
      <div class="project-tasks__field">
        <span>负责人</span>
        <el-select v-model="editor.assignee" class="project-field__control" data-testid="project-task-assignee" placeholder="选择同事或 Agent" aria-label="负责人">
          <el-option-group v-if="employeeOptions.length" label="同事">
            <el-option v-for="option in employeeOptions" :key="option.value" :label="option.label" :value="option.value" />
          </el-option-group>
          <el-option-group v-if="agentOptions.length" label="Agent">
            <el-option v-for="option in agentOptions" :key="option.value" :label="option.label" :value="option.value" />
          </el-option-group>
        </el-select>
      </div>
      <div v-if="editorAssigneeIsAgent" class="project-tasks__field">
        <span>引用共享文件（可选，最多 5 个）</span>
        <el-select
          class="project-field__control"
          v-model="editor.inputFileIds"
          multiple
          :multiple-limit="5"
          placeholder="选择已解析成功的共享文件"
          aria-label="引用共享文件"
        >
          <el-option
            v-for="file in referenceableFiles"
            :key="file.id"
            :label="file.versionNo ? `${file.name}（V${file.versionNo}）` : file.name"
            :value="file.id"
          />
        </el-select>
      </div>
      <div class="project-tasks__field">
        <span>截止时间（可选）</span>
        <el-date-picker v-model="editor.dueDate" class="project-field__control" type="date" value-format="YYYY-MM-DD" placeholder="选择日期" clearable aria-label="截止时间" />
      </div>
      <fieldset v-if="editorAssigneeIsAgent" class="project-tasks__schedule" data-testid="project-task-schedule-editor">
        <legend>执行规则</legend>
        <el-radio-group v-model="editor.schedule.mode" aria-label="执行频率" data-testid="project-task-schedule-mode">
          <el-radio-button v-for="option in scheduleModes" :key="option.value" :value="option.value">{{ option.label }}</el-radio-button>
        </el-radio-group>
        <el-checkbox-group v-if="editor.schedule.mode === 'weekly'" v-model="editor.schedule.weekdays" aria-label="每周执行的星期">
          <el-checkbox-button v-for="day in weekdayOptions" :key="day.value" :value="day.value">{{ day.label }}</el-checkbox-button>
        </el-checkbox-group>
        <div v-if="editor.schedule.mode !== 'manual'" class="project-tasks__schedule-time">
          <span>执行时间</span>
          <el-time-select
            v-model="editor.schedule.timeOfDay"
            start="00:00"
            step="00:30"
            end="23:30"
            :clearable="false"
            aria-label="执行时间"
            data-testid="project-task-schedule-time"
          />
        </div>
        <p class="project-tasks__muted">
          任何规则下都可以随时“立即执行”。任务标记完成、过了截止日期或连续失败 3 次时，定时执行会停止或暂停。
        </p>
      </fieldset>
      <p v-if="editor.taskId && editorAssigneeIsAgent" class="project-tasks__muted">改派给其他 Agent 后会从新的任务对话开始。</p>
    </form>
    <template #footer>
      <el-button @click="editor.open = false">取消</el-button>
      <el-button
        :type="!editor.taskId && editorAssigneeIsAgent ? 'default' : 'primary'"
        data-testid="project-task-save"
        :loading="saving"
        @click="saveTask()"
      >
        保存
      </el-button>
      <el-button
        v-if="!editor.taskId && editorAssigneeIsAgent"
        type="primary"
        data-testid="project-task-save-run"
        :loading="saving"
        @click="saveTask(true)"
      >
        保存并立即执行
      </el-button>
    </template>
  </el-dialog>
</template>

<style scoped>
.project-tasks__form {
  display: grid;
  gap: 16px;
}

.project-tasks__field {
  display: grid;
  gap: 6px;
  color: var(--dsh-color-text);
  font-size: var(--dsh-font-size-caption);
}

.project-tasks__muted {
  color: var(--dsh-color-muted);
  font-size: var(--dsh-font-size-caption);
}

.project-tasks__schedule {
  display: grid;
  gap: 10px;
  margin: 0;
  padding: 12px 14px;
  border: 1px solid #e6e8ea;
  border-radius: 12px;
}
.project-tasks__schedule legend {
  padding: 0 6px;
  color: var(--dsh-color-text);
  font-size: var(--dsh-font-size-caption);
}
.project-tasks__schedule-time {
  display: flex;
  align-items: center;
  gap: 10px;
  color: var(--dsh-color-text);
  font-size: var(--dsh-font-size-caption);
}
.project-tasks__schedule .project-tasks__muted {
  margin: 0;
}

/* 下拉与日期控件在网格表单中显式撑满：宽度由内容决定时，Element Plus 的尺寸计算会在视口变化后反复抖动。 */
.project-field__control {
  width: 100%;
}
</style>
