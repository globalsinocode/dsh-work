<script setup lang="ts">
import { ArrowLeft, MoreFilled, Plus, Share } from '@element-plus/icons-vue'

import { useContainerPageTitle } from '@/composables/useContainerPageTitle'
import type { Workspace } from '@/types/domain'

/**
 * 群组头部（S5d，12.3；2026-12 改进第 3 步）：一行内依次是群组名称与成员数、“＋”添加成员（空间成员）、
 * 右侧依次是“对话 / 任务 / 文件”页签、“拆解项目”“新建任务”与“⋯”群信息。窄屏时页签单独占一行，
 * 两个按钮只留图标，标题行优先给群名。
 * 数据来自项目空间详情的同一份状态。
 */
const props = defineProps<{
  workspace: Workspace
  tabs: Array<{ id: string; label: string; count: number | string }>
  activeTab: string
  canManageMembers: boolean
  canCreateTask?: boolean
  /** 可发起执行的规划助手成员名称；为空时不显示“拆解项目”。 */
  plannerName?: string | null
  infoOpen: boolean
}>()
const emit = defineEmits<{
  'select-tab': [tab: string]
  'add-member': []
  'create-task': []
  'plan-project': [plannerName: string]
  'toggle-info': []
  back: []
}>()

// 钉钉内导航栏显示群组名称（页内名称在钉钉窄屏隐藏）。
useContainerPageTitle(() => props.workspace.name)
</script>

<template>
  <header class="collab-group-header">
    <div class="collab-group-header__top">
      <button type="button" class="collab-group-header__back" aria-label="返回对话列表" @click="emit('back')">
        <el-icon><ArrowLeft /></el-icon>
      </button>
      <div class="collab-group-header__title">
        <h1>{{ workspace.name }}</h1>
        <span class="collab-group-header__meta">{{ workspace.memberCount }} 位成员<template v-if="workspace.status === 'archived'"> · 已归档</template></span>
        <button
          v-if="canManageMembers"
          type="button"
          class="collab-group-header__add"
          aria-label="添加成员"
          title="添加成员"
          @click="emit('add-member')"
        >
          <el-icon><Plus /></el-icon>
        </button>
      </div>
      <span class="collab-group-header__spacer" aria-hidden="true"></span>
      <nav class="collab-group-header__tabs" role="tablist" aria-label="群组内容">
        <button
          v-for="tab in tabs"
          :key="tab.id"
          type="button"
          role="tab"
          class="collab-group-header__tab"
          :class="{ 'is-active': activeTab === tab.id }"
          :aria-selected="activeTab === tab.id"
          @click="emit('select-tab', tab.id)"
        >
          {{ tab.label }}<span v-if="tab.id !== 'chat' && tab.count !== '' && tab.count !== 0" class="collab-group-header__count">{{ tab.count }}</span>
        </button>
      </nav>
      <el-button
        v-if="canCreateTask && plannerName"
        class="collab-group-header__plan"
        :icon="Share"
        data-testid="collab-plan-project"
        aria-label="拆解项目"
        title="拆解项目"
        @click="emit('plan-project', plannerName)"
      >
        拆解项目
      </el-button>
      <el-button
        v-if="canCreateTask"
        class="collab-group-header__create"
        type="primary"
        :icon="Plus"
        data-testid="collab-create-task"
        aria-label="新建任务"
        title="新建任务"
        @click="emit('create-task')"
      >
        新建任务
      </el-button>
      <button
        type="button"
        class="collab-group-header__info"
        :class="{ 'is-active': infoOpen }"
        :aria-pressed="infoOpen"
        aria-label="群信息"
        title="群信息"
        @click="emit('toggle-info')"
      >
        <el-icon><MoreFilled /></el-icon>
      </button>
    </div>
  </header>
</template>

<style scoped>
.collab-group-header {
  flex: 0 0 auto;
  container-type: inline-size;
  padding: 0 16px;
  border-bottom: 1px solid var(--collab-divider, var(--dsh-color-border));
  background: #fff;
}

.collab-group-header__top {
  display: flex;
  flex-wrap: wrap;
  align-items: stretch;
  column-gap: 8px;
  min-height: 52px;
}

.collab-group-header__top > * {
  align-self: center;
}

