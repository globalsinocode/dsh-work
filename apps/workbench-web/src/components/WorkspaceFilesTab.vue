<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { Files, MagicStick, Plus } from '@element-plus/icons-vue'

import { workbenchApi } from '@/api/client'
import { useContentStore } from '@/stores/content'
import type { Artifact, Workspace, WorkspaceFile, WorkspaceFileVersion } from '@/types/domain'
import ArtifactContentDialog from '@/components/ArtifactContentDialog.vue'
import ArtifactPreviewDialog from '@/components/ArtifactPreviewDialog.vue'
import WorkspaceFileVersionsDialog from '@/components/WorkspaceFileVersionsDialog.vue'
import { artifactPreview } from '@/utils/artifact-preview'
import { downloadArtifactFile, notifyActionFailure } from '@/utils/feedback'
import { describeVersionParseStatus, formatFileVersionLabel, toVersionFileReference } from '@/utils/workspace-file-versions'

/**
 * 群组的“文件”页签（2026-12 与“成果”合并）：成员上传的共享文件与 Agent 产出的成果在同一列表，
 * 按“全部 / 上传 / 成果”筛选。上传文件保留版本列表与上传新版本（TW-07）；成果可预览、下载。
 * 两类都可“引用到对话”，随下一条 @Agent 的消息交给 Agent 读取。
 */
export type FilesFilter = 'all' | 'uploads' | 'artifacts'

const props = defineProps<{
  workspace: Workspace
  /** 空间成果（团队会话与项目任务执行登记的成果）。 */
  artifacts: Artifact[]
  /** 初始筛选；旧的 `?tab=artifacts` 链接进入“成果”。 */
  initialFilter?: FilesFilter
  isTeam: boolean
  isPersonal: boolean
  isArchived: boolean
  canUploadFileVersions: boolean
  canReferenceFileVersion: boolean
}>()
const emit = defineEmits<{
  /** 引用到对话（当前版本或版本列表中的某个版本），由空间详情带入新对话或群聊输入区。 */
  'use-file': [file: WorkspaceFile]
}>()

const contentStore = useContentStore()

const filter = ref<FilesFilter>(props.initialFilter ?? 'all')
watch(() => props.initialFilter, (value) => { if (value) filter.value = value })
const filterOptions = computed(() => [
  { id: 'all' as const, label: '全部', count: props.workspace.files.length + props.artifacts.length },
  { id: 'uploads' as const, label: '上传', count: props.workspace.files.length },
  { id: 'artifacts' as const, label: '成果', count: props.artifacts.length },
])
const shownFiles = computed(() => (filter.value === 'artifacts' ? [] : props.workspace.files))
const shownArtifacts = computed(() => (filter.value === 'uploads' ? [] : props.artifacts))
const isEmpty = computed(() => !shownFiles.value.length && !shownArtifacts.value.length)
const emptyText = computed(() => {
  if (filter.value === 'artifacts') return '暂无成果'
  if (filter.value === 'uploads') return '暂无上传的文件'
  return '暂无文件'
})

/** 成果来源：所属任务、承接 Agent 及版本、发起人（项目空间方案第 6 节）。 */
function artifactOrigin(item: Artifact): string {
  const origin = item.origin
  if (!origin) return ''
  return [
    origin.projectTask ? `任务「${origin.projectTask.title}」` : null,
    origin.agent ? `${origin.agent.name} ${origin.agent.version}` : null,
    origin.initiatedBy ? `${origin.initiatedBy} 发起` : null,
  ].filter((part): part is string => Boolean(part)).join(' · ')
}

function canReferenceArtifact(item: Artifact) {
  return !props.isArchived && props.isTeam && item.canReference === true && Boolean(item.fileId)
}

/** 成果按其版本文件引用：与上传文件同一条引用通道（宿主按 `id` 作为引用的文件对象）。 */
function referenceArtifact(item: Artifact) {
  if (!canReferenceArtifact(item) || !item.fileId) return
  emit('use-file', {
    id: item.fileId,
    name: item.name,
    type: item.type.toUpperCase(),
    size: item.size,
    uploadedBy: item.origin?.agent?.name ?? '',
    uploadedAt: item.createdAt,
    canReference: true,
  })
}

