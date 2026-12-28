<script setup lang="ts">
import { computed } from 'vue'
import { ArrowLeft, ArrowRight, Plus } from '@element-plus/icons-vue'

import CollabAvatar from '@/components/collab/CollabAvatar.vue'
import CollabGroupAutoReply from '@/components/collab/CollabGroupAutoReply.vue'
import CollabGroupKnowledge from '@/components/collab/CollabGroupKnowledge.vue'
import ProjectBriefCard from '@/components/ProjectBriefCard.vue'
import type { Workspace, WorkspaceAgentMember, WorkspaceMember } from '@/types/domain'
import { describeWorkspaceActivity } from '@/utils/workspace-activity-copy'
import type { WorkspaceActivityDisplayItem } from '@/utils/workspace-activity'
import { GROUP_ASSISTANT_AGENT_ID } from '@/utils/group-assistant'

/**
 * 群信息（协作模式群组，按 2026-12 确认的原型）：项目简报、成员（同事与 Agent 同一组头像，末尾“添加”）、
 * 知识库、群助手自动回复、最近动态，底部是群设置与归档。宽屏放在右栏（带收起），窄屏是整屏页面（带返回）。
 */
const props = withDefaults(defineProps<{
  workspace: Workspace
  members: WorkspaceMember[]
  agentMembers: WorkspaceAgentMember[]
  activityItems: WorkspaceActivityDisplayItem[]
  canEditBrief: boolean
  /** 可添加成员与 Agent（空间成员且未归档）。 */
  canManage: boolean
  isOwner: boolean
  archived: boolean
  /** 窄屏整屏样式：头部是返回与“群信息”。 */
  fullscreen?: boolean
  /** 宿主已在上方给出标题与收起（任务详情右栏的“任务信息 / 群信息”切换）。 */
  headerless?: boolean
}>(), { fullscreen: false, headerless: false })

const emit = defineEmits<{
  close: []
  'add-members': []
  'add-agents': []
  /** 改了自动回复的档位：群聊里多一条系统记录。 */
  'auto-reply-changed': []
  'open-settings': []
  archive: []
  restore: []
}>()

/** 创建人排在最前，其余按加入顺序。 */
const people = computed(() => [...props.members].sort((a, b) => Number(b.role === 'owner') - Number(a.role === 'owner')))
const memberKey = computed(() => props.members.map(member => member.userId).sort().join())
const hasGroupAssistant = computed(() => props.agentMembers.some(agent => agent.agentId === GROUP_ASSISTANT_AGENT_ID && agent.status === 'available'))
const memberCount = computed(() => props.members.length + props.agentMembers.length)

/** 名字加粗、其余照常；“群助手 加入了群组”这类以对象开头的，加粗的是对象。 */
function activityParts(item: WorkspaceActivityDisplayItem) {
  const text = describeWorkspaceActivity(item)
  const name = [item.actorDisplayName, item.subjectDisplayName].map(value => value?.trim()).find(value => value && text.startsWith(value)) ?? ''
  return { name, text: text.slice(name.length).trimStart() }
}
const activityRows = computed(() => props.activityItems.map(item => ({ item, ...activityParts(item) })))

function onAdd(command: 'members' | 'agents') {
  if (command === 'members') emit('add-members')
  else emit('add-agents')
}
</script>

