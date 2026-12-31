import { InputTextBudget } from '../../domain/input-text-budget.ts'
import { normalizeSkillTestScenario } from '../../domain/skill-test-scenario.ts'
import { carriesGlobalRules, globalRuleLimits, platformRulesSha256, ruleLength } from '../../domain/agent-global-rules.ts'
import { MODEL_KEY_PATTERN } from '../../domain/model-key.ts'
import { MAX_SKILL_FILES, MAX_SKILL_BYTES } from '../../domain/skill-package-limits.ts'
import { SKILL_ARTIFACT_REF_PATTERN } from '../../domain/skill-artifact-ref.ts'
import { isBuiltinSkillReference } from '../../domain/builtin-skill-ref.ts'
import { quotedMessageMaxChars } from '../../domain/conversation-context.ts'
import { canonicalJson, sha256 } from './canonical-json.ts'
import { isValidTimezone } from '../../domain/execution-time.ts'
import { isSafeResumeWorkspacePath } from './resume-workspace-path.ts'
import {
  MAX_MCP_CONNECTIONS_PER_ATTEMPT,
  type CompiledRuntimeManifest,
  type RuntimeManifest,
  type RuntimeResumeCheckpointContext,
} from './runtime-types.ts'

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const MCP_CONNECTION_FIELDS = new Set(['connector_id', 'server_name', 'transport', 'endpoint', 'auth_type', 'capability_digest'])
const RESUME_FIELDS = new Set(['strategy', 'checkpoint_id', 'checkpoint_digest', 'source_attempt_id', 'approval_id', 'action_name', 'parameter_digest', 'resource_ref', 'data_version', 'approved_by', 'approved_at', 'checkpoint_context_sha256', 'checkpoint_context'])
// 引用规则由 domain/skill-artifact-ref.ts 统一提供，与 SkillArtifactStore
// 读写同口径；runtime-manifest.schema.json 中的等价 pattern 由 contracts 静态检查固定。
const ARTIFACT_REF_PATTERN = SKILL_ARTIFACT_REF_PATTERN
const SKILL_FIELDS = new Set(['id', 'name', 'description', 'version', 'instructions', 'artifact_ref', 'instructions_sha256', 'dependencies', 'disable_model_invocation', 'files'])
const SKILL_FILE_FIELDS = new Set(['path', 'content', 'sha256', 'size'])
const HISTORY_FIELDS = new Set(['role', 'sender', 'sent_at', 'content'])
const QUOTED_MESSAGE_FIELDS = new Set(['role', 'sender', 'sent_at', 'content', 'truncated'])
const GROUP_CONTEXT_FIELDS = new Set(['name', 'asker', 'members', 'agents', 'self', 'answered_by'])
const PROJECT_BRIEF_FIELDS = new Set(['version_id', 'version_no', 'content', 'content_sha256', 'due_date'])

function isUtcTimestamp(value: unknown): boolean {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(value) && Number.isFinite(Date.parse(value))
}

function isName(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function assertId(name: string, value: string): void {
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) throw new TypeError(`${name} is invalid`)
}

const MODEL_ROUTE_FIELDS = new Set(['route_id', 'route_key', 'provider_key', 'provider_type', 'model_key', 'base_url', 'credential_ref_id', 'trust_level', 'image_input'])
const PROVIDER_KEY_PATTERN = /^[a-z][a-z0-9-]{2,47}$/

/** 模型路由方案 4.2：路由快照的内容校验；结构由 Schema 约束，这里保证生成 patch 与网关转发时安全。 */
function assertModelRoute(route: NonNullable<RuntimeManifest['model_route']>, routeId: RuntimeManifest['model_route_id']): void {
  for (const key of Object.keys(route)) {
    if (!MODEL_ROUTE_FIELDS.has(key)) throw new TypeError(`model_route contains unsupported field: ${key}`)
  }
  assertId('model_route.route_id', route.route_id)
  if (typeof route.route_key !== 'string' || !route.route_key.trim()) throw new TypeError('model_route.route_key is invalid')
  if (routeId !== undefined && routeId !== null && routeId !== route.route_id) throw new TypeError('model_route does not match model_route_id')
  if (typeof route.provider_key !== 'string' || !PROVIDER_KEY_PATTERN.test(route.provider_key)) throw new TypeError('model_route.provider_key is invalid')
  if (route.provider_type !== 'openai-completions') throw new TypeError('model_route.provider_type is not supported')
  if (typeof route.model_key !== 'string' || !MODEL_KEY_PATTERN.test(route.model_key)) throw new TypeError('model_route.model_key is invalid')
  let baseUrl: URL
  try {
    baseUrl = new URL(route.base_url)
  } catch {
    throw new TypeError('model_route.base_url is invalid')
  }
  if ((baseUrl.protocol !== 'https:' && baseUrl.protocol !== 'http:') || baseUrl.username || baseUrl.password) {
    throw new TypeError('model_route.base_url is invalid')
  }
  assertId('model_route.credential_ref_id', route.credential_ref_id)
  if (route.trust_level !== 'internal' && route.trust_level !== 'external') throw new TypeError('model_route.trust_level is invalid')
  if (route.image_input !== undefined && route.image_input !== true) throw new TypeError('model_route.image_input is invalid')
}

