/**
 * 上下文回执（2026-12-04）：一次运行交给 Agent 的上下文来源，从该 Attempt 固定的 Manifest 投影出来。
 * 只给类型、数量、大小（字符数）、短摘要与投递方式，不含正文；员工的消息、对话历史、附件与私人记忆
 * 只给数量与大小，不给名称或标题（与使用情况、错误记录“不显示正文与附件名称”一致）。企业知识、
 * 组织与空间可见的经验、Skill、项目简报与档案、MCP 连接器给名称与版本，便于排查“这次回答用了什么”。
 *
 * Manifest 是历史数据，字段可能缺失或是旧形状：逐项防御读取，读不出的项跳过，不抛错。
 */

export type ContextReceiptKind =
  | 'system_prompt' | 'platform_rules' | 'message' | 'quote' | 'history' | 'summary' | 'file' | 'knowledge' | 'memory'
  | 'project_brief' | 'project_archive' | 'skill' | 'mcp' | 'egress' | 'resume'

/** 投递方式：写入提示词、挂载为文件、模型按需激活、作为工具连接。 */
export type ContextDelivery = 'prompt' | 'file' | 'on_demand' | 'tool'

export interface ContextReceiptItem {
  kind: ContextReceiptKind
  /** 可公开的名称；涉及员工正文或私人内容的为 null。 */
  label: string | null
  /** 版本、数量等补充说明。 */
  detail: string | null
  /** 字符数（文件为字节数）；不适用时为 null。 */
  size: number | null
  /** SHA-256 前 12 位；Manifest 没有摘要时为 null。 */
  hash: string | null
  delivery: ContextDelivery
  /** 是否确认被加载：按需激活的 Skill 看本次是否激活；启动时跳过的个人授权 MCP 为 false；其余随 Attempt 启动即交付，为 null。 */
  loaded: boolean | null
}

export interface ContextReceipt {
  attemptId: string
  /** 整个 Manifest 的 SHA-256 前 12 位，可与运行详情、审计核对。 */
  manifestHash: string | null
  items: ContextReceiptItem[]
}

type Json = Record<string, unknown>

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value)
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])
const text = (value: unknown): string | null => (typeof value === 'string' ? value : null)
const short = (value: unknown): string | null => {
  const digest = text(value)?.replace(/^sha256:/, '')
  return digest && /^[a-f0-9]{12,}$/i.test(digest) ? digest.slice(0, 12).toLowerCase() : null
}
const length = (value: unknown): number | null => (typeof value === 'string' ? value.length : null)
const MCP_SKIP_REASONS: Record<string, string> = { not_authorized: '未授权', needs_reauth: '需要重新授权', unavailable: '连不上' }

/**
 * `activatedSkills`：本 Attempt 已激活的 Skill（`skill_runtime_activations`，键为 `id@version`）。
 */
