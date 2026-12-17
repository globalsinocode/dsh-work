<script setup lang="ts">
import { Delete, MoreFilled } from '@element-plus/icons-vue'

/**
 * 对话删除的“⋯ → 删除”菜单（对话删除方案 4.1）：单聊的提问与回答、对话列表的行共用。菜单只有一项红色
 * “删除”；不能删除时置灰并说明原因（如“运行中”）。悬停“删除”时通知调用方标出将被删除的内容。
 */
withDefaults(defineProps<{
  /** “⋯”按钮的可访问名称。 */
  label?: string
  disabled?: boolean
  /** 置灰时跟在“删除”后的说明。 */
  disabledReason?: string
}>(), { label: '更多', disabled: false, disabledReason: '' })

const emit = defineEmits<{ delete: []; highlight: [on: boolean]; open: [] }>()

function onVisibleChange(visible: boolean) {
  if (visible) emit('open')
  else emit('highlight', false)
}
</script>

<template>
  <el-dropdown
    trigger="click"
    placement="bottom-end"
    popper-class="delete-more-menu"
    :persistent="false"
    @command="emit('delete')"
    @visible-change="onVisibleChange"
  >
    <button type="button" class="delete-more-menu__trigger" :aria-label="label" @click.stop>
      <el-icon><MoreFilled /></el-icon>
    </button>
    <template #dropdown>
      <el-dropdown-menu>
        <el-dropdown-item command="delete" :disabled="disabled">
          <span
            class="delete-more-menu__item"
            @mouseenter="!disabled && emit('highlight', true)"
            @mouseleave="emit('highlight', false)"
          >
            <el-icon><Delete /></el-icon>删除<small v-if="disabled && disabledReason">{{ disabledReason }}</small>
          </span>
        </el-dropdown-item>
      </el-dropdown-menu>
    </template>
  </el-dropdown>
</template>

<style>
.delete-more-menu .el-dropdown-menu__item:not(.is-disabled) {
  color: var(--dsh-color-danger);
}

.delete-more-menu .el-dropdown-menu__item:not(.is-disabled):hover,
.delete-more-menu .el-dropdown-menu__item:not(.is-disabled):focus {
  color: var(--dsh-color-danger);
  background: var(--dsh-color-danger-soft);
}

.delete-more-menu__item {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.delete-more-menu__item small {
  margin-left: 4px;
  font-size: var(--dsh-font-size-micro);
}
</style>
