<script setup lang="ts">
import { computed } from 'vue'
import { ElMessageBox } from 'element-plus'

import { AGENT_DRAFT_BOUNDS, initialSoul, useAgentDraftEditor } from '@/composables/use-agent-draft'

const editor = useAgentDraftEditor()
const form = editor.form
const readonly = computed(() => !editor.canEdit.value)

/** 按名称与说明重新起草 SOUL.md；已有内容时先确认，避免覆盖手写的内容。 */
async function redraft() {
  if (form.systemPrompt.trim()) {
    try {
      await ElMessageBox.confirm('当前 SOUL.md 会被替换。', '按基本信息重新起草？', {
        confirmButtonText: '重新起草', cancelButtonText: '取消', type: 'warning',
      })
    } catch {
      return
    }
  }
  form.systemPrompt = initialSoul(form.name, form.description)
}
</script>

<template>
  <div class="soul-step">
    <section class="content-panel soul-file" aria-label="SOUL.md">
      <header class="soul-file__head">
        <strong class="soul-file__name">SOUL.md</strong>
        <span class="soul-file__tag">人格与工作原则</span>
        <el-button v-if="!readonly" class="soul-file__action" link type="primary" data-action="redraft-soul" @click="redraft">重新起草</el-button>
      </header>
      <el-form-item :error="editor.errors.systemPrompt" class="soul-file__field">
        <el-input
          v-model="form.systemPrompt" type="textarea" :autosize="{ minRows: 18, maxRows: 40 }"
          :maxlength="AGENT_DRAFT_BOUNDS.instructions.max" :readonly="readonly" aria-label="SOUL.md"
          placeholder="职责、工作原则、沟通风格、禁止事项、何时转人工"
        />
      </el-form-item>
    </section>

    <section class="content-panel soul-file" aria-label="AGENTS.md">
      <header class="soul-file__head">
        <strong class="soul-file__name">AGENTS.md</strong>
        <span class="soul-file__tag">工作规程</span>
        <span class="soul-file__optional">选填</span>
      </header>
      <el-form-item :error="editor.errors.workInstructions" class="soul-file__field">
        <el-input
          v-model="form.workInstructions" type="textarea" :autosize="{ minRows: 18, maxRows: 40 }"
          :maxlength="AGENT_DRAFT_BOUNDS.instructions.max" :readonly="readonly" aria-label="AGENTS.md"
          placeholder="如何核对输入、使用经验、验证结果、交接给人工"
        />
      </el-form-item>
    </section>
  </div>
</template>

<style scoped>
.soul-step { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); align-items: start; gap: 16px; }
.soul-file { display: flex; flex-direction: column; overflow: hidden; padding: 0; }
.soul-file__head { display: flex; align-items: center; gap: 10px; padding: 12px 16px; border-bottom: 1px solid var(--color-border); background: var(--color-bg-subtle); }
.soul-file__name { color: var(--color-text-heading); font-family: monospace; font-size: var(--font-size-body); }
.soul-file__tag { color: var(--color-text-secondary); font-size: var(--font-size-caption); }
.soul-file__optional { padding: 1px 8px; border-radius: var(--radius-tag); color: var(--color-text-muted); background: var(--color-bg-base); font-size: var(--font-size-badge); }
.soul-file__action { margin-left: auto; }
.soul-file__field { margin: 0; }
.soul-file__field :deep(.el-form-item__error) { position: static; padding: 6px 16px 10px; }
.soul-file__field :deep(.el-textarea__inner) { padding: 14px 16px; border: 0; border-radius: 0; box-shadow: none; font-family: monospace; font-size: var(--font-size-caption); line-height: 1.7; resize: none; }
@media (max-width: 960px) { .soul-step { grid-template-columns: 1fr; } }
</style>