export function buildContextReceipt(input: {
  attemptId: string
  manifest: unknown
  manifestSha256: string | null
  activatedSkills: ReadonlySet<string>
  /** 出站白名单方案 5.4：本 Attempt 接入出站网络时固定的白名单快照；没有出站网络时不传。 */
  egressAllowlist?: ReadonlyArray<{ host: string; ports: readonly number[] }>
  /** MCP 员工个人授权方案 5.4：本 Attempt 启动时跳过的个人授权 Connector（`mcp_attempt_skips`，Connector → 原因）。 */
  skippedMcpConnectors?: ReadonlyMap<string, string>
}): ContextReceipt {
  const manifest = isObject(input.manifest) ? input.manifest : {}
  const items: ContextReceiptItem[] = []
  const push = (item: Omit<ContextReceiptItem, 'label' | 'detail' | 'size' | 'hash' | 'loaded'> & Partial<ContextReceiptItem>) => {
    items.push({ label: null, detail: null, size: null, hash: null, loaded: null, ...item })
  }

  const configuration = isObject(manifest['agent_configuration']) ? manifest['agent_configuration'] : {}
  const systemPrompt = length(configuration['system_prompt'])
  if (systemPrompt !== null) push({ kind: 'system_prompt', delivery: 'prompt', size: systemPrompt })

  if (isObject(manifest['platform_rules'])) {
    const rules = manifest['platform_rules']
    const contents = list(rules['items']).filter(isObject)
    push({
      kind: 'platform_rules', delivery: 'prompt', detail: `${contents.length} 条`, hash: short(rules['sha256']),
      size: contents.reduce((sum, item) => sum + (length(item['content']) ?? 0), 0),
    })
  }

  const inputs = isObject(manifest['input']) ? manifest['input'] : {}
  const message = length(inputs['message'])
  if (message !== null) push({ kind: 'message', delivery: 'prompt', size: message })
  if (isObject(inputs['quoted_message'])) {
    const quoted = inputs['quoted_message']
    push({
      kind: 'quote', delivery: 'prompt', size: length(quoted['content']),
      detail: quoted['unavailable'] === true ? '原文不可用' : quoted['truncated'] === true ? '只含开头部分' : null,
    })
  }
  const history = list(inputs['conversation_history']).filter(isObject)
  if (history.length) {
    push({
      kind: 'history', delivery: 'prompt', detail: `${history.length} 条`,
      size: history.reduce((sum, item) => sum + (length(item['content']) ?? 0), 0),
    })
  }
  if (isObject(inputs['conversation_summary'])) {
    const summary = inputs['conversation_summary']
    const covered = typeof summary['covered_message_count'] === 'number' ? summary['covered_message_count'] : null
    push({
      kind: 'summary', delivery: 'prompt', size: length(summary['content']), hash: short(summary['sha256']),
      detail: covered === null ? null : `覆盖 ${covered} 条消息`,
    })
  }
  for (const file of list(inputs['file_mounts']).filter(isObject)) {
    push({
      kind: 'file', delivery: 'file', detail: text(file['media_type']),
      size: length(file['content']), hash: short(file['content_sha256']),
    })
  }

  for (const document of list(manifest['knowledge_context']).filter(isObject)) {
    push({
      kind: 'knowledge', delivery: 'prompt', label: text(document['title']), detail: text(document['version']),
      size: length(document['excerpt']), hash: short(document['contentChecksum']),
    })
  }
  for (const memory of list(manifest['memory_context']).filter(isObject)) {
    const visibility = text(memory['visibility'])
    const kind = memory['kind'] === 'experience' ? '经验' : '偏好'
    const scope = visibility === 'organization' ? '组织' : visibility === 'workspace' ? '空间' : '私人'
    push({
      kind: 'memory', delivery: 'prompt',
      // 私人记忆只给类型，不给标题。
      label: visibility === 'private' ? null : text(memory['title']),
      detail: `${scope}${kind}${typeof memory['version'] === 'number' ? ` · v${memory['version']}` : ''}`,
      size: length(memory['excerpt']), hash: short(memory['contentDigest']),
    })
  }

  const project = isObject(manifest['project_context']) ? manifest['project_context'] : {}
  if (isObject(project['brief'])) {
    const brief = project['brief']
    push({
      kind: 'project_brief', delivery: 'prompt', detail: typeof brief['version_no'] === 'number' ? `v${brief['version_no']}` : null,
      size: length(brief['content']), hash: short(brief['content_sha256']),
    })
  }
  if (isObject(project['archive'])) {
    const archive = project['archive']
    const entries = list(archive['items'])
    push({
      kind: 'project_archive', delivery: 'prompt',
      detail: `${typeof archive['version_no'] === 'number' ? `v${archive['version_no']} · ` : ''}${entries.length} 条`,
      size: entries.reduce<number>((sum, item) => sum + (length(item) ?? 0), 0), hash: short(archive['items_sha256']),
    })
  }

  for (const skill of list(configuration['skill_instructions']).filter(isObject)) {
    const id = text(skill['id'])
    const version = text(skill['version'])
    if (!id) continue
    const files = list(skill['files'])
    push({
      kind: 'skill', delivery: 'on_demand', label: text(skill['name']) ?? id,
      detail: [version ? `v${version}` : null, files.length ? `${files.length} 个文件` : null].filter(Boolean).join(' · ') || null,
      size: length(skill['instructions']), hash: short(skill['instructions_sha256']),
      loaded: input.activatedSkills.has(`${id}@${version ?? ''}`),
    })
  }
  for (const connection of list(manifest['mcp_connections']).filter(isObject)) {
    const skipped = input.skippedMcpConnectors?.get(text(connection['connector_id']) ?? '')
    push({
      kind: 'mcp', delivery: 'tool', label: text(connection['server_name']) ?? text(connection['connector_id']),
      hash: short(connection['capability_digest']),
      ...(skipped ? { detail: MCP_SKIP_REASONS[skipped] ?? skipped, loaded: false } : {}),
    })
  }
  if (input.egressAllowlist?.length) {
    push({
      kind: 'egress', delivery: 'tool', label: '出站白名单',
      detail: input.egressAllowlist.map(target => `${target.host}:${target.ports.join('/')}`).join('、'),
    })
  }
  if (isObject(manifest['resume'])) {
    push({ kind: 'resume', delivery: 'prompt', hash: short(manifest['resume']['checkpoint_context_sha256']) })
  }

  return { attemptId: input.attemptId, manifestHash: short(input.manifestSha256), items }
}
