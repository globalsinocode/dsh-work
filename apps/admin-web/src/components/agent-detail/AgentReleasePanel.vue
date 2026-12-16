<script setup lang="ts">
import { describeVisibility, hasVisibility } from '@/utils/visibility'
import { computed, onMounted, ref, watch } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'

import { StatusTag } from '@dsh-work/ui-core'
import { adminApi } from '@/api/client'
import { AGENT_RELEASE_LIMITS, ensureAgentLimits } from '@/composables/use-agent-draft'
import { useValidationPolling } from '@/composables/use-validation-polling'
import { useAuthStore } from '@/stores/auth'
import type { AgentAccess, AgentReleaseOverview, AgentValidation, ValidationCase, ValidationCaseSource } from '@/types/domain'
import AgentCustomPrompts from './release/AgentCustomPrompts.vue'
import AgentReleaseChecks from './release/AgentReleaseChecks.vue'
import AgentValidationCaseItem from './release/AgentValidationCaseItem.vue'

const props = defineProps<{
  agentId: string
  /** 当前分区是否可见；隐藏时停止轮询，重新显示时刷新数据。 */
  active?: boolean
}>()
const emit = defineEmits<{
  /** 去配置页修改（谁能用、能力或基本信息），不离开同一页面。 */
  goto: [section: 'basic' | 'capabilities' | 'access']
  /** 发布成功，参数为新的当前版本。 */
  published: [version: string]
  /** Agent 的版本指针或修订已变化（开始验证、放弃草稿），父组件据此重新读取定义。 */
  changed: []
}>()

const sourceLabel: Record<ValidationCaseSource, string> = {
  example: '示例问题',
  routine: '主动任务',
  custom: '自定义问题',
}

type CaseFilter = 'all' | 'pending' | 'checks-failed' | 'rejected' | 'passed' | 'running'
const filterOptions: Array<{ value: CaseFilter; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'pending', label: '待判定' },
  { value: 'checks-failed', label: '机器检查未通过' },
  { value: 'rejected', label: '判定不通过' },
  { value: 'passed', label: '判定通过' },
  { value: 'running', label: '运行中' },
]

const authStore = useAuthStore()
const canEdit = computed(() => authStore.canWrite('agent'))

const agentId = computed(() => props.agentId)
const overview = ref<AgentReleaseOverview>()
const validation = ref<AgentValidation>()
const loadError = ref('')
const ready = ref(false)
const busy = ref('')
const publishedVersion = ref('')
const publishNote = ref('')
const promptsDirty = ref(false)
const caseFilter = ref<CaseFilter>('all')
const caseItems = ref<Record<string, InstanceType<typeof AgentValidationCaseItem> | null>>({})

const access = ref<AgentAccess>()
const pendingCapabilities = computed(() => access.value?.capabilities.filter(item => !item.approved && !item.platformDefault) ?? [])
const accessLoadError = ref('')

/** 只有最新的、未被取代且未发布的验证可以继续判定和发布。 */
const liveValidation = computed(() =>
  validation.value && (validation.value.status === 'running' || validation.value.status === 'completed')
    ? validation.value : undefined)
const working = computed(() => overview.value?.draft ?? null)
const checksPassed = computed(() => Boolean(overview.value?.checks.length) && overview.value!.checks.every(check => check.passed))
const canStart = computed(() => canEdit.value && Boolean(working.value) && checksPassed.value
  && !promptsDirty.value && busy.value === '')
const passedCount = computed(() => liveValidation.value?.cases.filter(item => item.verdict === 'passed').length ?? 0)
const finishedCount = computed(() => liveValidation.value?.cases.filter(caseFinished).length ?? 0)
const hasAudience = computed(() => hasVisibility(access.value?.visibility))
/** 已发布过的 Agent 才能放弃草稿回到当前版本；从未发布时草稿就是唯一版本。 */
const canDiscard = computed(() => canEdit.value && Boolean(working.value && overview.value?.activeVersion))
const filteredCases = computed(() => (liveValidation.value?.cases ?? []).filter(item => matchesFilter(item, caseFilter.value)))
const filterCounts = computed(() => Object.fromEntries(filterOptions.map(option =>
  [option.value, (liveValidation.value?.cases ?? []).filter(item => matchesFilter(item, option.value)).length])) as Record<CaseFilter, number>)

function caseFinished(item: ValidationCase) {
  return item.status !== 'queued' && item.status !== 'running'
}