const previewOpen = ref(false)
const previewArtifact = ref<Artifact | null>(null)
function openArtifactPreview(item: Artifact) {
  previewArtifact.value = item
  previewOpen.value = true
}
const uploadInput = ref<HTMLInputElement>()
const uploading = ref(false)

/**
 * TW-07 / 3-T9 文件版本 UI。版本列表与历史下载属读取轨（归档空间仍可用）；上传新
 * 版本属执行轨（归档空间没有入口，服务端同样 403）。个人空间不渲染任何
 * 版本 UI，也不发版本请求（AC-23）。
 */
const versionDialogOpen = ref(false)
const versionDialogFile = ref<{ logicalFileId: string; name: string } | null>(null)
/** 触发「版本」入口的元素：对话框关闭后把焦点还给它（design §4）。 */
const versionTrigger = ref<HTMLElement | null>(null)
const versionUploadInput = ref<HTMLInputElement>()
/** 已经点开上传、等待用户选文件的逻辑文件 id（`change` 事件里消费）。 */
const pendingVersionUploadId = ref<string | null>(null)
/** 正在上传的逻辑文件 id（用于行内 loading，直到请求结束）。 */
const versionUploadingId = ref<string | null>(null)
/** 最近一次上传失败的逻辑文件与原因；行内说明「原版本未受影响」。 */
const versionUploadError = ref<{ logicalFileId: string; message: string } | null>(null)

// 切换空间时清掉上一个空间的版本对话框与上传状态。
watch(() => props.workspace.id, () => {
  versionDialogOpen.value = false
  versionDialogFile.value = null
  versionTrigger.value = null
  pendingVersionUploadId.value = null
  versionUploadingId.value = null
  versionUploadError.value = null
})

function uploadFile() {
  uploadInput.value?.click()
}

async function onUploadSelected(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  if (!file) return
  uploading.value = true
  try {
    await contentStore.uploadWorkspaceFile(props.workspace.id, file)
    if (filter.value === 'artifacts') filter.value = 'all'
    ElMessage.success(`已上传“${file.name}”并通过基础安全门禁`)
  } catch (error) {
    notifyActionFailure('文件上传', `工作空间“${props.workspace.name}”中的文件“${file.name}”`, error, '按支持的格式和 20 MB 限制调整文件后重新上传。')
  } finally {
    uploading.value = false
    input.value = ''
  }
}

/** 文件行是否渲染 TW-07 版本 UI：仅团队逻辑文件（个人空间恒 false，AC-23）。 */
function showFileVersions(file: WorkspaceFile) {
  return props.isTeam && Boolean(file.logicalFileId)
}

/**
 * 文件行的版本标记文案：只有服务端真的给出正整数版本号时才渲染（旧夹具/边界数据
 * 可能只有 logicalFileId 而没有 versionNo，否则会出现空白徽标——评审 nit）。
 */
function fileVersionLabel(file: WorkspaceFile) {
  if (!showFileVersions(file)) return ''
  return formatFileVersionLabel(file)
}

/** 打开版本列表（读取轨）：归档空间仍可查看历史版本（服务端 allowArchived）。 */
function openVersionDialog(file: WorkspaceFile, event?: MouseEvent) {
  if (!file.logicalFileId) return
  versionTrigger.value = (event?.currentTarget as HTMLElement | null) ?? null
  versionDialogFile.value = { logicalFileId: file.logicalFileId, name: file.name }
  versionDialogOpen.value = true
}

/** 对话框关闭后把焦点还给「版本」触发按钮（design §4）。 */
watch(versionDialogOpen, (open) => {
  if (open) return
  void nextTick(() => {
    const trigger = versionTrigger.value
    if (trigger?.isConnected) trigger.focus()
  })
})

/**
 * 按版本引用到群聊：宿主用传入对象的
 * `id` 作为引用的不可变对象 id，因此这里必须传该版本的 `fileId`
 * （`toVersionFileReference`），历史 Run 才能追溯实际输入版本。
 */
function referenceFileVersion(version: WorkspaceFileVersion) {
  if (!props.canReferenceFileVersion) return
  versionDialogOpen.value = false
  emit('use-file', toVersionFileReference(version))
}

/** 「上传新版本」入口（执行轨）：先选文件，再询问可选的更新说明。 */
function uploadNewVersion(file: WorkspaceFile) {
  if (!props.canUploadFileVersions || versionUploadingId.value || !file.logicalFileId) return
  pendingVersionUploadId.value = file.logicalFileId
  versionUploadInput.value?.click()
}

