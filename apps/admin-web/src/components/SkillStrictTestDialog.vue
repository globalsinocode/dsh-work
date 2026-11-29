<script setup lang="ts">
// Skill 严格试运行弹窗：启动试运行、轮询进度，通过后由管理员确认发布。
// 关闭弹窗不终止后台试运行；页面卸载时停止轮询。
import { computed, onUnmounted, ref } from 'vue'
import { ElMessage } from 'element-plus'
import { Check, Clock, Close, Loading } from '@element-plus/icons-vue'

import { StatusTag } from '@dsh-work/ui-core'
import { useContentStore } from '@/stores/content'
import type { SkillDefinition, SkillTestRunProgress } from '@/types/domain'

export interface SkillActionFeedback {
  type: 'info' | 'success' | 'warning' | 'error'
  title: string
  description: string
}

const emit = defineEmits<{
  feedback: [feedback: SkillActionFeedback]
  /** 试运行进行中时为 Skill ID，结束时为 null，供列表按钮显示加载态。 */
  running: [skillId: string | null]
  published: [skill: SkillDefinition]
}>()

const contentStore = useContentStore()
const skillTestDialogOpen = ref(false)
const skillTestTarget = ref<SkillDefinition | null>(null)
const skillTestProgress = ref<SkillTestRunProgress | null>(null)
const skillTestStarting = ref(false)
const skillTestPublishing = ref(false)
const skillTestPublished = ref(false)
const skillTestError = ref('')
let skillTestPollTimer: ReturnType<typeof setTimeout> | undefined
let skillTestPollEpoch = 0

const skillTestActive = computed(() => ['queued', 'running', 'waiting', 'cancel_requested'].includes(skillTestProgress.value?.status ?? ''))
const skillTestResultTitle = computed(() => skillTestProgress.value?.status === 'passed' ? '可以发布' : '暂不能发布')
const skillTestResultDescription = computed(() => {
  const progress = skillTestProgress.value
  if (!progress) return ''
  if (progress.status !== 'passed') return compactResultSummary(progress.resultSummary ?? '试运行未通过，请检查失败步骤后重试。')
  const skillCount = progress.steps.filter(step => step.id.startsWith('activation:')).length
  const pythonCount = progress.steps.filter(step => step.id.startsWith('python:')).length
  const details = [`${skillCount || 1} 个 Skill 已验证`]
  if (pythonCount) details.push(`${pythonCount} 个 Python 入口执行成功`)
  details.push('DSH 已返回有效结果')
  return `${details.join('，')}。`
})

function openStrictSkillTest(skill: SkillDefinition) {
  skillTestPollEpoch++
  clearSkillTestPoll()
  skillTestTarget.value = skill
  skillTestProgress.value = null
  skillTestError.value = ''
  skillTestPublished.value = false
  skillTestDialogOpen.value = true
  void startStrictSkillTest(skill, skillTestPollEpoch)
}

async function startStrictSkillTest(skill: SkillDefinition, epoch: number) {
  skillTestStarting.value = true
  emit('running', skill.id)
  try {
    const progress = await contentStore.startSkillTestRun(skill.id, skill.testPrompt)
    if (epoch !== skillTestPollEpoch) return
    skillTestProgress.value = progress
    syncSkillTestFeedback(skill, progress)
    if (isActiveTestStatus(progress.status)) scheduleSkillTestPoll(skill, progress.runId, epoch)
    else emit('running', null)
  } catch (cause) {
    if (epoch !== skillTestPollEpoch) return
    skillTestError.value = cause instanceof Error ? cause.message : '严格试运行启动失败'
    emit('running', null)
  } finally {
    if (epoch === skillTestPollEpoch) skillTestStarting.value = false
  }
}

