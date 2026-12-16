<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { Plus } from '@element-plus/icons-vue'

import { adminApi } from '@/api/client'
import type { EgressAllowlistEntry, EgressAllowlistPage } from '@/types/domain'

/**
 * 出站白名单（执行容器出站白名单方案 5.4，原型 2026-12-10 确认）：执行容器经平台出站代理可访问的主机与端口。
 * 一个主机一个条目，可有多个端口；只有平台管理员能添加、编辑、删除，其他有平台配置查看权限的管理员只读。
 */
const data = ref<EgressAllowlistPage>()
const loading = ref(false)
const error = ref('')
const dialogOpen = ref(false)
const editing = ref<EgressAllowlistEntry | null>(null)
const form = reactive({ host: '', ports: '443', note: '' })
const formError = ref('')
const saving = ref(false)

const entries = computed(() => data.value?.entries ?? [])
const canEdit = computed(() => data.value?.canEdit === true)
const unavailable = computed(() => data.value && !data.value.availability.available ? data.value.availability.reason ?? '执行容器当前不能出站' : '')

function message(cause: unknown, fallback: string) {
  return cause instanceof Error ? cause.message : fallback
}

function time(value: string) {
  const date = new Date(value)
  const pad = (number: number) => String(number).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

async function load() {
  loading.value = true
  try {
    data.value = await adminApi.getEgressAllowlist()
    error.value = ''
  } catch (cause) {
    error.value = message(cause, '出站白名单加载失败')
  } finally {
    loading.value = false
  }
}

function openAdd() {
  editing.value = null
  Object.assign(form, { host: '', ports: '443', note: '' })
  formError.value = ''
  dialogOpen.value = true
}

function openEdit(entry: EgressAllowlistEntry) {
  editing.value = entry
  Object.assign(form, { host: entry.host, ports: entry.ports.join(', '), note: entry.note })
  formError.value = ''
  dialogOpen.value = true
}

async function submit() {
  saving.value = true
  formError.value = ''
  try {
    let notice: string
    if (editing.value) {
      const before = editing.value.ports
      const saved = await adminApi.updateEgressEntry(editing.value.id, { ports: form.ports, note: form.note })
      const removed = before.filter(port => !saved.ports.includes(port))
      const added = saved.ports.filter(port => !before.includes(port))
      notice = [
        removed.length ? `端口 ${removed.join('、')} 立即停用，相关连接已断开` : '',
        added.length ? `端口 ${added.join('、')} 对之后启动的运行生效` : '',
      ].filter(Boolean).join('；') || '已保存'
    } else {
      const saved = await adminApi.createEgressEntry({ host: form.host, ports: form.ports, note: form.note })
      notice = `${saved.host} 已添加，之后启动的运行可以访问`
    }
    dialogOpen.value = false
    ElMessage.success(notice)
    await load()
  } catch (cause) {
    formError.value = message(cause, '保存失败')
  } finally {
    saving.value = false
  }
}

async function remove(entry: EgressAllowlistEntry) {
  try {
    await ElMessageBox.confirm('立即生效，正在使用它的连接会断开。', `删除 ${entry.host}？`, {
      type: 'warning', confirmButtonText: '删除', cancelButtonText: '取消', confirmButtonClass: 'el-button--danger',
    })
  } catch {
    return
  }
  try {
    await adminApi.deleteEgressEntry(entry.id)
    await load()
  } catch (cause) {
    error.value = message(cause, '删除失败')
  }
}

onMounted(load)
</script>

<template>
  <div class="egress-page">
    <el-alert v-if="error" :title="error" type="error" show-icon @close="error = ''" />
    <el-alert v-if="unavailable" :title="unavailable" type="warning" show-icon :closable="false" />

    <section v-loading="loading" class="content-panel" aria-label="出站白名单">
      <div v-if="canEdit" class="filter-bar egress-toolbar">
        <el-button type="primary" :icon="Plus" @click="openAdd">添加</el-button>
      </div>
      <el-table class="data-table" :data="entries" row-key="id" :empty-text="data ? '执行容器不能访问任何主机' : ' '">
        <el-table-column label="主机" min-width="220">
          <template #default="{ row }"><span class="mono">{{ row.host }}</span></template>
        </el-table-column>
        <el-table-column label="端口" min-width="160">
          <template #default="{ row }">
            <div class="egress-ports">
              <el-tag v-for="port in row.ports" :key="port" size="small" effect="plain" class="mono">{{ port }}</el-tag>
            </div>
          </template>
        </el-table-column>
        <el-table-column label="备注" prop="note" min-width="180" />
        <el-table-column label="修改人" prop="updatedByName" min-width="100" />
        <el-table-column label="修改时间" min-width="140">
          <template #default="{ row }">{{ time(row.updatedAt) }}</template>
        </el-table-column>
        <el-table-column v-if="canEdit" label="操作" width="130" align="right">
          <template #default="{ row }">
            <el-button link type="primary" @click="openEdit(row)">编辑</el-button>
            <el-button link type="danger" @click="remove(row)">删除</el-button>
          </template>
        </el-table-column>
      </el-table>
    </section>

    <el-dialog v-model="dialogOpen" :title="editing ? `编辑 ${editing.host}` : '添加主机'" width="min(480px, 92vw)">
      <el-alert v-if="!editing" type="warning" :closable="false" show-icon
        title="所有 Agent 的运行都能向这个主机发送数据。只添加要求身份认证的企业内部服务。" />
      <el-form label-position="top" class="egress-form" @submit.prevent="submit">
        <el-form-item label="主机">
          <el-input v-model="form.host" :disabled="Boolean(editing)" placeholder="ferry.corp.example" />
        </el-form-item>
        <el-form-item label="端口">
          <el-input v-model="form.ports" placeholder="443, 8443" />
        </el-form-item>
        <el-form-item label="备注">
          <el-input v-model="form.note" maxlength="200" />
        </el-form-item>
      </el-form>
      <p v-if="formError" class="egress-form__error">{{ formError }}</p>
      <template #footer>
        <el-button @click="dialogOpen = false">取消</el-button>
        <el-button type="primary" :loading="saving" @click="submit">{{ editing ? '保存' : '添加' }}</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<style scoped>
.egress-page { display: flex; flex-direction: column; gap: var(--space-4, 16px); }
.egress-toolbar { justify-content: flex-end; }
.egress-ports { display: flex; flex-wrap: wrap; gap: 4px; }
.egress-form { margin-top: 12px; }
.egress-form__error { margin: 0; color: var(--color-danger); font-size: var(--font-size-caption); }
</style>