export function compileRuntimeManifest(input: RuntimeManifest): CompiledRuntimeManifest {
  if (input.manifest_version !== '1.0') throw new TypeError('manifest_version must be 1.0')
  if (input.model_requirements !== undefined && (!Array.isArray(input.model_requirements)
    || input.model_requirements.some(requirement => !['long-context', 'structured-output'].includes(requirement))
    || new Set(input.model_requirements).size !== input.model_requirements.length)) {
    throw new TypeError('model_requirements must contain unique supported requirement names')
  }
  if (input.model_route !== undefined) assertModelRoute(input.model_route, input.model_route_id)
  assertId('run_id', input.run_id)
  assertId('attempt_id', input.attempt_id)
  assertId('task_id', input.task_id)
  if (input.session_id !== null) assertId('session_id', input.session_id)
  assertId('user_context.user_id', input.user_context.user_id)
  assertId('user_context.tenant_id', input.user_context.tenant_id)
  if (input.principal_context) {
    const context = input.principal_context
    for (const key of Object.keys(context)) {
      if (!['initiated_by', 'executed_as', 'disclosure_user_id', 'executor_authorization_version'].includes(key)) {
        throw new TypeError(`principal_context contains unsupported field: ${key}`)
      }
    }
    assertId('principal_context.initiated_by', context.initiated_by)
    assertId('principal_context.executed_as', context.executed_as)
    assertId('principal_context.disclosure_user_id', context.disclosure_user_id)
    if (context.disclosure_user_id !== input.user_context.user_id) throw new TypeError('principal_context disclosure user mismatch')
    if (!Number.isSafeInteger(context.executor_authorization_version) || context.executor_authorization_version < 1) {
      throw new TypeError('principal_context executor authorization version is invalid')
    }
    if (input.agent_version_id && !context.executed_as.startsWith('principal-agent-')) {
      throw new TypeError('principal_context executor must be an Agent Principal')
    }
  }

  if (input.agent_configuration.system_prompt.trim().length < 20) {
    throw new TypeError('agent_configuration.system_prompt must be at least 20 characters')
  }
  const skillReferences = new Set(input.skills.map(skill => `${skill.id}@${skill.version}`))
  const skillNames = new Set<string>()
  for (const skill of input.agent_configuration.skill_instructions) {
    for (const key of Object.keys(skill)) {
      if (!SKILL_FIELDS.has(key)) throw new TypeError(`Skill 存在未声明字段：${key}`)
    }
    assertId('agent_configuration.skill_instructions.id', skill.id)
    assertId('agent_configuration.skill_instructions.version', skill.version)
    const externalized = typeof skill.artifact_ref === 'string'
    if (externalized && skill.instructions !== undefined) throw new TypeError('外置 Skill 不得携带内联 instructions')
    if (!externalized && skill.instructions_sha256 !== undefined) throw new TypeError('内联 Skill 不得携带 instructions_sha256')
    if (!externalized && (skill.instructions ?? '').trim().length < 20) {
      throw new TypeError('agent_configuration.skill_instructions.instructions must be at least 20 characters')
    }
    if (externalized && !ARTIFACT_REF_PATTERN.test(skill.artifact_ref!)) {
      throw new TypeError('agent_configuration.skill_instructions artifact reference is invalid')
    }
    if (externalized && !/^[a-f0-9]{64}$/.test(skill.instructions_sha256 ?? '')) {
      throw new TypeError('agent_configuration.skill_instructions instructions_sha256 is invalid or missing')
    }
    const catalogName = (skill.name ?? skill.id).trim()
    if (!catalogName || catalogName.length > 80 || skillNames.has(catalogName)) throw new TypeError('Skill 目录名称为空、过长或重复')
    skillNames.add(catalogName)
    for (const dependency of skill.dependencies ?? []) {
      if (!skillReferences.has(dependency)) throw new TypeError(`Skill 依赖未包含在当前 Run 固定快照中：${dependency}`)
    }
    if ((skill.files?.length ?? 0) > MAX_SKILL_FILES) throw new TypeError('Skill 最多包含 64 个文件')
    let skillBytes = 0
    const paths = new Set<string>()
    for (const file of skill.files ?? []) {
      for (const key of Object.keys(file)) {
        if (!SKILL_FILE_FIELDS.has(key)) throw new TypeError(`Skill 文件索引存在未声明字段：${key}`)
      }
      if (!file.path || /[\\:]/.test(file.path) || [...file.path].some(character => character.charCodeAt(0) < 32) || file.path.split('/').some(part => !part || part === '.' || part === '..') || paths.has(file.path)) throw new TypeError('Skill 文件路径无效')
      paths.add(file.path)
      if (externalized && file.content !== undefined) throw new TypeError('外置 Skill 文件索引不得携带 content')
      if (file.content !== undefined && sha256(file.content) !== file.sha256) throw new TypeError('Skill 文件摘要不匹配')
      if (file.content === undefined && !externalized) throw new TypeError('Skill 文件内容只能由受控文件夹引用省略')
      if (!/^[a-f0-9]{64}$/.test(file.sha256) || !Number.isInteger(file.size) || file.size < 0) throw new TypeError('Skill 文件索引无效')
      if (file.content !== undefined && Buffer.byteLength(file.content) !== file.size) throw new TypeError('Skill 文件大小不匹配')
      // 内联文件的 size 已校验等于内容字节数；外置文件按索引声明值计入，实际文件由加载侧 stat 复核。
      skillBytes += file.size
      if (skillBytes > MAX_SKILL_BYTES) throw new TypeError('单个 Skill 资源合计超过 1 MB')
    }
    if (externalized && !(skill.files ?? []).some(file => file.path === 'SKILL.md')) throw new TypeError('Skill 文件夹索引缺少 SKILL.md')
    if (!skillReferences.has(`${skill.id}@${skill.version}`)) {
      throw new TypeError(`skill instruction is not declared in skills: ${skill.id}@${skill.version}`)
    }
  }
  if (input.selected_skill !== undefined) {
    if (input.session_id === null || input.purpose !== undefined || !/^[^@]+@[^@]+$/.test(input.selected_skill)) {
      throw new TypeError('selected_skill is only allowed on employee Session runs and must be id@version')
    }
    if (!skillReferences.has(input.selected_skill)) throw new TypeError('selected_skill is not declared in skills')
    if (!input.agent_configuration.skill_instructions.some(skill => `${skill.id}@${skill.version}` === input.selected_skill)) {
      throw new TypeError('selected_skill is not declared in skill_instructions')
    }
  }
  if (input.builtin_skill_exclusions !== undefined) {
    const exclusions = input.builtin_skill_exclusions
    if (!Array.isArray(exclusions) || exclusions.length === 0 || exclusions.length > 32) throw new TypeError('builtin_skill_exclusions must be a non-empty bounded array')
    const excluded = new Set<string>()
    for (const exclusion of exclusions) {
      for (const key of Object.keys(exclusion)) {
        if (!['skill', 'reason', 'covered_by'].includes(key)) throw new TypeError(`builtin_skill_exclusions contains unsupported field: ${key}`)
      }
      if (typeof exclusion.skill !== 'string' || !isBuiltinSkillReference(exclusion.skill) || !/^[^@]+@[^@]+$/.test(exclusion.skill)) throw new TypeError('builtin_skill_exclusions.skill must be a built-in Skill reference')
      if (excluded.has(exclusion.skill) || skillReferences.has(exclusion.skill)) throw new TypeError(`built-in Skill is both excluded and assembled: ${exclusion.skill}`)
      excluded.add(exclusion.skill)
      if (exclusion.reason === 'covered') {
        if (typeof exclusion.covered_by !== 'string' || !skillReferences.has(exclusion.covered_by)) throw new TypeError('builtin_skill_exclusions.covered_by must reference an assembled Skill')
      } else if (exclusion.reason !== 'disabled' || exclusion.covered_by !== undefined) {
        throw new TypeError('builtin_skill_exclusions.reason is invalid')
      }
    }
  }
  if (input.unavailable_skills !== undefined) {
    const unavailable = input.unavailable_skills
    if (!Array.isArray(unavailable) || unavailable.length === 0 || unavailable.length > 32) throw new TypeError('unavailable_skills must be a non-empty bounded array')
    for (const item of unavailable) {
      for (const key of Object.keys(item)) {
        if (!['skill', 'name', 'reason', 'missing'].includes(key)) throw new TypeError(`unavailable_skills contains unsupported field: ${key}`)
      }
      if (typeof item.skill !== 'string' || !/^[^@]+@[^@]+$/.test(item.skill)) throw new TypeError('unavailable_skills.skill must be a Skill reference')
      if (skillReferences.has(item.skill)) throw new TypeError(`Skill is both unavailable and assembled: ${item.skill}`)
      if (typeof item.name !== 'string' || !item.name.trim() || item.name.length > 200) throw new TypeError('unavailable_skills.name is invalid')
      if (item.reason !== 'python_dependency_missing') throw new TypeError('unavailable_skills.reason is invalid')
      if (!Array.isArray(item.missing) || item.missing.length > 64 || item.missing.some(name => typeof name !== 'string' || name.length > 200)) throw new TypeError('unavailable_skills.missing is invalid')
    }
  }
  if (input.unavailable_tools !== undefined) {
    const unavailable = input.unavailable_tools
    if (!Array.isArray(unavailable) || unavailable.length === 0 || unavailable.length > 8) throw new TypeError('unavailable_tools must be a non-empty bounded array')
    const toolIds = new Set(input.tools.map(tool => tool.id))
    for (const item of unavailable) {
      for (const key of Object.keys(item)) {
        if (!['tool', 'reason'].includes(key)) throw new TypeError(`unavailable_tools contains unsupported field: ${key}`)
      }
      const expectedReason = { web_search: 'model_route_unsupported', web_fetch: 'proxy_configured', read_image: 'model_route_unsupported' }[item.tool as string]
      if (!expectedReason) throw new TypeError('unavailable_tools.tool is invalid')
      if (item.reason !== expectedReason) throw new TypeError('unavailable_tools.reason is invalid')
      if (toolIds.has(item.tool)) throw new TypeError(`Tool is both unavailable and assembled: ${item.tool}`)
    }
  }
  if (input.test_scenario !== undefined) {
    if (input.purpose !== 'admin-skill-test') throw new TypeError('test_scenario requires admin-skill-test purpose')
    normalizeSkillTestScenario(input.test_scenario, input.agent_configuration.skill_instructions)
  }
  const history = input.input.conversation_history ?? []
  if (history.length > 500 || history.some(message => !['user', 'assistant'].includes(message.role) || typeof message.content !== 'string') || history.reduce((size, message) => size + message.content.length, 0) > 64_000) {
    throw new TypeError('conversation_history exceeds the bounded conversation context')
  }
  if (history.some(message => Object.keys(message).some(key => !HISTORY_FIELDS.has(key))
    || (message.sender !== undefined && !isName(message.sender))
    || (message.sent_at !== undefined && !isUtcTimestamp(message.sent_at)))) {
    throw new TypeError('conversation_history sender or sent_at is invalid')
  }
  const quoted = input.input.quoted_message
  if (quoted !== undefined) {
    if (!input.group_context) throw new TypeError('quoted_message requires group_context')
    if (!quoted || typeof quoted !== 'object' || ('unavailable' in quoted
      ? quoted.unavailable !== true || Object.keys(quoted).length !== 1
      : Object.keys(quoted).some(key => !QUOTED_MESSAGE_FIELDS.has(key))
        || !['user', 'assistant'].includes(quoted.role) || !isName(quoted.sender) || !isUtcTimestamp(quoted.sent_at)
        || !isName(quoted.content) || quoted.content.length > quotedMessageMaxChars
        || (quoted.truncated !== undefined && quoted.truncated !== true))) throw new TypeError('quoted_message is invalid')
  }
  const unavailableFiles = input.input.unavailable_files
  if (unavailableFiles !== undefined) {
    if (!input.group_context) throw new TypeError('unavailable_files requires group_context')
    if (!Array.isArray(unavailableFiles) || !unavailableFiles.length || !unavailableFiles.every(isName)) throw new TypeError('unavailable_files is invalid')
  }
  const summary = input.input.conversation_summary
  if (summary !== undefined) {
    if (typeof summary.content !== 'string' || !summary.content.trim() || summary.content.length > 8_000
      || !Number.isInteger(summary.covered_message_count) || summary.covered_message_count < 1
      || summary.sha256 !== sha256(summary.content)
      || Object.keys(summary).some(key => !['content', 'covered_message_count', 'sha256'].includes(key))) {
      throw new TypeError('conversation_summary is invalid')
    }
  }
  if ((input.purpose === 'session-summary') !== (input.summary_target !== undefined)) {
    throw new TypeError('summary_target is required for and only allowed with the session-summary purpose')
  }
  if ((input.purpose === 'prompt-enhancement') !== (input.prompt_enhancement_target !== undefined)) {
    throw new TypeError('prompt_enhancement_target is required for and only allowed with the prompt-enhancement purpose')
  }
  if (input.purpose === 'prompt-enhancement') {
    const target = input.prompt_enhancement_target!
    if (!target || Object.keys(target).some(key => !['enhancement_id', 'reasoning_effort', 'agent_version_id', 'skill_version_id'].includes(key))) {
      throw new TypeError('prompt_enhancement_target is invalid')
    }
    if (target.reasoning_effort !== undefined && target.reasoning_effort !== 'low' && target.reasoning_effort !== 'medium') {
      throw new TypeError('prompt_enhancement_target.reasoning_effort is invalid')
    }
    assertId('prompt_enhancement_target.enhancement_id', target.enhancement_id)
    if (target.agent_version_id !== undefined) assertId('prompt_enhancement_target.agent_version_id', target.agent_version_id)
    if (target.skill_version_id !== undefined) assertId('prompt_enhancement_target.skill_version_id', target.skill_version_id)
    if (input.agent_version_id !== null || input.workspace_id !== '' || input.session_id !== null
      || input.tools.length || input.skills.length || input.mcp_connections?.length || input.data_scopes.length
      || input.input.file_mounts.length || history.length || summary !== undefined || input.project_context !== undefined) {
      throw new TypeError('prompt-enhancement runs carry no Agent, Workspace, Session, tools, data scopes, files or history')
    }
  }
  if (input.purpose === 'session-summary') {
    const target = input.summary_target!
    if (typeof target.session_id !== 'string' || !target.session_id || typeof target.covered_through_message_id !== 'string' || !target.covered_through_message_id
      || Object.keys(target).some(key => !['session_id', 'covered_through_message_id'].includes(key))) {
      throw new TypeError('summary_target is invalid')
    }
    if (input.agent_version_id !== null || input.workspace_id !== '' || input.session_id !== null
      || input.tools.length || input.skills.length || input.mcp_connections?.length
      || input.input.file_mounts.length || history.length || summary !== undefined) {
      throw new TypeError('session-summary runs carry no Agent, Workspace, Session, tools, files or history')
    }
  }
  if (input.purpose === 'group-auto-reply'
    && (!input.agent_version_id || !input.workspace_id || input.session_id !== null
      || input.tools.length || input.skills.length || input.mcp_connections?.length || input.input.file_mounts.length || history.length)) {
    throw new TypeError('group-auto-reply runs need an Agent and Workspace and carry no Session, tools, Skills, files or history')
  }
  if (input.input.message.trim().length === 0) throw new TypeError('input.message must not be blank')
  if (input.resume !== undefined) {
    for (const key of Object.keys(input.resume)) if (!RESUME_FIELDS.has(key)) throw new TypeError(`resume contains unsupported field: ${key}`)
    if (input.resume.strategy !== 'new-attempt-context-v1') throw new TypeError('resume strategy is unsupported')
    for (const [name, value] of Object.entries(input.resume)) {
      if (name === 'strategy' || name === 'approved_at' || name === 'checkpoint_context') continue
      if (typeof value !== 'string' || value.trim().length === 0) throw new TypeError(`resume.${name} must not be blank`)
    }
    if (!/^[a-f0-9]{64}$/.test(input.resume.checkpoint_digest)
      || !/^[a-f0-9]{64}$/.test(input.resume.parameter_digest)
      || !/^[a-f0-9]{64}$/.test(input.resume.checkpoint_context_sha256)) {
      throw new TypeError('resume digests are invalid')
    }
    if (!Number.isFinite(Date.parse(input.resume.approved_at))) throw new TypeError('resume.approved_at is invalid')
    validateResumeCheckpointContext(input.resume.checkpoint_context, input.resume.parameter_digest, input.resume.checkpoint_context_sha256)
  }
  if (input.limits.timeout_seconds < 1 || input.limits.timeout_seconds > 3600) {
    throw new RangeError('limits.timeout_seconds must be between 1 and 3600')
  }
  if (input.limits.max_output_bytes < 1024) throw new RangeError('limits.max_output_bytes must be at least 1024')
  if (input.limits.max_tool_calls < 0 || input.limits.max_tool_calls > 1000) {
    throw new RangeError('limits.max_tool_calls must be between 0 and 1000')
  }
  if (!input.budget || typeof input.budget !== 'object'
    || !input.budget.cumulative_limits || typeof input.budget.cumulative_limits !== 'object'
    || !input.budget.reservation || typeof input.budget.reservation !== 'object'
    || !input.budget.enforcement || typeof input.budget.enforcement !== 'object') {
    throw new TypeError('budget is required')
  }
  assertId('budget.scope_task_id', input.budget.scope_task_id)
  if (input.budget.reservation.duration_ms !== input.limits.timeout_seconds * 1000
    || input.budget.reservation.tool_calls !== input.limits.max_tool_calls
    || input.budget.reservation.output_bytes !== input.limits.max_output_bytes) {
    throw new TypeError('budget reservation must match the enforceable Attempt limits')
  }
  assertOptionalBudgetLimit(input.budget.cumulative_limits.max_duration_ms, 'max_duration_ms', 1_000, 86_400_000)
  assertOptionalBudgetLimit(input.budget.cumulative_limits.max_tool_calls, 'max_tool_calls', 0, 100_000)
  assertOptionalBudgetLimit(input.budget.cumulative_limits.max_output_bytes, 'max_output_bytes', 1_024, 1_073_741_824)
  if (input.budget.enforcement.duration !== 'hard'
    || input.budget.enforcement.tool_calls !== 'hard'
    || input.budget.enforcement.output_bytes !== 'hard'
    || input.budget.enforcement.tokens !== 'unsupported'
    || input.budget.enforcement.cost !== 'unsupported') {
    throw new TypeError('budget enforcement capabilities are invalid')
  }

  if (input.input.file_mounts.length > 5) throw new RangeError('input.file_mounts must contain at most 5 files')
  const textBudget = new InputTextBudget()
  const mountedPaths = new Set<string>()
  for (const mount of input.input.file_mounts) {
    if (!/^\/workspace\/input\/[A-Za-z0-9._-]+\.txt$/.test(mount.mount_path)) {
      throw new TypeError('file mount paths must start with /workspace/input/')
    }
    if (mount.access !== 'read_only') throw new TypeError('input file mounts must be read_only')
    if (mountedPaths.has(mount.mount_path)) throw new TypeError(`duplicate file mount path: ${mount.mount_path}`)
    mountedPaths.add(mount.mount_path)
    if (!mount.source_name.trim() || !mount.media_type.trim()) throw new TypeError('file mount source name and media type are required')
    if (sha256(mount.content) !== mount.content_sha256) throw new TypeError(`file mount checksum mismatch: ${mount.file_id}`)
    if (mount.artifact_revision !== undefined && (
      !/^artifact-[A-Za-z0-9-]+$/.test(mount.artifact_revision.artifact_id)
      || !Number.isSafeInteger(mount.artifact_revision.version) || mount.artifact_revision.version < 1
    )) throw new TypeError(`file mount artifact revision is invalid: ${mount.file_id}`)
    const reason = textBudget.admit(mount.source_name, Buffer.byteLength(mount.content))
    if (reason) throw new RangeError(reason)
  }
  assertOriginalMounts(input)

  if (input.knowledge_context.length > 6) throw new RangeError('knowledge_context must contain at most 6 documents')
  for (const document of input.knowledge_context) {
    assertId('knowledge_context.documentId', document.documentId)
    if (!document.title.trim() || !document.version.trim()) throw new TypeError('knowledge document title and version are required')
    if (!/^\d{4}-\d{2}-\d{2}$/.test(document.effectiveDate)) throw new TypeError('knowledge document effectiveDate is invalid')
    if (!/^[a-f0-9]{32,64}$/.test(document.contentChecksum)) throw new TypeError('knowledge document contentChecksum is invalid')
    if (!document.excerpt.trim() || document.excerpt.length > 4000) throw new TypeError('knowledge document excerpt is invalid')
  }

  if (input.knowledge_status !== undefined
    && !['not_selected', 'skipped', 'ok', 'unavailable'].includes(input.knowledge_status)) {
    throw new TypeError('knowledge_status is invalid')
  }
  if (input.knowledge_hits !== undefined && (!Number.isSafeInteger(input.knowledge_hits) || input.knowledge_hits < 0)) throw new TypeError('knowledge_hits is invalid')
  if (input.knowledge_top_score !== undefined && input.knowledge_top_score !== null && !Number.isFinite(input.knowledge_top_score)) throw new TypeError('knowledge_top_score is invalid')
  if (input.knowledge_degraded_reason !== undefined && !/^[a-z_]{1,40}$/.test(input.knowledge_degraded_reason)) throw new TypeError('knowledge_degraded_reason is invalid')
  // 旧 Attempt 没有 knowledge_status 但可能带知识片段；新写入的非 ok 状态不得带片段。
  if (input.knowledge_status !== undefined && input.knowledge_status !== 'ok' && input.knowledge_context.length > 0) {
    throw new TypeError('knowledge_context requires knowledge_status ok')
  }
  if (input.knowledge_skipped_bases !== undefined && (
    input.knowledge_skipped_bases.length > 20
    || input.knowledge_skipped_bases.some(name => !name.trim() || name.length > 60)
  )) throw new TypeError('knowledge_skipped_bases is invalid')
  if (input.knowledge_moved_bases !== undefined && (
    input.knowledge_moved_bases.length > 20
    || input.knowledge_moved_bases.some(name => !name.trim() || name.length > 60)
  )) throw new TypeError('knowledge_moved_bases is invalid')
  if (input.knowledge_skipped_reason !== undefined && (
    input.knowledge_skipped_reason !== 'agent_not_permitted' || input.knowledge_status !== 'skipped'
  )) throw new TypeError('knowledge_skipped_reason is invalid')
  // D2 截断方案 A：Manifest 顶层布尔标记，只影响回答页脚；缺省/false 都表示未截断。
  if (input.knowledge_truncated !== undefined && typeof input.knowledge_truncated !== 'boolean') {
    throw new TypeError('knowledge_truncated must be a boolean')
  }
  if (input.knowledge_group_paused !== undefined && (input.knowledge_group_paused !== true || !input.group_context)) {
    throw new TypeError('knowledge_group_paused is invalid')
  }

  if ((input.memory_context?.length ?? 0) > 3) throw new RangeError('memory_context must contain at most 3 memories')
  const memoryVersions = new Set<string>()
  for (const memory of input.memory_context ?? []) {
    assertId('memory_context.memoryVersionId', memory.memoryVersionId)
    if (memoryVersions.has(memory.memoryVersionId)) throw new TypeError('memory_context contains duplicate versions')
    memoryVersions.add(memory.memoryVersionId)
    if (!memory.title.trim() || memory.title.length > 120) throw new TypeError('memory title is invalid')
    if (!Number.isInteger(memory.version) || memory.version < 1) throw new TypeError('memory version is invalid')
    if (!['preference', 'experience'].includes(memory.kind)) throw new TypeError('memory kind is invalid')
    if (!['private', 'workspace', 'organization'].includes(memory.visibility)) throw new TypeError('memory visibility is invalid')
    if (!/^[a-f0-9]{64}$/.test(memory.contentDigest)) throw new TypeError('memory contentDigest is invalid')
    if (!memory.excerpt.trim() || memory.excerpt.length > 4000) throw new TypeError('memory excerpt is invalid')
  }

  if (input.project_task_thread !== undefined && input.project_task_thread !== true) throw new TypeError('project_task_thread is invalid')
  if (input.group_context !== undefined) {
    const group = input.group_context
    if (!group || typeof group !== 'object' || Object.keys(group).some(key => !GROUP_CONTEXT_FIELDS.has(key))
      || !isName(group.name) || !isName(group.asker) || !isName(group.self)
      || (group.answered_by !== undefined && !isName(group.answered_by))
      || !Array.isArray(group.members) || !group.members.every(isName)
      || !Array.isArray(group.agents) || !group.agents.every(isName)) throw new TypeError('group_context is invalid')
  }
  if (input.platform_rules !== undefined) {
    const rules = input.platform_rules
    if (!carriesGlobalRules(input.purpose)) throw new TypeError('platform_rules is not allowed for this purpose')
    if (!rules || typeof rules !== 'object' || Object.keys(rules).some(key => !['revision', 'sha256', 'items'].includes(key))
      || !Number.isInteger(rules.revision) || rules.revision < 1
      || !Array.isArray(rules.items) || !rules.items.length || rules.items.length > globalRuleLimits.count) throw new TypeError('platform_rules is invalid')
    for (const item of rules.items) {
      if (!item || Object.keys(item).some(key => key !== 'id' && key !== 'content')) throw new TypeError('platform_rules item has unknown fields')
      assertId('platform_rules.items[].id', item.id)
      if (!isName(item.content) || ruleLength(item.content) > globalRuleLimits.content) throw new TypeError('platform_rules item content is invalid')
    }
    if (new Set(rules.items.map(item => item.id)).size !== rules.items.length) throw new TypeError('platform_rules contains duplicate rules')
    if (rules.items.reduce((sum, item) => sum + ruleLength(item.content), 0) > globalRuleLimits.enabledTotal) throw new TypeError('platform_rules is too long')
    if (rules.sha256 !== platformRulesSha256(rules.items)) throw new TypeError('platform_rules sha256 does not match items')
  }
  if (input.project_context !== undefined) {
    const context = input.project_context
    if (!context || typeof context !== 'object' || Object.keys(context).some(key => key !== 'brief')
      || context.brief === undefined) throw new TypeError('project_context is invalid')
    const brief = context.brief
    if (brief !== undefined) {
      if (!brief || Object.keys(brief).some(key => !PROJECT_BRIEF_FIELDS.has(key))) throw new TypeError('project_context brief has unknown fields')
      assertId('project_context.brief.version_id', brief.version_id)
      if (!Number.isInteger(brief.version_no) || brief.version_no < 1) throw new TypeError('project brief version_no is invalid')
      if (typeof brief.content !== 'string' || !brief.content.trim() || brief.content.length > 8000) throw new TypeError('project brief content is invalid')
      if (brief.content_sha256 !== sha256(brief.content)) throw new TypeError('project brief content_sha256 does not match content')
      if (brief.due_date !== null && !/^\d{4}-\d{2}-\d{2}$/.test(brief.due_date)) throw new TypeError('project brief due_date is invalid')
    }
  }

  if ((input.mcp_connections?.length ?? 0) > MAX_MCP_CONNECTIONS_PER_ATTEMPT) {
    throw new TypeError(`mcp_connections 最多包含 ${MAX_MCP_CONNECTIONS_PER_ATTEMPT} 个 Connector`)
  }
  const pinnedMcpConnectors = new Set<string>()
  const pinnedMcpNames = new Set<string>()
  for (const connection of input.mcp_connections ?? []) {
    for (const key of Object.keys(connection)) {
      if (!MCP_CONNECTION_FIELDS.has(key)) throw new TypeError(`mcp_connections 存在未声明字段：${key}`)
    }
    assertId('mcp_connections[].connector_id', connection.connector_id)
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(connection.server_name)) throw new TypeError('mcp_connections[].server_name 无效')
    if (connection.transport !== 'streamable-http') throw new TypeError('mcp_connections 仅支持 streamable-http')
    const endpoint = new URL(connection.endpoint)
    if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.hash || endpoint.search) {
      throw new TypeError('mcp_connections[].endpoint 无效')
    }
    if (!['none', 'bearer', 'user_token', 'user_oauth'].includes(connection.auth_type)) throw new TypeError('mcp_connections[].auth_type 无效')
    if (!/^[a-f0-9]{64}$/.test(connection.capability_digest)) throw new TypeError('mcp_connections[].capability_digest 必须是 sha256 摘要')
    if (pinnedMcpConnectors.has(connection.connector_id) || pinnedMcpNames.has(connection.server_name)) {
      throw new TypeError('mcp_connections 不允许重复连接器或 server_name')
    }
    pinnedMcpConnectors.add(connection.connector_id)
    pinnedMcpNames.add(connection.server_name)
  }
  if (input.mcp_connections?.length && input.permission_policy.network_policy !== 'allowlist') {
    throw new TypeError('mcp_connections 要求 network_policy=allowlist')
  }

  if (input.timezone !== undefined && !isValidTimezone(input.timezone)) throw new TypeError('timezone must be a valid IANA timezone')
  if (Number.isNaN(Date.parse(input.created_at))) throw new TypeError('created_at must be an ISO date-time')

  const manifest = structuredClone(input)
  const serialized = canonicalJson(manifest)
  return { manifest, canonicalJson: serialized, sha256: sha256(serialized) }
}