function scheduleSkillTestPoll(skill: SkillDefinition, runId: string, epoch: number) {
  clearSkillTestPoll()
  skillTestPollTimer = setTimeout(async () => {
    try {
      const progress = await contentStore.getSkillTestRun(skill.id, runId)
      if (epoch !== skillTestPollEpoch) return
      skillTestProgress.value = progress
      syncSkillTestFeedback(skill, progress)
      if (isActiveTestStatus(progress.status)) scheduleSkillTestPoll(skill, runId, epoch)
      else emit('running', null)
    } catch (cause) {
      if (epoch !== skillTestPollEpoch) return
      skillTestError.value = cause instanceof Error ? cause.message : '试运行进度读取失败'
      emit('running', null)
    }
  }, 1000)
}

function clearSkillTestPoll() {
  if (skillTestPollTimer) clearTimeout(skillTestPollTimer)
  skillTestPollTimer = undefined
}

function isActiveTestStatus(status: SkillTestRunProgress['status']) {
  return ['queued', 'running', 'waiting', 'cancel_requested'].includes(status)
}

function syncSkillTestFeedback(skill: SkillDefinition, progress: SkillTestRunProgress) {
  if (progress.status === 'passed') {
    emit('feedback', { type: 'warning', title: `“${skill.name}”试运行通过，等待确认发布`, description: '请在试运行窗口确认结果后发布。' })
  } else if (progress.status === 'failed' || progress.status === 'cancelled') {
    emit('feedback', { type: 'error', title: `“${skill.name}”严格试运行未通过`, description: '请在试运行窗口查看失败步骤和处理建议。' })
  } else {
    emit('feedback', { type: 'info', title: `正在严格试运行“${skill.name}”`, description: `Run ${progress.runId} 正在执行，具体进度可在弹窗中查看。` })
  }
}

async function publishTestedSkill() {
  const skill = skillTestTarget.value
  if (!skill || skillTestProgress.value?.status !== 'passed') return
  skillTestPublishing.value = true
  try {
    const updated = await contentStore.setSkillStatus(skill.id, 'published')
    emit('published', updated)
    skillTestPublished.value = true
    emit('feedback', { type: 'success', title: `“${skill.name}”真实试运行已确认，Skill 已发布`, description: `v${updated.version} 已成为可供 Agent 固定引用的活动版本。` })
    ElMessage.success('真实试运行已确认，Skill 已发布')
  } catch (cause) {
    skillTestError.value = cause instanceof Error ? cause.message : 'Skill 发布失败'
  } finally {
    skillTestPublishing.value = false
  }
}

function retryStrictSkillTest() {
  const skill = skillTestTarget.value
  if (!skill) return
  openStrictSkillTest(skill)
}

function skillTestStatusLabel(status?: SkillTestRunProgress['status']) {
  return { queued: '等待调度', running: '试运行中', waiting: '等待动作审批', cancel_requested: '正在停止', passed: '试运行通过', failed: '试运行失败', cancelled: '已取消' }[status ?? 'queued']
}

function skillTestStepIcon(status: SkillTestRunProgress['steps'][number]['status']) {
  return status === 'completed' ? Check : status === 'failed' ? Close : status === 'running' ? Loading : Clock
}

function skillTestStepDescription(step: SkillTestRunProgress['steps'][number]) {
  if (step.id === 'worker') {
    if (step.status === 'completed') return 'Worker 已启动并加载固定运行清单'
    if (step.status === 'failed') return 'Worker 启动失败'
    return step.status === 'running' ? '正在启动 Worker' : '等待可用 Worker'
  }
  if (step.id === 'result') {
    if (step.status === 'completed') return '全部发布条件均已通过'
    if (step.status === 'failed') return '存在未通过的发布条件'
    return step.status === 'running' ? '正在核验运行结果与执行证据' : '等待前置步骤完成'
  }
  return compactResultSummary(step.description, 120)
}

