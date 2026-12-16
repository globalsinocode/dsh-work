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
  registerDelegateTask(ctx)
  publishRuntimeToolCatalog(
    ctx,
    process.env.DSH_TOOL_CATALOG_PATH,
    process.env.DSH_WORK_TOOL_CATALOG_MODE,
  )
  const allowedTools = parseAllowedTools(process.env.DSH_ALLOWED_TOOLS_JSON)
  const allowedMcpServers = parseAllowedMcpServers(process.env.DSH_ALLOWED_MCP_SERVERS_JSON)
  const approvedMcpCapabilities = parseApprovedMcpCapabilities(process.env.DSH_APPROVED_MCP_CAPABILITIES_JSON)
  // 员工个人授权的服务（MCP 员工个人授权方案 UA5）：全部工具放行；格式错误时只拒绝这些服务。
  const unrestrictedMcpServers = parseUnrestrictedMcpServers(process.env.DSH_UNRESTRICTED_MCP_SERVERS_JSON, allowedMcpServers)
  watchMcpStartup(ctx, {
    path: process.env.DSH_WORK_MCP_STARTUP_PATH,
    timeoutMs: Number(process.env.DSH_WORK_MCP_STARTUP_TIMEOUT_MS),
    servers: allowedMcpServers,
    unrestricted: unrestrictedMcpServers,
  })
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
    validateExecution(execution, allowedTools, allowedMcpServers, approvedMcpCapabilities, () => ctx.tools.schemas(), workspaceRoot, unrestrictedMcpServers)
  // 模型只看到本次 Manifest 放行的工具；目录探测需要完整目录，不做裁剪。
  if (!process.env.DSH_WORK_TOOL_CATALOG_MODE) {
    restrictModelVisibleTools(ctx, name => isToolNameAllowed(name, allowedTools, allowedMcpServers, approvedMcpCapabilities, unrestrictedMcpServers))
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

const MCP_CLIENT_PLUGIN = '@deepseek-ai/dsh-mcp-client'
// Cordis 的 FiberState 是 const enum，没有运行时对象（DSH 自己也用数值镜像）。
const FIBER_ACTIVE = 2
const FIBER_FAILED = 3
const MCP_STARTUP_WRITE_RETRY_MS = 500

/**
 * DSH 的 ACP 服务不等 MCP 连接就接受对话，连接较慢时首个模型请求里没有它的工具。这里把每个服务的启动结果
 * （`ready`、`failed`、`timeout`）写给平台，平台等全部有结果后才发出问题。
 *
 * 在状态变化事件中同步写出：共享凭据的服务启动失败时 DSH 随即拆除全部插件并退出，晚一步就读不到原因。
 * 员工个人授权的服务以 `failOnStartupError: false` 加载，连接失败时插件同样是 ACTIVE，只能以有没有工具区分。
 * 超时的个人授权服务本次不再放行：平台已按“没有连上”处理，迟到的工具不能再出现。
 */
export function watchMcpStartup(ctx, { path, timeoutMs, servers, unrestricted }) {
  if (!path || !isAbsolute(path) || !servers.size || !(timeoutMs > 0)) return
  const results = {}
  let written = 0
  const inspect = (server) => {
    const loader = ctx.get('loader')
    const entry = loader && [...loader.entries()].find(candidate =>
      candidate.options?.name === MCP_CLIENT_PLUGIN && candidate.options.config?.serverName === server)
    const state = entry?.fiber?.state
    if (state === FIBER_FAILED) return 'failed'
    if (state !== FIBER_ACTIVE) return undefined
    if (!unrestricted.has(server)) return 'ready'
    return ctx.tools.schemas().some(schema => matchConfiguredMcpServer(schema.name, servers) === server) ? 'ready' : 'failed'
  }
  const report = (expired) => {
    for (const server of servers) {
      if (results[server]) continue
      const result = inspect(server) ?? (expired ? 'timeout' : undefined)
      if (!result) continue
      results[server] = result
      if (result === 'timeout') unrestricted.delete(server)
    }
    const settled = Object.keys(results).length
    if (settled === written) return
    const temporary = `${path}.${process.pid}.tmp`
    try {
      writeFileSync(temporary, `${JSON.stringify({ servers: results })}\n`, { encoding: 'utf8', mode: 0o600 })
      renameSync(temporary, path)
      written = settled
    } catch {
      // 写入失败（如磁盘满）不能影响 DSH：稍后重试，一直写不出时平台按超时处理。
      globalThis.setTimeout(report, MCP_STARTUP_WRITE_RETRY_MS, false).unref()
    }
  }
  ctx.on('internal/status', () => report(false), { global: true })
  globalThis.setTimeout(report, timeoutMs, true).unref()
  report(false)
}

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

const readTools = new Set(['read', 'read_image', 'glob', 'grep', 'web_fetch', 'web_search', 'get_goal', 'job_list', 'job_output', 'inspect_admin_state', 'prepare_skill_installation', 'verify_artifact'])
const retrySafeTools = new Set(['read', 'read_image', 'glob', 'grep', 'web_search', 'get_goal', 'job_list', 'job_output', 'inspect_admin_state', 'prepare_skill_installation', 'activate_skill', 'propose_memory', 'project_tasks_list', 'project_task_get', 'list_colleague_agents', 'list_available_skills', 'knowledge_search', 'verify_artifact'])
const concurrentTools = new Set(['read', 'read_image', 'glob', 'grep', 'web_fetch', 'web_search', 'get_goal', 'job_list', 'job_output', 'inspect_admin_state'])
const toolTimeoutSeconds = new Map([
  ['todo_write', 10], ['create_goal', 10], ['get_goal', 10], ['update_goal', 10],
  ['job_list', 10], ['job_kill', 10], ['bash', 60],
  ['prepare_skill_installation', 120], ['verify_artifact', 120], ['python_execute', 300],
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

/**
 * 全部放行的 MCP 服务（员工个人授权，没有生效清单）。只认本次加载的服务（`DSH_ALLOWED_MCP_SERVERS_JSON` 的子集）；
 * 格式错误时为空：这些服务的工具全部被拒，共享凭据的服务不受影响。
 */
export function parseUnrestrictedMcpServers(value, allowedMcpServers) {
  return new Set([...parseAllowedMcpServers(value)].filter(server => allowedMcpServers.has(server)))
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

function validateExecution(execution, allowedTools, allowedMcpServers, approvedMcpCapabilities, loadSchemas, workspaceRoot, unrestrictedMcpServers = new Set()) {
  const mcpServer = matchConfiguredMcpServer(execution.name, allowedMcpServers)
  if (!allowedTools.has(execution.name) && !(mcpServer && allowedMcpServers.has(mcpServer))) {
    return `dsh-work Runtime Manifest 未授权工具：${execution.name}`
  }
  if (mcpServer && unrestrictedMcpServers.has(mcpServer)) return undefined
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

/**
 * 名称级放行：Manifest 中的工具、已选 MCP Server 生效清单中的 Tool，或全部放行的服务（员工个人授权）的任意 Tool。
 * 参数与 Schema 仍在调用时校验。
 */
export function isToolNameAllowed(name, allowedTools, allowedMcpServers, approvedMcpCapabilities, unrestrictedMcpServers = new Set()) {
  if (allowedTools.has(name)) return true
  const server = matchConfiguredMcpServer(name, allowedMcpServers)
  if (server !== undefined && unrestrictedMcpServers.has(server)) return true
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
export const DELEGATE_TASK_TOOL = 'delegate_task'
/** 子 Agent 不能再委派，也不能做需要员工回应或面向员工展示的事（提问、计划、推荐、Skill 草稿、个人应用目录）。 */
const CHILD_DENIED_TOOLS = [DELEGATE_TASK_TOOL, 'ask_user', 'propose_plan', 'list_colleague_agents', 'recommend_agents', 'list_available_skills', 'skill_draft_save', 'app_shortcut_save', 'app_shortcut_remove']
const CHILD_MAX_DEPTH = 1
const CHILD_PERSONA_NOTE = '\n\n# 你正在执行被委派的子任务\n'
  + '你是上面这个 Agent 派出的子 Agent，只负责下面这一项子任务。你看不到员工与主 Agent 的对话，'
  + '也不能向员工提问、提出计划或再委派。只用任务里给出的信息与工作区文件完成它；信息不足时按最合理的理解完成，并在结果中写明你的假设。'
  + '需要生成文件时写在 output 目录。最后用简洁的文字汇报结果（结论、生成的文件路径、未完成的部分），这段文字会原样交给主 Agent。'

/**
 * 委派子任务（子 Agent，功能规则 2.7）：dsh-work 自己的委派工具，取代 DSH 自带的 subagent。
 * DSH 的 subagent 总是报告可并行，会让多个子 Agent 与其他工具同时运行，破坏执行容器的静止保证（执行隔离 3.7），
 * 因此这里注册一个独占调度、只前台等待结果、只派一层的版本：一次只有一个子 Agent，主 Agent 等它结束后再继续。
 * 子 Agent 与主 Agent 在同一 DSH 进程中，共用本策略（同一放行清单、调用次数上限、当前授权复核与模型网关计量），
 * 另外隐藏 CHILD_DENIED_TOOLS。
 */
function registerDelegateTask(ctx) {
  ctx.tools.register({
    name: DELEGATE_TASK_TOOL,
    description: 'Delegate one self-contained subtask to a fresh subagent and wait for its result. '
      + 'The subagent does not see this conversation: put every fact, file path and requirement it needs into `prompt`. '
      + 'It works in the same workspace with the same file tools, cannot ask the employee, propose plans or delegate further, '
      + 'and returns a short text report. Only one subagent runs at a time.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['description', 'prompt'],
      properties: {
        description: { type: 'string', minLength: 1, maxLength: 40, description: 'A short label (a few words) of the subtask, shown to the employee as progress.' },
        prompt: { type: 'string', minLength: 1, maxLength: 20000, description: 'The complete, self-contained instructions for the subagent, including the expected output.' },
      },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    isConcurrencySafe: () => false,
    execute: (args, execution) => runDelegatedTask(ctx, args, execution),
  })
}

export async function runDelegatedTask(ctx, args, execution) {
  const parent = execution?.agent
  if (!parent) throw new Error('delegate_task 需要由 Agent 调用')
  const subagents = typeof ctx.get === 'function' ? ctx.get('subagents') : undefined
  if (!subagents || typeof subagents.start !== 'function') throw new Error('子 Agent 当前不可用，请自己完成这项工作')
  const description = typeof args?.description === 'string' ? args.description.trim() : ''
  const prompt = typeof args?.prompt === 'string' ? args.prompt.trim() : ''
  if (!description || !prompt) throw new Error('description 与 prompt 都不能为空')
  const deny = CHILD_DENIED_TOOLS.filter(name => { try { return ctx.tools.get(name) !== undefined } catch { return false } })
  const persona = process.env.DSH_AGENT_SYSTEM_PROMPT
  const run = await subagents.start('spawn', {
    label: description,
    prompt: [{ type: 'text', text: prompt }],
    parent,
    signal: execution.signal,
    maxDepth: CHILD_MAX_DEPTH,
    ...(deny.length ? { toolFilter: { deny } } : {}),
    ...(persona ? { persona: persona + CHILD_PERSONA_NOTE } : {}),
  })
  let settled
  try {
    const result = await run.result
    const text = (Array.isArray(result?.output) ? result.output : [])
      .filter(block => block?.type === 'text' && typeof block.text === 'string')
      .map(block => block.text)
      .join('')
      .trim()
    if (result?.stopReason !== 'completed') {
      const headline = result?.stopReason === 'aborted' ? '子任务已取消' : `子任务未正常完成（${String(result?.stopReason)}）`
      throw new Error(text ? `${headline}。中断前的部分结果：\n${text}` : headline)
    }
    settled = { ok: true, value: text || '子任务已完成，但没有返回文字结果。' }
  } catch (error) {
    settled = { ok: false, error }
  }
  // 释放会等子 Agent 完全停下；释放失败时不能当作已结束（子 Agent 可能仍在运行），优先报告释放失败。
  await run.dispose()
  if (!settled.ok) throw settled.error
  return settled.value
}

// Only this Attempt's immutable source is accessible; the model cannot supply
// another URL, approve installation or execute an arbitrary command.
// The definitions (name, model-facing description, input schema) come from the
// platform tool contracts (`platformToolDefinitions()` in platform-tool-contracts.ts),
// which the platform bridge also validates against, so the two sides cannot drift.
function registerPlatformTools(ctx) {
  const socketPath = process.env.DSH_PLATFORM_TOOL_SOCKET
  if (!socketPath) return
  for (const definition of parsePlatformToolDefinitions(process.env.DSH_PLATFORM_TOOLS_JSON)) {
    registerPlatformTool(ctx, socketPath, definition)
  }
}

/** Missing or malformed definitions register nothing (fail closed): the model then sees no platform tool. */
export function parsePlatformToolDefinitions(value) {
  if (!value) return []
  let parsed
  try { parsed = JSON.parse(value) } catch { return [] }
  if (!Array.isArray(parsed)) return []
  const names = new Set()
  const definitions = []
  for (const entry of parsed) {
    if (!isRecord(entry) || typeof entry.name !== 'string' || !/^[a-z][a-z0-9_]{0,63}$/.test(entry.name)
      || names.has(entry.name) || typeof entry.description !== 'string' || !entry.description.trim()
      || !isRecord(entry.parameters) || entry.parameters.type !== 'object') return []
    names.add(entry.name)
    definitions.push({ name: entry.name, description: entry.description, parameters: entry.parameters })
  }
  return definitions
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