function machineChecksPassed(item: ValidationCase) {
  return Boolean(item.checks?.runRecorded && item.checks.executionSucceeded && item.checks.outputNonEmpty)
}

function matchesFilter(item: ValidationCase, filter: CaseFilter) {
  switch (filter) {
    case 'pending': return caseFinished(item) && !item.verdict
    case 'checks-failed': return caseFinished(item) && !machineChecksPassed(item)
    case 'rejected': return item.verdict === 'failed'
    case 'passed': return item.verdict === 'passed'
    case 'running': return !caseFinished(item)
    default: return true
  }
}

function showError(cause: unknown, fallback: string) {
  ElMessage.error(cause instanceof Error ? cause.message : fallback)
}

const polling = useValidationPolling({
  refresh: async () => {
    const current = validation.value
    if (current) validation.value = await adminApi.getAgentValidation(agentId.value, current.id)
  },
  shouldPoll: () => validation.value?.status === 'running',
  onFinished: () => loadOverview(),
})

function applyOverview(next: AgentReleaseOverview) {
  overview.value = next
  validation.value = next.validation ?? undefined
  polling.schedule()
}

/** 概览里的验证结果已由服务端收敛到最新，不再另读一次验证详情。 */
async function loadOverview() {
  try {
    applyOverview((await adminApi.getAgentRelease(agentId.value)).release)
    loadError.value = ''
  } catch (cause) {
    loadError.value = cause instanceof Error ? cause.message : '无法读取验证与发布状态'
  }
}

async function loadAccess() {
  try {
    access.value = await adminApi.getAgentAccess(agentId.value)
    accessLoadError.value = ''
  } catch {
    access.value = undefined
    accessLoadError.value = '无法读取谁能用'
  }
}

watch(() => validation.value?.status, status => {
  if (status === 'running' && !polling.isScheduled()) polling.schedule()
})

async function startValidation() {
  if (!canStart.value) return
  if (liveValidation.value) {
    try {
      await ElMessageBox.confirm(
        '当前验证的结果和判定将作废，未完成的案例会被取消。',
        '重新开始验证？',
        { confirmButtonText: '重新验证', cancelButtonText: '取消', type: 'warning' },
      )
    } catch {
      return
    }
  }
  busy.value = 'start'
  try {
    applyOverview(await adminApi.startAgentValidation(agentId.value))
    caseFilter.value = 'all'
    emit('changed')
    ElMessage.success('验证已开始，案例在后台运行')
  } catch (cause) {
    showError(cause, '验证启动失败')
  } finally {
    busy.value = ''
  }
}

/**
 * 进入验证与发布时自动开始验证：有未验证的草稿、检查全部通过、还没有任何进行中的验证，
 * 且不是只改了展示内容（那种情况可以沿用当前版本的验证直接发布）。每个草稿版本只自动开始一次；
 * 已有验证结果时不自动作废，仍由管理员点“重新开始验证”。
 */
const autoStartedVersions = new Set<string>()
async function autoStartValidation() {
  const draft = working.value
  if (!props.active || !draft || draft.status !== 'draft' || liveValidation.value || overview.value?.catalogOnlyChangeOf) return
  if (!canStart.value || !overview.value?.plannedCases.length || autoStartedVersions.has(draft.id)) return
  autoStartedVersions.add(draft.id)
  busy.value = 'start'
  try {
    applyOverview(await adminApi.startAgentValidation(agentId.value))
    caseFilter.value = 'all'
    emit('changed')
  } catch (cause) {
    showError(cause, '验证启动失败')
  } finally {
    busy.value = ''
  }
}

async function rerunCase(item: ValidationCase) {
  const current = liveValidation.value
  if (!current) return
  busy.value = `rerun:${item.id}`
  try {
    validation.value = await adminApi.rerunAgentValidationCase(agentId.value, current.id, item.id)
    polling.schedule()
  } catch (cause) {
    showError(cause, '重跑失败')
  } finally {
    busy.value = ''
  }
}

async function judge(item: ValidationCase, verdict: 'passed' | 'failed', note?: string) {
  const current = liveValidation.value
  if (!current) return
  busy.value = `verdict:${item.id}`
  try {
    validation.value = await adminApi.setAgentValidationVerdict(agentId.value, current.id, item.id, {
      verdict, ...(note ? { note } : {}),
    })
    caseItems.value[item.id]?.reset()
  } catch (cause) {
    showError(cause, '判定保存失败')
  } finally {
    busy.value = ''
  }
}

