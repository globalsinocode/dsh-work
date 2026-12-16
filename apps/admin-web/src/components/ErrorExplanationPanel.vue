<script setup lang="ts">
import type { ErrorExplanation, RuntimeHealthSummary } from '@/types/domain'

/**
 * “可能原因与处理”（错误记录定位优化 EL7）：说明来自服务端错误码说明；执行与运行时类错误另显示
 * 当前系统健康摘要，标注“当前状态，不代表发生时”。未登记的错误码显示原码与“暂无说明”。
 */
defineProps<{
  explanation: ErrorExplanation | null
  /** 未登记时显示的原码。 */
  code: string | null
  health?: RuntimeHealthSummary
}>()

const layerLabels = { platform: '平台原因', model_tool: '模型或工具原因', policy: '权限、审批或人为操作' } as const
</script>

<template>
  <section class="explain" aria-label="可能原因与处理">
    <template v-if="explanation">
      <h3>可能原因与处理 · {{ explanation.name }}</h3>
      <p v-if="explanation.layer"><strong>分类：</strong>{{ layerLabels[explanation.layer] }}</p>
      <p><strong>原因：</strong>{{ explanation.cause }}</p>
      <p><strong>处理：</strong>{{ explanation.advice }}</p>
      <p v-if="explanation.autoRetry"><strong>自动重试：</strong>{{ explanation.autoRetry }}</p>
      <div v-if="explanation.links.length" class="explain__links">
        <router-link v-for="link in explanation.links" :key="link.path" :to="link.path">{{ link.label }}</router-link>
      </div>
      <div v-if="health" class="explain__health" role="group" aria-label="系统健康">
        <small>系统健康（当前状态，不代表发生时）</small>
        <span>
          DSH <b :class="health.dsh === 'available' ? 'is-ok' : 'is-bad'">{{ health.dsh === 'available' ? '可用' : '不可用' }}</b>
          · 执行镜像 <b :class="health.executionContainer === 'available' ? 'is-ok' : 'is-bad'">{{ health.executionContainer === 'available' ? '可用' : '不可用' }}</b>
          · 磁盘余量 <b :class="health.diskLow ? 'is-bad' : 'is-ok'">{{ health.diskLow ? '低于阈值' : '正常' }}</b>
        </span>
        <router-link to="/health">打开系统健康</router-link>
      </div>
    </template>
    <template v-else>
      <h3>可能原因与处理</h3>
      <p><span v-if="code" class="mono">{{ code }}</span> 暂无说明</p>
    </template>
  </section>
</template>

<style scoped>
.explain { display: flex; flex-direction: column; gap: 6px; padding: 12px 14px; border: 1px solid var(--color-warning); background: var(--color-warning-light); border-radius: 8px; font-size: var(--font-size-caption); }
.explain h3 { margin: 0; font-size: var(--font-size-title); color: var(--color-text-heading); }
.explain p { margin: 0; }
.explain strong { font-weight: 600; }
.explain__links { display: flex; flex-wrap: wrap; gap: 12px; }
.explain a { color: var(--color-primary); }
.explain__health { display: flex; flex-direction: column; gap: 4px; margin-top: 4px; padding: 8px 10px; border: 1px solid var(--color-border); border-radius: 6px; background: var(--color-bg-base); }
.explain__health small { color: var(--color-text-secondary); }
.is-ok { color: var(--color-success); }
.is-bad { color: var(--color-danger); }
.mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; word-break: break-all; }
</style>
