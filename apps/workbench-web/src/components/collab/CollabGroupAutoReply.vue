<script setup lang="ts">
import { computed, ref, watch } from 'vue'

import { workbenchApi } from '@/api/client'
import type { GroupAutoReplyMode, GroupAutoReplySettings, WorkspaceMember } from '@/types/domain'
import { notifyActionFailure } from '@/utils/feedback'
import { autoReplyModeLabels } from '@/utils/group-assistant'

/**
 * 群信息的“群助手自动回复”（GC-S5，群聊协作方案 8.3）：创建人开关、选档位，“立即”档另选答不上时可请的同事；
 * 其他成员只看现在的设置。
 */
const props = defineProps<{
  workspaceId: string
  /** 创建人且未归档。 */
  canEdit: boolean
  members: WorkspaceMember[]
}>()
const emit = defineEmits<{ changed: [] }>()

const modes = ['idle', 'now'] as const
const settings = ref<GroupAutoReplySettings>()
const failed = ref(false)
const saving = ref(false)
let request = 0

async function load() {
  const current = ++request
  try {
    const loaded = await workbenchApi.getGroupAutoReply(props.workspaceId)
    if (current !== request) return
    settings.value = loaded
    failed.value = false
  } catch {
    if (current === request) failed.value = true
  }
}
/** 成员变化时重取：协助同事离开后改请创建人。 */
const memberKey = computed(() => props.members.map(member => `${member.userId}:${member.role}`).sort().join())
watch(() => props.workspaceId, () => { settings.value = undefined })
watch(() => [props.workspaceId, memberKey.value], () => void load(), { immediate: true })

async function save(change: { mode?: GroupAutoReplyMode; helperUserId?: string }) {
  if (saving.value || (change.mode !== undefined && change.mode === settings.value?.mode)) return
  const workspaceId = props.workspaceId
  saving.value = true
  try {
    const saved = await workbenchApi.updateGroupAutoReply(workspaceId, change)
    if (workspaceId !== props.workspaceId) return
    request += 1
    settings.value = saved
    if (change.mode !== undefined) emit('changed')
  } catch (cause) {
    notifyActionFailure('修改', '群助手自动回复', cause, '稍后重试。')
    if (workspaceId === props.workspaceId) void load()
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <section v-if="settings || failed" class="group-auto-reply" aria-labelledby="collab-group-info-auto-reply" data-testid="group-auto-reply">
    <div class="group-auto-reply__row">
      <h3 id="collab-group-info-auto-reply">群助手自动回复</h3>
      <template v-if="settings">
        <el-switch
          v-if="canEdit"
          :model-value="settings.mode !== 'off'"
          :disabled="saving"
          aria-labelledby="collab-group-info-auto-reply"
          @change="(value: string | number | boolean) => save({ mode: value ? 'idle' : 'off' })"
        />
        <span v-else>{{ autoReplyModeLabels[settings.mode] }}</span>
      </template>
    </div>
    <p v-if="!settings" class="group-auto-reply__failed">加载失败 <button type="button" @click="load">重试</button></p>
    <template v-else>
      <el-radio-group
        v-if="canEdit && settings.mode !== 'off'"
        :model-value="settings.mode"
        :disabled="saving"
        aria-labelledby="collab-group-info-auto-reply"
        @change="(value: string | number | boolean | undefined) => save({ mode: value as GroupAutoReplyMode })"
      >
        <el-radio v-for="mode in modes" :key="mode" :value="mode">{{ autoReplyModeLabels[mode] }}</el-radio>
      </el-radio-group>
      <div v-if="settings.mode === 'now'" class="group-auto-reply__row">
        <span id="collab-group-info-auto-reply-helper">答不上时可请</span>
        <el-select
          v-if="canEdit"
          class="group-auto-reply__helper"
          :model-value="settings.helper?.userId"
          :disabled="saving"
          aria-labelledby="collab-group-info-auto-reply-helper"
          @change="(value: string) => save({ helperUserId: value })"
        >
          <el-option v-for="member in members" :key="member.userId" :value="member.userId" :label="member.displayName" />
        </el-select>
        <span v-else>{{ settings.helper?.name }}</span>
      </div>
    </template>
  </section>
</template>

<style scoped>
.group-auto-reply { color: var(--dsh-color-text); font-size: var(--dsh-font-size-caption); }
.group-auto-reply__row { display: flex; min-height: 32px; align-items: center; justify-content: space-between; gap: 12px; }
.group-auto-reply__row h3 { margin: 0; color: var(--dsh-color-ink); font-size: var(--dsh-font-size-body); font-weight: 600; }
.group-auto-reply__helper { width: 136px; }
.group-auto-reply__failed { margin: 0; color: var(--dsh-color-muted); }
.group-auto-reply__failed button {
  padding: 0; border: 0; color: var(--el-color-primary); background: transparent;
  cursor: pointer; font: inherit;
}
</style>
