<script setup lang="ts">
import { computed, ref, watch, onBeforeUnmount } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { ElMessageBox } from 'element-plus'
import { workbenchApi } from '@/api/client'
import PageHeader from '@/components/PageHeader.vue'
import { useAuthStore } from '@/stores/auth'
import { usePagedQuery } from '@/composables/usePagedQuery'
import ArtifactContentDialog from '@/components/ArtifactContentDialog.vue'
import type { Artifact, PersonalFile } from '@/types/domain'
import { personalFilePreview } from '@/utils/artifact-preview'
import { fileRemovalNotice } from '@/utils/content-lifecycle'
import { notifyActionFailure } from '@/utils/feedback'
import { saveBlobAsFile } from '@/utils/save-file'
import { formatActivityTime } from '@/utils/activity-time'
import { personalFileSourceNames } from '@/utils/personal-files'
let mounted = true
onBeforeUnmount(() => { mounted = false })
const route = useRoute(), router = useRouter(), auth = useAuthStore()
const query = computed(() => typeof route.query.q === 'string' ? route.query.q : '')
const source = computed(() => ['material','attachment','artifact'].includes(String(route.query.source)) ? route.query.source as PersonalFile['source'] : 'all')
const keyword = ref(query.value), fileInput = ref<HTMLInputElement>(), uploading = ref(false), busy = ref('')
const sourceNames = personalFileSourceNames
const { items, nextCursor, loading, error, reload, loadMore } = usePagedQuery(
  () => [query.value, source.value, auth.user.id],
  cursor => workbenchApi.listPersonalFiles({ query: query.value, source: source.value, cursor, limit: 20 }),
)
watch(query, value => { keyword.value = value })
function search() { void router.replace({ query: { ...route.query, q: keyword.value || undefined } }) }
function filter(event: Event) { void router.replace({ query: { ...route.query, source: (event.target as HTMLSelectElement).value } }) }
async function upload(event: Event) {
  const target = event.target as HTMLInputElement, file = target.files?.[0]
  if (!file || uploading.value) return
  uploading.value = true
  try { await workbenchApi.uploadPersonalFile(file) }
  catch(cause) { notifyActionFailure('上传文件', file.name, cause) }
  finally { uploading.value = false; target.value = ''; await reload() }
}
async function download(file: PersonalFile) {
  busy.value = file.id
  try {
    const actor = auth.user.id
    const blob = await workbenchApi.downloadPersonalFile(file.id)
    if (!mounted || actor !== auth.user.id) return
    await saveBlobAsFile(blob, file.name)
  } catch(cause) { notifyActionFailure('下载文件', file.name, cause) }
  finally { busy.value = '' }
}
// 执行隔离 2b-5：生成成果中解析成功的 Office/PDF 与图片可在对话框中预览。
const previewOpen = ref(false), previewing = ref<Pick<Artifact, 'id' | 'version' | 'name' | 'type'> | null>(null)
function openPreview(file: PersonalFile) {
  previewing.value = personalFilePreview(file)
  previewOpen.value = Boolean(previewing.value)
}
async function remove(file: PersonalFile) {
  try { await ElMessageBox.confirm(fileRemovalNotice, '移除文件？', { confirmButtonText: '移除文件', cancelButtonText: '取消' }) }
  catch { return }
  busy.value = file.id
  try { await workbenchApi.removePersonalFile(file.id); await reload() }
  catch(cause) { notifyActionFailure('移除文件', file.name, cause) }
  finally { busy.value = '' }
}
</script>
<template>
  <PageHeader title="我的文件">
    <template #actions><el-button type="primary" :loading="uploading" @click="fileInput?.click()">上传材料</el-button></template>
  </PageHeader>
  <section class="my-files-page page-container">
    <input ref="fileInput" class="visually-hidden" type="file" aria-label="上传个人材料" accept=".pdf,.docx,.xlsx,.csv,.txt,.md" @change="upload" />
    <form class="file-filters" @submit.prevent="search">
      <input v-model="keyword" type="search" maxlength="200" aria-label="搜索文件名称" placeholder="搜索文件名" />
      <select :value="source" aria-label="文件来源" @change="filter"><option value="all">全部文件</option><option value="material">个人材料</option><option value="attachment">对话附件</option><option value="artifact">生成成果</option></select>
      <el-button native-type="submit">搜索</el-button>
    </form>
    <p v-if="error" role="alert">{{ error }} <el-button @click="reload">重试</el-button></p>
    <el-skeleton v-if="loading && !items.length" :rows="5" animated />
    <el-empty v-else-if="!items.length && !error" :description="query || source !== 'all' ? '没有匹配的文件' : '暂无个人文件'" />
    <ul aria-label="我的文件列表">
      <li v-for="file in items" :key="file.id">
        <div class="file-copy"><strong>{{ file.name }}</strong>
          <small>{{ sourceNames[file.source] }}<span v-if="file.version"> · V{{ file.version }}</span> · {{ file.size }} · {{ formatActivityTime(file.createdAt) }}<template v-if="file.sessionId && file.sourceSessionState === 'active'"> · <router-link :to="{ name: 'collab-chats', query: { conversation: file.sessionId } }">来源对话</router-link></template><template v-else-if="file.sourceSessionState === 'removed'"> · 原对话已移除</template><template v-if="file.scanStatus === 'clean' && file.parseStatus === 'failed'"> · 解析失败</template></small>
          <small v-if="file.scanStatus === 'blocked'" class="file-copy__warning">未通过安全检查</small>
          <small v-else-if="file.scanStatus !== 'clean'">安全检查中</small>
        </div>
        <div class="file-actions"><el-button v-if="personalFilePreview(file)" :aria-label="`预览 ${file.name}`" @click="openPreview(file)">预览</el-button><el-button v-if="file.canDownload" :disabled="busy === file.id" @click="download(file)">下载</el-button><el-button v-if="file.removable" :disabled="busy === file.id" @click="remove(file)">移除</el-button></div>
      </li>
    </ul>
    <el-button v-if="nextCursor" :loading="loading" @click="loadMore">加载更多</el-button>
    <ArtifactContentDialog v-model:open="previewOpen" :artifact="previewing" />
  </section>
</template>
<style scoped>
.my-files-page { min-width: 0; }
.visually-hidden { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
.file-filters, li { display: flex; align-items: center; justify-content: space-between; gap: 16px; }
small { color: var(--dsh-color-muted); }
small a { color: var(--dsh-color-brand); text-decoration: none; }
small a:hover { text-decoration: underline; }
.file-copy__warning { color: var(--dsh-color-danger); }
.file-filters { justify-content: flex-start; flex-wrap: wrap; margin: 0 0 20px; }
.file-copy { display: flex; flex-direction: column; gap: 4px; }
.file-filters input { width: 240px; }
input, select { box-sizing: border-box; height: 32px; max-width: 100%; padding: 0 8px; border: 1px solid var(--dsh-color-border); border-radius: var(--dsh-radius-sm); background: var(--dsh-color-panel); color: inherit; }
ul { padding: 0; list-style: none; }
li { padding: 16px 0; border-bottom: 1px solid var(--dsh-color-border); }
.file-copy { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.file-actions { display: flex; flex-wrap: wrap; gap: 8px; }
@media(max-width: 700px) { li { align-items: flex-start; flex-direction: column; } }
@media(max-width: 700px) { .file-filters { gap: 12px; } .file-filters input { flex: 1 1 100%; width: auto; } }
</style>