.collab-group-header__spacer {
  flex: 1;
}

.collab-group-header__plan,
.collab-group-header__create {
  flex: 0 0 auto;
}

.collab-group-header__back {
  display: none;
  width: 32px;
  height: 32px;
  place-items: center;
  border: 0;
  border-radius: var(--dsh-radius-sm);
  color: var(--dsh-color-text);
  background: transparent;
  cursor: pointer;
}

.collab-group-header__add {
  display: grid;
  flex: 0 0 auto;
  width: 24px;
  height: 24px;
  place-items: center;
  border: 1px dashed var(--dsh-color-border-strong);
  border-radius: 50%;
  color: var(--dsh-color-muted);
  background: transparent;
  cursor: pointer;
}

.collab-group-header__title {
  display: flex;
  min-width: 0;
  flex: 0 1 auto;
  align-items: center;
  gap: 8px;
}

.collab-group-header__title h1 {
  min-width: 0;
  margin: 0;
  overflow: hidden;
  color: var(--dsh-color-ink);
  font-size: var(--dsh-font-size-section);
  font-weight: 650;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.collab-group-header__meta {
  flex: 0 0 auto;
  color: var(--dsh-color-muted);
  font-size: var(--dsh-font-size-caption);
}

.collab-group-header__info {
  display: grid;
  width: 32px;
  height: 32px;
  place-items: center;
  padding: 0;
  border: 0;
  border-radius: var(--dsh-radius-md);
  color: var(--collab-nav-text, var(--dsh-color-text));
  background: transparent;
  cursor: pointer;
  font-size: var(--dsh-font-size-section);
}

.collab-group-header__info:hover { background: var(--collab-nav-hover, var(--dsh-color-canvas)); }
.collab-group-header__info.is-active { color: var(--collab-nav-active-text, var(--dsh-color-ink)); background: var(--collab-nav-active, var(--dsh-color-canvas)); }

.collab-group-header__tabs {
  display: flex;
  align-self: stretch;
  gap: 20px;
  margin-right: 16px;
  overflow-x: auto;
}

.collab-group-header__tab {
  flex: 0 0 auto;
  padding: 2px 2px 0;
  border: 0;
  border-bottom: 2px solid transparent;
  color: var(--dsh-color-muted);
  background: transparent;
  cursor: pointer;
}

.collab-group-header__tab.is-active {
  border-bottom-color: var(--collab-nav-active-text, var(--dsh-color-ink));
  color: var(--dsh-color-ink);
  font-weight: 620;
}

.collab-group-header__count {
  margin-left: 4px;
  color: var(--dsh-color-muted);
  font-size: var(--dsh-font-size-badge);
}

.collab-group-header button:focus-visible {
  outline: 2px solid var(--el-color-primary);
  outline-offset: 2px;
}

/* 宽屏但内容区较窄（如群信息右栏展开）：两个按钮只留图标，标题、页签与按钮保持一行。 */
@container (max-width: 760px) {
  .collab-group-header__plan,
  .collab-group-header__create { width: 32px; height: 32px; padding: 0; }
  .collab-group-header__plan + .collab-group-header__create { margin-left: 0; }
  .collab-group-header__plan :deep(.el-icon + span),
  .collab-group-header__create :deep(.el-icon + span) { display: none; }
}

/* 窄屏：页签单独占标题下一行。 */
@media (max-width: 820px) {
  .collab-group-header { padding: 6px 12px 0; }
  .collab-group-header__top { min-height: 0; row-gap: 4px; }
  .collab-group-header__back { display: grid; }
  .collab-group-header__title { flex: 1 1 0; overflow: hidden; }
  .collab-group-header__plan,
  .collab-group-header__create { width: 32px; height: 32px; padding: 0; }
  .collab-group-header__plan + .collab-group-header__create { margin-left: 0; }
  .collab-group-header__plan :deep(.el-icon + span),
  .collab-group-header__create :deep(.el-icon + span) { display: none; }
  .collab-group-header__spacer { display: none; }
  .collab-group-header__tabs { order: 1; flex: 1 0 100%; gap: 16px; margin-right: 0; }
  .collab-group-header__tab { padding: 6px 2px 8px; }
}
</style>
