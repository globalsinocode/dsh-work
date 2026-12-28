/**
 * 团队动态（TW-08 / design §2.9）的展示文案。
 *
 * 服务端 `GET /workspaces/:id/activity` 返回 `kind` + `actorDisplayName` +
 * `safeMetadata`（id／角色／版本号白名单），成员与 Agent 类动态另带服务端解析的
 * 对象名称 `subjectDisplayName`（docs/development/feature-rules.md 3.7，SM2）。这里只根据
 * kind、白名单字段与这些名称生成文案，绝不把 `objectId` 当名称渲染；取不到对象
 * 名称时用“添加了成员”这类兜底文案。文件类动态的名称由宿主从「成员本来就能读」
 * 的文件列表解析后以 `fileName` 传入，解析不到时使用「一个文件」这类中性占位。
 */

import type { WorkspaceActivityKind } from '@/types/domain'
import { autoReplyModeLabels } from './group-assistant'

export type { WorkspaceActivityKind }

export interface WorkspaceActivityDescriptor {
  kind: WorkspaceActivityKind
  actorDisplayName: string
  /** safeMetadata：仅含 id／角色／版本号，不携带名称与正文。 */
  safeMetadata?: Record<string, unknown> | null
  /** 宿主从文件列表解析出的文件名；解析不到时省略。 */
  fileName?: string
  /** 服务端按当前任务解析出的任务标题；任务已移除或非任务动态时为空。 */
  taskTitle?: string | null
  /** 服务端解析的对象名称（被添加 / 移除的成员、新创建人、Agent）；取不到时为空。 */
  subjectDisplayName?: string | null
  /** 操作人 id：与 `safeMetadata.userId` 相同时，成员添加写作“某人 加入了空间”。 */
  actorUserId?: string | null
}

/** admin / viewer 只出现在空间身份精简（迁移 0173）之前的历史动态里。 */
const ROLE_LABELS: Record<string, string> = {
  owner: '创建人',
  admin: '协管人',
  member: '成员',
  viewer: '只读成员',
}

/**
 * 缺少演员名称时用中性称谓，不把 id 或空白暴露给用户。
 *
 * 运行期必须容忍契约外的值（`null`/数字/对象）：契约把 `actorDisplayName` 声明为
 * `string`，但值来自服务端响应，一条坏数据不能让整个右栏（成员/Agent/动态）渲染失败
 * ——评审实测 `null.trim()` 会抛 TypeError 并掀翻整块面板。
 */
function actorName(actorDisplayName: unknown): string {
  return typeof actorDisplayName === 'string' && actorDisplayName.trim() ? actorDisplayName.trim() : '某位成员'
}

function roleLabel(value: unknown): string | null {
  return typeof value === 'string' && ROLE_LABELS[value] ? ROLE_LABELS[value]! : null
}

/**
 * 版本号只接受正整数（并限制在合理量级）：契约外的 `1e21`／`-1`／1 万位数字串都不该
 * 变成用户可见的 `V1e+21` 或 10000 字长句，超出范围就当作「没有版本号」降级。
 */
function versionLabel(value: unknown): string | null {
  const numeric = typeof value === 'number'
    ? value
    : typeof value === 'string' && /^[0-9]{1,6}$/.test(value) ? Number(value) : Number.NaN
  if (!Number.isInteger(numeric) || numeric < 1 || numeric > 1_000_000) return null
  return `V${numeric}`
}

/** 元数据里的名称（Agent 名、创建人名）与对象名称：只接受非空字符串，过长截断。 */
export function nameValue(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null
  const trimmed = value.trim()
  return trimmed.length > 40 ? `${trimmed.slice(0, 40)}…` : trimmed
}

function taskLabel(taskTitle: unknown): string | null {
  if (typeof taskTitle !== 'string' || !taskTitle.trim()) return null
  const trimmed = taskTitle.trim()
  return `任务“${trimmed.length > 60 ? `${trimmed.slice(0, 60)}…` : trimmed}”`
}

function fileLabel(fileName: string | undefined): string {
  return fileName ? `文件“${fileName}”` : '一个文件'
}

