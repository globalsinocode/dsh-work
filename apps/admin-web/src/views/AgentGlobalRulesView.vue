<script setup lang="ts">
import { computed, nextTick, onMounted, reactive, ref } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { Plus, Rank } from '@element-plus/icons-vue'

import { adminApi } from '@/api/client'
import type { AgentGlobalRule, AgentGlobalRulesPage, GlobalRuleWarning } from '@/types/domain'

/**
 * 全局规则（全局规则方案 4.1，原型 2026-12-16 确认）：所有 AI 同事共同遵守的企业规则。
 * 只有平台管理员能修改，其他有 Agent 查看权限的管理员只读。
 */
const data = ref<AgentGlobalRulesPage>()
const loading = ref(false)
const error = ref('')
const busy = ref(false)
const drawerOpen = ref(false)
const editing = ref<AgentGlobalRule | null>(null)
const form = reactive({ name: '', content: '' })
const saveError = ref('')
const draggedId = ref<string | null>(null)
const targetId = ref<string | null>(null)

const rules = computed(() => data.value?.rules ?? [])
const canEdit = computed(() => data.value?.canEdit === true)
const limits = computed(() => data.value?.limits ?? { name: 40, content: 2000, enabledTotal: 4000, count: 20 })
/** 与服务端一致：一个表情算一个字。 */
const length = (text: string) => [...text].length
const enabledTotal = (list: AgentGlobalRule[]) => list.reduce((sum, rule) => sum + (rule.enabled ? length(rule.content) : 0), 0)
/** 正在编辑的规则的启用状态以最新列表为准：打开抽屉时启停可能还没返回。 */
const editingEnabled = computed(() => !editing.value || (rules.value.find(rule => rule.id === editing.value?.id) ?? editing.value).enabled)
const usage = computed(() => enabledTotal(rules.value))

const contentError = computed(() => {
  const size = length(form.content.trim())
  if (size > limits.value.content) return `超过 ${limits.value.content} 字`
  const others = enabledTotal(rules.value.filter(rule => rule.id !== editing.value?.id))
  if (editingEnabled.value && others + size > limits.value.enabledTotal) return `已启用规则合计将超过 ${limits.value.enabledTotal} 字`
  return ''
})
/** 与服务端一致：连续空白算一个字。 */
const nameTooLong = computed(() => length(form.name.trim().replace(/\s+/g, ' ')) > limits.value.name)
const canSave = computed(() => Boolean(form.name.trim() && form.content.trim()) && !contentError.value && !nameTooLong.value)

const WARNINGS: Record<GlobalRuleWarning, string> = { personal: '个人信息', term: '企业保密词' }

function message(cause: unknown, fallback: string) {
  return cause instanceof Error ? cause.message : fallback
}

async function load() {
  loading.value = true
  try {
    data.value = await adminApi.getAgentGlobalRules()
    error.value = ''
  } catch (cause) {
    error.value = message(cause, '全局规则加载失败')
  } finally {
    loading.value = false
  }
}

/** 直接在列表上的修改：失败时提示原因，并重新加载成服务端的实际状态。 */
async function apply(action: () => Promise<unknown>, success: string) {
  if (busy.value) return
  busy.value = true
  try {
    await action()
    ElMessage.success(success)
  } catch (cause) {
    ElMessage.error(message(cause, '保存失败'))
  } finally {
    await load()
    busy.value = false
  }
}

function open(rule: AgentGlobalRule | null) {
  if (!canEdit.value) return
  editing.value = rule
  Object.assign(form, { name: rule?.name ?? '', content: rule?.content ?? '' })
  saveError.value = ''
  drawerOpen.value = true
}

