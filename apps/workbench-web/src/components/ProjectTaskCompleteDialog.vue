<script setup lang="ts">
import { computed, ref } from 'vue'
import { ElMessage } from 'element-plus'

import { workbenchApi } from '@/api/client'
import type { ProjectTask, WorkspaceFile } from '@/types/domain'
import { notifyActionFailure } from '@/utils/feedback'

/** 标记项目任务完成：完成说明与交付文件（从共享文件中选择）。 */
const props = defineProps<{
  workspaceId: string
  files: WorkspaceFile[]
}>()
const emit = defineEmits<{
  completed: []
  'write-failed': [error: unknown]
}>()

const completion = ref<{ open: boolean; task: ProjectTask | null; note: string; fileIds: string[] }>({
  open: false, task: null, note: '', fileIds: [],
})
const completing = ref(false)
const deliverableFiles = computed(() => props.files.filter(file => file.canDownload !== false))

function open(task: ProjectTask) {
  completion.value = { open: true, task, note: task.completionNote ?? '', fileIds: task.deliverableFiles.map(file => file.fileObjectId) }
}

async function completeTask() {
  const task = completion.value.task
  if (!task || completing.value) return
  completing.value = true
  try {
    await workbenchApi.setProjectTaskStatus(props.workspaceId, task.id, {
      status: 'done',
      completionNote: completion.value.note.trim(),
      deliverableFileIds: completion.value.fileIds,
    })
    completion.value.open = false
    ElMessage.success('任务已完成')
    emit('completed')
  } catch (error) {
    notifyActionFailure('完成任务', `任务“${task.title}”`, error, '检查交付文件后重试。')
    emit('write-failed', error)
  } finally {
    completing.value = false
  }
}

function close() {
  completion.value.open = false
}

defineExpose({ open, close })
</script>

<template>
  <el-dialog
    v-model="completion.open"
    :title="`完成任务“${completion.task?.title ?? ''}”`"
    width="min(520px, calc(100vw - 32px))"
    :append-to-body="false"
  >
    <form class="project-tasks__form" @submit.prevent="completeTask">
      <div class="project-tasks__field">
        <span>完成说明（可选）</span>
        <el-input
          v-model="completion.note"
          data-testid="project-task-completion-note"
          type="textarea"
          :rows="4"
          maxlength="4000"
          aria-label="完成说明"
        />
      </div>
      <div class="project-tasks__field">
        <span>交付文件（可选，从共享文件中选择）</span>
        <el-select v-model="completion.fileIds" class="project-field__control" multiple :multiple-limit="5" placeholder="选择共享文件" aria-label="交付文件">
          <el-option v-for="file in deliverableFiles" :key="file.id" :label="file.name" :value="file.id" />
        </el-select>
      </div>
    </form>
    <template #footer>
      <el-button @click="completion.open = false">取消</el-button>
      <el-button type="primary" data-testid="project-task-complete-confirm" :loading="completing" @click="completeTask">确认完成</el-button>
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

/* 下拉与日期控件在网格表单中显式撑满：宽度由内容决定时，Element Plus 的尺寸计算会在视口变化后反复抖动。 */
.project-field__control {
  width: 100%;
}
</style>
