<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'

import { isTrendTick, trendTickStep } from '@/utils/usage-format'

/**
 * 每日趋势折线图（运营概览改版方案 UO3）：横轴完整日期，最多左右两根纵轴，
 * 鼠标或键盘移到某天时显示竖线与当天各项数值。
 */
export interface TrendSeries {
  key: string
  label: string
  unit: string
  color: string
  axis: 'left' | 'right'
  values: number[]
  dashed?: boolean
}

const props = withDefaults(defineProps<{ days: string[]; series: TrendSeries[]; label: string; height?: number }>(), { height: 220 })

// 按容器实际宽度画（不靠 viewBox 缩放），刻度文字在任何宽度下都保持 11px。
const plot = ref<HTMLElement>()
const width = ref(720)
const pad = { top: 10, bottom: 28, left: 40 }
const active = ref<number | null>(null)
let observer: ResizeObserver | undefined

onMounted(() => {
  if (!plot.value || typeof ResizeObserver === 'undefined') return
  observer = new ResizeObserver(([entry]) => { if (entry && entry.contentRect.width > 0) width.value = Math.round(entry.contentRect.width) })
  observer.observe(plot.value)
})
onBeforeUnmount(() => observer?.disconnect())

const hasRight = computed(() => props.series.some(item => item.axis === 'right'))
const padRight = computed(() => hasRight.value ? 44 : 16)
const plotWidth = computed(() => width.value - pad.left - padRight.value)
const plotHeight = computed(() => props.height - pad.top - pad.bottom)

// 纵轴分四格，每格取 1/2/5×10ⁿ 的整数，刻度文字与网格线一一对应。
function niceMax(value: number) {
  const raw = Math.max(1, value / 4)
  const magnitude = 10 ** Math.floor(Math.log10(raw))
  const step = [1, 2, 5, 10].map(item => item * magnitude).find(item => item >= raw) ?? 10 * magnitude
  return Math.max(1, Math.round(step)) * 4
}
const leftMax = computed(() => niceMax(Math.max(0, ...props.series.filter(item => item.axis === 'left').flatMap(item => item.values))))
const rightMax = computed(() => niceMax(Math.max(0, ...props.series.filter(item => item.axis === 'right').flatMap(item => item.values))))

function x(index: number) {
  return pad.left + (props.days.length <= 1 ? plotWidth.value / 2 : index / (props.days.length - 1) * plotWidth.value)
}
function y(value: number, axis: 'left' | 'right') {
  const max = axis === 'left' ? leftMax.value : rightMax.value
  return pad.top + plotHeight.value - value / max * plotHeight.value
}
const gridLines = computed(() => [0, 0.25, 0.5, 0.75, 1].map(ratio => ({
  y: pad.top + plotHeight.value - ratio * plotHeight.value,
  left: leftMax.value * ratio,
  right: rightMax.value * ratio,
})))
// 刻度间隔按 UO3（7/30/90 天每 1/5/15 天）；容器太窄放不下完整日期时成倍放宽。
const ticks = computed(() => {
  let multiple = 1
  while (multiple < props.days.length && plotWidth.value / Math.ceil(props.days.length / (trendTickStep(props.days.length) * multiple)) < 76) multiple *= 2
  return props.days.map((day, index) => ({ day, index })).filter(item => isTrendTick(item.index, props.days.length, multiple))
})
// 首尾两天的日期贴边对齐，不伸出绘图区。
function tickAnchor(index: number) {
  if (props.days.length > 1 && index === props.days.length - 1 && x(index) + 32 > width.value) return 'end'
  if (index === 0 && x(index) - 32 < 0) return 'start'
  return 'middle'
}
const paths = computed(() => props.series.map(item => ({
  ...item,
  d: item.values.map((value, index) => `${index ? 'L' : 'M'}${x(index).toFixed(1)},${y(value, item.axis).toFixed(1)}`).join(' '),
})))
const tooltipLeft = computed(() => active.value === null ? 0 : x(active.value) / width.value * 100)

function pick(event: PointerEvent) {
  const svg = event.currentTarget as SVGSVGElement
  const box = svg.getBoundingClientRect()
  if (!box.width || !props.days.length) return
  const position = (event.clientX - box.left) / box.width * width.value
  const ratio = (position - pad.left) / plotWidth.value
  active.value = Math.min(props.days.length - 1, Math.max(0, Math.round(ratio * (props.days.length - 1))))
}

function step(delta: number) {
  if (!props.days.length) return
  active.value = Math.min(props.days.length - 1, Math.max(0, (active.value ?? props.days.length - 1) + delta))
}
</script>

