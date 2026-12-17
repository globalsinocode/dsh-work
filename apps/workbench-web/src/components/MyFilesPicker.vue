<script setup lang="ts">
import { computed, ref, watch } from 'vue'

import { workbenchApi } from '@/api/client'
import type { ReferencedArtifact } from '@/composables/useRunActions'
import type { PersonalFile } from '@/types/domain'
import { formatActivityTime } from '@/utils/activity-time'
import { personalFileSourceNames } from '@/utils/personal-files'

/**
 * 单聊输入框的“从我的文件选择”：列出本人的个人材料、对话附件与生成成果，多选后作为引用文件交给调用方。
 * 只有可引用（安全检查通过且解析成功）的文件能选；数量受本轮剩余名额限制（与上传文件合计 5 个）。
 */
const props = defineProps<{
  /** 本轮还能再引用几个文件（已扣除本机上传与已引用的文件）。 */
  remaining: number
  /** 已引用的文件，列表中显示为已选且不能取消。 */
  referencedIds: string[]
}>()
const open = defineModel<boolean>('open', { required: true })
const emit = defineEmits<{ confirm: [items: ReferencedArtifact[]] }>()

type Source = PersonalFile['source'] | 'all'
const maxFilesPerRound = 5
const sources: Array<[Source, string]> = [['all', '全部'], ['material', '个人材料'], ['attachment', '对话附件'], ['artifact', '生成成果']]

const source = ref<Source>('all')
const keyword = ref('')
const items = ref<PersonalFile[]>([])
const nextCursor = ref<string | null>(null)
const loading = ref(false)
const error = ref('')
/** 出错的是“加载更多”：保留已加载的文件，重试只重新加载下一页。 */
const moreFailed = ref(false)
const checked = ref<PersonalFile[]>([])
let generation = 0
let searchTimer: ReturnType<typeof setTimeout> | undefined

const referenced = computed(() => new Set(props.referencedIds))
const full = computed(() => checked.value.length >= props.remaining)

async function load(more = false) {
  const current = ++generation
  loading.value = true
  error.value = ''
  moreFailed.value = false
  try {
    const page = await workbenchApi.listPersonalFiles({
      source: source.value, query: keyword.value.trim() || undefined, cursor: more ? nextCursor.value ?? undefined : undefined, limit: 30,
    })
    if (current !== generation) return
    items.value = more ? [...items.value, ...page.items] : page.items
    nextCursor.value = page.nextCursor
  } catch (cause) {
    if (current !== generation) return
    if (!more) items.value = []
    moreFailed.value = more
    error.value = cause instanceof Error ? cause.message : '暂时无法读取我的文件，请重试'
  } finally {
    if (current === generation) loading.value = false
  }
}

watch(open, value => {
  if (!value) return
  source.value = 'all'
  keyword.value = ''
  checked.value = []
  void load()
}, { immediate: true })
watch(source, () => { if (open.value) void load() })
watch(keyword, () => {
  clearTimeout(searchTimer)
  searchTimer = setTimeout(() => { if (open.value) void load() }, 300)
})

function isChecked(file: PersonalFile) {
  return referenced.value.has(file.id) || checked.value.some(item => item.id === file.id)
}
function isDisabled(file: PersonalFile) {
  return !file.canReference || referenced.value.has(file.id) || (!isChecked(file) && full.value)
}
function toggle(file: PersonalFile) {
  if (isDisabled(file) && !checked.value.some(item => item.id === file.id)) return
  checked.value = checked.value.some(item => item.id === file.id)
    ? checked.value.filter(item => item.id !== file.id)
    : [...checked.value, file]
}
function note(file: PersonalFile) {
  if (file.canReference) return ''
  if (file.scanStatus !== 'clean') return file.scanStatus === 'blocked' ? '未通过安全检查' : '安全检查中'
  if (file.parseStatus === 'failed') return '解析失败'
  if (!file.canReference) return '不支持引用'
  return ''
}
function confirm() {
  emit('confirm', checked.value.map(file => ({ fileId: file.id, name: file.name, version: file.version })))
  open.value = false
}
</script>

