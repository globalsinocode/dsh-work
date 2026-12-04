<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'

import { workbenchApi } from '@/api/client'
import type { KnowledgeBase } from '@/types/knowledge'
import { notifyActionFailure } from '@/utils/feedback'

/**
 * 调整上级（知识库层级方案 D1）：`parentId: null` 表示设为顶级库。
 * 只提供当前用户可管理且仍可容纳子库（服务端 `canCreateChild`）的目标；成环/跨 scope/超过 3 层
 * 由服务端 409/422 拒绝，界面只展示服务端错误，不在前端推断权限或深度。
 */
const props = defineProps<{ base: KnowledgeBase | null }>()
const open = defineModel<boolean>({ required: true })
const emit = defineEmits<{ moved: [base: KnowledgeBase] }>()

const candidates = ref<KnowledgeBase[]>([])
const target = ref('')
const loading = ref(false)
const saving = ref(false)
const error = ref('')

const options = computed(() => {
  const base = props.base
  if (!base) return []
  // 目标父库与当前库同 scope；服务端 canCreateChild 已含真实深度与管理权限。
  return candidates.value.filter(item => item.id !== base.id && item.scope === base.scope && item.canCreateChild)
})
const currentParent = computed(() => {
  if (!props.base) return '—'
  if (props.base.parentName) return props.base.parentName
  return props.base.hasHiddenParent ? '上级库不可见' : '顶级知识库'
})
const targetName = computed(() => options.value.find(item => item.id === target.value)?.name ?? '')

watch(open, async value => {
  if (!value) return
  target.value = props.base?.parentId ?? ''
  candidates.value = []
  error.value = ''
  loading.value = true
  try {
    candidates.value = await workbenchApi.listKnowledgeBases({ stats: false })
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '知识库服务暂不可用，请稍后重试'
  } finally {
    loading.value = false
  }
})

async function submit() {
  const base = props.base
  if (!base || saving.value) return
  const parentId = target.value || null
  saving.value = true
  try {
    const moved = await workbenchApi.moveKnowledgeBase(base.id, { parentId })
    ElMessage.success(parentId ? `已调整到“${targetName.value}”下` : '已设为顶级知识库')
    open.value = false
    emit('moved', moved)
  } catch (cause) {
    notifyActionFailure('调整上级', base.name, cause, '目标父库不可用、层级超过 3 层或存在冲突，请刷新后重试。')
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <el-dialog v-model="open" title="调整上级" width="480px" append-to-body>
    <p class="knowledge-move__hint">
      当前上级：<strong>{{ currentParent }}</strong>。调整后当前知识库及其子库会一起移动；最多 3 层，不能移动到自己的子库下。
    </p>
    <el-skeleton v-if="loading" :rows="2" animated />
    <el-empty v-else-if="error" :description="error" :image-size="56" />
    <el-select v-else v-model="target" placeholder="选择上级知识库" aria-label="上级知识库" style="width: 100%">
      <el-option value="" label="顶级知识库（不指定上级）" />
      <el-option
        v-for="item in options"
        :key="item.id"
        :value="item.id"
        :label="`${'\u3000'.repeat(item.depth)}${item.name}`"
      />
    </el-select>
    <template #footer>
      <el-button @click="open = false">取消</el-button>
      <el-button type="primary" :loading="saving" :disabled="loading || Boolean(error)" @click="submit">保存</el-button>
    </template>
  </el-dialog>
</template>

<style scoped>
.knowledge-move__hint {
  margin: 0 0 12px;
  color: var(--dsh-color-muted);
  font-size: var(--dsh-font-size-caption);
  line-height: 1.6;
}
</style>