<template>
  <div class="trend">
    <ul class="trend__legend">
      <li v-for="item in series" :key="item.key">
        <span class="trend__swatch" :class="{ 'is-dashed': item.dashed }" :style="{ borderColor: item.color }" />{{ item.label }}<small v-if="hasRight">（{{ item.unit }}，{{ item.axis === 'left' ? '左轴' : '右轴' }}）</small>
      </li>
    </ul>
    <div ref="plot" class="trend__plot">
      <svg
        class="trend__svg"
        :viewBox="`0 0 ${width} ${height}`"
        role="img"
        :aria-label="`${label}，${days[0] ?? ''} 至 ${days[days.length - 1] ?? ''}，共 ${days.length} 天；可用左右方向键逐日查看`"
        tabindex="0"
        @pointermove="pick"
        @pointerleave="active = null"
        @focus="step(0)"
        @blur="active = null"
        @keydown.left.prevent="step(-1)"
        @keydown.right.prevent="step(1)"
      >
        <g class="trend__grid">
          <line v-for="line in gridLines" :key="line.y" :x1="pad.left" :x2="width - padRight" :y1="line.y" :y2="line.y" />
        </g>
        <g class="trend__axis-text">
          <text v-for="line in gridLines" :key="`l${line.y}`" :x="pad.left - 6" :y="line.y + 4" text-anchor="end">{{ line.left }}</text>
          <template v-if="hasRight">
            <text v-for="line in gridLines" :key="`r${line.y}`" :x="width - padRight + 6" :y="line.y + 4">{{ line.right }}</text>
          </template>
          <text v-for="tick in ticks" :key="tick.day" :x="x(tick.index)" :y="height - 8" :text-anchor="tickAnchor(tick.index)">{{ tick.day }}</text>
        </g>
        <path v-for="item in paths" :key="item.key" :d="item.d" class="trend__line" :class="{ 'is-dashed': item.dashed }" :style="{ stroke: item.color }" />
        <g v-if="active !== null">
          <line class="trend__cursor" :x1="x(active)" :x2="x(active)" :y1="pad.top" :y2="pad.top + plotHeight" />
          <circle v-for="item in series" :key="item.key" :cx="x(active)" :cy="y(item.values[active] ?? 0, item.axis)" r="4" class="trend__dot" :style="{ stroke: item.color }" />
        </g>
      </svg>
      <div v-if="active !== null" class="trend__tooltip" :class="{ 'is-flipped': tooltipLeft > 60 }" :style="{ left: `${tooltipLeft}%` }" role="status">
        <strong>{{ days[active] }}</strong>
        <span v-for="item in series" :key="item.key"><i :style="{ background: item.color }" />{{ item.label }} {{ item.values[active] ?? 0 }} {{ item.unit }}</span>
      </div>
    </div>
  </div>
</template>

<style scoped>
.trend { display: flex; flex-direction: column; gap: 8px; }
.trend__legend { display: flex; flex-wrap: wrap; gap: 16px; margin: 0; padding: 0; list-style: none; color: var(--color-text-secondary); font-size: var(--font-size-badge); }
.trend__legend li { display: flex; gap: 6px; align-items: center; }
.trend__swatch { width: 16px; border-top: 2px solid; }
.trend__swatch.is-dashed { border-top-style: dashed; }
.trend__plot { position: relative; }
.trend__svg { display: block; width: 100%; height: auto; overflow: visible; outline: none; touch-action: pan-y; }
.trend__svg:focus-visible { border-radius: 4px; box-shadow: 0 0 0 2px var(--color-primary-light); }
.trend__grid line { stroke: var(--color-border); stroke-width: 1; }
.trend__axis-text text { fill: var(--color-text-secondary); font-size: 11px; font-variant-numeric: tabular-nums; }
.trend__line { fill: none; stroke-width: 2; stroke-linejoin: round; stroke-linecap: round; }
.trend__line.is-dashed { stroke-dasharray: 4 3; }
.trend__cursor { stroke: var(--color-text-secondary); stroke-width: 1; stroke-dasharray: 3 3; }
.trend__dot { fill: var(--color-bg-base); stroke-width: 2; }
.trend__tooltip { position: absolute; top: 4px; display: flex; flex-direction: column; gap: 2px; min-width: 132px; padding: 8px 10px; transform: translateX(12px); border: 1px solid var(--color-border); border-radius: 6px; background: var(--color-bg-base); box-shadow: 0 4px 12px rgb(0 0 0 / 8%); color: var(--color-text-heading); font-size: var(--font-size-badge); pointer-events: none; }
.trend__tooltip.is-flipped { transform: translateX(calc(-100% - 12px)); }
.trend__tooltip span { display: flex; gap: 6px; align-items: center; color: var(--color-text-secondary); white-space: nowrap; }
.trend__tooltip i { width: 8px; height: 8px; border-radius: 50%; }
</style>
