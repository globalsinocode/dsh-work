<script setup lang="ts">
import { computed } from 'vue'
import type { ContextReceipt, ContextReceiptItem } from '@/types/domain'

/**
 * 上下文回执：这次运行交给 AI 同事的上下文来源（类型、大小、短摘要、投递方式），由服务端从
 * 该 Attempt 固定的 Manifest 投影。不含正文；员工消息、历史、附件与私人记忆不显示名称。
 */
const props = defineProps<{ receipt: ContextReceipt }>()

const kindLabels: Record<ContextReceiptItem['kind'], string> = {
  system_prompt: '系统提示', message: '本次消息', quote: '引用的消息', history: '对话历史', summary: '对话摘要', file: '附件',
  knowledge: '企业知识', memory: '记忆与经验', platform_rules: '企业规则', project_brief: '项目简报', project_archive: '项目档案',
  skill: 'Skill', mcp: '企业系统连接', egress: '出站白名单', resume: '审批恢复检查点',
}
const deliveryLabels: Record<ContextReceiptItem['delivery'], string> = {
  prompt: '写入提示词', file: '挂载为文件', on_demand: '按需激活', tool: '工具连接',
}

const rows = computed(() => props.receipt.items.map((item, index) => ({ ...item, key: `${item.kind}-${index}` })))

function sizeText(size: number | null, kind: ContextReceiptItem['kind']) {
  if (size === null) return '—'
  return kind === 'file' ? `${size.toLocaleString()} 字节` : `${size.toLocaleString()} 字`
}

function loadedText(loaded: boolean | null, kind: ContextReceiptItem['kind']) {
  if (loaded === null) return '随运行交付'
  if (kind !== 'skill') return loaded ? '已加载' : '未加载'
  return loaded ? '已激活' : '未激活'
}
</script>

<template>
  <section class="receipt" aria-label="上下文回执">
    <h3>上下文回执</h3>
    <p class="receipt__hint">
      这次运行交给 AI 同事的上下文来源，只记类型、大小与摘要，不含正文。
      Attempt <span class="mono">{{ receipt.attemptId }}</span><template v-if="receipt.manifestHash"> · Manifest <span class="mono">{{ receipt.manifestHash }}</span></template>
    </p>
    <p v-if="!rows.length" class="receipt__hint">没有记录到上下文来源。</p>
    <table v-else class="receipt__table">
      <thead>
        <tr><th>类型</th><th>名称</th><th>大小</th><th>摘要</th><th>投递</th><th>加载</th></tr>
      </thead>
      <tbody>
        <tr v-for="row in rows" :key="row.key">
          <td>{{ kindLabels[row.kind] ?? row.kind }}</td>
          <td>{{ row.label ?? '—' }}<small v-if="row.detail"> · {{ row.detail }}</small></td>
          <td>{{ sizeText(row.size, row.kind) }}</td>
          <td class="mono">{{ row.hash ?? '—' }}</td>
          <td>{{ deliveryLabels[row.delivery] ?? row.delivery }}</td>
          <td :class="{ 'is-muted': row.loaded === false }">{{ loadedText(row.loaded, row.kind) }}</td>
        </tr>
      </tbody>
    </table>
  </section>
</template>

<style scoped>
.receipt { display: flex; flex-direction: column; gap: 6px; padding: 12px 14px; border: 1px solid var(--color-border); border-radius: 8px; font-size: var(--font-size-caption); }
.receipt h3 { margin: 0; font-size: var(--font-size-title); color: var(--color-text-heading); }
.receipt__hint { margin: 0; color: var(--color-text-secondary); }
.receipt__table { width: 100%; border-collapse: collapse; }
.receipt__table th, .receipt__table td { padding: 4px 6px; border-bottom: 1px solid var(--color-border); text-align: left; vertical-align: top; }
.receipt__table th { color: var(--color-text-secondary); font-weight: 500; }
.receipt__table small { color: var(--color-text-secondary); }
.is-muted { color: var(--color-text-secondary); }
.mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; word-break: break-all; }
</style>
