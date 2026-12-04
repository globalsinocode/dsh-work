import process from 'node:process'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { request } from 'node:http'
import { appendFileSync, mkdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path'

const pathArguments = new Map([
  ['read', 'file_path'],
  ['read_image', 'file_path'],
  ['glob', 'path'],
  ['grep', 'path'],
  ['write', 'file_path'],
  ['edit', 'file_path'],
  ['str_replace_editor', 'path'],
])

export const TRIAL_ONLY_MCP_REASON = 'trial_only：发布试运行不调用外部 MCP 工具，本次调用未执行，未对外部系统产生任何效果。请在回答中说明该步骤需在正式运行时执行，不要声称已完成。'

const writableArtifactExtensions = new Set(['.md', '.txt', '.csv'])
const readableImageExtensions = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp'])

/**
 * Apply the immutable Runtime Manifest tool allow-list before DSH executes a tool.
 * Missing or malformed policy data intentionally produces an empty allow-list.
 */
export function apply(ctx) {
  registerPlatformTools(ctx)
  publishRuntimeToolCatalog(
    ctx,
    process.env.DSH_TOOL_CATALOG_PATH,
    process.env.DSH_WORK_TOOL_CATALOG_MODE,
  )
  const allowedTools = parseAllowedTools(process.env.DSH_ALLOWED_TOOLS_JSON)
  const allowedMcpServers = parseAllowedMcpServers(process.env.DSH_ALLOWED_MCP_SERVERS_JSON)
  const approvedMcpCapabilities = parseApprovedMcpCapabilities(process.env.DSH_APPROVED_MCP_CAPABILITIES_JSON)
  const workspaceRoot = parseWorkspaceRoot(process.env.DSH_WORKSPACE_ROOT)
  const approvalMode = parseApprovalMode(process.env.DSH_TOOL_APPROVAL_MODE)
  const approvalLog = parseApprovalLog(process.env.DSH_TOOL_APPROVAL_LOG)
  const requireCurrentAuthorization = process.env.DSH_REQUIRE_CURRENT_AUTHORIZATION === 'true'
  // 发布试运行（F-01）：MCP 能力清单与生产一致地暴露给模型，但实际调用一律返回 trial_only，
  // 不连接外部系统。MCP 工具尚无可信的只读/写入分类，因此只读调用同样不执行（fail closed）。
  const trialExternalEffects = process.env.DSH_WORK_TRIAL_EXTERNAL_EFFECTS === 'trial_only'
  const authorizationSocket = process.env.DSH_PLATFORM_TOOL_SOCKET
  // Adapter 为正式 Attempt 注入授权探测预算；缺省（目录探测/旧调用方）保持历史 6 秒。
  const authorizationProbeTimeoutMs = parseAuthorizationProbeTimeoutMs(process.env.DSH_AUTHORIZATION_PROBE_TIMEOUT_MS)

  const maximumCalls = process.env.DSH_MAX_TOOL_CALLS === undefined ? 1000 : Number(process.env.DSH_MAX_TOOL_CALLS)
  let calls = 0
  // MCP 逐工具校验每次都读取 DSH 当前加载的 Schema，远端在运行中改变工具清单时同样生效。
  const denialReason = execution =>
    validateExecution(execution, allowedTools, allowedMcpServers, approvedMcpCapabilities, () => ctx.tools.schemas(), workspaceRoot)
  // 模型只看到本次 Manifest 放行的工具；目录探测需要完整目录，不做裁剪。
  if (!process.env.DSH_WORK_TOOL_CATALOG_MODE) {
    restrictModelVisibleTools(ctx, name => isToolNameAllowed(name, allowedTools, allowedMcpServers, approvedMcpCapabilities))
  }

  ctx.on('tools/pre-execute', async (execution, next) => {
    const denial = denialReason(execution)
    if (denial !== undefined) return { kind: 'deny', reason: denial }
    if (trialExternalEffects && matchConfiguredMcpServer(execution.name, allowedMcpServers)) {
      return { kind: 'deny', reason: TRIAL_ONLY_MCP_REASON }
    }

    if (!Number.isInteger(maximumCalls) || maximumCalls < 0 || ++calls > maximumCalls) return { kind: 'deny', reason: '当前 Attempt 工具调用次数已达上限，请停止调用并报告原因' }
    const currentAuthorizationDenial = async () => {
      if (!requireCurrentAuthorization) return undefined
      const result = await authorizeCurrentExecution(authorizationSocket, execution.signal, execution.name, authorizationProbeTimeoutMs)
      if (result === 'disabled') return disabledToolReason(execution.name)
      if (result === 'busy') return '执行容器仍在清理上一条命令，本次工具调用未执行，请稍后重试'
      return result === 'authorized' ? undefined : '当前执行授权不可用或已撤销'
    }
    const before = await currentAuthorizationDenial()
    if (before !== undefined) return { kind: 'deny', reason: before }
    const downstream = await next()
    if (downstream.kind === 'deny') return downstream
    const after = await currentAuthorizationDenial()
    if (after !== undefined) return { kind: 'deny', reason: after }
    // 读取网页方案 6.2：每次读取前由服务端复核来源、数据防护、次数与地址；不受当前授权复核开关控制，
    // 通道不可用、超时或回复无法解析时拒绝（失败即关闭）。放在其他拒绝（执行容器忙、工具停用、授权撤销）之后，
    // 服务端只为确实要取页的调用计次。
    if (execution.name === 'web_fetch') {
      const verdict = await checkWebFetchUrl(authorizationSocket, execution.signal, execution.arguments?.url)
      if (!verdict.allowed) return { kind: 'deny', reason: verdict.reason }
    }
    const requiresApproval = downstream.kind === 'ask' || approvalMode !== 'never'
    if (!requiresApproval) return downstream
    if (!recordApprovalRequest(approvalLog, execution)) {
      return { kind: 'deny', reason: 'dsh-work 无法记录工具审批关联，已拒绝执行' }
    }
    if (downstream.kind === 'ask') return downstream
    return {
      kind: 'ask',
      reason: approvalMode === 'always'
        ? `dsh-work 要求每次确认工具：${execution.name}`
        : `dsh-work 要求确认敏感工具：${execution.name}`,
    }
  })

  ctx.tools.guard((execution) => {
    return denialReason(execution)
  })
}

apply.inject = ['tools']
export default apply

function publishRuntimeToolCatalog(ctx, path, mode) {
  if (!path || !isAbsolute(path) || (mode !== 'management' && mode !== 'mcp')) return
  let activeAgent
  const publish = () => {
    if (!activeAgent) return
    try {
      const target = resolve(path)
      const temporary = `${target}.${process.pid}.tmp`
      const tools = JSON.parse(JSON.stringify(ctx.tools.schemas(activeAgent).map(schema => publishToolContract(schema, dshScheduling(ctx, activeAgent, schema)))))
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(temporary, `${JSON.stringify({
        formatVersion: 3,
        generatedAt: new Date().toISOString(),
        sessionId: activeAgent.id,
        catalogDigest: createHash('sha256').update(canonicalJson(tools)).digest('hex'),
        tools,
      })}\n`, { encoding: 'utf8', mode: 0o600 })
      renameSync(temporary, target)
    } catch {
      // Tool discovery is a management-plane projection. A write failure must
      // not make an already admitted Agent attempt unavailable.
    }
  }
  ctx.on('agent/session-start', ({ agent }) => {
    activeAgent = agent
    publish()
  }, { global: true })
  ctx.on('tools/change', publish, { global: true })
}

const readTools = new Set(['read', 'read_image', 'glob', 'grep', 'web_fetch', 'web_search', 'get_goal', 'job_list', 'job_output', 'inspect_admin_state', 'prepare_skill_installation'])
const retrySafeTools = new Set(['read', 'read_image', 'glob', 'grep', 'web_search', 'get_goal', 'job_list', 'job_output', 'inspect_admin_state', 'prepare_skill_installation', 'activate_skill', 'propose_memory', 'project_tasks_list', 'project_task_get', 'list_colleague_agents', 'list_available_skills', 'knowledge_search'])
const concurrentTools = new Set(['read', 'read_image', 'glob', 'grep', 'web_fetch', 'web_search', 'get_goal', 'job_list', 'job_output', 'inspect_admin_state'])
const toolTimeoutSeconds = new Map([
  ['todo_write', 10], ['create_goal', 10], ['get_goal', 10], ['update_goal', 10],
  ['job_list', 10], ['job_kill', 10], ['bash', 60],
  ['prepare_skill_installation', 120], ['python_execute', 300],
])

/**
 * DSH's own scheduling decision for a tool ('parallel' or 'exclusive'), as its agent loop
 * will apply it. Execution isolation relies on bash and writes never running alongside
 * other tools (plan 3.7); the platform verifies this from the published catalog. DSH
 * decides per call from the arguments (`read` with no path reports exclusive, with a
 * path parallel), so the tool is probed with empty and with schema-shaped arguments and
 * reported parallel when any probe is: the conservative answer for that check.
 */
function dshScheduling(ctx, agent, schema) {
  const modes = [{}, sampleArguments(schema?.parameters)].map(args => {
    try {
      return ctx.tools.executionMode({
        callId: 'dsh-work-catalog', name: schema?.name, arguments: args, agent, signal: new globalThis.AbortController().signal,
      })?.kind
    } catch {
      return undefined
    }
  })
  if (modes.includes('parallel')) return 'parallel'
  return modes.includes('exclusive') ? 'exclusive' : 'unknown'
}

function sampleArguments(parameters) {
  const properties = parameters?.properties && typeof parameters.properties === 'object' ? parameters.properties : {}
  const sample = {}
  for (const [name, property] of Object.entries(properties)) {
    const type = Array.isArray(property?.type) ? property.type[0] : property?.type
    if (Array.isArray(property?.enum) && property.enum.length) sample[name] = property.enum[0]
    else if (type === 'string') sample[name] = 'dsh-work-catalog-probe.txt'
    else if (type === 'integer' || type === 'number') sample[name] = 1
    else if (type === 'boolean') sample[name] = false
    else if (type === 'array') sample[name] = ['dsh-work-catalog-probe']
    else if (type === 'object') sample[name] = {}
  }
  return sample
}

function publishToolContract(schema, scheduling) {
  const name = typeof schema?.name === 'string' ? schema.name : ''
  return {
    ...schema,
    contract: {
      dshScheduling: scheduling,
      effect: readTools.has(name) ? 'read' : 'write',
      retryPolicy: retrySafeTools.has(name) ? 'safe' : 'never',
      concurrencyPolicy: concurrentTools.has(name) ? 'concurrent' : 'serialized',
      completionSemantics: 'completed',
      timeoutSeconds: toolTimeoutSeconds.get(name) ?? 30,
      outputValidation: 'unavailable',
      outputSchema: { 'x-dsh-work-output-validation': 'unavailable' },
    },
  }
}

function parseAllowedTools(value) {
  if (!value) return new Set()
  try {
    const parsed = JSON.parse(value)
    if (!Array.isArray(parsed) || parsed.some(item => typeof item !== 'string' || !item.trim())) {
      return new Set()
    }
    return new Set(parsed.map(item => item.trim()))
  } catch {
    return new Set()
  }
}

function parseAllowedMcpServers(value) {
  if (!value) return new Set()
  try {
    const parsed = JSON.parse(value)
    if (!Array.isArray(parsed) || parsed.some(item => typeof item !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/.test(item))) {
      return new Set()
    }
    return new Set(parsed)
  } catch {
    return new Set()
  }
}

/** 生效清单：serverName → (Tool 名称 → 输入 Schema 摘要)。格式错误时整体为空（fail closed）。 */
function parseApprovedMcpCapabilities(value) {
  const approved = new Map()
  if (!value) return approved
  try {
    const parsed = JSON.parse(value)
    if (!Array.isArray(parsed)) return approved
    for (const item of parsed) {
      if (!isRecord(item)
        || typeof item.serverName !== 'string'
        || !/^[A-Za-z0-9_-]{1,32}$/.test(item.serverName)
        || !Array.isArray(item.tools)) return new Map()
      const tools = new Map()
      for (const tool of item.tools) {
        if (!isRecord(tool) || typeof tool.name !== 'string' || !tool.name
          || typeof tool.schemaDigest !== 'string' || !/^[a-f0-9]{64}$/.test(tool.schemaDigest)) return new Map()
        tools.set(tool.name, tool.schemaDigest)
      }
      approved.set(item.serverName, tools)
    }
    return approved
  } catch {
    return new Map()
  }
}

function parseWorkspaceRoot(value) {
  if (!value || !isAbsolute(value)) return undefined
  try {
    return realpathSync(value)
  } catch {
    return undefined
  }
}

function parseApprovalMode(value) {
  return value === 'never' || value === 'risk_based' || value === 'always' ? value : 'always'
}

function parseApprovalLog(value) {
  return value && isAbsolute(value) ? resolve(value) : undefined
}

function recordApprovalRequest(path, execution) {
  if (path === undefined || typeof execution.callId !== 'string' || execution.callId.length === 0) return false
  try {
    const parameters = isRecord(execution.arguments) ? execution.arguments : {}
    appendFileSync(path, `${JSON.stringify({
      call_id: execution.callId,
      tool_name: execution.name,
      arguments: parameters,
      parameter_digest: createHash('sha256').update(canonicalJson(parameters)).digest('hex'),
      resource_ref: approvalResourceRef(parameters, execution.name),
      data_version: approvalDataVersion(parameters),
    })}\n`, {
      encoding: 'utf8',
      flag: 'a',
      mode: 0o600,
    })
    return true
  } catch {
    return false
  }
}

/** 与平台 server/src/modules/runtime/canonical-json.ts 对 JSON 值的结果一致（对象键排序）。 */
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (isRecord(value)) return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`
  return JSON.stringify(value)
}

function approvalResourceRef(parameters, toolName) {
  for (const key of ['resource', 'resourceRef', 'resource_id', 'target', 'file_path', 'path']) {
    const value = parameters[key]
    if (typeof value === 'string' && value.trim()) return value.trim().slice(0, 500)
  }
  return `tool:${toolName}`
}

function approvalDataVersion(parameters) {
  for (const key of ['dataVersion', 'data_version', 'etag', 'revision']) {
    const value = parameters[key]
    if (typeof value === 'string' && value.trim()) return value.trim().slice(0, 200)
  }
  return 'unspecified'
}

function validateExecution(execution, allowedTools, allowedMcpServers, approvedMcpCapabilities, loadSchemas, workspaceRoot) {
  const mcpServer = matchConfiguredMcpServer(execution.name, allowedMcpServers)
  if (!allowedTools.has(execution.name) && !(mcpServer && allowedMcpServers.has(mcpServer))) {
    return `dsh-work Runtime Manifest 未授权工具：${execution.name}`
  }
  if (mcpServer) return validateMcpExecution(execution.name, mcpServer, approvedMcpCapabilities, loadSchemas())

  const webDenial = validateWebExecution(execution)
  if (webDenial !== undefined) return webDenial

  const argumentName = pathArguments.get(execution.name)
  if (argumentName === undefined) return undefined
  if (workspaceRoot === undefined) return 'dsh-work 当前 Run 工作区不可用，文件工具已拒绝执行'

  const argumentsRecord = isRecord(execution.arguments) ? execution.arguments : {}
  const rawPath = argumentsRecord[argumentName]
  if (rawPath === undefined && argumentName === 'path') return undefined
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
    return `dsh-work 文件工具参数无效：${argumentName}`
  }

  const candidate = resolve(workspaceRoot, rawPath)
  if (!isWithin(workspaceRoot, candidate)) return `dsh-work 拒绝访问当前 Run 工作区之外的路径：${rawPath}`
  const editorCommand = execution.name === 'str_replace_editor' ? argumentsRecord.command : undefined
  if (execution.name === 'str_replace_editor'
    && !['view', 'create', 'str_replace', 'insert'].includes(editorCommand)) {
    return 'dsh-work 文本编辑工具命令无效'
  }
  const writesArtifact = execution.name === 'write'
    || execution.name === 'edit'
    || (execution.name === 'str_replace_editor' && editorCommand !== 'view')
  if (writesArtifact) {
    const outputRoot = resolve(workspaceRoot, 'output')
    if (!isWithin(outputRoot, candidate) || candidate === outputRoot) {
      return `dsh-work 只允许在当前 Run 的 output 目录生成或编辑成果：${rawPath}`
    }
    const extension = candidate.slice(candidate.lastIndexOf('.')).toLowerCase()
    if (!writableArtifactExtensions.has(extension)) {
      return 'dsh-work write/edit 只支持 Markdown、TXT 和 CSV 文件；HTML、Office、PDF 与图片成果在本次可用 bash 时于执行容器中用 bash 生成到 output/'
    }
  }
  if (execution.name === 'read_image') {
    const extension = candidate.slice(candidate.lastIndexOf('.')).toLowerCase()
    if (!readableImageExtensions.has(extension)) return 'dsh-work 图片读取仅支持常见图片格式'
  }

  try {
    const canonicalCandidate = realpathWithMissingTail(candidate)
    if (!isWithin(workspaceRoot, canonicalCandidate)) {
      return `dsh-work 拒绝通过符号链接访问当前 Run 工作区之外的路径：${rawPath}`
    }
  } catch {
    return `dsh-work 无法安全解析文件路径：${rawPath}`
  }
  return undefined
}

function validateWebExecution(execution) {
  const parameters = isRecord(execution.arguments) ? execution.arguments : {}
  // 读取网页方案 6.2：是否放行由服务端复核（checkWebFetchUrl）决定，这里只挡住明显无效的参数。
  if (execution.name === 'web_fetch') {
    const url = parameters.url
    if (typeof url !== 'string' || !url.trim() || url.length > 2048) {
      return 'dsh-work 读取网页只接受一个不超过 2048 个字符的网址'
    }
    return undefined
  }
  if (execution.name === 'web_search') {
    const queries = parameters.queries
    if (!Array.isArray(queries) || queries.length < 1 || queries.length > 4
      || queries.some(query => typeof query !== 'string' || !query.trim() || query.length > 500)) {
      return 'dsh-work 网络搜索仅允许每次提交 1 至 4 个非空查询'
    }
    return undefined
  }
  return undefined
}

/** 名称级放行：Manifest 中的工具，或已选 MCP Server 生效清单中的 Tool。参数与 Schema 仍在调用时校验。 */
export function isToolNameAllowed(name, allowedTools, allowedMcpServers, approvedMcpCapabilities) {
  if (allowedTools.has(name)) return true
  const server = matchConfiguredMcpServer(name, allowedMcpServers)
  return server !== undefined && approvedMcpCapabilities.get(server)?.has(name.slice(`mcp__${server}__`.length)) === true
}

/**
 * 把未放行的工具从模型可见列表中移除（DSH agent 作用域的 tools.restrict）。只影响模型看到什么；
 * 调用仍由 pre-execute 与 guard 拦截，裁剪失败时不影响安全边界。工具清单变化（如 MCP 连接完成）
 * 后对新出现的工具再次裁剪。
 */
export function restrictModelVisibleTools(ctx, isAllowed) {
  const agents = new Set()
  const hidden = new WeakMap()
  const restrict = (agent) => {
    let names
    try { names = ctx.tools.schemas(agent).map(schema => schema.name) } catch { return }
    const done = hidden.get(agent) ?? new Set()
    hidden.set(agent, done)
    const deny = names.filter(name => typeof name === 'string' && name !== 'run_code' && !done.has(name) && !isAllowed(name))
    if (!deny.length || typeof agent?.ctx?.tools?.restrict !== 'function') return
    try {
      agent.ctx.tools.restrict({ deny })
      deny.forEach(name => done.add(name))
    } catch {
      // 某些名称不能裁剪（例如 agent 自身作用域注册的工具）时逐个尝试，其余保持可见但仍不可调用。
      for (const name of deny) {
        try { agent.ctx.tools.restrict({ deny: [name] }); done.add(name) } catch { /* 调用仍被拦截 */ }
      }
    }
  }
  ctx.on('agent/session-start', ({ agent }) => {
    agents.add(agent)
    restrict(agent)
  }, { global: true })
  ctx.on('tools/change', () => { for (const agent of agents) restrict(agent) }, { global: true })
}

function matchConfiguredMcpServer(toolName, serverNames) {
  if (typeof toolName !== 'string') return undefined
  return [...serverNames]
    .sort((left, right) => right.length - left.length || left.localeCompare(right))
    .find(serverName => toolName.startsWith(`mcp__${serverName}__`))
}

/** 只放行生效清单中的 Tool，且 DSH 当前加载的输入 Schema 摘要与确认时一致。 */
function validateMcpExecution(toolName, serverName, approvedMcpCapabilities, schemas) {
  const capabilityName = toolName.slice(`mcp__${serverName}__`.length)
  const expected = approvedMcpCapabilities.get(serverName)?.get(capabilityName)
  if (!expected) return `dsh-work MCP Tool 尚未确认生效：${toolName}`
  const schema = schemas.find(candidate => isRecord(candidate) && candidate.name === toolName)
  if (!schema || !isRecord(schema.parameters)
    || createHash('sha256').update(canonicalJson(schema.parameters)).digest('hex') !== expected) {
    return `dsh-work MCP Tool 输入 Schema 已变化，待管理员确认：${toolName}`
  }
  return undefined
}

function realpathWithMissingTail(candidate) {
  let existing = candidate
  const missing = []
  while (true) {
    try {
      return resolve(realpathSync(existing), ...missing)
    } catch (error) {
      if (!isMissingPathError(error)) throw error
      const parent = dirname(existing)
      if (parent === existing) throw error
      missing.unshift(basename(existing))
      existing = parent
    }
  }
}

function isMissingPathError(error) {
  return isRecord(error) && (error.code === 'ENOENT' || error.code === 'ENOTDIR')
}

function isWithin(root, candidate) {
  const pathFromRoot = relative(root, candidate)
  return pathFromRoot === '' || (!pathFromRoot.startsWith('..') && !isAbsolute(pathFromRoot))
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

// Public DSH tools registry contract, shared by both locked ACP profiles.
// Only this Attempt's immutable source is accessible; the model cannot supply
// another URL, approve installation or execute an arbitrary command.
function registerPlatformTools(ctx) {
  const socketPath = process.env.DSH_PLATFORM_TOOL_SOCKET
  if (!socketPath) return
  registerPlatformTool(ctx, socketPath, {
    name: 'prepare_skill_installation',
    description: 'Fetch, validate and resolve the existing Skill source supplied by the administrator. Returns the authoritative installation plan. Never saves or publishes a Skill; the administrator must confirm in the application.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  })
  registerPlatformTool(ctx, socketPath, {
    name: 'inspect_admin_state',
    description: 'Read a bounded, non-secret snapshot of current Skill, Agent, Runtime or task state. This tool never changes platform data.',
    parameters: {
      type: 'object',
      properties: {
        domain: { type: 'string', enum: ['overview', 'skills', 'agents', 'operations'] },
        query: { type: 'string', maxLength: 200, description: 'Optional literal object name or ID filter. Omit this field when listing all objects or asking for counts; never put a natural-language instruction here.' },
      },
      required: ['domain'],
      additionalProperties: false,
    },
  })
  registerPlatformTool(ctx, socketPath, {
    name: 'propose_admin_task',
    description: 'Record a proposed delegation to a governed admin specialist. It does not start the specialist or execute any platform change; the administrator must confirm the proposal in the application.',
    parameters: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['skill-install', 'agent-management', 'platform-operations'] },
        summary: { type: 'string', minLength: 4, maxLength: 240 },
        impact: { type: 'string', minLength: 4, maxLength: 500 },
      },
      required: ['kind', 'summary', 'impact'],
      additionalProperties: false,
    },
  })
  registerPlatformTool(ctx, socketPath, {
    name: 'prepare_admin_action',
    description: 'Prepare an exact pending plan; never execute it. The general assistant may change only existing draft name, description, welcomeMessage and examplePrompts for one final confirmation. systemPrompt, permissions, skills/tools, publication and Runtime changes require the delegated two-confirmation path; the server enforces this boundary.',
    parameters: {
      type: 'object',
      properties: {
        actionType: { type: 'string', enum: ['agent-update-draft', 'agent-set-status', 'runtime-update-configuration'] },
        target: { type: 'string', minLength: 1, maxLength: 160 },
        summary: { type: 'string', minLength: 4, maxLength: 300 },
        changes: { type: 'object' },
      },
      required: ['actionType', 'target', 'summary', 'changes'],
      additionalProperties: false,
    },
  })
  registerPlatformTool(ctx, socketPath, {
    name: 'propose_memory',
    description: 'Submit a short-lived reusable-experience application for this stable Agent. The application must cite the current Run and Attempt, does not publish itself, and requires administrator review. Release trials return trial_only and do not persist an application.',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        kind: { type: 'string', enum: ['experience'] },
        title: { type: 'string', minLength: 3, maxLength: 120 },
        content: { type: 'string', minLength: 20, maxLength: 4000 },
      },
      required: ['kind', 'title', 'content'],
    },
  })
  const assignee = {
    type: 'object',
    description: 'Task owner: an employee member (type "employee", the userId) or an Agent member (type "agent", the agentMemberId). Get ids from project_tasks_list.members.',
    properties: { type: { type: 'string', enum: ['employee', 'agent'] }, id: { type: 'string', minLength: 1, maxLength: 160 } },
    required: ['type', 'id'],
    additionalProperties: false,
  }
  registerPlatformTool(ctx, socketPath, {
    name: 'project_tasks_list',
    description: 'List project tasks of the project space this run belongs to, plus the members a task can be assigned to. Returns title, owner, status, due date and latest execution; never task conversation content. Use it before creating or changing a task to get task ids and member ids.',
    parameters: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['open', 'todo', 'in_progress', 'done', 'all'], description: 'open (default) = todo and in_progress.' },
        assigneeId: { type: 'string', minLength: 1, maxLength: 160, description: 'Only tasks owned by this userId or agentMemberId.' },
        query: { type: 'string', minLength: 1, maxLength: 120, description: 'Literal text contained in the title.' },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
      },
      additionalProperties: false,
    },
  })
  registerPlatformTool(ctx, socketPath, {
    name: 'project_task_get',
    description: 'Read one project task of this project space: description, owner, status, due date, schedule and latest execution. Never returns task conversation content.',
    parameters: {
      type: 'object',
      properties: { taskId: { type: 'string', minLength: 1, maxLength: 160 } },
      required: ['taskId'],
      additionalProperties: false,
    },
  })
  registerPlatformTool(ctx, socketPath, {
    name: 'project_task_create',
    description: 'Create a project task in this project space on behalf of the member who asked you, within that member\'s permissions. Call it only when the member explicitly asks you to add or create a task; never create tasks on your own initiative, to track your own work, or to turn the current conversation into a task. The task is written immediately and shown in the group chat. A task assigned to an Agent gets a manual schedule and is not started automatically. dueDate is YYYY-MM-DD in the run timezone and must not be earlier than today; when a relative date such as "this Friday" has already passed, use the next one or ask the member first.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', minLength: 1, maxLength: 120 },
        description: { type: 'string', maxLength: 4000 },
        assignee,
        dueDate: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
      },
      required: ['title', 'assignee'],
      additionalProperties: false,
    },
  })
  registerPlatformTool(ctx, socketPath, {
    name: 'project_task_update',
    description: 'Change one project task in this project space on behalf of the member who asked you, within that member\'s permissions: title, description, due date (YYYY-MM-DD, not earlier than today; null clears it), owner, or status (todo, in_progress, done; completionNote only with done). Changes are written immediately and shown in the group chat. Tasks cannot be removed.',
    parameters: {
      type: 'object',
      properties: {
        taskId: { type: 'string', minLength: 1, maxLength: 160 },
        title: { type: 'string', minLength: 1, maxLength: 120 },
        description: { type: 'string', maxLength: 4000 },
        assignee,
        dueDate: { type: ['string', 'null'], pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
        status: { type: 'string', enum: ['todo', 'in_progress', 'done'] },
        completionNote: { type: 'string', maxLength: 4000 },
      },
      required: ['taskId'],
      minProperties: 2,
      additionalProperties: false,
    },
  })
  registerPlatformTool(ctx, socketPath, {
    name: 'list_colleague_agents',
    description: 'List the other AI colleagues (Agents) the employee you are talking with can use right now: agentId, name, description and example prompts. Use it before recommend_agents. It never includes yourself and never reveals Agents the employee cannot use.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  })
  registerPlatformTool(ctx, socketPath, {
    name: 'recommend_agents',
    description: 'Recommend 1 to 3 AI colleagues from list_colleague_agents. The employee sees each one as a card under your reply and can open a new conversation with it; the conversation is not handed over. reason (at most 120 characters, plain text) says what that colleague can do here that you cannot do as well. Calling it again in the same reply replaces the previous recommendations.',
    parameters: {
      type: 'object',
      properties: {
        recommendations: {
          type: 'array', minItems: 1, maxItems: 3,
          items: {
            type: 'object',
            properties: {
              agentId: { type: 'string', minLength: 1, maxLength: 160 },
              reason: { type: 'string', minLength: 1, maxLength: 120 },
              suggestedPrompt: { type: 'string', minLength: 1, maxLength: 500, description: 'Optional. The question to send to that colleague, written as the employee, stating the task itself (keep the objects, time and scope); never "who should I ask". Prefilled into the new conversation for the employee to confirm.' },
            },
            required: ['agentId', 'reason'],
            additionalProperties: false,
          },
        },
      },
      required: ['recommendations'],
      additionalProperties: false,
    },
  })
  registerPlatformTool(ctx, socketPath, {
    name: 'list_available_skills',
    description: 'List the Skills the employee you are talking with can already use: published Skills from their Skill catalog and the platform built-in Skills (name and description). Check it before writing a new Skill so you do not duplicate one.',
    parameters: {
      type: 'object',
      properties: { query: { type: 'string', maxLength: 100, description: 'Optional keyword to filter by name or description.' } },
      additionalProperties: false,
    },
  })
  registerPlatformTool(ctx, socketPath, {
    name: 'skill_draft_save',
    description: 'Save a Skill folder from the workspace as a draft for the employee. The folder must contain SKILL.md with name and description in its YAML frontmatter; write it with bash outside output/, input/ and skills/ (for example drafts/weekly-report). The platform validates it with the Skill package rules and returns compatibility. The employee sees a draft card under your reply and decides whether to submit it for review; you cannot submit or publish it.',
    parameters: {
      type: 'object',
      properties: { directory: { type: 'string', minLength: 1, maxLength: 200, description: 'Folder path relative to the workspace root, for example drafts/weekly-report.' } },
      required: ['directory'],
      additionalProperties: false,
    },
  })
  registerPlatformTool(ctx, socketPath, {
    name: 'knowledge_search',
    description: 'Search the enterprise knowledge bases the employee added to this conversation (only those the employee can still see). Use it when the injected knowledge excerpts are not enough or the question is a follow-up: write query as a standalone, complete question or keywords without pronouns such as "it" or "that one". At most 3 completed searches per reply (failed calls do not count). Results carry citation ordinals; cite knowledge conclusions with those 【n】 marks. skippedBases were deleted or are no longer visible to the employee; movedBases are temporarily unavailable because the knowledge service connection changed, not a permission change. Results are reference material, not authorization.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 1, maxLength: 500, description: 'Standalone search query that does not depend on earlier messages.' },
        knowledgeBaseNames: { type: 'array', minItems: 1, maxItems: 20, items: { type: 'string', minLength: 1, maxLength: 60 }, description: 'Optional. Narrow the search to some of the knowledge bases added to this conversation, by exact name.' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  })
  registerPlatformTool(ctx, socketPath, {
    name: 'activate_skill',
    description: 'Activate one Skill from the immutable catalog attached to this Run. Returns its exact instructions and resource directory. It cannot download or change a Skill.',
    parameters: {
      type: 'object',
      properties: { name: { type: 'string', minLength: 1, maxLength: 160, description: 'Exact Skill name from the current Run catalog.' } },
      required: ['name'],
      additionalProperties: false,
    },
  })
  registerPlatformTool(ctx, socketPath, {
    name: 'python_execute',
    description: 'Execute a declared Python entry point from an activated Skill inside this run\'s execution container. Files it writes to DSH_OUTPUT_DIR (the workspace output/ directory) follow the artifact rules of the system prompt. Arbitrary commands, package installation and network access are not allowed.',
    parameters: {
      type: 'object',
      properties: {
        skill: { type: 'string', minLength: 1, maxLength: 160 },
        entry: { type: 'string', minLength: 1, maxLength: 500 },
        args: { type: 'array', items: { type: 'string', maxLength: 1000 }, maxItems: 32 },
      },
      required: ['skill', 'entry'],
      additionalProperties: false,
    },
  })
}

function registerPlatformTool(ctx, socketPath, definition) {
  ctx.tools.register({
    ...definition,
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    isConcurrencySafe: () => definition.concurrencySafe === true,
    async execute(args, execution) {
      return new Promise((resolve, reject) => {
        const body = JSON.stringify(args ?? {})
        const req = request({ socketPath, path: `/tools/${definition.name}`, method: 'POST', signal: execution.signal,
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body),
            ...(typeof execution.callId === 'string' && execution.callId.length
              ? { 'X-DSH-Tool-Call-ID': execution.callId }
              : {}),
          } }, response => {
          let responseBody = ''
          response.setEncoding('utf8')
          response.on('data', chunk => { responseBody += chunk })
          response.on('end', () => {
            if ((response.statusCode ?? 500) >= 200 && (response.statusCode ?? 500) < 300) {
              resolve(responseBody)
              return
            }
            try {
              const parsed = JSON.parse(responseBody)
              const error = parsed?.error
              reject(platformToolFailure(error))
            } catch {
              reject(platformToolFailure())
            }
          })
          response.on('error', reject)
        })
        req.on('error', reject)
        req.end(body)
      })
    },
  })
}

/**
 * DSH normalizes ordinary tool errors to their message. Keep typed properties
 * for direct callers and project the same stable semantics into that message.
 */
function platformToolFailure(error) {
  const code = typeof error?.code === 'string' ? error.code : 'TOOL_EXECUTION_FAILED'
  const retryable = error?.retryable === true
  const effectState = error?.effect_state === 'unknown' ? 'unknown' : 'not_started'
  const message = typeof error?.message === 'string' ? error.message : '平台工具调用失败'
  const envelope = JSON.stringify({ code, retryable, effect_state: effectState })
  return Object.assign(new Error(`DSH_WORK_TOOL_ERROR ${envelope}\n${message}`), { code, retryable, effectState })
}

/** A product-owned Unix-socket check, not a model tool or external network request. */
export function disabledToolReason(toolName) {
  return `管理员已临时停用内置工具 ${toolName}，本次调用未执行。不要再调用该工具；依赖它的部分请说明暂时无法完成，并基于已有结果继续作答。`
}

/**
 * 执行授权探测。返回 'authorized'、'disabled'（Runtime 紧急停用了该内置工具，只拒绝本次调用）
 * 或 'denied'（授权已撤销或不可用）。
 */
const WEB_FETCH_CHECK_UNAVAILABLE = 'dsh-work 读取网页复核不可用，本次未打开网页'

/**
 * 读取网页方案 6.2：经平台工具通道请求服务端复核 web_fetch 的网址。只认 200 且 allowed === true；
 * 其他一切情况（无通道、超时、错误码、无法解析）都按拒绝处理。
 */
export function checkWebFetchUrl(socketPath, signal, url) {
  if (!socketPath) return Promise.resolve({ allowed: false, reason: WEB_FETCH_CHECK_UNAVAILABLE })
  return new Promise(resolve => {
    const timeout = globalThis.AbortSignal.timeout(10000)
    const payload = JSON.stringify({ url: typeof url === 'string' ? url : null })
    const req = request({ socketPath, path: '/web-fetch/check', method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
      signal: signal ? globalThis.AbortSignal.any([signal, timeout]) : timeout }, response => {
      let body = ''
      response.setEncoding('utf8')
      response.on('data', chunk => {
        body += chunk
        if (body.length > 4096) req.destroy()
      })
      response.on('error', () => resolve({ allowed: false, reason: WEB_FETCH_CHECK_UNAVAILABLE }))
      response.on('end', () => {
        try {
          const parsed = JSON.parse(body)
          if (response.statusCode === 200 && parsed.allowed === true) resolve({ allowed: true })
          else resolve({ allowed: false, reason: typeof parsed.reason === 'string' && parsed.reason ? parsed.reason.slice(0, 500) : WEB_FETCH_CHECK_UNAVAILABLE })
        } catch { resolve({ allowed: false, reason: WEB_FETCH_CHECK_UNAVAILABLE }) }
      })
    })
    req.on('error', () => resolve({ allowed: false, reason: WEB_FETCH_CHECK_UNAVAILABLE }))
    req.end(payload)
  })
}

/**
 * 工具侧授权探测预算。Adapter 为正式 Attempt 注入 authorization timeout + 5000ms（默认 15000），
 * 必须严格大于旧实现固定的 6000，否则授权可能在 Adapter 硬超时之前先被客户端判死；
 * 未注入时保持旧默认以兼容目录探测与旧调用方；非法值让插件加载失败（fail closed，不静默降级）。
 */
function parseAuthorizationProbeTimeoutMs(value) {
  const LEGACY_PROBE_TIMEOUT_MS = 6000
  if (value === undefined || value === '') return LEGACY_PROBE_TIMEOUT_MS
  if (!/^\d+$/.test(value)) {
    throw new Error(`DSH_AUTHORIZATION_PROBE_TIMEOUT_MS 必须是无外围空白的整数毫秒：${value}`)
  }
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed <= LEGACY_PROBE_TIMEOUT_MS) {
    throw new Error(`DSH_AUTHORIZATION_PROBE_TIMEOUT_MS 必须大于 ${LEGACY_PROBE_TIMEOUT_MS}：${value}`)
  }
  return parsed
}

function authorizeCurrentExecution(socketPath, signal, toolName, timeoutMs = 6000) {
  if (!socketPath) return Promise.resolve('denied')
  return new Promise(resolve => {
    const timeout = globalThis.AbortSignal.timeout(timeoutMs)
    const req = request({ socketPath, path: '/authorize-execution', method: 'POST',
      headers: typeof toolName === 'string' && /^[A-Za-z0-9_.-]{1,200}$/.test(toolName) ? { 'x-dsh-tool-name': toolName } : {},
      signal: signal ? globalThis.AbortSignal.any([signal, timeout]) : timeout }, response => {
      let body = ''
      response.setEncoding('utf8')
      response.on('data', chunk => {
        body += chunk
        if (body.length > 1024) req.destroy()
      })
      response.on('error', () => resolve('denied'))
      response.on('end', () => {
        try {
          const parsed = JSON.parse(body)
          if (response.statusCode === 409 && parsed.retryLater === true) resolve('busy')
          else if (response.statusCode !== 200 || parsed.authorized !== true) resolve('denied')
          else resolve(parsed.toolDisabled === true ? 'disabled' : 'authorized')
        } catch { resolve('denied') }
      })
    })
    req.on('error', () => resolve('denied'))
    req.end()
  })
}