<template>
  <div class="collab-group-info" :class="{ 'is-fullscreen': fullscreen }" data-testid="collab-group-info">
    <header v-if="!headerless" class="collab-group-info__header">
      <button v-if="fullscreen" type="button" class="collab-group-info__icon" aria-label="返回" @click="emit('close')">
        <el-icon><ArrowLeft /></el-icon>
      </button>
      <h2>群信息</h2>
      <button v-if="!fullscreen" type="button" class="collab-group-info__icon" aria-label="收起群信息" @click="emit('close')">
        <el-icon><ArrowRight /></el-icon>
      </button>
    </header>

    <div class="collab-group-info__body">
      <section class="collab-group-info__section collab-group-info__brief">
        <ProjectBriefCard plain :workspace-id="workspace.id" :workspace-name="workspace.name" :can-edit="canEditBrief" />
      </section>

      <section class="collab-group-info__section" aria-labelledby="collab-group-info-members">
        <h3 id="collab-group-info-members">成员 <span>{{ memberCount }}</span></h3>
        <ul class="collab-group-info__members" data-testid="panel-employee-section">
          <li v-for="member in people" :key="member.userId" data-testid="group-info-member">
            <CollabAvatar kind="person" :names="[member.displayName]" :size="fullscreen ? 44 : 36" />
            <span class="collab-group-info__name">{{ member.displayName }}</span>
            <span v-if="member.role === 'owner'" class="collab-group-info__badge">创建人</span>
          </li>
          <li v-for="agent in agentMembers" :key="agent.id" data-testid="group-info-agent" :class="{ 'is-disabled': agent.status !== 'available' }">
            <CollabAvatar kind="agent" :size="fullscreen ? 44 : 36" />
            <span class="collab-group-info__name" :title="agent.name">{{ agent.name }}</span>
          </li>
          <li v-if="canManage">
            <el-dropdown trigger="click" placement="bottom" @command="onAdd">
              <button type="button" class="collab-group-info__add" aria-label="添加成员">
                <span class="collab-group-info__add-ring" :style="{ width: `${fullscreen ? 44 : 36}px`, height: `${fullscreen ? 44 : 36}px` }"><el-icon><Plus /></el-icon></span>
                <span class="collab-group-info__name">添加</span>
              </button>
              <template #dropdown>
                <el-dropdown-menu>
                  <el-dropdown-item command="members">同事</el-dropdown-item>
                  <el-dropdown-item command="agents">Agent</el-dropdown-item>
                </el-dropdown-menu>
              </template>
            </el-dropdown>
          </li>
        </ul>
      </section>

      <CollabGroupKnowledge
        class="collab-group-info__section"
        :workspace-id="workspace.id"
        :can-manage="canManage"
        :member-key="memberKey"
      />

      <CollabGroupAutoReply
        v-if="hasGroupAssistant"
        class="collab-group-info__section"
        :workspace-id="workspace.id"
        :can-edit="isOwner && canManage"
        :members="people"
        @changed="emit('auto-reply-changed')"
      />

      <section v-if="activityItems.length" class="collab-group-info__section" aria-labelledby="collab-group-info-activity">
        <h3 id="collab-group-info-activity">最近动态</h3>
        <ul class="collab-group-info__activity">
          <li v-for="{ item, name, text } in activityRows" :key="item.id" data-testid="group-info-activity">
            <CollabAvatar :kind="name && name !== item.actorDisplayName?.trim() ? 'agent' : 'person'" :names="[name || '系']" :size="fullscreen ? 26 : 22" />
            <div>
              <p><b>{{ name }}</b> {{ text }}</p>
              <time :datetime="item.occurredAt">{{ item.time }}</time>
            </div>
          </li>
        </ul>
      </section>

      <section class="collab-group-info__section collab-group-info__actions">
        <button type="button" data-testid="group-info-settings" @click="emit('open-settings')">群设置</button>
        <button v-if="isOwner && !archived" type="button" class="is-danger" data-testid="group-info-archive" @click="emit('archive')">归档群组</button>
        <button v-if="isOwner && archived" type="button" data-testid="group-info-restore" @click="emit('restore')">恢复群组</button>
      </section>
    </div>
  </div>
</template>

<style scoped>
.collab-group-info {
  display: flex;
  height: 100%;
  min-height: 0;
  flex-direction: column;
  background: #fff;
}

.collab-group-info__header {
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
  min-height: 52px;
  padding: 0 12px 0 20px;
}

.collab-group-info__header h2 {
  margin: 0;
  color: var(--dsh-color-ink);
  font-size: var(--dsh-font-size-section);
  font-weight: 650;
}

.collab-group-info__icon {
  display: grid;
  width: 32px;
  height: 32px;
  place-items: center;
  padding: 0;
  border: 0;
  border-radius: var(--dsh-radius-sm);
  color: var(--dsh-color-muted);
  background: transparent;
  cursor: pointer;
  font-size: var(--dsh-font-size-title);
}

.collab-group-info__icon:hover { color: var(--dsh-color-ink); background: var(--dsh-color-canvas); }

