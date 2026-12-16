<script setup lang="ts">
import { ref } from 'vue'

import { AssistantMessageContent, StatusTag } from '@dsh-work/ui-core'
import { AGENT_RELEASE_LIMITS } from '@/composables/use-agent-draft'
import type { ValidationCase, ValidationCaseSource, ValidationChecks } from '@/types/domain'
import { formatDateTime } from '@/utils/format'
import { workbenchConnectionsUrl } from '@/utils/workbench-url'

/** 单个验证案例：机器检查、回答（按 Markdown 显示）、运行详情与人工判定。 */
const props = defineProps<{
  item: ValidationCase
  canEdit: boolean
  /** 父组件当前进行中的操作键，例如 `verdict:<caseId>`、`rerun:<caseId>`。 */
  busy: string
}>()
const emit = defineEmits<{
  judge: [verdict: 'passed' | 'failed', note?: string]
  rerun: []
}>()

const sourceLabel: Record<ValidationCaseSource, string> = {
  example: '示例问题',
  routine: '主动任务',
  custom: '自定义问题',
}
const caseStatusLabel: Record<ValidationCase['status'], string> = {
  queued: '排队中',
  running: '运行中',
  succeeded: '运行完成',
  failed: '运行失败',
  interrupted: '服务重启中断',
  cancelled: '已取消',
}
const checkLabels: Array<[keyof ValidationChecks, string]> = [
  ['runRecorded', '留下运行记录'],
  ['executionSucceeded', '执行成功'],
  ['outputNonEmpty', '回答非空'],
]

const skipStates: Record<ValidationCase['mcpSkips'][number]['reason'], string> = {
  not_authorized: '未授权',
  needs_reauth: '需要重新授权',
  unavailable: '暂时连不上',
}

const rejecting = ref(false)
const rejectNote = ref('')
const changingVerdict = ref(false)

function finished() {
  return props.item.status !== 'queued' && props.item.status !== 'running'
}

function checksPassed() {
  const checks = props.item.checks
  return Boolean(checks?.runRecorded && checks.executionSucceeded && checks.outputNonEmpty)
}

function startReject() {
  rejecting.value = true
  rejectNote.value = props.item.verdict === 'failed' ? props.item.verdictNote ?? '' : ''
}

function cancel() {
  rejecting.value = false
  changingVerdict.value = false
  rejectNote.value = ''
}

function judge(verdict: 'passed' | 'failed') {
  if (verdict === 'failed' && !rejectNote.value.trim()) return
  emit('judge', verdict, verdict === 'failed' ? rejectNote.value.trim() : undefined)
}

/** 判定保存成功后由父组件调用，收起输入。 */
defineExpose({ reset: cancel })
</script>