async function discardDraft() {
  const current = overview.value
  if (!current?.activeVersion || !working.value) return
  try {
    await ElMessageBox.confirm(
      `草稿 v${working.value.version} 的修改和进行中的验证将被丢弃，Agent 保持当前版本 v${current.activeVersion.version}。`,
      '放弃草稿？',
      { confirmButtonText: '放弃草稿', cancelButtonText: '取消', type: 'warning' },
    )
  } catch {
    return
  }
  busy.value = 'discard'
  try {
    applyOverview(await adminApi.discardAgentDraft(agentId.value, current.revision))
    emit('changed')
    ElMessage.success('草稿已放弃')
  } catch (cause) {
    showError(cause, '放弃草稿失败')
    await loadOverview()
  } finally {
    busy.value = ''
  }
}

/** 只改了欢迎语、示例问题：沿用当前版本的验证结果直接发布。 */
async function publishCatalogChange() {
  const reused = overview.value?.catalogOnlyChangeOf
  if (!reused || busy.value) return
  busy.value = 'publish-catalog'
  try {
    const next = await adminApi.publishAgentCatalogChange(agentId.value, { note: publishNote.value.trim() || undefined })
    const version = next.activeVersion?.version ?? ''
    publishedVersion.value = version
    publishNote.value = ''
    applyOverview(next)
    emit('published', version)
  } catch (cause) {
    showError(cause, '发布失败')
    await loadOverview()
  } finally {
    busy.value = ''
  }
}

async function publish() {
  const current = liveValidation.value
  if (!current?.publishable) return
  busy.value = 'publish'
  try {
    const next = await adminApi.publishAgent(agentId.value, { validationId: current.id, note: publishNote.value.trim() })
    publishedVersion.value = current.version
    publishNote.value = ''
    applyOverview(next)
    emit('published', current.version)
  } catch (cause) {
    showError(cause, '发布失败')
    await loadOverview()
  } finally {
    busy.value = ''
  }
}

async function loadAll() {
  polling.stop()
  ready.value = false
  await Promise.all([loadAccess(), loadOverview()])
  ready.value = true
  await autoStartValidation()
}

watch(agentId, loadAll)
// 分区保持挂载后，重新显示时必须重新读取：草稿、权限可能在其它分区被改过；
// 隐藏时停止轮询，避免不可见面板继续请求。
watch(() => props.active, (isActive) => {
  polling.setEnabled(isActive !== false)
  if (isActive) void loadAll()
})
/** 企业知识库（功能规则第 11 节）：一期验证运行不检索企业知识，启用时提示，只提示不阻断。 */
const knowledgeEnabled = ref(false)
onMounted(() => {
  void ensureAgentLimits()
  void adminApi.getKnowledgeOverview()
    .then(result => { knowledgeEnabled.value = result.connection.enabled })
    .catch(() => { knowledgeEnabled.value = false })
})

onMounted(loadAll)
/** 权限在抽屉中修改后，由父组件触发重新读取摘要与验证前检查。 */
defineExpose({ reload: loadAll })
</script>