.collab-group-info__body {
  display: flex;
  min-height: 0;
  flex: 1;
  flex-direction: column;
  gap: 24px;
  padding: 4px 20px 20px;
  overflow-y: auto;
}

.collab-group-info__section {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.collab-group-info__section h3 {
  margin: 0;
  color: var(--dsh-color-ink);
  font-size: var(--dsh-font-size-body);
  font-weight: 600;
}

.collab-group-info__section h3 span { color: var(--dsh-color-muted); font-weight: 400; }

.collab-group-info__members {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 12px 6px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.collab-group-info__members li {
  display: flex;
  min-width: 0;
  flex-direction: column;
  align-items: center;
  gap: 4px;
}

.collab-group-info__members li.is-disabled { opacity: 0.5; }

.collab-group-info__name {
  overflow: hidden;
  max-width: 100%;
  color: var(--dsh-color-text);
  font-size: var(--dsh-font-size-caption);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.collab-group-info__badge {
  padding: 0 5px;
  border-radius: 4px;
  color: var(--dsh-color-success);
  background: var(--dsh-color-success-soft, #eaf4f0);
  font-size: var(--dsh-font-size-micro);
}

.collab-group-info__members :deep(.el-dropdown) { display: flex; justify-content: center; }

.collab-group-info__add {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  padding: 0;
  border: 0;
  background: transparent;
  cursor: pointer;
}

.collab-group-info__add-ring {
  display: grid;
  box-sizing: border-box;
  place-items: center;
  border: 1px dashed var(--dsh-color-border-strong);
  border-radius: 50%;
  color: var(--dsh-color-muted);
}

.collab-group-info__activity {
  display: flex;
  flex-direction: column;
  gap: 12px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.collab-group-info__activity li { display: flex; gap: 8px; }
.collab-group-info__activity li > div { display: flex; min-width: 0; flex: 1; flex-direction: column; }

.collab-group-info__activity p {
  margin: 0;
  color: var(--dsh-color-text);
  font-size: var(--dsh-font-size-caption);
  line-height: 1.5;
}

.collab-group-info__activity b { font-weight: 600; }

.collab-group-info__activity time {
  color: var(--dsh-color-muted);
  font-size: var(--dsh-font-size-badge);
}

.collab-group-info__actions {
  gap: 0;
  padding-top: 12px;
  border-top: 1px solid var(--dsh-color-border);
}

.collab-group-info__actions button {
  padding: 8px 0;
  border: 0;
  color: var(--dsh-color-text);
  background: transparent;
  font: inherit;
  font-size: var(--dsh-font-size-body);
  text-align: left;
  cursor: pointer;
}

.collab-group-info__actions button.is-danger { color: var(--dsh-color-danger); }

.collab-group-info button:focus-visible {
  outline: 2px solid var(--el-color-primary);
  outline-offset: 2px;
}

/* 窄屏整屏：灰底分组卡片，与原型移动端一致。 */
.collab-group-info.is-fullscreen { background: var(--collab-canvas, #f7f7f5); }

.collab-group-info.is-fullscreen .collab-group-info__header {
  justify-content: flex-start;
  padding: 0 8px;
  border-bottom: 1px solid var(--dsh-color-border);
  background: #fff;
}

.collab-group-info.is-fullscreen .collab-group-info__body { gap: 10px; padding: 10px 0; }

.collab-group-info.is-fullscreen .collab-group-info__section {
  gap: 12px;
  padding: 14px 16px;
  background: #fff;
}

.collab-group-info.is-fullscreen .collab-group-info__brief { order: 1; }
.collab-group-info.is-fullscreen .collab-group-info__brief ~ .collab-group-info__section { order: 2; }
.collab-group-info.is-fullscreen .collab-group-info__brief + .collab-group-info__section { order: 0; }

.collab-group-info.is-fullscreen .collab-group-info__members { grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 12px 4px; }

.collab-group-info.is-fullscreen .collab-group-info__actions { gap: 0; padding: 0; border-top: 0; }

.collab-group-info.is-fullscreen .collab-group-info__actions button {
  min-height: 50px;
  padding: 0 16px;
  border-bottom: 1px solid var(--dsh-color-border);
}

.collab-group-info.is-fullscreen .collab-group-info__actions button:last-child { border-bottom: 0; }
</style>
