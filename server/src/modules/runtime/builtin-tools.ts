/**
 * 内置工具注册表：DSH 原生工具与 dsh-work 平台工具的唯一来源。
 *
 * 内置工具不是可管理的数据。准入、约束与装配方式随代码发布；运行时按本表生成
 * DSH_ALLOWED_TOOLS_JSON，表中没有的 DSH 工具一律不放行。开放新工具必须同时补齐
 * dsh-work-tool-policy.js 中的约束与本表条目。平台工具的输入输出契约见
 * platform-tool-contracts.ts。
 */

import { capabilityForBuiltinTool, enabledCapabilityTools, type AgentCapabilityFlags } from '../../domain/agent-capabilities.ts'

/** 内置工具引用沿用 name@version 写法；版本固定，随代码发布。 */
export const BUILTIN_TOOL_VERSION = '1.0.0'

export type BuiltinToolAssembly =
  /** 每个 Agent 运行都装配。 */
  | 'always'
  /** Agent 版本显式开启才装配（联网搜索、读取网页，各有开关）。 */
  | 'agent-opt-in'
  /** 由 Skill 或运行内容触发：激活 Skill、Python 执行、经验申请。 */
  | 'runtime'
  /** 按管理运行用途注入。 */
  | 'purpose'
  /** 项目空间运行：Agent 版本开启“项目任务管理”且由团队空间的人发起时装配（S6）。 */
  | 'workspace'
  /**
   * 执行容器（执行隔离阶段 2，C 档）：员工侧 Agent 运行（对话、定时任务、发布试运行）在本次启动的
   * 执行容器可用时由平台装配；系统与管理运行不装配，Skill 不能声明。
   */
  | 'execution-container'
  /**
   * 个人对话（功能规则 2.4）：Agent 版本开启“可推荐其他 AI 同事”，且是个人空间中由员工发起的交互运行时装配；
   * 团队空间、定时与主动任务、发布试运行与管理运行不装配，Skill 不能声明。
   */
  | 'personal-conversation'
  /** 员工发起的对话（功能规则 2.5）：个人对话与群聊；任务对话、定时执行等与上一项一样不装配，Skill 不能声明。 */
  | 'employee-conversation'

export interface BuiltinTool {
  name: string
  label: string
  source: 'dsh' | 'platform'
  effect: 'read' | 'write'
  risk: 'low' | 'medium'
  assembly: BuiltinToolAssembly
  constraints: readonly string[]
}

const workspace = '只访问当前 Run 工作区'
const outputOnly = '创建和修改限于 output 目录中的 Markdown、TXT 与 CSV 成果'
const projectOnly = '只访问本次运行所在项目空间的任务'
const actorLimited = '按发起成员的任务权限执行，定时执行不装配'
const colleaguesOnly = '只涉及发起员工本人当前可用的 AI 同事，不含本 Agent'
const skillCreationOnly = 'Agent 版本开启“可创建 Skill”时装配，仅个人对话'
const knowledgeOnly = '仅个人对话，执行前检索成功时装配；只检索会话所选且员工当前可见的知识库'
const planningOnly = 'Agent 版本开启“复杂任务先出计划”时装配，仅个人对话'
const askUserOnly = 'Agent 版本开启“可向员工提问”时装配，仅个人对话与群聊'
const appDeveloperOnly = '仅应用开发专家，仅本人可见'