async function save() {
  if (!canSave.value || busy.value) return
  const before = editing.value
  // 只提交改过的字段，不把打开抽屉后别人改过的另一项写回旧值。
  const input = {
    ...(form.name !== before?.name ? { name: form.name } : {}),
    ...(form.content !== before?.content ? { content: form.content } : {}),
  }
  if (!Object.keys(input).length) {
    drawerOpen.value = false
    return
  }
  busy.value = true
  saveError.value = ''
  try {
    const { warnings } = before
      ? await adminApi.updateAgentGlobalRule(before.id, input)
      : await adminApi.createAgentGlobalRule({ name: form.name, content: form.content })
    drawerOpen.value = false
    if (warnings.length) ElMessage.warning({ message: `已保存。内容含${warnings.map(item => WARNINGS[item]).join('、')}，发给外部模型时会被遮盖`, duration: 6000 })
    else ElMessage.success(editingEnabled.value ? '已保存，下一次运行起生效' : '已保存')
  } catch (cause) {
    saveError.value = message(cause, '保存失败')
  } finally {
    await load()
    busy.value = false
  }
}

/** 保存返回前不能关闭，否则结果会落到之后打开的另一条规则上。 */
function beforeClose(done: () => void) {
  if (!busy.value) done()
}

function toggle(rule: AgentGlobalRule) {
  const enabled = !rule.enabled
  return apply(() => adminApi.updateAgentGlobalRule(rule.id, { enabled }), `已${enabled ? '启用' : '停用'}，下一次运行起生效`)
}

async function remove() {
  const rule = editing.value
  if (!rule || busy.value) return
  try {
    await ElMessageBox.confirm(editingEnabled.value ? '所有 AI 同事从下一次运行起不再遵守这条规则。' : '', `删除“${rule.name}”？`, {
      type: 'warning', confirmButtonText: '删除', cancelButtonText: '取消', confirmButtonClass: 'el-button--danger',
    })
  } catch {
    return
  }
  drawerOpen.value = false
  await apply(() => adminApi.deleteAgentGlobalRule(rule.id), '已删除')
}

/** 移到目标规则的位置；`to` 为目标序号。 */
function move(id: string, to: number) {
  const ids = rules.value.map(rule => rule.id)
  const from = ids.indexOf(id)
  if (from < 0 || to < 0 || to >= ids.length || from === to) return
  ids.splice(to, 0, ...ids.splice(from, 1))
  return apply(() => adminApi.reorderAgentGlobalRules(ids), '顺序已保存')
}

/** 列表重排会让手柄失去焦点，放回去才能连续按方向键。 */
async function moveByKey(event: KeyboardEvent, id: string, to: number) {
  const handle = event.currentTarget as HTMLElement
  await move(id, to)
  await nextTick()
  handle.focus()
}

function startDrag(event: DragEvent, id: string) {
  draggedId.value = id
  // Firefox 要有数据才开始拖动。
  event.dataTransfer?.setData('text/plain', id)
}

function drop(index: number) {
  const id = draggedId.value
  draggedId.value = null
  targetId.value = null
  if (id) void move(id, index)
}

onMounted(load)
</script>