function compactResultSummary(summary: string, maxLength = 240) {
  const compact = summary
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[`*_#>]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return compact.length > maxLength ? `${compact.slice(0, maxLength)}…` : compact
}

onUnmounted(() => clearSkillTestPoll())

defineExpose({ open: openStrictSkillTest })
</script>

<template>
  <el-dialog
    v-model="skillTestDialogOpen"
    class="skill-test-dialog"
    width="min(680px, calc(100vw - 32px))"
    :close-on-click-modal="!skillTestPublishing"
    :close-on-press-escape="!skillTestPublishing"
    :show-close="!skillTestPublishing"
    destroy-on-close
  >
    <template #header>
      <div class="skill-test-dialog__header">
        <div>
          <span>严格试运行</span>
          <h2>{{ skillTestTarget?.name }}</h2>
        </div>
        <StatusTag v-if="skillTestProgress" :status="skillTestProgress.status === 'passed' ? 'succeeded' : skillTestProgress.status" :label="skillTestStatusLabel(skillTestProgress.status)" dot />
      </div>
    </template>

    <el-alert v-if="skillTestError" :title="skillTestError" type="error" :closable="false" show-icon />
    <el-alert v-else-if="skillTestPublished" title="Skill 已发布" type="success" description="严格试运行结果已确认，当前版本已成为活动版本。" :closable="false" show-icon />
    <div v-else-if="skillTestStarting && !skillTestProgress" class="skill-test-dialog__starting" role="status">
      <el-icon class="is-loading"><Loading /></el-icon>
      <div><strong>正在创建 DSH 严格试运行</strong><p>平台正在锁定 Skill 版本、依赖图与 Runtime Manifest。</p></div>
    </div>

    <template v-if="skillTestProgress">
      <div class="skill-test-dialog__run-meta">
        <span>版本 <code>v{{ skillTestProgress.version }}</code></span>
        <span>Run <code>{{ skillTestProgress.runId }}</code></span>
      </div>
      <div class="skill-test-progress" aria-live="polite">
        <article v-for="step in skillTestProgress.steps" :key="step.id" :class="`is-${step.status}`">
          <span class="skill-test-progress__icon"><el-icon :class="{ 'is-loading': step.status === 'running' }"><component :is="skillTestStepIcon(step.status)" /></el-icon></span>
          <div>
            <strong>{{ step.title }}</strong>
            <p>{{ skillTestStepDescription(step) }}</p>
            <time v-if="step.occurredAt">{{ new Date(step.occurredAt).toLocaleTimeString('zh-CN', { hour12: false }) }}</time>
          </div>
        </article>
      </div>
      <section v-if="!skillTestActive" class="skill-test-dialog__result" :class="`is-${skillTestProgress.status}`">
        <span class="skill-test-dialog__result-icon"><el-icon><component :is="skillTestProgress.status === 'passed' ? Check : Close" /></el-icon></span>
        <div>
          <h3>{{ skillTestResultTitle }}</h3>
          <p>{{ skillTestResultDescription }}</p>
        </div>
      </section>
    </template>

    <template #footer>
      <span v-if="skillTestActive" class="skill-test-dialog__hint">关闭窗口不会终止后台试运行</span>
      <el-button @click="skillTestDialogOpen = false">{{ skillTestPublished ? '完成' : '关闭' }}</el-button>
      <el-button v-if="skillTestProgress?.status === 'failed' || skillTestProgress?.status === 'cancelled' || skillTestError" :loading="skillTestStarting" @click="retryStrictSkillTest">重新试运行</el-button>
      <el-button v-if="skillTestProgress?.status === 'passed' && !skillTestPublished" type="primary" :loading="skillTestPublishing" @click="publishTestedSkill">确认结果并发布</el-button>
    </template>
  </el-dialog>
</template>

<style scoped>
.skill-test-dialog__header { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding-right: 20px; }
.skill-test-dialog__header span { color: var(--color-text-muted); font-size: var(--font-size-badge); }
.skill-test-dialog__header h2 { margin: 4px 0 0; color: var(--color-text-heading); font-size: var(--dsh-font-size-section); }
.skill-test-dialog__starting { display: flex; align-items: center; gap: 12px; min-height: 110px; padding: 18px; border-radius: var(--radius-card); color: var(--color-primary); background: var(--color-primary-light); }
.skill-test-dialog__starting > .el-icon { font-size: 24px; }
.skill-test-dialog__starting strong { color: var(--color-text-heading); font-size: var(--font-size-caption); }
.skill-test-dialog__starting p { margin: 6px 0 0; color: var(--color-text-secondary); font-size: var(--font-size-badge); }
.skill-test-dialog__run-meta { display: flex; flex-wrap: wrap; gap: 8px 18px; margin-bottom: 16px; color: var(--color-text-muted); font-size: var(--font-size-badge); }
.skill-test-dialog__run-meta code { margin-left: 4px; color: var(--color-text-primary); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
.skill-test-progress { padding: 4px 0; }
.skill-test-progress article { position: relative; display: grid; grid-template-columns: 30px minmax(0, 1fr); gap: 10px; min-height: 70px; }
.skill-test-progress article:not(:last-child)::after { position: absolute; top: 27px; bottom: 3px; left: 14px; width: 1px; background: var(--color-border); content: ''; }
.skill-test-progress__icon { z-index: 1; display: grid; width: 29px; height: 29px; place-items: center; border: 1px solid var(--color-border); border-radius: 50%; color: var(--color-text-muted); background: var(--color-bg-base); }
.skill-test-progress article.is-completed .skill-test-progress__icon { border-color: var(--color-success); color: var(--color-success); background: var(--color-success-light); }
.skill-test-progress article.is-running .skill-test-progress__icon { border-color: var(--color-primary); color: var(--color-primary); background: var(--color-primary-light); }
.skill-test-progress article.is-failed .skill-test-progress__icon { border-color: var(--color-danger); color: var(--color-danger); background: var(--color-danger-light); }
.skill-test-progress strong { display: block; padding-top: 3px; color: var(--color-text-heading); font-size: var(--font-size-caption); }
.skill-test-progress p { margin: 5px 0 0; color: var(--color-text-secondary); font-size: var(--font-size-badge); line-height: 1.55; }
.skill-test-progress time { display: block; margin-top: 3px; color: var(--color-text-muted); font-size: var(--font-size-micro); }
.skill-test-dialog__result { display: grid; grid-template-columns: 32px minmax(0, 1fr); gap: 10px; margin-top: 4px; padding: 13px 14px; border: 1px solid var(--color-border); border-radius: var(--radius-button); background: var(--color-bg-subtle); }
.skill-test-dialog__result.is-passed { border-color: var(--color-success); background: var(--color-success-light); }
.skill-test-dialog__result.is-failed, .skill-test-dialog__result.is-cancelled { border-color: var(--color-danger); background: var(--color-danger-light); }
.skill-test-dialog__result-icon { display: grid; width: 28px; height: 28px; place-items: center; border-radius: 50%; color: var(--color-text-muted); background: var(--color-bg-base); }
.skill-test-dialog__result.is-passed .skill-test-dialog__result-icon { color: var(--color-success); }
.skill-test-dialog__result.is-failed .skill-test-dialog__result-icon, .skill-test-dialog__result.is-cancelled .skill-test-dialog__result-icon { color: var(--color-danger); }
.skill-test-dialog__result h3 { margin: 2px 0 0; color: var(--color-text-heading); font-size: var(--font-size-caption); }
.skill-test-dialog__result p { margin: 5px 0 0; color: var(--color-text-secondary); font-size: var(--font-size-badge); line-height: 1.6; }
.skill-test-dialog__hint { margin-right: auto; color: var(--color-text-muted); font-size: var(--font-size-micro); }
.skill-test-dialog :deep(.el-dialog__footer) { display: flex; align-items: center; }
.skill-test-dialog :deep(.el-dialog__body) { max-height: calc(100vh - 220px); overflow-y: auto; }
</style>