export const builtinTools: readonly BuiltinTool[] = [
  { name: 'read', label: '读取文本文件', source: 'dsh', effect: 'read', risk: 'low', assembly: 'always', constraints: [workspace] },
  { name: 'glob', label: '查找文件', source: 'dsh', effect: 'read', risk: 'low', assembly: 'always', constraints: [workspace] },
  { name: 'grep', label: '搜索文件内容', source: 'dsh', effect: 'read', risk: 'low', assembly: 'always', constraints: [workspace] },
  { name: 'read_image', label: '读取图片', source: 'dsh', effect: 'read', risk: 'low', assembly: 'always', constraints: [workspace, '只读取图片文件'] },
  { name: 'write', label: '生成文本文件', source: 'dsh', effect: 'write', risk: 'low', assembly: 'always', constraints: [workspace, outputOnly] },
  { name: 'edit', label: '编辑文本文件', source: 'dsh', effect: 'write', risk: 'low', assembly: 'always', constraints: [workspace, outputOnly] },
  { name: 'str_replace_editor', label: '查看与编辑文本文件', source: 'dsh', effect: 'write', risk: 'low', assembly: 'always', constraints: [workspace, outputOnly] },
  { name: 'bash', label: '运行命令', source: 'dsh', effect: 'write', risk: 'medium', assembly: 'execution-container', constraints: ['只在本次运行的执行容器中执行（断网、限时、限额）', '每次一条前台命令，不支持后台运行', workspace, '工作区合计不超过 2 GB，超出时终止命令'] },
  { name: 'todo_write', label: '任务进度清单', source: 'dsh', effect: 'write', risk: 'low', assembly: 'always', constraints: ['只记录本次会话的进度清单'] },
  { name: 'web_search', label: '联网搜索', source: 'dsh', effect: 'read', risk: 'medium', assembly: 'agent-opt-in', constraints: ['每次 1～4 个非空查询', '查询内容会发送到外部搜索服务'] },
  // 读取网页方案（精简版）：调用前经平台复核来源、URL 数据防护与次数；DSH 只直连公网，有代理配置时不装配。
  { name: 'web_fetch', label: '读取网页', source: 'dsh', effect: 'read', risk: 'medium', assembly: 'agent-opt-in', constraints: ['只能打开员工消息或联网搜索结果中的公网网址', '每次运行最多 10 次', '网址含密钥、个人信息或保密词时拒绝'] },
  // 委派子任务（功能规则 2.7）：由 dsh-work 工具策略在 DSH 侧注册，独占调度、前台等待、只派一层，取代 DSH 自带的 subagent。
  { name: 'delegate_task', label: '委派子任务', source: 'dsh', effect: 'write', risk: 'medium', assembly: 'agent-opt-in', constraints: ['一次只运行一个子 Agent，主 Agent 等待其结果', '子 Agent 不能再委派、不能向员工提问或提出计划', '子 Agent 使用本次运行相同的工具权限与调用次数上限'] },
  { name: 'activate_skill', label: '激活 Skill', source: 'platform', effect: 'read', risk: 'low', assembly: 'runtime', constraints: ['只读取本次固定版本的 Skill 资源'] },
  { name: 'python_execute', label: 'Python 执行', source: 'platform', effect: 'write', risk: 'medium', assembly: 'runtime', constraints: ['仅在平台沙箱中执行 Skill 自带脚本', '无网络、限时、限额'] },
  { name: 'verify_artifact', label: '校验成果文件', source: 'platform', effect: 'read', risk: 'low', assembly: 'runtime', constraints: ['只读检查当前工作区 output/ 目录下的成果文件；可选在执行容器内生成视觉预览图到 work/verify-preview/ 供 read_image 审查，不修改成果文件'] },
  { name: 'propose_memory', label: '提出经验申请', source: 'platform', effect: 'write', risk: 'low', assembly: 'runtime', constraints: ['只生成待管理员审核的申请'] },
  { name: 'project_tasks_list', label: '查看项目任务', source: 'platform', effect: 'read', risk: 'low', assembly: 'workspace', constraints: [projectOnly, '不返回任务对话内容'] },
  { name: 'project_task_get', label: '查看任务详情', source: 'platform', effect: 'read', risk: 'low', assembly: 'workspace', constraints: [projectOnly, '不返回任务对话内容'] },
  { name: 'project_task_create', label: '新建项目任务', source: 'platform', effect: 'write', risk: 'medium', assembly: 'workspace', constraints: [projectOnly, actorLimited, '仅在成员明确要求新建任务时调用', 'Agent 任务执行规则为手动，不自动执行'] },
  { name: 'project_task_mark_done', label: '判断任务已完成', source: 'platform', effect: 'write', risk: 'medium', assembly: 'workspace', constraints: ['只作用于本次执行所在的任务', '只在手动执行规则的 Agent 任务、由成员发起的执行中装配', '执行成功结束后才标记完成，失败或被停止时不生效'] },
  { name: 'project_task_update', label: '修改项目任务', source: 'platform', effect: 'write', risk: 'medium', assembly: 'workspace', constraints: [projectOnly, actorLimited, '不能移除任务'] },
  { name: 'prepare_skill_installation', label: '准备 Skill 安装', source: 'platform', effect: 'read', risk: 'low', assembly: 'purpose', constraints: ['仅管理端安装助手'] },
  { name: 'inspect_admin_state', label: '查看平台状态', source: 'platform', effect: 'read', risk: 'low', assembly: 'purpose', constraints: ['仅管理助手'] },
  { name: 'propose_admin_task', label: '提出管理任务', source: 'platform', effect: 'write', risk: 'low', assembly: 'purpose', constraints: ['仅管理助手', '只生成待确认任务'] },
  { name: 'prepare_admin_action', label: '准备管理动作', source: 'platform', effect: 'write', risk: 'low', assembly: 'purpose', constraints: ['仅管理助手', '只生成待确认动作'] },
  { name: 'list_colleague_agents', label: '查看可推荐的 AI 同事', source: 'platform', effect: 'read', risk: 'low', assembly: 'personal-conversation', constraints: [colleaguesOnly, '仅个人对话'] },
  { name: 'recommend_agents', label: '推荐 AI 同事', source: 'platform', effect: 'write', risk: 'low', assembly: 'personal-conversation', constraints: [colleaguesOnly, '每次 1～3 位，只记录推荐，不转交对话'] },
  { name: 'list_available_skills', label: '查看可用的 Skill', source: 'platform', effect: 'read', risk: 'low', assembly: 'personal-conversation', constraints: [skillCreationOnly, '只列出发起员工可选用的 Skill 与平台内置 Skill'] },
  { name: 'knowledge_search', label: '检索企业知识库', source: 'platform', effect: 'read', risk: 'low', assembly: 'personal-conversation', constraints: [knowledgeOnly, '每次回答最多 6 次，只读'] },
  { name: 'skill_draft_save', label: '保存 Skill 草稿', source: 'platform', effect: 'write', risk: 'low', assembly: 'personal-conversation', constraints: [skillCreationOnly, '只保存草稿，提交审核由员工决定', '按 Skill 包规则校验，不覆盖已有 Skill'] },
  { name: 'propose_plan', label: '提出执行计划', source: 'platform', effect: 'write', risk: 'low', assembly: 'personal-conversation', constraints: [planningOnly, '2～10 步，提出后结束本轮', '员工确认或修改意见作为下一条消息发出'] },
  { name: 'ask_user', label: '向员工提问', source: 'platform', effect: 'write', risk: 'low', assembly: 'employee-conversation', constraints: [askUserOnly, '每次 1～3 个问题，提问后结束本轮', '员工的回答作为下一条消息发出'] },
  { name: 'app_shortcut_save', label: '收录个人应用入口', source: 'platform', effect: 'write', risk: 'low', assembly: 'personal-conversation', constraints: [appDeveloperOnly, '仅个人对话，只写入发起员工本人的应用目录', '按应用名去重更新，仅接受合法 HTTP/HTTPS 网址'] },
  { name: 'app_shortcut_remove', label: '移除个人应用入口', source: 'platform', effect: 'write', risk: 'low', assembly: 'personal-conversation', constraints: [appDeveloperOnly, '仅个人对话，只移除发起员工本人的应用目录入口'] },
]