/**
 * 新版本上传：更新说明 ≤500 且留空时不发送 `X-File-Note`（服务端存 `null`）。
 * 只有上传成功才刷新文件列表，使服务端判定的新版本成为当前版本；失败时保留原
 * 有列表与 `current`，只在行内说明「原版本未受影响」（AC-13：解析失败不破坏旧版）。
 */
async function onVersionUploadSelected(event: Event) {
  const input = event.target as HTMLInputElement
  const selected = input.files?.[0]
  // 无论结果如何都清空 input，否则同一个文件无法再次触发 change。
  input.value = ''
  const logicalFileId = pendingVersionUploadId.value
  pendingVersionUploadId.value = null
  const current = props.workspace
  if (!selected || !logicalFileId || !props.canUploadFileVersions) return

  let note = ''
  try {
    const result = await ElMessageBox.prompt(
      '可填写本次更新说明，便于团队识别升级内容；留空则不记录说明。',
      '上传新版本',
      {
        confirmButtonText: '上传',
        cancelButtonText: '取消',
        inputType: 'textarea',
        inputPlaceholder: '更新说明（可选，最多 500 字）',
        inputValue: '',
        inputValidator: (value: string) => !value || value.length <= 500 || '更新说明不能超过 500 字',
      },
    )
    note = String(result.value ?? '')
  } catch {
    // 用户取消：不发起上传，也不改变任何既有状态。
    return
  }

  versionUploadError.value = null
  versionUploadingId.value = logicalFileId
  let uploaded: Awaited<ReturnType<typeof workbenchApi.uploadWorkspaceFileVersion>>
  try {
    uploaded = await workbenchApi.uploadWorkspaceFileVersion(current.id, logicalFileId, selected, note)
  } catch (error) {
    versionUploadingId.value = null
    versionUploadError.value = {
      logicalFileId,
      message: error instanceof Error ? error.message : '上传新版本失败',
    }
    notifyActionFailure('上传新版本', `工作空间“${current.name}”中的文件`, error, '修正文件内容或更新说明后重新上传；原版本仍可继续使用。')
    return
  }
  versionUploadingId.value = null
  ElMessage.success(`已上传“${selected.name}”的 V${uploaded.versionNo} 版本`)
  try {
    // 上传已成功，刷新失败不能反过来把这次上传说成失败。
    await contentStore.refresh()
  } catch (error) {
    notifyActionFailure('刷新文件列表', `工作空间“${current.name}”`, error, '刷新页面查看最新版本。')
  }
}

</script>