<template>
  <article class="case-item" :aria-label="`案例 ${item.position + 1}`">
    <header class="case-item__head">
      <span class="case-item__index">{{ item.position + 1 }}</span>
      <el-tag size="small" effect="plain">{{ sourceLabel[item.source] }}</el-tag>
      <StatusTag :status="item.status" :label="caseStatusLabel[item.status]" />
      <small v-if="item.runCount > 1" class="hint">第 {{ item.runCount }} 次运行</small>
      <el-tag v-if="item.verdict" size="small" :type="item.verdict === 'passed' ? 'success' : 'danger'">{{ item.verdict === 'passed' ? (item.verdictBy ? '判定通过' : '自动判定通过') : '判定不通过' }}</el-tag>
    </header>
    <p class="case-item__prompt">{{ item.prompt }}</p>

    <template v-if="finished()">
      <ul class="machine-checks" aria-label="机器检查">
        <li v-for="[key, label] in checkLabels" :key="key" :class="item.checks?.[key] ? 'machine-checks--passed' : 'machine-checks--failed'">{{ item.checks?.[key] ? '✓' : '✕' }} {{ label }}</li>
      </ul>
      <div v-if="item.output" class="case-item__output" role="region" :aria-label="`案例 ${item.position + 1} 的回答`" tabindex="0">
        <AssistantMessageContent :text="item.output" />
      </div>
      <ul v-if="item.mcpSkips.length" class="case-item__skips" aria-label="本次没有使用的 MCP">
        <li v-for="skip in item.mcpSkips" :key="skip.connectorId">
          {{ skip.name }} {{ skipStates[skip.reason] }}，本次没有使用
          <a v-if="canEdit && skip.authorizable && skip.reason !== 'unavailable'" :href="workbenchConnectionsUrl()" target="_blank" rel="noopener">{{ skip.reason === 'needs_reauth' ? '重新授权' : '去授权' }}</a>
        </li>
      </ul>
      <p v-if="item.error" class="case-item__error">{{ item.error }}</p>
      <p v-if="item.verdict === 'failed' && item.verdictNote" class="case-item__note">不通过原因：{{ item.verdictNote }}</p>
      <details class="case-item__details">
        <summary>运行详情</summary>
        <dl class="meta-grid">
          <div><dt>Run</dt><dd class="mono">{{ item.runId ?? '—' }}</dd></div>
          <div><dt>Attempt</dt><dd class="mono">{{ item.attemptId ?? '—' }}</dd></div>
          <div><dt>开始</dt><dd>{{ formatDateTime(item.startedAt) }}</dd></div>
          <div><dt>结束</dt><dd>{{ formatDateTime(item.finishedAt) }}</dd></div>
        </dl>
      </details>

      <div v-if="canEdit" class="case-item__actions" role="group" :aria-label="`案例 ${item.position + 1} 判定`">
        <template v-if="rejecting">
          <el-input v-model="rejectNote" type="textarea" :rows="2" :maxlength="AGENT_RELEASE_LIMITS.maxNoteChars" show-word-limit placeholder="说明哪里不符合预期，修改配置后据此重新验证" :aria-label="`案例 ${item.position + 1} 不通过原因`" />
          <div class="case-item__buttons">
            <el-button type="danger" size="small" :loading="busy === `verdict:${item.id}`" :disabled="!rejectNote.trim()" @click="judge('failed')">确认不通过</el-button>
            <el-button size="small" @click="cancel">取消</el-button>
          </div>
        </template>
        <div v-else-if="!item.verdict || changingVerdict" class="case-item__buttons">
          <el-button type="success" size="small" :loading="busy === `verdict:${item.id}`" :disabled="!checksPassed()" @click="judge('passed')">通过</el-button>
          <el-button type="danger" plain size="small" @click="startReject">不通过</el-button>
          <el-button size="small" :loading="busy === `rerun:${item.id}`" @click="emit('rerun')">重跑本项</el-button>
          <small v-if="!checksPassed()" class="hint">机器检查未全部通过，只能判为不通过或重跑。</small>
        </div>
        <div v-else class="case-item__buttons">
          <el-button size="small" text type="primary" @click="changingVerdict = true">修改判定</el-button>
          <el-button size="small" :loading="busy === `rerun:${item.id}`" @click="emit('rerun')">重跑本项</el-button>
        </div>
      </div>
    </template>
    <p v-else class="hint">{{ item.status === 'queued' ? '等待后台空闲名额…' : '正在运行，完成后自动刷新。' }}</p>
  </article>
</template>

<style scoped src="./release-card.css"></style>
<style scoped>
.case-item { margin-top: 12px; padding: 12px 14px; border: 1px solid var(--color-border); border-radius: var(--radius-button); background: var(--color-bg-base); }
.case-item__head { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.case-item__index { display: inline-grid; width: 22px; height: 22px; place-items: center; border-radius: 50%; color: var(--color-primary); background: var(--color-primary-light); font-size: var(--font-size-badge); font-weight: 600; }
.case-item__prompt { margin: 8px 0; color: var(--color-text-primary); font-size: var(--font-size-caption); line-height: 1.6; white-space: pre-wrap; overflow-wrap: anywhere; }
.machine-checks { display: flex; flex-wrap: wrap; gap: 12px; margin: 0 0 8px; padding: 0; list-style: none; font-size: var(--font-size-badge); }
.machine-checks--passed { color: var(--color-success); }
.machine-checks--failed { color: var(--color-danger); }
.case-item__output { max-height: 360px; padding: 10px 12px; overflow: auto; border-radius: var(--radius-button); color: var(--color-text-primary); background: var(--color-bg-subtle); font-size: var(--font-size-caption); line-height: 1.6; overflow-wrap: anywhere; }
.case-item__skips { display: grid; gap: 4px; margin: 8px 0 0; padding: 0; list-style: none; color: var(--color-text-secondary); font-size: var(--font-size-badge); overflow-wrap: anywhere; }
.case-item__skips a { margin-left: 6px; color: var(--color-primary); }
.case-item__error { margin: 8px 0 0; color: var(--color-danger); font-size: var(--font-size-badge); overflow-wrap: anywhere; }
.case-item__note { margin: 8px 0 0; color: var(--color-text-secondary); font-size: var(--font-size-badge); }
.case-item__details { margin-top: 8px; font-size: var(--font-size-badge); }
.case-item__details summary { width: fit-content; cursor: pointer; color: var(--color-text-muted); }
.case-item__actions { display: grid; gap: 8px; margin-top: 10px; }
.case-item__buttons { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.meta-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 0 18px; margin: 6px 0 0; }
.meta-grid > div { padding: 6px 0; border-bottom: 1px solid var(--color-border); }
.meta-grid dt { color: var(--color-text-muted); }
.meta-grid dd { margin: 3px 0 0; overflow-wrap: anywhere; }
@media (max-width: 700px) { .meta-grid { grid-template-columns: 1fr; } }
</style>