<template>
  <div class="release-panel">
    <section v-if="!ready" class="content-panel validation-card">
      <el-skeleton :rows="5" animated />
    </section>

    <section v-else-if="loadError && !overview" class="content-panel validation-card">
      <el-result icon="warning" title="无法读取发布状态" :sub-title="loadError">
        <template #extra><el-button type="primary" @click="loadOverview">重新读取</el-button></template>
      </el-result>
    </section>

    <template v-else-if="overview">
      <el-alert v-if="polling.error.value" class="section-alert" type="warning" show-icon :closable="false" :title="polling.error.value">
        <el-button link type="primary" @click="polling.retry">重试读取</el-button>
      </el-alert>

      <section v-if="!working && !liveValidation" class="content-panel validation-card release-empty" data-testid="release-empty">
        <strong>{{ publishedVersion ? `v${publishedVersion} 已发布` : `v${overview.activeVersion?.version ?? ''} 是当前版本` }}</strong>
        <span>没有待发布的修改</span>
        <el-button v-if="canEdit" data-action="edit-agent" @click="emit('goto', 'basic')">修改配置</el-button>
      </section>

      <div v-else class="release-layout">
        <div class="release-main">
          <section
            v-if="overview.catalogOnlyChangeOf && working && canEdit"
            class="content-panel validation-card catalog-card"
            aria-label="直接发布展示内容"
            data-testid="catalog-only-change"
          >
            <div class="card-head">
              <div class="card-head__title"><h3>只改了欢迎语、示例问题</h3></div>
              <el-button type="primary" :loading="busy === 'publish-catalog'" :disabled="busy !== '' && busy !== 'publish-catalog'" data-action="publish-catalog-change" @click="publishCatalogChange">沿用 v{{ overview.catalogOnlyChangeOf }} 的验证直接发布</el-button>
            </div>
          </section>

          <section v-if="liveValidation" class="content-panel validation-card" aria-label="验证结果">
            <div class="card-head">
              <div class="card-head__title">
                <h3>验证</h3>
                <span>v{{ liveValidation.version }} · {{ finishedCount }}/{{ liveValidation.cases.length }} 运行结束 · {{ passedCount }} 通过</span>
              </div>
              <div class="card-head__actions">
                <StatusTag :status="liveValidation.status === 'running' ? 'running' : 'completed'" :label="liveValidation.status === 'running' ? '运行中' : '运行结束'" />
                <el-button v-if="canEdit && working" size="small" :loading="busy === 'start'" :disabled="!canStart" data-action="start-validation" @click="startValidation">{{ overview.draftChanged ? '验证修改后的草稿' : '重新验证' }}</el-button>
              </div>
            </div>
            <el-progress :percentage="liveValidation.cases.length ? Math.round(finishedCount / liveValidation.cases.length * 100) : 0" :show-text="false" :stroke-width="4" class="release-progress" />
            <el-alert v-if="overview.draftChanged" class="section-alert" type="warning" :closable="false" show-icon :title="`草稿已修改，下方结果属于 v${liveValidation.version}`" />

            <div class="result-toolbar">
              <el-radio-group v-model="caseFilter" size="small" aria-label="按状态筛选案例">
                <el-radio-button v-for="option in filterOptions" :key="option.value" :value="option.value" :data-filter="option.value">
                  {{ option.label }} {{ filterCounts[option.value] }}
                </el-radio-button>
              </el-radio-group>
            </div>

            <AgentValidationCaseItem
              v-for="item in filteredCases"
              :key="item.id"
              :ref="(component) => { caseItems[item.id] = component as InstanceType<typeof AgentValidationCaseItem> | null }"
              :item="item"
              :can-edit="canEdit"
              :busy="busy"
              @judge="(verdict, note) => judge(item, verdict, note)"
              @rerun="rerunCase(item)"
            />
            <p v-if="!filteredCases.length" class="hint">没有符合筛选条件的案例。</p>
          </section>

          <section v-if="working" class="content-panel validation-card" aria-label="验证案例">
            <div class="card-head">
              <div class="card-head__title"><h3>验证案例</h3><span>{{ overview.plannedCases.length }}</span></div>
              <el-button
                v-if="canEdit && !liveValidation"
                type="primary"
                :loading="busy === 'start'"
                :disabled="!canStart"
                data-action="start-validation"
                @click="startValidation"
              >开始验证</el-button>
            </div>
            <p v-if="promptsDirty" class="hint">自定义问题有未保存的修改，保存后才能开始验证。</p>
            <ol class="planned-cases" aria-label="本次将运行的案例">
              <li v-for="(item, index) in overview.plannedCases" :key="`${item.source}:${item.sourceRef ?? ''}:${index}`">
                <el-tag size="small" effect="plain">{{ sourceLabel[item.source] }}</el-tag>
                <span>{{ item.prompt }}</span>
              </li>
            </ol>
            <p v-if="!overview.plannedCases.length" class="hint">还没有可运行的案例：添加示例问题、主动任务或自定义问题。</p>
            <AgentCustomPrompts v-model:dirty="promptsDirty" :agent-id="agentId" :saved="overview.testCases" :can-edit="canEdit" @saved="applyOverview" />
          </section>
        </div>

        <aside class="release-aside">
          <section class="content-panel validation-card release-checklist" aria-label="发布清单">
            <div class="card-head">
              <div class="card-head__title"><h3>发布清单</h3><span v-if="working">v{{ working.version }}</span></div>
            </div>
            <div class="release-row" aria-label="谁能用" role="group">
              <span class="release-row__mark" :class="hasAudience ? 'is-ok' : 'is-bad'" aria-hidden="true">{{ hasAudience ? '✓' : '!' }}</span>
              <div class="release-row__text">
                <strong>谁能用</strong>
                <small>{{ accessLoadError || (access ? (hasAudience ? describeVisibility(access.visibility) : '还没有设置') : '读取中') }}</small>
              </div>
              <el-button v-if="canEdit && access" link type="primary" size="small" data-action="edit-agent-access" @click="emit('goto', 'access')">调整</el-button>
              <el-button v-else-if="accessLoadError" link type="primary" size="small" data-action="reload-agent-access" @click="loadAccess">重新读取</el-button>
            </div>
            <div v-if="pendingCapabilities.length" class="release-row" data-testid="release-pending-capabilities">
              <span class="release-row__mark is-bad" aria-hidden="true">!</span>
              <div class="release-row__text">
                <strong>待批准</strong>
                <small>{{ pendingCapabilities.map(item => item.label).join('、') }}</small>
              </div>
              <el-button v-if="canEdit" link type="primary" size="small" @click="emit('goto', 'capabilities')">查看</el-button>
            </div>
            <AgentReleaseChecks v-if="working" :checks="overview.checks.filter(check => check.id !== 'audience')" :uses-mcp="overview.usesMcp" :knowledge-enabled="knowledgeEnabled" @fix="id => emit('goto', id === 'audience' ? 'access' : 'capabilities')" />
          </section>

          <section v-if="liveValidation && canEdit" class="content-panel validation-card" aria-label="确认发布">
            <el-input v-model="publishNote" type="textarea" :rows="2" :maxlength="AGENT_RELEASE_LIMITS.maxNoteChars" aria-label="发布说明" placeholder="发布说明（选填）" />
            <el-button class="publish-button" type="primary" :loading="busy === 'publish'" :disabled="!liveValidation.publishable || busy !== ''" data-action="publish-agent" @click="publish">发布 v{{ liveValidation.version }}</el-button>
            <small v-if="!liveValidation.publishable" class="hint">还有 {{ liveValidation.cases.length - passedCount }} 项未通过</small>
          </section>

          <el-button v-if="canDiscard" class="discard-button" link :loading="busy === 'discard'" :disabled="busy !== '' && busy !== 'discard'" data-action="discard-draft" @click="discardDraft">放弃 v{{ working!.version }} 的修改</el-button>
        </aside>
      </div>
    </template>
  </div>
