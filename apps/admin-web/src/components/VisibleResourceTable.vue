<script setup lang="ts">
import type { VisibleResource, VisibleResourceReason } from '@/types/domain'

/**
 * 可见资源 / 可以使用（RO-S4b）：组织架构的部门视图与员工详情共用。
 * 部门视图的理由写成“授予本部门 / 授予上级…”，员工视图写成“经…部门 / 授予本人”。
 */
const props = defineProps<{
  items: VisibleResource[]
  loading?: boolean
  mode: 'department' | 'user'
  departmentId?: string
  emptyText: string
}>()

const TYPE_LABELS: Record<VisibleResource['type'], string> = { agent: 'Agent', skill: 'Skill', knowledge_base: '知识库' }

function reasonText(reason: VisibleResourceReason) {
  if (reason.kind === 'all') return '全体员工'
  if (reason.kind === 'user') return '授予本人'
  const scope = reason.includeDescendants ? '（含下级）' : ''
  if (props.mode === 'user') return `经“${reason.departmentName}”${scope}`
  return reason.departmentId === props.departmentId ? '授予本部门' : `授予上级“${reason.departmentName}”${scope}`
}

function editLink(item: VisibleResource) {
  if (item.type === 'agent') return `/agents/${encodeURIComponent(item.id)}?section=access`
  if (item.type === 'skill') return '/skills'
  return '/knowledge'
}
</script>

<template>
  <el-table v-loading="loading" class="data-table" :data="items" :empty-text="emptyText">
    <el-table-column label="资源" min-width="200">
      <template #default="scope"><strong>{{ scope.row.name }}</strong></template>
    </el-table-column>
    <el-table-column label="类型" width="100">
      <template #default="scope">{{ TYPE_LABELS[scope.row.type as VisibleResource['type']] }}</template>
    </el-table-column>
    <el-table-column :label="mode === 'department' ? '为什么可见' : '来源'" min-width="220">
      <template #default="scope">{{ (scope.row as VisibleResource).reasons.map(reasonText).join('；') }}</template>
    </el-table-column>
    <el-table-column v-if="mode === 'department'" label="操作" width="130" fixed="right">
      <template #default="scope">
        <router-link class="resource-link" :to="editLink(scope.row)">修改可见范围</router-link>
      </template>
    </el-table-column>
  </el-table>
</template>

<style scoped>
.resource-link { color: var(--color-primary); text-decoration: none; }
.resource-link:hover { text-decoration: underline; }
</style>
