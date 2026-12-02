<script setup lang="ts">
import { Document } from '@element-plus/icons-vue'

import { RunTimeline, StatusTag } from '@dsh-work/ui-core'
import { resultOutcomeLabels } from '@/composables/useRunProgress'
import type { Artifact, TaskRun, TaskSource, Workspace } from '@/types/domain'

/** 单次运行的“对话详情”抽屉：当前执行、结果核验、执行步骤、数据来源与成果文件。 */
defineProps<{
  task: TaskRun
  workspace?: Workspace
}>()
const emit = defineEmits<{ download: [artifact: Artifact] }>()
const open = defineModel<boolean>('open', { required: true })

const sourceTypeLabels: Record<TaskSource['type'], string> = {
  knowledge: '企业知识',
  erp: '业务系统',
  mes: '生产系统',
  file: '上传文件',
}
</script>

<template>
  <el-drawer
    v-model="open"
    class="conversation-drawer"
    title="对话详情"
    size="420px"
  >
    <section class="drawer-section">
      <h2>当前执行</h2>
      <dl class="run-facts">
        <div v-if="workspace?.type === 'team'"><dt>团队归属</dt><dd>{{ workspace.name }}</dd></div>
        <div><dt>会话</dt><dd class="mono">{{ task.sessionId }}</dd></div>
        <div><dt>运行</dt><dd class="mono">{{ task.id }}</dd></div>
        <div><dt>Agent</dt><dd class="mono">{{ task.agentVersion }}</dd></div>
      </dl>
    </section>

    <section class="drawer-section" data-testid="run-result-section">
      <h2>结果核验</h2>
      <div class="result-verification">
        <p class="result-verification__head">
          <StatusTag :status="task.result.outcome" :label="resultOutcomeLabels[task.result.outcome]" dot />
          <StatusTag :status="task.result.execution === 'cancel_requested' ? 'running' : task.result.execution === 'waiting' ? 'awaiting_approval' : task.result.execution" />
        </p>
        <p>{{ task.result.summary }}</p>
        <ul v-if="task.result.pendingItems.length" class="result-pending">
          <li v-for="item in task.result.pendingItems" :key="item.kind">{{ item.message }}</li>
        </ul>
        <dl v-if="task.result.receipts.length" class="result-receipts">
          <div v-for="receipt in task.result.receipts" :key="`${receipt.kind}-${receipt.ref ?? receipt.label}`">
            <dt><StatusTag :status="receipt.status" /></dt>
            <dd>{{ receipt.label }}<code v-if="receipt.ref" class="mono">{{ receipt.ref }}</code></dd>
          </div>
        </dl>
        <dl class="run-facts">
          <div><dt>声明成果</dt><dd>{{ task.result.evidence.artifactsClaimed ?? '未上报' }}</dd></div>
          <div><dt>登记成果</dt><dd>{{ task.result.evidence.artifactsRegistered }}</dd></div>
          <div v-if="task.result.evidence.toolCalls !== null"><dt>工具调用</dt><dd data-testid="tool-call-facts">{{ task.result.evidence.toolCalls }}<template v-if="task.result.evidence.toolFailures">（失败 {{ task.result.evidence.toolFailures }}，原因见执行步骤）</template></dd></div>
          <div v-if="task.result.evidence.inputTokens !== null || task.result.evidence.outputTokens !== null">
            <dt>Token</dt>
            <dd>{{ task.result.evidence.inputTokens ?? 0 }} 入 / {{ task.result.evidence.outputTokens ?? 0 }} 出</dd>
          </div>
        </dl>
      </div>
    </section>

    <section class="drawer-section">
      <h2>本轮执行步骤</h2>
      <RunTimeline :steps="task.steps" />
    </section>

    <section class="drawer-section">
      <h2>数据来源</h2>
      <div v-if="task.result.sources.length" class="source-list">
        <article v-for="source in task.result.sources" :key="source.id">
          <span>{{ sourceTypeLabels[source.type] }}</span>
          <strong>{{ source.title }}</strong>
          <small v-if="source.type === 'knowledge' && (source.knowledgeBaseName || source.updatedAt)">
            <template v-if="source.knowledgeBaseName">{{ source.knowledgeBaseName }}</template>
            <template v-if="source.fileName"> · {{ source.fileName }}</template>
            <template v-if="source.updatedAt"> · 更新于 {{ source.updatedAt }}</template>
          </small>
          <small v-else-if="source.version || source.effectiveAt">
            <template v-if="source.version">v{{ source.version }}</template>
            <template v-if="source.effectiveAt"> · {{ source.effectiveAt }} 生效</template>
            <template v-if="source.dataScope"> · {{ source.dataScope }}</template>
          </small>
          <p>{{ source.description }}</p>
        </article>
      </div>
      <el-empty v-else :image-size="56" description="本轮暂未产生来源记录" />
    </section>

    <section class="drawer-section">
      <h2>成果文件</h2>
      <div v-if="task.result.artifacts.length" class="drawer-artifacts">
        <button
          v-for="artifact in task.result.artifacts"
          :key="artifact.id"
          type="button"
          @click="emit('download', artifact)"
        >
          <el-icon><Document /></el-icon>
          <span><strong>{{ artifact.name }}</strong><small>{{ artifact.size }}</small></span>
        </button>
      </div>
      <el-empty v-else :image-size="56" description="本轮暂未生成成果" />
    </section>
  </el-drawer>