<template>
  <el-dialog v-model="open" title="从我的文件选择" width="min(560px, 94vw)" class="my-files-picker" append-to-body>
    <div class="my-files-picker__tools">
      <input v-model="keyword" type="search" maxlength="200" aria-label="搜索文件名称" placeholder="搜索文件名" />
      <span class="my-files-picker__tabs" role="group" aria-label="文件来源">
        <button v-for="[value, label] in sources" :key="value" type="button" :aria-pressed="source === value" @click="source = value">{{ label }}</button>
      </span>
    </div>
    <p v-if="error && !moreFailed" class="my-files-picker__error" role="alert">{{ error }} <el-button link type="primary" @click="load()">重试</el-button></p>
    <el-skeleton v-else-if="loading && !items.length" :rows="4" animated />
    <el-empty v-else-if="!items.length" :description="keyword.trim() || source !== 'all' ? '没有匹配的文件' : '我的文件中还没有文件'" :image-size="64" />
    <ul v-else class="my-files-picker__list" aria-label="我的文件">
      <li v-for="file in items" :key="file.id" :class="{ 'is-disabled': isDisabled(file) && !isChecked(file) }">
        <label>
          <input type="checkbox" :checked="isChecked(file)" :disabled="isDisabled(file)" @change="toggle(file)" />
          <span class="my-files-picker__copy">
            <strong>{{ file.name }}</strong>
            <small>{{ personalFileSourceNames[file.source] }}<template v-if="file.version"> · V{{ file.version }}</template> · {{ file.size }} · {{ formatActivityTime(file.createdAt) }}<em v-if="note(file)"> · {{ note(file) }}</em></small>
          </span>
        </label>
      </li>
    </ul>
    <p v-if="error && moreFailed" class="my-files-picker__error" role="alert">{{ error }} <el-button link type="primary" @click="load(true)">重试</el-button></p>
    <el-button v-else-if="nextCursor && items.length" class="my-files-picker__more" :loading="loading" @click="load(true)">加载更多</el-button>
    <template #footer>
      <span class="my-files-picker__count">{{ maxFilesPerRound - remaining + checked.length }} / {{ maxFilesPerRound }}</span>
      <el-button @click="open = false">取消</el-button>
      <el-button type="primary" :disabled="!checked.length" @click="confirm">添加</el-button>
    </template>
  </el-dialog>
</template>

<style scoped>
.my-files-picker__tools { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 10px; }
.my-files-picker__tools input { flex: 1 1 200px; box-sizing: border-box; height: 32px; padding: 0 10px; border: 1px solid var(--dsh-color-border); border-radius: var(--dsh-radius-sm); background: var(--dsh-color-panel); color: inherit; font: inherit; }
.my-files-picker__tabs { display: inline-flex; gap: 2px; padding: 3px; border-radius: 8px; background: var(--dsh-color-canvas); }
.my-files-picker__tabs button { padding: 3px 10px; border: 0; border-radius: 6px; background: none; color: var(--dsh-color-muted); cursor: pointer; font-size: var(--dsh-font-size-caption); }
.my-files-picker__tabs button[aria-pressed="true"] { background: var(--dsh-color-panel); color: var(--dsh-color-ink); box-shadow: 0 1px 2px rgb(0 0 0 / 8%); }
.my-files-picker__list { max-height: min(52vh, 420px); margin: 0; padding: 0; overflow-y: auto; list-style: none; border-top: 1px solid var(--dsh-color-border); }
.my-files-picker__list label { display: flex; align-items: center; gap: 12px; padding: 10px 4px; border-bottom: 1px solid var(--dsh-color-border); cursor: pointer; }
.my-files-picker__list input { width: 16px; height: 16px; flex: none; accent-color: var(--dsh-color-brand); }
.my-files-picker__list .is-disabled label { cursor: default; opacity: .5; }
.my-files-picker__copy { display: flex; min-width: 0; flex-direction: column; gap: 3px; }
.my-files-picker__copy strong { overflow: hidden; color: var(--dsh-color-ink); font-size: var(--dsh-font-size-body); font-weight: 600; text-overflow: ellipsis; white-space: nowrap; }
.my-files-picker__copy small { color: var(--dsh-color-muted); font-size: var(--dsh-font-size-badge); }
.my-files-picker__copy em { color: var(--dsh-color-danger); font-style: normal; }
.my-files-picker__error { color: var(--dsh-color-danger); font-size: var(--dsh-font-size-caption); }
.my-files-picker__more { margin-top: 10px; }
.my-files-picker__count { float: left; margin-top: 8px; color: var(--dsh-color-muted); font-size: var(--dsh-font-size-caption); }
</style>
