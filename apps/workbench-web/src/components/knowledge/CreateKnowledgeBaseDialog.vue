<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'

import { workbenchApi } from '@/api/client'
import type { KnowledgeBase, KnowledgeDepartmentOption } from '@/types/knowledge'
import { notifyActionFailure } from '@/utils/feedback'

/**
 * 新建知识库 / 新建子库（WK10，知识库层级方案 D1）：
 * - 根库：归属部门只能在本人所属的部门中选择，默认主部门；可见范围默认授给归属部门并包含下级。
 * - 子库（传入 `parent`）：标题为“新建子库”，隐藏归属选择并说明归属继承；提交带 `parentId`。
 * 个人库父库下只允许本人创建（服务端校验），界面不提供部门归属。
 */
const props = defineProps<{ parent?: KnowledgeBase | null }>()
const open = defineModel<boolean>({ required: true })
const emit = defineEmits<{ created: [base: KnowledgeBase] }>()

const departments = ref<KnowledgeDepartmentOption[]>([])
const loadingDepartments = ref(false)
const name = ref('')
const description = ref('')
const ownerDepartmentId = ref('')
const includeDescendants = ref(true)
const saving = ref(false)

const isChild = computed(() => Boolean(props.parent))
const title = computed(() => isChild.value ? '新建子库' : '新建知识库')
const owner = computed(() => departments.value.find(item => item.id === ownerDepartmentId.value))
const personal = computed(() => props.parent ? props.parent.scope === 'personal' : !owner.value)
const inheritedDepartmentName = computed(() => props.parent?.ownerDepartmentName ?? '父库归属部门')
const visibleText = computed(() => personal.value
  ? '仅自己可见'
  : isChild.value
    ? `${inheritedDepartmentName.value}（继承父库）`
    : `${owner.value!.name}${includeDescendants.value ? '及其下级部门' : ''}`)
const canSubmit = computed(() => Boolean(name.value.trim() && !saving.value))

watch(open, async value => {
  if (!value) return
  name.value = ''
  description.value = ''
  includeDescendants.value = true
  // 子库归属继承父库，不需要读取部门选项。
  if (props.parent) return
  loadingDepartments.value = true
  try {
    departments.value = await workbenchApi.listKnowledgeDepartments()
    ownerDepartmentId.value = departments.value.find(item => item.primary)?.id ?? departments.value[0]?.id ?? ''
  } catch (cause) {
    departments.value = []
    ownerDepartmentId.value = ''
    notifyActionFailure('读取部门', '新建知识库', cause, '仍可新建“仅自己可见”的个人库；部门库请稍后重试。')
  } finally {
    loadingDepartments.value = false
  }
}, { immediate: true })

async function submit() {
  if (!canSubmit.value) return
  saving.value = true
  try {
    const parentId = props.parent?.id
    const created = await workbenchApi.createKnowledgeBase({
      name: name.value.trim(),
      description: description.value.trim(),
      ...(parentId ? { parentId } : {}),
      ...(personal.value || parentId ? {} : { ownerDepartmentId: ownerDepartmentId.value, includeDescendants: includeDescendants.value }),
    })
    ElMessage.success(isChild.value ? '子库已创建' : personal.value ? '个人库已创建' : '知识库已创建')
    open.value = false
    emit('created', created)
  } catch (cause) {
    notifyActionFailure(isChild.value ? '新建子库' : '新建知识库', name.value.trim(), cause, '检查名称与归属后重试。')
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <el-dialog v-model="open" :title="title" width="520px" append-to-body>
    <el-form label-position="top" @submit.prevent="submit">
      <el-form-item label="名称" required>
        <el-input v-model="name" maxlength="60" show-word-limit placeholder="例如：计划组工作手册" />
      </el-form-item>
      <el-form-item label="说明（选填）">
        <el-input v-model="description" maxlength="200" placeholder="这个知识库放哪些文档" />
      </el-form-item>
      <el-form-item v-if="!isChild" label="归属" required>
        <el-select v-model="ownerDepartmentId" :loading="loadingDepartments" placeholder="选择归属" style="width: 100%">
          <el-option value="" label="仅自己可见（个人库）" />
          <el-option
            v-for="department in departments"
            :key="department.id"
            :value="department.id"
            :label="department.primary ? `${department.name}（主部门）` : department.name"
          />
        </el-select>
      </el-form-item>
      <el-form-item v-else label="归属">
        <span class="create-knowledge__inherited">{{ personal ? '个人库（仅你本人可见）' : `${inheritedDepartmentName}（继承父库，不可修改）` }}</span>
      </el-form-item>
      <el-checkbox v-if="!isChild && !personal" v-model="includeDescendants">包含所有下级部门</el-checkbox>
    </el-form>
    <div class="create-knowledge__notice" role="note">
      <template v-if="personal">
        <template v-if="isChild">子库仅你本人可见（个人库），不会授给任何部门，也不继承父库可见范围。</template>
        <template v-else>仅自己可见：个人库不会授给任何部门，其他员工无法查看。</template>
      </template>
      <template v-else>
        <template v-if="isChild">
          将对以下部门可见：<strong>{{ visibleText }}</strong>。<br>
          子库独立授权，不继承父库可见部门；创建后可在“可见部门”中调整。
        </template>
        <template v-else>
          将对以下部门可见：<strong>{{ visibleText }}</strong><br>
          知识库只能整体授权：权限不同的文档请放在不同的知识库里。
        </template>
      </template>
    </div>
    <template #footer>
      <el-button @click="open = false">取消</el-button>
      <el-button type="primary" :disabled="!canSubmit" :loading="saving" @click="submit">创建</el-button>
    </template>
  </el-dialog>
</template>

<style scoped>
.create-knowledge__notice {
  margin-top: 14px;
  padding: 12px 14px;
  border-radius: 10px;
  background: var(--dsh-color-warning-soft);
  color: #7a2e0e;
  font-size: var(--dsh-font-size-caption);
  line-height: 1.6;
}

.create-knowledge__inherited {
  color: var(--dsh-color-text);
  font-size: var(--dsh-font-size-body);
}
</style>