</template>

<style scoped src="./release/release-card.css"></style>
<style scoped>
.release-panel { width: 100%; }
.release-layout { display: grid; grid-template-columns: minmax(0, 1fr) 320px; align-items: start; gap: 16px; }
.release-main { min-width: 0; }
.release-aside { position: sticky; top: calc(var(--dsh-topbar-height) + 128px); display: flex; flex-direction: column; }
.release-empty { display: flex; align-items: center; gap: 12px; }
.release-empty strong { color: var(--color-text-heading); }
.release-empty span { flex: 1; color: var(--color-text-muted); font-size: var(--font-size-caption); }
.card-head__actions { display: flex; align-items: center; gap: 8px; }
.release-progress { margin-bottom: 6px; }
.catalog-card { border: 1px solid var(--color-primary-light); }
.planned-cases { display: grid; gap: 6px; margin: 4px 0 0; padding-left: 20px; }
.planned-cases li { font-size: var(--font-size-caption); line-height: 1.55; }
.planned-cases li .el-tag { margin-right: 8px; }
.result-toolbar { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 10px; margin: 10px 0; }
.release-row { display: flex; align-items: flex-start; gap: 10px; padding: 8px 0; border-bottom: 1px solid var(--color-border); }
.release-row__mark { display: inline-grid; width: 18px; height: 18px; flex: 0 0 auto; place-items: center; margin-top: 1px; border-radius: 50%; font-size: var(--font-size-micro); font-weight: var(--font-weight-heading); }
.release-row__mark.is-ok { color: var(--color-success-strong); background: var(--color-success-light); }
.release-row__mark.is-bad { color: var(--color-danger-strong); background: var(--color-danger-light); }
.release-row__text { display: flex; min-width: 0; flex: 1; flex-direction: column; gap: 2px; }
.release-row__text strong { color: var(--color-text-primary); font-size: var(--font-size-caption); font-weight: var(--font-weight-title); }
.release-row__text small { color: var(--color-text-muted); font-size: var(--font-size-badge); line-height: 1.5; overflow-wrap: anywhere; }
.publish-button { width: 100%; margin-top: 10px; }
.discard-button { align-self: center; color: var(--color-text-muted); }
@media (max-width: 1100px) {
  .release-layout { grid-template-columns: 1fr; }
  .release-aside { position: static; }
}
</style>