/** 单条动态的可读描述（含演员）。 */
export function describeWorkspaceActivity(input: WorkspaceActivityDescriptor): string {
  const actor = actorName(input.actorDisplayName)
  const metadata = input.safeMetadata ?? {}
  const task = taskLabel(input.taskTitle)
  const subject = nameValue(input.subjectDisplayName)

  switch (input.kind) {
    case 'member_added': {
      // 历史动态里还有协管人等身份；精简后（迁移 0173）新加的都是成员，不再标注。
      const role = roleLabel(metadata['role'])
      const roleSuffix = role && metadata['role'] !== 'member' ? `（${role}）` : ''
      const self = typeof input.actorUserId === 'string' && input.actorUserId === metadata['userId']
      if (self) return `${actor} 加入了空间${roleSuffix}`
      return subject ? `${actor} 添加了 ${subject}${roleSuffix}` : `${actor} 添加了成员${roleSuffix}`
    }
    case 'member_removed':
      return subject ? `${actor} 移除了 ${subject}` : `${actor} 移除了成员`
    case 'member_exit':
      return `${actor} 退出了空间`
    case 'role_changed': {
      const from = roleLabel(metadata['from'])
      const to = roleLabel(metadata['to'])
      return from && to
        ? `${actor} 将空间身份从${from}改为${to}`
        : `${actor} 调整了空间身份`
    }
    case 'owner_transferred':
      return subject ? `${actor} 将创建人转交给 ${subject}` : `${actor} 转交了创建人`
    case 'agent_member_added':
      // 群助手开着自动回复加入（GC-S5）：写明它会回复。
      if (subject && metadata['autoReplyMode'] === 'idle') return `${subject} 加入了群组，没人回应的提问由它回复`
      if (subject && metadata['autoReplyMode'] === 'now') return `${subject} 加入了群组，提问由它回复`
      return subject ? `${actor} 添加了 Agent ${subject}` : `${actor} 添加了 Agent 成员`
    case 'agent_member_removed':
      return subject ? `${actor} 移除了 Agent ${subject}` : `${actor} 移除了 Agent 成员`
    case 'file_uploaded':
      return `${actor} 上传了${fileLabel(input.fileName)}`
    case 'file_removed':
      return `${actor} 移除了${fileLabel(input.fileName)}`
    case 'file_version_added': {
      const version = versionLabel(metadata['versionNo'])
      if (input.fileName) {
        return version
          ? `${actor} 上传了文件“${input.fileName}”的 ${version} 版本`
          : `${actor} 上传了文件“${input.fileName}”的新版本`
      }
      return version ? `${actor} 上传了文件 ${version} 的新版本` : `${actor} 上传了文件的新版本`
    }
    case 'workspace_archived':
      return `${actor} 归档了空间`
    case 'workspace_restored':
      return `${actor} 恢复了空间`
    case 'brief_updated': {
      const version = versionLabel(metadata['versionNo'])
      return version ? `${actor} 更新了项目简报（${version}）` : `${actor} 更新了项目简报`
    }
    case 'auto_reply_changed': {
      if (metadata['mode'] === 'off') return `${actor} 关闭了群助手自动回复`
      const label = metadata['mode'] === 'idle' || metadata['mode'] === 'now' ? autoReplyModeLabels[metadata['mode']] : null
      return metadata['previousMode'] === 'off' || !label ? `${actor} 开启了群助手自动回复` : `${actor} 把群助手自动回复改为“${label}”`
    }
    case 'project_task_created': {
      const batch = typeof metadata['batchCount'] === 'number' ? metadata['batchCount'] : 0
      if (batch > 1) {
        const via = nameValue(metadata['viaAgentName'])
        return via ? `${actor} 经 ${via} 新建了 ${batch} 个任务` : `${actor} 新建了 ${batch} 个任务`
      }
      const agentTask = metadata['assigneeType'] === 'agent'
      if (task) return agentTask ? `${actor} 创建了 Agent ${task}` : `${actor} 创建了${task}`
      return agentTask ? `${actor} 创建了一项 Agent 任务` : `${actor} 创建了一项任务`
    }
    case 'project_task_completed': {
      const judgedBy = metadata['agentJudged'] === true ? nameValue(metadata['viaAgentName']) : ''
      if (judgedBy) return task ? `${judgedBy} 判断${task}已完成` : `${judgedBy} 判断一项任务已完成`
      return task ? `${actor} 完成了${task}` : `${actor} 完成了一项任务`
    }
    case 'project_task_reassigned': {
      const assignee = nameValue(metadata['assigneeName'])
      if (task && assignee) return `${actor} 把${task}改派给 ${assignee}`
      if (assignee) return `${actor} 把一项任务改派给 ${assignee}`
      return task ? `${actor} 改派了${task}` : `${actor} 改派了一项任务`
    }
    case 'project_task_run_succeeded': {
      const agent = nameValue(metadata['agentName']) ?? 'Agent'
      const done = task ? `${agent} 完成了${task}的一次执行` : `${agent} 完成了一次任务执行`
      return metadata['progressUpdated'] === true ? `${done}，进展已更新` : done
    }
    case 'project_task_progress_updated':
      return task ? `${actor} 更新了${task}的进展` : `${actor} 更新了一项任务的进展`
    case 'project_task_run_failed': {
      const agent = nameValue(metadata['agentName']) ?? 'Agent'
      return task ? `${agent} 执行${task}失败` : `${agent} 的一次任务执行失败`
    }
    default:
      // 服务端 kind 是闭合集合，但响应值仍可能越界（版本错配/被篡改）。渲染一句中性
      // 文案而不是空白行，也绝不回退去展示 objectId。
      return `${actor} 更新了空间动态`
  }
}