/** 只在员工发起的对话中由平台装配，Skill 不能声明。 */
const conversationAssemblies: ReadonlySet<BuiltinTool['assembly']> = new Set(['personal-conversation', 'employee-conversation'])

const byName = new Map(builtinTools.map(tool => [tool.name, tool]))

/**
 * 内置工具目录按当前运行参数填写约束中的数值（运行参数配置方案 4.6）：读取网页次数上限。
 * 目录本身的默认文案与登记表默认值一致。
 */
export function builtinToolsWithParameters(webFetchLimit: number): readonly BuiltinTool[] {
  return builtinTools.map(tool => tool.name === 'web_fetch'
    ? { ...tool, constraints: tool.constraints.map(item => item.startsWith('每次运行最多') ? `每次运行最多 ${webFetchLimit} 次` : item) }
    : tool)
}

export function builtinTool(name: string): BuiltinTool | undefined {
  return byName.get(name)
}

/** Runtime 配置可以紧急停用的工具：DSH 原生工具。 */
export function isDshBuiltinTool(name: string): boolean {
  return byName.get(name)?.source === 'dsh'
}

export function builtinToolReference(name: string): string {
  return `${name}@${BUILTIN_TOOL_VERSION}`
}

/** 解析 name@version 形式的内置工具引用；不是注册表中的工具时返回 undefined。 */
export function parseBuiltinToolReference(reference: string): BuiltinTool | undefined {
  const separator = reference.lastIndexOf('@')
  const name = separator > 0 ? reference.slice(0, separator) : reference
  const version = separator > 0 ? reference.slice(separator + 1) : BUILTIN_TOOL_VERSION
  return version === BUILTIN_TOOL_VERSION ? byName.get(name) : undefined
}