<template>
  <div class="rules-page">
    <el-alert v-if="error" :title="error" type="error" show-icon @close="error = ''" />

    <section v-loading="loading" class="content-panel rules-panel" aria-label="全局规则">
      <div v-if="rules.length" class="rules-toolbar">
        <span class="rules-usage" aria-label="已启用规则合计字数">{{ usage }} / {{ limits.enabledTotal }}</span>
        <el-button v-if="canEdit" type="primary" :icon="Plus" :disabled="rules.length >= limits.count" @click="open(null)">新建规则</el-button>
      </div>
      <ol v-if="rules.length" class="rules-list">
        <li
          v-for="(rule, index) in rules" :key="rule.id" class="rule"
          :class="{ 'rule--off': !rule.enabled, 'rule--dragging': draggedId === rule.id, 'rule--target': targetId === rule.id && draggedId !== rule.id }"
          :draggable="canEdit"
          @dragstart="startDrag($event, rule.id)" @dragend="draggedId = targetId = null"
          @dragover.prevent="targetId = rule.id" @drop.prevent="drop(index)"
        >
          <button
            v-if="canEdit" type="button" class="rule__handle" :aria-label="`移动“${rule.name}”，按上下方向键`"
            @keydown.up.prevent="moveByKey($event, rule.id, index - 1)" @keydown.down.prevent="moveByKey($event, rule.id, index + 1)"
          ><el-icon><Rank /></el-icon></button>
          <span class="rule__index">{{ index + 1 }}</span>
          <component :is="canEdit ? 'button' : 'div'" :type="canEdit ? 'button' : undefined" class="rule__body" @click="open(rule)">
            <strong>{{ rule.name }}</strong>
            <span class="rule__content" :class="{ 'rule__content--full': !canEdit }">{{ rule.content }}</span>
          </component>
          <span class="rule__count">{{ length(rule.content) }}</span>
          <el-switch :model-value="rule.enabled" :disabled="!canEdit || busy" :aria-label="`启用“${rule.name}”`" @change="toggle(rule)" />
        </li>
      </ol>
      <el-empty v-else-if="data" description="暂无规则">
        <el-button v-if="canEdit" type="primary" @click="open(null)">新建规则</el-button>
      </el-empty>
    </section>

    <el-drawer v-model="drawerOpen" size="min(520px, 100vw)" :title="editing ? '编辑规则' : '新建规则'" :close-on-click-modal="false" :before-close="beforeClose">
      <el-form label-position="top" class="rule-form" @submit.prevent="save">
        <el-form-item label="名称" :error="nameTooLong ? `超过 ${limits.name} 字` : ''">
          <el-input v-model="form.name" />
        </el-form-item>
        <el-form-item label="内容" :error="contentError">
          <el-input v-model="form.content" type="textarea" :rows="12" />
          <span class="rule-form__count">{{ length(form.content.trim()) }} / {{ limits.content }}</span>
        </el-form-item>
      </el-form>
      <p v-if="saveError" class="rule-form__error" role="alert">{{ saveError }}</p>
      <template #footer>
        <div class="rule-form__footer">
          <el-button v-if="editing" link type="danger" :disabled="busy" @click="remove">删除</el-button>
          <span />
          <el-button :disabled="busy" @click="drawerOpen = false">取消</el-button>
          <el-button type="primary" :loading="busy" :disabled="!canSave" @click="save">保存</el-button>
        </div>
      </template>
    </el-drawer>
  </div>
</template>

<style scoped>
.rules-page { display: flex; flex-direction: column; gap: var(--space-4, 16px); }
.rules-panel { min-height: 160px; padding: 16px; }
.rules-toolbar { display: flex; align-items: center; justify-content: flex-end; gap: 14px; margin-bottom: 14px; }
.rules-usage, .rule__index, .rule__count, .rule-form__count { color: var(--color-text-secondary); font-size: var(--font-size-caption); font-variant-numeric: tabular-nums; }
.rules-list { display: flex; flex-direction: column; gap: 10px; margin: 0; padding: 0; list-style: none; }
.rule { display: flex; align-items: flex-start; gap: 12px; padding: 14px 16px; border: 1px solid var(--color-border); border-radius: 10px; background: var(--color-bg-base); }
.rule:hover { border-color: var(--color-border-strong); }
.rule--off .rule__body { opacity: .5; }
.rule--dragging { opacity: .4; }
.rule--target { border-color: var(--color-primary); }
.rule__handle { display: grid; place-items: center; width: 24px; height: 24px; flex: none; padding: 0; border: 0; border-radius: 6px; color: var(--color-text-muted); background: none; cursor: grab; }
.rule__index { min-width: 16px; flex: none; line-height: 24px; }
.rule__count { flex: none; line-height: 24px; }
.rule__body { display: grid; flex: 1; gap: 4px; min-width: 0; padding: 0; border: 0; background: none; color: var(--color-text-heading); font: inherit; line-height: 24px; text-align: left; }
button.rule__body { cursor: pointer; }
.rule__content { display: -webkit-box; overflow: hidden; color: var(--color-text-secondary); font-size: var(--font-size-caption); line-height: 1.6; overflow-wrap: anywhere; white-space: pre-line; -webkit-box-orient: vertical; -webkit-line-clamp: 2; }
.rule__content--full { display: block; }
.rule-form__count { width: 100%; text-align: right; }
.rule-form__error { margin: 0; color: var(--color-danger); font-size: var(--font-size-caption); }
.rule-form__footer { display: flex; align-items: center; }
.rule-form__footer > span { flex: 1; }
</style>