<template>
  <div class="workspace-files-tab">
    <header class="workspace-tab-pane__header">
      <div class="workspace-files-filter" role="radiogroup" aria-label="筛选文件">
        <button
          v-for="option in filterOptions"
          :key="option.id"
          type="button"
          role="radio"
          class="workspace-files-filter__option"
          :class="{ 'is-active': filter === option.id }"
          :aria-checked="filter === option.id"
          :data-testid="`workspace-files-filter-${option.id}`"
          @click="filter = option.id"
        >
          {{ option.label }}<span class="workspace-files-filter__count">{{ option.count }}</span>
        </button>
      </div>
      <el-button
        v-if="!isArchived"
        data-testid="workspace-upload"
        :icon="Plus"
        :loading="uploading"
        @click="uploadFile"
      >
        上传
      </el-button>
    </header>
    <input ref="uploadInput" class="visually-hidden" type="file" accept=".pdf,.docx,.xlsx,.csv,.txt,.md" @change="onUploadSelected" />
    <!-- 执行轨：上传新版本入口只在「团队 + 活跃 + 成员」时存在。 -->
    <input
      v-if="canUploadFileVersions"
      ref="versionUploadInput"
      data-testid="workspace-file-upload-input"
      class="visually-hidden"
      type="file"
      accept=".pdf,.docx,.xlsx,.csv,.txt,.md"
      @change="onVersionUploadSelected"
    />

    <div v-if="!isEmpty" class="workspace-file-list panel">
      <article v-for="file in shownFiles" :key="file.id" class="workspace-file-row" data-testid="workspace-file-row">
        <span class="workspace-file-row__icon"><el-icon><Files /></el-icon></span>
        <div class="workspace-file-row__copy">
          <strong class="workspace-file-row__name">
            <span class="workspace-file-row__name-text">{{ file.name }}</span>
            <span
              v-if="fileVersionLabel(file)"
              data-testid="workspace-file-version"
              class="workspace-file-row__version"
            >{{ fileVersionLabel(file) }}</span>
          </strong>
          <span class="workspace-file-row__meta">
            {{ file.size }} · {{ file.uploadedBy }}上传 · {{ file.uploadedAt }}
            <!--
              评审低1：展示版本的解析状态与安全扫描分列——失败/处理中的版本
              不再静默显示为「可引用」，状态不靠颜色单独传达。
            -->
            <span
              v-if="file.parseStatus && file.parseStatus !== 'succeeded'"
              data-testid="workspace-file-parse-status"
              class="workspace-file-row__status"
            > · {{ describeVersionParseStatus(file.parseStatus) }}</span>
          </span>
          <span
            v-if="versionUploadError && versionUploadError.logicalFileId === file.logicalFileId"
            data-testid="workspace-file-upload-error"
            class="workspace-file-row__error"
            role="alert"
          >
            上传新版本失败：{{ versionUploadError.message }}。原版本未受影响，仍显示 {{ formatFileVersionLabel(file) }}。
          </span>
        </div>
        <span class="workspace-file-row__type">{{ file.type }}</span>
        <div class="workspace-file-row__actions">
          <el-button
            v-if="showFileVersions(file)"
            data-testid="workspace-file-versions"
            plain
            @click="openVersionDialog(file, $event)"
          >
            版本
          </el-button>
          <el-button
            v-if="canUploadFileVersions && file.logicalFileId"
            data-testid="workspace-file-upload-version"
            plain
            :loading="versionUploadingId === file.logicalFileId"
            :disabled="versionUploadingId !== null"
            @click="uploadNewVersion(file)"
          >
            上传新版本
          </el-button>
          <!--
            评审低1：团队文件必须服务端显式 canReference === true 才可引用；
            个人空间无解析管线，缺省字段维持可引用（AC-23）。
          -->
          <el-button
            v-if="!isArchived && (isTeam ? file.canReference === true : file.canReference !== false)"
            data-testid="workspace-file-reference"
            plain
            @click="emit('use-file', file)"
          >引用到对话</el-button>
        </div>
      </article>
      <article
        v-for="artifact in shownArtifacts"
        :key="artifact.id"
        class="workspace-file-row"
        data-testid="workspace-artifact-row"
      >
        <span class="workspace-file-row__icon workspace-file-row__icon--artifact"><el-icon><MagicStick /></el-icon></span>
        <div class="workspace-file-row__copy">
          <strong class="workspace-file-row__name">
            <span class="workspace-file-row__name-text" :title="artifact.name">{{ artifact.name }}</span>
            <span class="workspace-file-row__version workspace-file-row__version--artifact">V{{ artifact.version }}</span>
          </strong>
          <span class="workspace-file-row__meta">
            <span v-if="artifactOrigin(artifact)" data-testid="artifact-card-origin">{{ artifactOrigin(artifact) }}</span><template v-if="artifactOrigin(artifact)"> · </template>{{ artifact.size }} · {{ artifact.createdAt }}
          </span>
        </div>
        <span class="workspace-file-row__type">{{ artifact.type.toUpperCase() }}</span>
        <div class="workspace-file-row__actions">
          <el-button
            v-if="artifactPreview(artifact).kind !== null"
            data-testid="artifact-preview-open"
            plain
            :aria-label="`预览 ${artifact.name}`"
            @click="openArtifactPreview(artifact)"
          >预览</el-button>
          <span
            v-else-if="artifactPreview(artifact).note"
            class="workspace-file-row__note"
            data-testid="artifact-preview-note"
          >{{ artifactPreview(artifact).note }}</span>
          <el-button plain data-testid="artifact-download" @click="downloadArtifactFile(artifact)">下载</el-button>
          <el-button
            v-if="canReferenceArtifact(artifact)"
            data-testid="workspace-artifact-reference"
            plain
            @click="referenceArtifact(artifact)"
          >引用到对话</el-button>
        </div>
      </article>
    </div>

    <el-empty v-else :description="emptyText" />

    <ArtifactPreviewDialog
      v-if="previewArtifact?.type === 'html'"
      v-model:open="previewOpen"
      :artifact="previewArtifact"
    />
    <ArtifactContentDialog
      v-else-if="previewArtifact"
      v-model:open="previewOpen"
      :artifact="previewArtifact"
    />

    <!--
      版本列表与历史下载属读取轨：归档空间仍可打开；「引用此版本」随执行轨
      （归档隐藏）。个人空间不渲染本组件，因此没有任何版本请求路径（AC-23）。
    -->
    <WorkspaceFileVersionsDialog
      v-if="isTeam && versionDialogFile"
      v-model:open="versionDialogOpen"
      :workspace-id="workspace.id"
      :logical-file-id="versionDialogFile.logicalFileId"
      :file-name="versionDialogFile.name"
      :can-reference="canReferenceFileVersion"
      @reference="referenceFileVersion"
    />
  </div>