/** 员工侧 Agent 运行装配的执行容器工具（执行隔离阶段 2；阶段 3 起执行容器为必需，方案 4.9）。 */
export function executionToolNames(): string[] {
  return builtinTools.filter(tool => tool.assembly === 'execution-container').map(tool => tool.name)
}

const ARTIFACT_WRITING_TOOLS = new Set(['write', 'edit', 'bash', 'python_execute'])

/** 运行期成果质检工具：当本次运行装配了任意文件写入或脚本执行工具时自动装配。 */
export function artifactVerificationToolNames(toolNames: readonly string[]): string[] {
  return toolNames.some(name => ARTIFACT_WRITING_TOOLS.has(name)) ? ['verify_artifact'] : []
}

/** 项目任务工具（S6）：读取与写入分开，定时执行只装配读取。 */
export const projectTaskReadTools = ['project_tasks_list', 'project_task_get'] as const
export const projectTaskWriteTools = ['project_task_create', 'project_task_update'] as const

/**
 * 本次运行装配的项目任务工具：Agent 版本未开启、不在团队空间或不是人发起的运行时为空；
 * 定时执行（无人在场）只装配读取工具。
 */
export function projectTaskToolNames(input: { enabled: boolean; mode: 'none' | 'read' | 'read-write' }): string[] {
  if (!input.enabled || input.mode === 'none') return []
  return input.mode === 'read' ? [...projectTaskReadTools] : [...projectTaskReadTools, ...projectTaskWriteTools]
}

/**
 * TK-S3：Agent 自主完成。手动执行规则、未完成的 Agent 任务，在其任务对话中由成员发起的执行（mode 为 read-write）
 * 固定装配 project_task_mark_done，不依赖 Agent 版本的“项目任务管理”开关；定时执行与定时任务不装配。
 */
export function projectTaskMarkDoneToolNames(input: {
  mode: 'none' | 'read' | 'read-write'
  thread: { manual: boolean; status: string } | null
}): string[] {
  return input.mode === 'read-write' && input.thread?.manual && input.thread.status !== 'done' ? ['project_task_mark_done'] : []
}

/** 内置群助手 ID（迁移 0172 预置时叫规划助手，0194 改名）：不进入 AI 同事目录，只作为项目空间的 Agent 成员。 */
export const GROUP_ASSISTANT_AGENT_ID = 'agent-project-planner'

/**
 * 推荐工具（功能规则 2.4）：Agent 版本开启，且是员工在个人对话中发起的交互运行时装配；群聊中只给群助手装配
 * （GC-S4），任务对话不装配。
 */
export const agentRecommendationToolNamesList = ['list_colleague_agents', 'recommend_agents'] as const