function validateResumeCheckpointContext(
  context: RuntimeResumeCheckpointContext,
  parameterDigest: string,
  contextDigest: string,
): void {
  if (!context || typeof context !== 'object') throw new TypeError('resume.checkpoint_context is required')
  const fields = Object.keys(context)
  if (fields.some(field => !['pending_action', 'completed_tool_results', 'workspace_files', 'assistant_output'].includes(field))) {
    throw new TypeError('resume.checkpoint_context contains unsupported field')
  }
  if (!context.pending_action || typeof context.pending_action !== 'object'
    || Object.keys(context.pending_action).some(field => field !== 'arguments')
    || !context.pending_action.arguments || typeof context.pending_action.arguments !== 'object'
    || Array.isArray(context.pending_action.arguments)) {
    throw new TypeError('resume checkpoint pending action is invalid')
  }
  if (sha256(canonicalJson(context.pending_action.arguments)) !== parameterDigest) {
    throw new TypeError('resume checkpoint pending action digest mismatch')
  }
  if (!Array.isArray(context.completed_tool_results) || context.completed_tool_results.length > 50) {
    throw new TypeError('resume checkpoint tool results exceed the bounded context')
  }
  let toolResultBytes = 0
  for (const result of context.completed_tool_results) {
    if (!result || typeof result !== 'object'
      || Object.keys(result).some(field => !['call_id', 'tool_name', 'parameter_digest', 'result'].includes(field))
      || typeof result.call_id !== 'string' || !result.call_id
      || typeof result.tool_name !== 'string' || !result.tool_name
      || typeof result.parameter_digest !== 'string' || !/^[a-f0-9]{64}$/.test(result.parameter_digest)) {
      throw new TypeError('resume checkpoint tool result is invalid')
    }
    toolResultBytes += Buffer.byteLength(canonicalJson(result))
  }
  if (toolResultBytes > 256 * 1024) throw new TypeError('resume checkpoint tool results exceed 256 KB')
  if (!Array.isArray(context.workspace_files) || context.workspace_files.length > 64) {
    throw new TypeError('resume checkpoint workspace files exceed the bounded context')
  }
  let workspaceBytes = 0
  const paths = new Set<string>()
  for (const file of context.workspace_files) {
    if (!file || typeof file !== 'object'
      || Object.keys(file).some(field => !['path', 'content', 'sha256'].includes(field))
      || typeof file.path !== 'string' || !isSafeResumeWorkspacePath(file.path) || paths.has(file.path)
      || typeof file.content !== 'string'
      || typeof file.sha256 !== 'string' || sha256(file.content) !== file.sha256) {
      throw new TypeError('resume checkpoint workspace file is invalid')
    }
    paths.add(file.path)
    workspaceBytes += Buffer.byteLength(file.content)
  }
  if (workspaceBytes > 1024 * 1024) throw new TypeError('resume checkpoint workspace files exceed 1 MB')
  if (typeof context.assistant_output !== 'string' || Buffer.byteLength(context.assistant_output) > 64 * 1024) {
    throw new TypeError('resume checkpoint assistant output exceeds 64 KB')
  }
  if (sha256(canonicalJson(context)) !== contextDigest) throw new TypeError('resume checkpoint context digest mismatch')
}