</template>

<style scoped>
.drawer-section + .drawer-section {
  margin-top: 28px;
}

.drawer-section h2 {
  margin: 0 0 12px;
  color: #272a27;
  font-size: var(--dsh-font-size-body);
}

.run-facts {
  margin: 0;
  padding: 3px 12px;
  border: 1px solid #e5e7e4;
  border-radius: 10px;
  background: #fafbfa;
}

.run-facts div {
  display: flex;
  justify-content: space-between;
  gap: 14px;
  padding: 10px 0;
  border-bottom: 1px solid #eceeeb;
}

.run-facts div:last-child {
  border-bottom: 0;
}

.run-facts dt,
.run-facts dd {
  margin: 0;
  font-size: var(--dsh-font-size-badge);
}

.run-facts dt {
  color: #8a8f8a;
}

.run-facts dd {
  color: #424742;
  text-align: right;
}

.source-list {
  display: grid;
  gap: 8px;
}

.source-list article {
  padding: 11px;
  border: 1px solid #e5e7e4;
  border-radius: 9px;
}

.source-list article > span {
  color: #4c806f;
  font-size: var(--dsh-font-size-micro);
  font-weight: 650;
}

.source-list strong {
  display: block;
  margin-top: 4px;
  color: #343834;
  font-size: var(--dsh-font-size-badge);
}

.source-list small {
  display: block;
  margin-top: 4px;
  color: var(--color-text-muted);
  font-size: var(--dsh-font-size-micro);
  line-height: 1.5;
}

.source-list p {
  margin: 5px 0 0;
  color: #828782;
  font-size: var(--dsh-font-size-micro);
  line-height: 1.5;
}

.drawer-artifacts {
  display: grid;
  gap: 8px;
}

.drawer-artifacts button {
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 10px;
  border: 1px solid #e5e7e4;
  border-radius: 9px;
  color: #48695e;
  background: #fff;
  cursor: pointer;
  text-align: left;
}

.drawer-artifacts button > span {
  display: flex;
  min-width: 0;
  flex: 1;
  flex-direction: column;
}

.drawer-artifacts strong {
  overflow: hidden;
  color: #343834;
  font-size: var(--dsh-font-size-badge);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.drawer-artifacts small {
  margin-top: 3px;
  color: #929692;
  font-size: var(--dsh-font-size-micro);
}
</style>