export function agentRecommendationToolNames(input: {
  enabled: boolean; personalConversation: boolean; groupDiscussion: boolean; agentId?: string
}): string[] {
  const allowed = input.personalConversation || (input.groupDiscussion && input.agentId === GROUP_ASSISTANT_AGENT_ID)
  return input.enabled && allowed ? [...agentRecommendationToolNamesList] : []
}

/** 计划工具（功能规则 2.6）：Agent 版本开启且是个人对话中员工发起的交互运行时装配。 */
export const proposePlanToolName = 'propose_plan'

export function proposePlanToolNames(input: { enabled: boolean; personalConversation: boolean }): string[] {
  return input.enabled && input.personalConversation ? [proposePlanToolName] : []
}

/** 提问工具（功能规则 2.5）：Agent 版本开启，且是员工在个人对话或群聊中发起的交互运行时装配；任务对话不装配。 */
export const askUserToolName = 'ask_user'

export function askUserToolNames(input: { enabled: boolean; personalConversation: boolean; groupDiscussion: boolean }): string[] {
  return input.enabled && (input.personalConversation || input.groupDiscussion) ? [askUserToolName] : []
}

/**
 * Skill 创建工具（功能规则 5.6）：Agent 版本开启且是个人对话中员工发起的交互运行时装配。
 * 草稿目录只能经执行容器中的 bash 写出（write 只写 output/ 中的文本成果），bash 不可用时不装配保存工具。
 */
export const skillCreationToolNamesList = ['list_available_skills', 'skill_draft_save'] as const

export function skillCreationToolNames(input: { enabled: boolean; personalConversation: boolean; bashAvailable: boolean }): string[] {
  if (!input.enabled || !input.personalConversation) return []
  return input.bashAvailable ? [...skillCreationToolNamesList] : ['list_available_skills']
}

/** 预置应用开发专家 ID：个人应用目录工具的唯一装配目标。 */
export const APP_DEVELOPER_AGENT_ID = 'agent-app-developer'

/**
 * 个人应用目录工具（功能规则 5.7）：仅当预置应用开发专家在个人空间中由员工发起交互运行时自动装配；
 * 团队空间、定时与主动任务、发布试运行与子代理均不装配。
 */
export const appShortcutToolNamesList = ['app_shortcut_save', 'app_shortcut_remove'] as const

export function appShortcutToolNames(input: { agentId?: string; personalConversation: boolean }): string[] {
  return input.agentId === APP_DEVELOPER_AGENT_ID && input.personalConversation
    ? [...appShortcutToolNamesList]
    : []
}

/**
 * 知识检索工具（功能规则第 11 节，KO9）：个人对话或群聊中、执行前检索结果为 ok（添加了可检索的知识库，
 * 员工与 Agent 都具备查看级别，连接可用）时装配。不需要 Agent 版本开关（KS2）。
 */
export const knowledgeSearchToolName = 'knowledge_search'

export function knowledgeSearchToolNames(input: { personalConversation: boolean; groupDiscussion: boolean; knowledgeStatus: string | undefined }): string[] {
  return (input.personalConversation || input.groupDiscussion) && input.knowledgeStatus === 'ok' ? [knowledgeSearchToolName] : []
}

/**
 * Agent 运行装配的 DSH 工具名称：默认工具，加上 Agent 开启的联网搜索与读取网页；去掉 Runtime 停用的工具。
 * `bash` 不在其中：它取决于本次启动的执行容器是否可用，由派发时装配（executionToolNames）。
 */
export function agentBuiltinToolNames(input: Partial<AgentCapabilityFlags> & {
  disabledTools?: readonly string[]
}): string[] {
  const disabled = new Set(input.disabledTools ?? [])
  // agent-opt-in 工具由能力开关注册表中开启的开关装配。
  const enabled = new Set(enabledCapabilityTools(input))
  return builtinTools
    .filter(tool => tool.assembly === 'always' || (tool.assembly === 'agent-opt-in' && enabled.has(tool.name)))
    .map(tool => tool.name)
    .filter(name => !disabled.has(name))
}