function assertOptionalBudgetLimit(value: number | null, name: string, minimum: number, maximum: number): void {
  if (value !== null && (!Number.isSafeInteger(value) || value < minimum || value > maximum)) {
    throw new TypeError(`budget.cumulative_limits.${name} must be null or an integer between ${minimum} and ${maximum}`)
  }
}

/** 执行隔离 2b-4：原始文件挂载只出现在装配了 bash 的 Manifest 中，且只带引用、不带字节。 */
const ORIGINAL_MOUNT_PATH = /^\/workspace\/input\/original\/[A-Za-z0-9._-]+\.(xlsx|docx|pptx|pdf|png|jpg|jpeg|csv|txt|md|html|htm)$/
const ORIGINAL_MOUNT_FIELDS = new Set(['file_id', 'mount_path', 'access', 'source_name', 'media_type', 'sha256', 'size_bytes', 'artifact_revision'])
const MAX_ORIGINAL_FILE_BYTES = 20 * 1024 * 1024
const MAX_ORIGINAL_TOTAL_BYTES = 50 * 1024 * 1024

function assertOriginalMounts(input: RuntimeManifest) {
  const mounts = input.input.original_mounts
  if (mounts === undefined) return
  if (!Array.isArray(mounts) || mounts.length > 5) throw new RangeError('input.original_mounts must contain at most 5 files')
  if (mounts.length && !input.tools.some(tool => tool.id === 'bash')) {
    throw new TypeError('input.original_mounts require the bash tool')
  }
  const paths = new Set<string>()
  const files = new Set<string>()
  let total = 0
  for (const mount of mounts) {
    // Only references: a stray field (for example inline bytes) is refused, as the schema does.
    const unknown = Object.keys(mount).filter(key => !ORIGINAL_MOUNT_FIELDS.has(key))
    if (unknown.length) throw new TypeError(`original mount has undeclared fields: ${unknown.join(', ')}`)
    if (!ORIGINAL_MOUNT_PATH.test(mount.mount_path)) throw new TypeError('original mount paths must be under /workspace/input/original/ with an accepted extension')
    if (mount.access !== 'read_only') throw new TypeError('original mounts must be read_only')
    if (paths.has(mount.mount_path) || files.has(mount.file_id)) throw new TypeError(`duplicate original mount: ${mount.file_id}`)
    paths.add(mount.mount_path)
    files.add(mount.file_id)
    if (!mount.source_name.trim() || !mount.media_type.trim()) throw new TypeError('original mount source name and media type are required')
    if (!/^[a-f0-9]{64}$/.test(mount.sha256)) throw new TypeError(`original mount sha256 is invalid: ${mount.file_id}`)
    if (!Number.isSafeInteger(mount.size_bytes) || mount.size_bytes < 1 || mount.size_bytes > MAX_ORIGINAL_FILE_BYTES) {
      throw new RangeError(`original mount size is invalid: ${mount.file_id}`)
    }
    if (mount.artifact_revision !== undefined && (
      !/^artifact-[A-Za-z0-9-]+$/.test(mount.artifact_revision.artifact_id)
      || !Number.isSafeInteger(mount.artifact_revision.version) || mount.artifact_revision.version < 1
    )) throw new TypeError(`original mount artifact revision is invalid: ${mount.file_id}`)
    total += mount.size_bytes
  }
  if (total > MAX_ORIGINAL_TOTAL_BYTES) throw new RangeError('original mounts must not exceed 50 MB in total')
}