</template>

<style scoped>
.visually-hidden {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip: rect(0 0 0 0);
  white-space: nowrap;
}
.workspace-tab-pane__header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  width: 100%;
  gap: 12px;
  margin-bottom: 14px;
}
.workspace-files-filter {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.workspace-files-filter__option {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  padding: 0 12px;
  border: 1px solid var(--dsh-color-border);
  border-radius: 999px;
  color: #464744;
  background: #fff;
  font: inherit;
  font-size: var(--dsh-font-size-caption);
  cursor: pointer;
}
.workspace-files-filter__option.is-active {
  border-color: #171817;
  color: #fff;
  background: #171817;
}
.workspace-files-filter__count {
  opacity: 0.7;
}

.workspace-file-list {
  width: 100%;
  overflow: hidden;
  box-shadow: none;
}
.workspace-file-row {
  display: grid;
  grid-template-columns: 44px minmax(0, 1fr) 64px auto;
  align-items: center;
  gap: 13px;
  min-height: 74px;
  padding: 12px 15px;
  border-bottom: 1px solid #e8ebe8;
  background: #fff;
}
.workspace-file-row:last-child {
  border-bottom: 0;
}
.workspace-file-row__icon {
  display: grid;
  width: 42px;
  height: 42px;
  place-items: center;
  border-radius: 10px;
  color: #23715b;
  background: #eaf6f1;
  font-size: var(--dsh-font-size-section);
}
.workspace-file-row__copy {
  display: flex;
  min-width: 0;
  flex-direction: column;
}
.workspace-file-row__copy strong {
  overflow: hidden;
  color: #303530;
  font-size: var(--dsh-font-size-caption);
  font-weight: 630;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.workspace-file-row__meta {
  margin-top: 5px;
  color: #909691;
  font-size: var(--dsh-font-size-micro);
}
.workspace-file-row__name {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: 7px;
  overflow: hidden;
}
.workspace-file-row__name-text {
  overflow: hidden;
  min-width: 0;
  color: #303530;
  font-size: var(--dsh-font-size-caption);
  font-weight: 630;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.workspace-file-row__version {
  flex: 0 0 auto;
  padding: 2px 7px;
  border-radius: 999px;
  color: #155e4b;
  background: #e7f4ee;
  font-size: var(--dsh-font-size-micro);
  font-weight: 650;
}
.workspace-file-row__error {
  overflow-wrap: anywhere;
  color: #8c3226;
  font-size: var(--dsh-font-size-micro);
  line-height: 1.6;
}
.workspace-file-row__status {
  color: #a4642a;
  font-weight: 600;
}
.workspace-file-row__actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
}
.workspace-file-row__note {
  color: #909691;
  font-size: var(--dsh-font-size-micro);
}
.workspace-file-row__icon--artifact {
  color: #2447aa;
  background: #edf2ff;
}
.workspace-file-row__version--artifact {
  color: #2447aa;
  background: #edf2ff;
}
.workspace-file-row__type {
  justify-self: center;
  padding: 3px 7px;
  border-radius: 5px;
  color: #66706b;
  background: #f0f2f0;
  font-size: var(--dsh-font-size-micro);
  font-weight: 700;
}

@media (max-width: 640px) {
  .workspace-file-row {
    grid-template-columns: 42px minmax(0, 1fr) auto;
  }

  .workspace-file-row__type {
    display: none;
  }

  .workspace-file-row__actions {
    grid-column: 2 / -1;
    flex-wrap: wrap;
    justify-content: flex-start;
  }
}
</style>
