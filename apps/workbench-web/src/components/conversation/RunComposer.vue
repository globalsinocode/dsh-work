<script setup lang="ts">
import TaskComposer from '@/components/TaskComposer.vue'

import type { ReferencedArtifact } from '@/composables/useRunActions'
import '@/styles/conversation-thread.css'

/**
 * 续写一次执行的输入区（S5b 从 ConversationView 拆出）：引用成果标签 + 输入框（执行中可停止）。
 * 提示文案由调用方放在 `notices` 插槽，位于引用标签与输入框之间。
 */
withDefaults(defineProps<{
  referencedArtifacts?: ReferencedArtifact[]
  running?: boolean
  stopping?: boolean
  blockedReason?: string
  mentionOptions?: Array<{ id: string; name: string; kind?: 'agent' | 'member' }>
  filesRequireMention?: boolean
  showWorkspaceContext?: boolean
  placeholder?: string
  /** 输入框初始内容（推荐卡片跳转时预填的问题）；只在挂载时读取。 */
  initialPrompt?: string
  /** 本次发送选用的 Skill（协作模式从 Skill 广场进入）：输入框上方显示可移除的标签。 */
  selectedSkillName?: string
  /** 是否显示“增强提问”；仅个人入口显式开启。 */
  promptEnhancementEnabled?: boolean
  /** 窄屏胶囊保持展开（已添加知识库等收起后看不到、但会随提问生效的内容）。 */
  pinExpanded?: boolean
}>(), {
  referencedArtifacts: () => [],
  running: false,
  stopping: false,
  blockedReason: '',
  mentionOptions: () => [],
  filesRequireMention: false,
  showWorkspaceContext: false,
  placeholder: undefined,
  initialPrompt: '',
  selectedSkillName: undefined,
  promptEnhancementEnabled: false,
  pinExpanded: false,
})

const emit = defineEmits<{
  submit: [payload: { prompt: string; files: File[]; workspaceId: string; mentions: string[]; confirm: () => void }]
  stop: []
  'remove-reference': [fileId: string]
  'open-files': []
  'clear-skill': []
}>()
</script>

<template>
  <div
    v-if="referencedArtifacts.length"
    class="referenced-artifacts"
    data-testid="referenced-artifacts"
  >
    <span>引用成果</span>
    <el-tag
      v-for="item in referencedArtifacts"
      :key="item.fileId"
      closable
      effect="plain"
      @close="emit('remove-reference', item.fileId)"
    >
      {{ item.name }} · V{{ item.version }}
    </el-tag>
  </div>
  <slot name="notices" />
  <TaskComposer
    compact
    :show-workspace-context="showWorkspaceContext"
    :running="running"
    :stopping="stopping"
    :blocked-reason="blockedReason"
    :mention-options="mentionOptions"
    :files-require-mention="filesRequireMention"
    :placeholder="placeholder"
    :initial-prompt="initialPrompt"
    :selected-skill-name="selectedSkillName"
    :prompt-enhancement-enabled="promptEnhancementEnabled"
    :pin-expanded="pinExpanded"
    @open-files="emit('open-files')"
    @clear-skill="emit('clear-skill')"
    @submit="emit('submit', $event)"
    @stop="emit('stop')"
  >
    <template v-if="$slots['composer-attachments']" #attachments><slot name="composer-attachments" /></template>
    <template v-if="$slots['composer-actions']" #leading-actions><slot name="composer-actions" /></template>
  </TaskComposer>
</template>
