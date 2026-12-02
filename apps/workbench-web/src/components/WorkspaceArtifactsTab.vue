<script setup lang="ts">
import { ref } from 'vue'

import { ArtifactCard } from '@dsh-work/ui-core'
import type { Artifact } from '@/types/domain'
import ArtifactContentDialog from '@/components/ArtifactContentDialog.vue'
import ArtifactPreviewDialog from '@/components/ArtifactPreviewDialog.vue'
import { artifactPreview } from '@/utils/artifact-preview'
import { downloadArtifactFile } from '@/utils/feedback'

/** 空间详情的“成果”页签：成果卡片、下载与预览。预览属读取轨，个人空间与归档空间同样可用。 */
defineProps<{ artifacts: Artifact[] }>()

/** HTML 成果预览：读取轨，归档空间与个人空间同样可预览（与下载同口径）。 */
const previewOpen = ref(false)
const previewArtifact = ref<Artifact | null>(null)

function download(item: Artifact) {
  void downloadArtifactFile(item)
}

/** 项目空间成果的来源说明：所属任务、承接 Agent 及版本、发起人（项目空间方案第 6 节）。 */
function artifactOrigin(item: Artifact): string | undefined {
  const origin = item.origin
  if (!origin) return undefined
  const parts = [
    origin.projectTask ? `任务「${origin.projectTask.title}」` : null,
    origin.agent ? `${origin.agent.name} ${origin.agent.version}` : null,
    origin.initiatedBy ? `${origin.initiatedBy} 发起` : null,
  ].filter((part): part is string => Boolean(part))
  return parts.length ? parts.join(' · ') : undefined
}

function openArtifactPreview(item: Artifact) {
  previewArtifact.value = item
  previewOpen.value = true
}
</script>

<template>
  <div class="workspace-artifacts-tab">
    <header class="workspace-tab-pane__header">
      <span class="workspace-tab-pane__count">{{ artifacts.length }} 个已加载成果</span>
    </header>

    <div v-if="artifacts.length" class="workspace-artifact-grid">
      <ArtifactCard
        v-for="artifact in artifacts"
        :key="artifact.id"
        :artifact="artifact"
        :origin="artifactOrigin(artifact)"
        :previewable="artifactPreview(artifact).kind !== null"
        :preview-note="artifactPreview(artifact).note"
        @download="download(artifact)"
        @preview="openArtifactPreview(artifact)"
      />
    </div>
    <el-empty v-else description="当前工作空间暂无成果文件" />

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
  </div>
</template>

<style scoped>
.workspace-tab-pane__header {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  width: 100%;
  gap: 24px;
  margin-bottom: 20px;
}

.workspace-tab-pane__count {
  flex: 0 0 auto;
  padding-bottom: 4px;
  color: #8b918c;
  font-size: var(--dsh-font-size-badge);
}

.workspace-artifact-grid {
  display: grid;
  width: 100%;
  grid-template-columns: repeat(auto-fit, minmax(390px, 1fr));
  gap: 12px;
}

@media (max-width: 640px) {
  .workspace-artifact-grid {
    grid-template-columns: 1fr;
  }
}
</style>
