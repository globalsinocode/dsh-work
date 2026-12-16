<script setup lang="ts">
import { computed } from 'vue'

import { AGENT_DRAFT_BOUNDS, useAgentDraftEditor } from '@/composables/use-agent-draft'

const editor = useAgentDraftEditor()
const form = editor.form
const readonly = computed(() => !editor.canEdit.value)
const promptBounds = AGENT_DRAFT_BOUNDS.examplePrompts

const previewName = computed(() => form.name.trim() || '未命名 Agent')
const previewMark = computed(() => previewName.value.slice(0, 1))
const previewWelcome = computed(() => form.welcomeMessage.trim()
  || (form.description.trim() ? `你好，我是${previewName.value}。${form.description.trim()}` : ''))
const previewPrompts = computed(() => form.examplePrompts.map(prompt => prompt.trim()).filter(Boolean))

function addPrompt() {
  if (form.examplePrompts.length < promptBounds.max) form.examplePrompts.push('')
}

function removePrompt(index: number) {
  form.examplePrompts.splice(index, 1)
  if (!form.examplePrompts.length) form.examplePrompts.push('')
}
</script>

<template>
  <div class="basic-step">
    <section class="content-panel basic-step__form" aria-label="基本信息">
      <el-form label-position="top" @submit.prevent>
        <el-form-item label="名称" :error="editor.errors.name" required>
          <el-input v-model="form.name" :maxlength="AGENT_DRAFT_BOUNDS.name.max" show-word-limit :readonly="readonly" aria-label="名称" placeholder="例如：质量异常分析助手" />
        </el-form-item>
        <el-form-item label="说明" :error="editor.errors.description" required>
          <el-input v-model="form.description" type="textarea" :rows="3" :maxlength="AGENT_DRAFT_BOUNDS.description.max" show-word-limit :readonly="readonly" aria-label="说明" placeholder="面向谁、解决什么问题" />
        </el-form-item>
        <el-form-item label="欢迎语" :error="editor.errors.welcomeMessage">
          <el-input v-model="form.welcomeMessage" :maxlength="AGENT_DRAFT_BOUNDS.welcomeMessage.max" show-word-limit :readonly="readonly" aria-label="欢迎语" placeholder="留空时按名称和说明生成" />
        </el-form-item>
        <el-form-item label="示例问题" :error="editor.errors.examplePrompts" required>
          <div class="prompt-list">
            <div v-for="(_, index) in form.examplePrompts" :key="index" class="prompt-list__row">
              <el-input v-model="form.examplePrompts[index]" :maxlength="promptBounds.itemMax" :readonly="readonly" :aria-label="`示例问题 ${index + 1}`" placeholder="员工最常问的一句话" />
              <el-button v-if="!readonly && form.examplePrompts.length > 1" text :aria-label="`删除示例问题 ${index + 1}`" @click="removePrompt(index)">✕</el-button>
            </div>
            <el-button v-if="!readonly && form.examplePrompts.length < promptBounds.max" class="prompt-list__add" text type="primary" @click="addPrompt">+ 添加</el-button>
          </div>
        </el-form-item>
      </el-form>
    </section>

    <aside class="basic-step__preview" aria-label="员工端预览" data-testid="agent-employee-preview">
      <div class="preview-head">
        <span class="preview-mark" aria-hidden="true">{{ previewMark }}</span>
        <div>
          <strong>{{ previewName }}</strong>
          <small>{{ form.description.trim() || '—' }}</small>
        </div>
      </div>
      <div class="preview-body">
        <p v-if="previewWelcome" class="preview-bubble">{{ previewWelcome }}</p>
        <div class="preview-prompts">
          <span v-for="(prompt, index) in previewPrompts" :key="index" class="preview-chip">{{ prompt }}</span>
        </div>
      </div>
      <div class="preview-input" aria-hidden="true">给 {{ previewName }} 发消息</div>
    </aside>
  </div>
</template>

<style scoped>
.basic-step { display: grid; grid-template-columns: minmax(0, 1fr) 340px; align-items: start; gap: 16px; }
.basic-step__form { padding: 20px 22px 6px; }
.prompt-list { display: grid; width: 100%; gap: 8px; }
.prompt-list__row { display: flex; align-items: center; gap: 6px; }
.prompt-list__add { justify-self: start; padding-left: 0; }
.basic-step__preview { position: sticky; top: calc(var(--dsh-topbar-height) + 128px); display: flex; min-height: 380px; flex-direction: column; overflow: hidden; border: 1px solid var(--color-border); border-radius: var(--radius-card); background: var(--color-bg-subtle); }
.preview-head { display: flex; align-items: center; gap: 10px; padding: 14px 16px; border-bottom: 1px solid var(--color-border); background: var(--color-bg-base); }
.preview-head > div { display: flex; min-width: 0; flex-direction: column; }
.preview-head strong { overflow: hidden; color: var(--color-text-heading); font-size: var(--font-size-body); text-overflow: ellipsis; white-space: nowrap; }
.preview-head small { overflow: hidden; color: var(--color-text-muted); font-size: var(--font-size-badge); text-overflow: ellipsis; white-space: nowrap; }
.preview-mark { display: grid; width: 34px; height: 34px; flex: 0 0 auto; place-items: center; border-radius: var(--radius-button); color: var(--color-bg-base); background: var(--color-primary); font-weight: var(--font-weight-heading); }
.preview-body { display: flex; flex: 1; flex-direction: column; gap: 12px; padding: 16px; }
.preview-bubble { max-width: 92%; margin: 0; padding: 10px 12px; border-radius: 4px var(--radius-card) var(--radius-card) var(--radius-card); color: var(--color-text-primary); background: var(--color-bg-base); font-size: var(--font-size-caption); line-height: 1.6; }
.preview-prompts { display: flex; flex-wrap: wrap; gap: 6px; }
.preview-chip { padding: 5px 10px; border: 1px solid var(--color-primary-light); border-radius: 999px; color: var(--color-primary); background: var(--color-bg-base); font-size: var(--font-size-badge); }
.preview-input { margin: 0 12px 12px; padding: 9px 12px; border: 1px solid var(--color-border); border-radius: var(--radius-button); color: var(--color-text-muted); background: var(--color-bg-base); font-size: var(--font-size-badge); }
:deep(.el-form-item__label) { color: var(--color-text-heading); font-weight: var(--font-weight-title); }
@media (max-width: 960px) {
  .basic-step { grid-template-columns: 1fr; }
  .basic-step__preview { position: static; min-height: 0; }
}
</style>