/**
 * SKILL.md `allowed-tools` 的名称匹配：忽略大小写与下划线（`Read` → `read`、
 * `WebSearch` → `web_search`）。只识别 Agent 可装配的 DSH 工具。
 */
export function skillToolName(value: string): string | undefined {
  const key = value.trim().toLowerCase().replace(/[_\s-]/g, '')
  return builtinTools.find(tool => tool.source === 'dsh' && tool.assembly !== 'purpose' && tool.assembly !== 'execution-container'
    && tool.name !== 'web_fetch' && tool.name !== 'delegate_task' && tool.name.replace(/_/g, '') === key)?.name
}

/**
 * Skill 依赖的工具在该 Agent 上是否可用。返回不可用的引用及原因；空数组表示通过。
 * 平台运行工具（activate_skill、python_execute）由运行内容装配，始终视为可用。
 */
export function unavailableSkillTools(references: readonly string[], agent: Partial<AgentCapabilityFlags>): string[] {
  const problems: string[] = []
  for (const reference of new Set(references)) {
    const tool = parseBuiltinToolReference(reference)
    if (!tool || tool.assembly === 'purpose' || tool.assembly === 'workspace' || tool.assembly === 'execution-container' || conversationAssemblies.has(tool.assembly) || tool.name === 'web_fetch' || tool.name === 'delegate_task' || tool.name === 'verify_artifact') problems.push(`${reference}（平台不提供该工具）`)
    else if (tool.assembly === 'agent-opt-in') {
      // 按注册表找到开启该工具的开关，而不是只认联网搜索。
      const capability = capabilityForBuiltinTool(tool.name)
      if (!capability || (agent as Record<string, unknown>)[capability.apiField] !== true) {
        problems.push(`${reference}（Agent 未开启${capability?.label ?? tool.label}）`)
      }
    }
  }
  return problems
}

/** Skill 可声明的工具引用：Agent 可装配的 DSH 工具，以及激活 Skill、Python 执行。返回不合法的引用。 */
export function invalidSkillToolReferences(references: readonly string[]): string[] {
  return [...new Set(references)].filter(reference => {
    const tool = parseBuiltinToolReference(reference)
    return !tool || tool.assembly === 'purpose' || tool.assembly === 'workspace' || tool.assembly === 'execution-container'
      || conversationAssemblies.has(tool.assembly) || tool.name === 'propose_memory' || tool.name === 'web_fetch' || tool.name === 'delegate_task' || tool.name === 'verify_artifact'
  })
}

/** Runtime 配置的停用清单：去重、排序，只接受 DSH 原生工具。 */
export function normalizeDisabledTools(value: unknown): string[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) throw new TypeError('停用工具清单格式无效')
  const names = [...new Set(value.map(item => item.trim()))].sort()
  const unknown = names.filter(name => !isDshBuiltinTool(name))
  if (unknown.length) throw new TypeError(`只能停用 DSH 内置工具：${unknown.join('、')}`)
  return names
}

/** 管理端 Runtime 详情的只读展示：注册表、当前停用清单与启动时的目录比对。 */
export interface BuiltinToolStatus {
  tools: readonly BuiltinTool[]
  disabledTools: string[]
  catalog: { checkedAt: string; missingTools: string[] } | { checkedAt: string; error: string } | null
  /** 本次启动的执行容器状态：不可用时所有 Agent 运行被拒绝（执行隔离方案 4.9）。原因细节只进服务日志。 */
  executionContainer: {
    status: 'available' | 'unavailable'
    /** 执行容器可用而数据卷剩余空间低于阈值：暂不运行命令（方案 4.7）。 */
    diskLow?: boolean
  }
}

/** 启动时比对 DSH 当前工具目录：注册表中的 DSH 工具在目录里缺失时报告。 */
export function missingDshBuiltinTools(catalogToolNames: readonly string[]): string[] {
  const present = new Set(catalogToolNames)
  return builtinTools.filter(tool => tool.source === 'dsh' && !present.has(tool.name)).map(tool => tool.name)
}
