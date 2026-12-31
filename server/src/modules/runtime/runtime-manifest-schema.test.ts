import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'node:test'
import Ajv2020Module from 'ajv/dist/2020.js'
import { MAX_SKILL_BYTES } from '../../domain/skill-package-limits.ts'
import { platformRulesSha256 } from '../../domain/agent-global-rules.ts'
import { compileRuntimeManifest } from './manifest-compiler.ts'
import { MODEL_KEY_PATTERN } from '../../domain/model-key.ts'
import { canonicalJson } from './canonical-json.ts'
import { normalizePersistedRuntimeManifest } from './runtime-manifest-compatibility.ts'
import type { RuntimeManifest } from './runtime-types.ts'

// ajv is a CommonJS package: under NodeNext the default import types as the
// module namespace (not constructable), while `.default` yields the class —
// at runtime module.exports self-references it, so both resolve identically.
const Ajv2020 = Ajv2020Module.default

/**
 * The same fixtures are validated by both the JSON Schema
 * (docs/development/runtime-manifest.schema.json) and compileRuntimeManifest,
 * pinning the boundary between them:
 *   - Schema owns structure: field presence, inline/externalized form, index
 *     relationships, unknown fields;
 *   - Compiler owns content: digest/body matching, path safety, byte budgets —
 *     and is also fail-closed on Skill field/mutual-exclusion drift, since
 *     compileRuntimeManifest is the only runtime gate before persistence.
 */

const moduleDirectory = dirname(fileURLToPath(import.meta.url))
const schema = JSON.parse(readFileSync(resolve(moduleDirectory, '../../../../docs/development/runtime-manifest.schema.json'), 'utf8'))
const validate = new Ajv2020({
  strict: true,
  // test_scenario assertions allow a string|number|boolean|null union for `expected`.
  allowUnionTypes: true,
  // Match the compiler: effectiveDate only needs a YYYY-MM-DD shape; created_at
  // date-time semantics are not enforced by the compiler either.
  formats: { date: /^\d{4}-\d{2}-\d{2}$/, 'date-time': () => true },
}).compile(schema)

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex')

function baseManifest(): RuntimeManifest {
  return {
    manifest_version: '1.0',
    run_id: 'run-schema-check',
    attempt_id: 'attempt-1',
    task_id: 'task-schema-check',
    session_id: 'session-schema-check',
    workspace_id: 'ws-supply-analysis',
    agent_version_id: 'agent-supply-v1',
    agent_configuration: {
      system_prompt: '你是供应链分析助手，只能在当前用户授权的数据范围内提供准确回答。',
      skill_instructions: [],
    },
    user_context: { user_id: 'usr-linlan', tenant_id: 'tenant-demo', role_ids: ['role-employee'] },
    permission_policy: { approval_mode: 'risk_based', network_policy: 'deny', write_policy: 'workspace_only' },
    skills: [{ id: 'skill-inventory', version: '1.0.0' }],
    tools: [{ id: 'tool-inventory-read', version: '1.0.0' }],
    data_scopes: ['region:east'],
    knowledge_context: [],
    model_route_id: null,
    input: { message: 'summarize inventory', file_mounts: [] },
    budget: { scope_task_id: 'task-schema-check', cumulative_limits: { max_duration_ms: null, max_tool_calls: null, max_output_bytes: null }, reservation: { duration_ms: 5000, tool_calls: 10, output_bytes: 64 * 1024 }, enforcement: { duration: 'hard', tool_calls: 'hard', output_bytes: 'hard', tokens: 'unsupported', cost: 'unsupported' } },
    limits: { timeout_seconds: 5, max_output_bytes: 64 * 1024, max_tool_calls: 10 },
    created_at: '2026-08-29T10:00:00.000Z',
    trace_id: 'trace-schema-check',
  }
}

type SkillInstruction = RuntimeManifest['agent_configuration']['skill_instructions'][number]

function inlineSkill(): SkillInstruction {
  return {
    id: 'skill-inventory',
    version: '1.0.0',
    instructions: '读取当前授权范围内的库存信息，说明数据口径，并明确列出缺料风险和建议动作。',
  }
}

function externalizedSkill(): SkillInstruction {
  const instructions = 'Read references/value.txt and return the exact immutable value.'
  const markdown = `---\nname: inventory-analysis\ndescription: Verify filesystem-backed Skill loading.\n---\n${instructions}\n`
  return {
    id: 'skill-inventory',
    name: 'inventory-analysis',
    description: 'Verify filesystem-backed Skill loading.',
    version: '1.0.0',
    artifact_ref: `packages/inventory-analysis/${'a'.repeat(64)}`,
    // Mirrors the adapter contract: instructions_sha256 covers the loaded
    // instruction body, while the SKILL.md index entry covers the whole file.
    instructions_sha256: sha256(instructions),
    files: [
      { path: 'SKILL.md', sha256: sha256(markdown), size: Buffer.byteLength(markdown) },
      { path: 'references/value.txt', sha256: sha256('value'), size: 5 },
    ],
  }
}

function applySkill(mutate: (skill: SkillInstruction) => void) {
  const manifest = baseManifest()
  const skill = inlineSkill()
  mutate(skill)
  manifest.agent_configuration.skill_instructions = [skill]
  return manifest
}

it('selected_skill is an exact Session root reference fixed in both skill snapshots', () => {
  const manifest = baseManifest()
  const skill = inlineSkill()
  manifest.skills = [{ id: skill.id, version: skill.version }]
  manifest.agent_configuration.skill_instructions = [skill]
  manifest.selected_skill = `${skill.id}@${skill.version}`
  assertBothAccept(manifest, 'selected root')
  assert.throws(() => compileRuntimeManifest({ ...manifest, selected_skill: `${skill.id}@9.9.9` }), /selected_skill is not declared/)
  assert.throws(() => compileRuntimeManifest({ ...manifest, purpose: 'automation' }), /selected_skill is only allowed/)
})

function schemaErrors(manifest: RuntimeManifest) {
  const valid = validate(JSON.parse(JSON.stringify(manifest)))
  return { valid, errors: validate.errors ?? [] }
}

function assertBothReject(manifest: RuntimeManifest, compilePattern: RegExp, label: string) {
  const { valid, errors } = schemaErrors(manifest)
  assert.equal(valid, false, `${label} should be rejected by the schema: ${JSON.stringify(errors)}`)
  assert.throws(() => compileRuntimeManifest(manifest), compilePattern, `${label} should be rejected by the compiler`)
}

function assertBothAccept(manifest: RuntimeManifest, label: string) {
  const { valid, errors } = schemaErrors(manifest)
  assert.equal(valid, true, `${label} should pass the schema: ${JSON.stringify(errors)}`)
  assert.doesNotThrow(() => compileRuntimeManifest(manifest), `${label} should pass the compiler`)
}

describe('Runtime Manifest Schema / compiler boundary', () => {
  it('EX-02 accepts a session-summary run and a conversation summary; rejects misuse', () => {
    const turn = baseManifest()
    turn.input.conversation_history = [{ role: 'user', content: '首条' }]
    turn.input.conversation_summary = { content: '摘要', covered_message_count: 3, sha256: sha256('摘要') }
    assertBothAccept(turn, 'conversation summary')
    const forged = structuredClone(turn)
    forged.input.conversation_summary!.sha256 = sha256('另一段')
    assert.throws(() => compileRuntimeManifest(forged), /conversation_summary is invalid/)

    const summaryRun = baseManifest()
    summaryRun.purpose = 'session-summary'
    summaryRun.summary_target = { session_id: 'session-long', covered_through_message_id: 'message-9' }
    summaryRun.session_id = null
    summaryRun.workspace_id = ''
    summaryRun.agent_version_id = null
    summaryRun.skills = []
    summaryRun.tools = []
    assertBothAccept(summaryRun, 'session-summary run')
    const withTools = structuredClone(summaryRun)
    withTools.tools = [{ id: 'read', version: '1.0.0' }]
    assert.throws(() => compileRuntimeManifest(withTools), /session-summary runs carry no Agent/)
    // GC-S5：自动回复带空间与群助手的版本，但没有会话、工具、文件和历史。
    const autoReply = baseManifest()
    autoReply.purpose = 'group-auto-reply'
    autoReply.session_id = null
    autoReply.skills = []
    autoReply.tools = []
    assertBothAccept(autoReply, 'group-auto-reply run')
    autoReply.tools = [{ id: 'read', version: '1.0.0' }]
    assert.throws(() => compileRuntimeManifest(autoReply), /group-auto-reply/)
    const strayTarget = baseManifest()
    strayTarget.summary_target = { session_id: 's', covered_through_message_id: 'm' }
    assert.throws(() => compileRuntimeManifest(strayTarget), /summary_target is required for and only allowed/)
  })

  it('提示词增强接受无 Session/Agent/工具的固定系统运行，并拒绝能力或错误目标', () => {
    const manifest = baseManifest()
    manifest.purpose = 'prompt-enhancement'
    manifest.prompt_enhancement_target = { enhancement_id: 'enhancement-1' }
    manifest.session_id = null
    manifest.workspace_id = ''
    manifest.agent_version_id = null
    manifest.skills = []
    manifest.tools = []
    manifest.data_scopes = []
    manifest.knowledge_context = []
    manifest.permission_policy = { approval_mode: 'never', network_policy: 'deny', write_policy: 'deny' }
    manifest.agent_configuration = { system_prompt: '你是提问改写助手，只输出改写后的提问，不回答提问本身。', skill_instructions: [] }
    assertBothAccept(manifest, 'prompt-enhancement run')
    manifest.prompt_enhancement_target.reasoning_effort = 'medium'
    assertBothAccept(manifest, 'manual enhancement')
    manifest.prompt_enhancement_target.reasoning_effort = 'low'
    assertBothAccept(manifest, 'prompt prediction')
    const invalidEffort = structuredClone(manifest)
    Object.assign(invalidEffort.prompt_enhancement_target!, { reasoning_effort: 'max' })
    assertBothReject(invalidEffort, /reasoning_effort|allowed values/, 'unsupported reasoning effort')

    const withTools = structuredClone(manifest)
    withTools.tools = [{ id: 'read', version: '1.0.0' }]
    assertBothReject(withTools, /prompt-enhancement runs carry no Agent|maxItems|must NOT have more/, 'enhancement run with tools')
    const strayTarget = baseManifest()
    strayTarget.prompt_enhancement_target = { enhancement_id: 'enhancement-1' }
    assert.throws(() => compileRuntimeManifest(strayTarget), /prompt_enhancement_target is required for and only allowed/)
  })

  it('项目档案已删除：契约不再有 project-archive 目的与 archive_target', () => {
    const archiveRun = baseManifest() as RuntimeManifest & { archive_target?: unknown }
    ;(archiveRun as { purpose?: string }).purpose = 'project-archive'
    archiveRun.archive_target = { workspace_id: 'ws-team', update_id: 'warchup-1' }
    assert.equal(schemaErrors(archiveRun).valid, false, 'retired project-archive run')
  })

  it('accepts a bounded MCP Connector snapshot and rejects secret or unsupported transport fields', () => {
    const manifest = baseManifest()
    manifest.permission_policy.network_policy = 'allowlist'
    manifest.mcp_connections = [{
      connector_id: 'connector-crm', server_name: 'crm', transport: 'streamable-http',
      endpoint: 'https://mcp.example.test/rpc', auth_type: 'bearer', capability_digest: 'a'.repeat(64),
    }]
    assertBothAccept(manifest, 'approved MCP Connector snapshot')

    const secret = structuredClone(manifest) as RuntimeManifest & { mcp_connections: Array<Record<string, unknown>> }
    secret.mcp_connections[0]!['credential'] = 'must-not-enter-manifest'
    assertBothReject(secret, /未声明字段/, 'MCP snapshot containing a secret field')

    const unsupported = structuredClone(manifest)
    unsupported.mcp_connections![0]!.transport = 'stdio' as 'streamable-http'
    assertBothReject(unsupported, /仅支持 streamable-http/, 'unsupported MCP transport')
  })

  it('accepts a Task manifest without a product Session and still requires task_id', () => {
    const manifest = baseManifest()
    manifest.session_id = null
    assertBothAccept(manifest, 'session-neutral Task')
    const missingTask: Partial<RuntimeManifest> = structuredClone(manifest)
    delete missingTask.task_id
    const { valid } = schemaErrors(missingTask as RuntimeManifest)
    assert.equal(valid, false)
    assert.throws(() => compileRuntimeManifest(missingTask as RuntimeManifest), /task_id/)
  })

  it('requires an immutable PF-02 budget snapshot and rejects reservations that differ from Attempt limits', () => {
    const missingBudget: Partial<RuntimeManifest> = baseManifest()
    delete missingBudget.budget
    const missingResult = schemaErrors(missingBudget as RuntimeManifest)
    assert.equal(missingResult.valid, false)
    assert.throws(() => compileRuntimeManifest(missingBudget as RuntimeManifest), /budget/)
    assert.doesNotThrow(() => compileRuntimeManifest(normalizePersistedRuntimeManifest(
      missingBudget as RuntimeManifest,
    )), 'the explicit persisted-record upgrade bridge keeps pre-PF-02 Attempts executable')

    const mismatched = baseManifest()
    mismatched.budget.reservation.tool_calls = mismatched.limits.max_tool_calls - 1
    assert.equal(schemaErrors(mismatched).valid, true, 'JSON Schema owns structure; compiler owns cross-field equality')
    assert.throws(() => compileRuntimeManifest(mismatched), /reservation must match/)
  })

  it('accepts inline Skills with and without content-bearing files at both boundaries', () => {
    assertBothAccept(applySkill(() => undefined), 'inline Skill')
    const content = 'reference-content'
    assertBothAccept(applySkill(skill => {
      skill.files = [{ path: 'references/data.txt', content, sha256: sha256(content), size: Buffer.byteLength(content) }]
    }), 'inline Skill with files')
  })

  it('accepts externalized Skills (artifact_ref + instructions_sha256 + file index) at both boundaries', () => {
    assertBothAccept(applySkill(skill => {
      const external = externalizedSkill()
      delete skill.instructions
      Object.assign(skill, external)
    }), 'externalized Skill')
  })

  it('rejects externalized Skills missing instructions_sha256, files, or the SKILL.md entry at both boundaries', () => {
    assertBothReject(applySkill(skill => {
      const { instructions_sha256: _dropped, ...rest } = externalizedSkill()
      delete skill.instructions
      Object.assign(skill, rest)
    }), /instructions_sha256/, 'externalized Skill missing instructions_sha256')

    assertBothReject(applySkill(skill => {
      const { files: _dropped, ...rest } = externalizedSkill()
      delete skill.instructions
      Object.assign(skill, rest)
    }), /SKILL\.md/, 'externalized Skill missing files index')

    assertBothReject(applySkill(skill => {
      const external = externalizedSkill()
      external.files = external.files!.filter(file => file.path !== 'SKILL.md')
      delete skill.instructions
      Object.assign(skill, external)
    }), /SKILL\.md/, 'externalized file index without SKILL.md')
  })

  it('rejects invalid artifact_ref at both boundaries', () => {
    assertBothReject(applySkill(skill => {
      const external = externalizedSkill()
      external.artifact_ref = '../escape/abc'
      delete skill.instructions
      Object.assign(skill, external)
    }), /artifact reference is invalid/, 'invalid artifact_ref')
    for (const segment of ['..', '.']) {
      assertBothReject(applySkill(skill => {
        const external = externalizedSkill()
        external.artifact_ref = `packages/${segment}/${'a'.repeat(64)}`
        delete skill.instructions
        Object.assign(skill, external)
      }), /artifact reference is invalid/, `artifact_ref with ${segment} package segment`)
    }
    for (const [ref, label] of [
      ['packages/only-segment', 'missing digest segment'],
      [`packages/ok/${'a'.repeat(32)}`, 'short digest'],
      [`packages/ok/${'A'.repeat(64)}`, 'non-lowercase digest'],
    ] as const) {
      assertBothReject(applySkill(skill => {
        const external = externalizedSkill()
        external.artifact_ref = ref
        delete skill.instructions
        Object.assign(skill, external)
      }), /artifact reference is invalid/, `artifact_ref with ${label}`)
    }
  })

  it('rejects legacy artifact_ref shapes (symbol-edged package segments) at both boundaries', () => {
    // B-02 唯一引用规则：旧版生成器只替换非法字符并截断、未清理首尾符号，
    // 中文名落成 packages/____/<sha>——Schema/编译/存储读写同口径，不再接受。
    for (const segment of ['____', '-degenerate', 'degenerate.', '.hidden', '._edge_', 'a'.repeat(63) + '-']) {
      assertBothReject(applySkill(skill => {
        const external = externalizedSkill()
        external.artifact_ref = `packages/${segment}/${'a'.repeat(64)}`
        delete skill.instructions
        Object.assign(skill, external)
      }), /artifact reference is invalid/, `legacy artifact_ref ${segment}`)
    }
  })

  it('rejects externalized file index entries carrying inline content at both boundaries', () => {
    const body = 'content that must not live in the manifest'
    assertBothReject(applySkill(skill => {
      const external = externalizedSkill()
      external.files = external.files!.map(file =>
        file.path === 'SKILL.md' ? file : { ...file, content: body, sha256: sha256(body), size: Buffer.byteLength(body) })
      delete skill.instructions
      Object.assign(skill, external)
    }), /不得携带 content/, 'externalized file index with inline content')
  })

  it('permits large Excel text at both boundaries without extending the ordinary file allowance', () => {
    const manifest = baseManifest()
    const content = 'a'.repeat(1024 * 1024 + 1)
    const mount = {
      file_id: 'file-large', mount_path: '/workspace/input/01-book.txt', access: 'read_only' as const,
      source_name: 'book.XLSX', media_type: 'application/octet-stream',
      content_sha256: sha256(content), content,
    }
    manifest.input.file_mounts = [mount]
    assertBothAccept(manifest, 'large spreadsheet')
    mount.source_name = 'book.txt'
    assertBothReject(manifest, /1 MB/, 'ordinary file')
  })

  it('accepts an artifact revision on a file mount and rejects malformed ones at both boundaries', () => {
    const withRevision = (revision: unknown) => {
      const manifest = baseManifest()
      const content = '# 周报\n第一版'
      manifest.input.file_mounts = [{
        file_id: 'file-artifact-1', mount_path: '/workspace/input/01-report.txt', access: 'read_only',
        source_name: 'report.md', media_type: 'text/markdown; charset=utf-8',
        content_sha256: sha256(content), content,
        artifact_revision: revision as { artifact_id: string; version: number },
      }]
      return manifest
    }
    assertBothAccept(withRevision({ artifact_id: 'artifact-abc123', version: 2 }), 'artifact revision')
    assertBothReject(withRevision({ artifact_id: 'artifact-abc123', version: 0 }), /artifact revision is invalid/, 'version 0')
    assertBothReject(withRevision({ artifact_id: '../escape', version: 1 }), /artifact revision is invalid/, 'malformed artifact id')
  })

  it('original file mounts (2b-4): references only, under input/original/, and only with bash', () => {
    const withOriginal = (overrides: Partial<NonNullable<RuntimeManifest['input']['original_mounts']>[number]> = {}, tools = ['bash']) => {
      const manifest = baseManifest()
      manifest.tools = tools.map(id => ({ id, version: '1.0.0' }))
      manifest.input.original_mounts = [{
        file_id: 'file-artifact-1', mount_path: '/workspace/input/original/01-data.xlsx', access: 'read_only',
        source_name: '数据.xlsx', media_type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        sha256: 'a'.repeat(64), size_bytes: 1024, artifact_revision: { artifact_id: 'artifact-abc123', version: 1 },
        ...overrides,
      }]
      return manifest
    }
    assertBothAccept(withOriginal(), 'xlsx original with bash')
    assertBothReject(withOriginal({ mount_path: '/workspace/input/01-data.xlsx' }), /input\/original/, 'outside input/original')
    assertBothReject(withOriginal({ mount_path: '/workspace/input/original/run.sh' }), /input\/original/, 'extension not accepted')
    assertBothReject(withOriginal({ sha256: 'xyz' }), /sha256 is invalid/, 'malformed digest')
    assertBothReject(withOriginal({ size_bytes: 20 * 1024 * 1024 + 1 }), /size is invalid/, 'over 20 MB')
    assertBothReject(withOriginal({ content: 'bytes' } as never), /undeclared fields: content/, 'bytes never travel in the Manifest')
    // Without bash nothing can read the original; the compiler refuses the combination.
    assert.throws(() => compileRuntimeManifest(withOriginal({}, ['read'])), /require the bash tool/)
    const twice = withOriginal()
    twice.input.original_mounts!.push({ ...twice.input.original_mounts![0]!, mount_path: '/workspace/input/original/02-data.xlsx' })
    assert.throws(() => compileRuntimeManifest(twice), /duplicate original mount/)
  })

  it('rejects structural ambiguities at both boundaries', () => {
    const cases: Array<[string, (skill: SkillInstruction) => void, RegExp]> = [
      ['externalized Skill carrying inline instructions', skill => Object.assign(skill, externalizedSkill()), /内联 instructions/],
      ['orphan instructions_sha256 on an inline Skill', skill => { skill.instructions_sha256 = 'a'.repeat(64) }, /instructions_sha256/],
      ['undeclared field', skill => Object.assign(skill, { unsigned_field: true }), /未声明字段/],
    ]
    for (const [label, mutate, compilePattern] of cases) {
      assertBothReject(applySkill(mutate), compilePattern, label)
    }
  })

  it('rejects inline Skills missing instructions or file content at both boundaries', () => {
    assertBothReject(applySkill(skill => { delete skill.instructions }), /instructions must be at least/, 'inline Skill missing instructions')
    assertBothReject(applySkill(skill => {
      skill.files = [{ path: 'references/data.txt', sha256: sha256('x'), size: 1 }]
    }), /只能由受控文件夹引用省略/, 'inline file missing content')
  })

  it('rejects externalized file index whose declared sizes exceed the byte budget (compiler only)', () => {
    // 声明大小总和属内容侧预算：schema 只校验单项为非负整数，不合计；编译器汇总拒绝。
    const manifest = applySkill(skill => {
      const external = externalizedSkill()
      external.files = [
        { path: 'SKILL.md', sha256: 'a'.repeat(64), size: MAX_SKILL_BYTES },
        { path: 'references/big.txt', sha256: 'b'.repeat(64), size: 1 },
      ]
      delete skill.instructions
      Object.assign(skill, external)
    })
    const { valid } = schemaErrors(manifest)
    assert.equal(valid, true, 'declared size sum is a compiler-side budget; the schema does not total sizes')
    assert.throws(() => compileRuntimeManifest(manifest), /超过 1 MB/)
  })

  it('keeps content checks in the compiler: the schema accepts a file whose sha256 does not match its content', () => {
    const manifest = applySkill(skill => {
      skill.files = [{ path: 'references/data.txt', content: 'actual', sha256: sha256('forged'), size: 6 }]
    })
    const { valid } = schemaErrors(manifest)
    assert.equal(valid, true, 'digest mismatch is content validation; the schema does not read bodies')
    assert.throws(() => compileRuntimeManifest(manifest), /摘要不匹配/)
  })

  it('records built-in Skills that were covered or disabled, and rejects malformed exclusions', () => {
    const withExclusions = (exclusions: unknown) => ({ ...baseManifest(), builtin_skill_exclusions: exclusions }) as RuntimeManifest
    assertBothAccept(withExclusions([
      { skill: 'dsh-work-html-page@1.0.0', reason: 'covered', covered_by: 'skill-inventory@1.0.0' },
      { skill: 'dsh-work-file-analysis@1.0.0', reason: 'disabled' },
    ]), 'covered and disabled built-in Skills')
    assertBothReject(withExclusions([{ skill: 'skill-inventory@1.0.0', reason: 'disabled' }]), /built-in Skill reference/, 'non built-in exclusion')
    assertBothReject(withExclusions([{ skill: 'dsh-work-html-page@1.0.0', reason: 'removed' }]), /reason is invalid/, 'unknown reason')
    assertBothReject(withExclusions([{ skill: 'dsh-work-html-page@1.0.0', reason: 'disabled', note: 'x' }]), /unsupported field/, 'extra field')
    assertBothReject(withExclusions([]), /non-empty/, 'empty exclusions')
    // Cross references are content checks: the schema only sees well-formed strings.
    const dangling = withExclusions([{ skill: 'dsh-work-html-page@1.0.0', reason: 'covered', covered_by: 'skill-other@1.0.0' }])
    assert.equal(schemaErrors(dangling).valid, true)
    assert.throws(() => compileRuntimeManifest(dangling), /covered_by must reference an assembled Skill/)
    const both = withExclusions([{ skill: 'dsh-work-html-page@1.0.0', reason: 'disabled' }])
    both.skills = [...both.skills, { id: 'dsh-work-html-page', version: '1.0.0' }]
    assert.throws(() => compileRuntimeManifest(both), /both excluded and assembled/)
  })

  it('模型路由方案 4.2：固定不含密钥的路由快照，拒绝未知字段、不安全取值与路由编号不一致', () => {
    const route = {
      route_id: 'route-default', route_key: 'default', provider_key: 'deepseek-official',
      provider_type: 'openai-completions' as const, model_key: 'deepseek-v4-pro',
      base_url: 'https://api.deepseek.com', credential_ref_id: 'credential-deepseek', trust_level: 'external' as const,
    }
    const pinned = baseManifest()
    pinned.model_route_id = 'route-default'
    pinned.model_route = { ...route }
    assertBothAccept(pinned, 'model route snapshot')

    const withSecret = structuredClone(pinned)
    Object.assign(withSecret.model_route!, { api_key: 'sk-secret' })
    assertBothReject(withSecret, /unsupported field: api_key/, 'model route with a secret field')

    const badKey = structuredClone(pinned)
    badKey.model_route!.provider_key = 'Bad Key\nid: x'
    assertBothReject(badKey, /provider_key is invalid/, 'model route with an unsafe provider key')

    const badProtocol = structuredClone(pinned)
    ;(badProtocol.model_route as { provider_type: string }).provider_type = 'anthropic-messages'
    assertBothReject(badProtocol, /provider_type is not supported/, 'model route with a closed protocol')

    const badUrl = structuredClone(pinned)
    badUrl.model_route!.base_url = 'file:///etc/passwd'
    assertBothReject(badUrl, /base_url is invalid/, 'model route with a non-http base url')

    const badModel = structuredClone(pinned)
    badModel.model_route!.model_key = 'model"\n- id: acp'
    assertBothReject(badModel, /model_key is invalid/, 'model route with an unsafe model key')

    const mismatch = structuredClone(pinned)
    mismatch.model_route_id = 'route-other'
    assert.throws(() => compileRuntimeManifest(mismatch), /does not match model_route_id/)
  })

  it('Schema 中的模型标识正则与代码共用的 MODEL_KEY_PATTERN 一致', () => {
    assert.equal(schema.properties.model_route.properties.model_key.pattern, MODEL_KEY_PATTERN.source)
  })

  it('数据防护方案 D12 补充：记录未装配的联网搜索，拒绝同时装配或未知原因', () => {
    const unavailable = baseManifest()
    unavailable.unavailable_tools = [{ tool: 'web_search', reason: 'model_route_unsupported' }]
    assertBothAccept(unavailable, 'unavailable web search')
    const assembled = structuredClone(unavailable)
    assembled.tools.push({ id: 'web_search', version: '1.0.0' })
    assert.throws(() => compileRuntimeManifest(assembled), /both unavailable and assembled: web_search/)
    const unknown = structuredClone(unavailable)
    ;(unknown.unavailable_tools![0] as { reason: string }).reason = 'other'
    assert.throws(() => compileRuntimeManifest(unknown), /unavailable_tools.reason is invalid/)
  })

  it('读取网页方案 6.3：记录有代理配置时未装配的读取网页，原因必须对应', () => {
    const unavailable = baseManifest()
    unavailable.unavailable_tools = [
      { tool: 'web_search', reason: 'model_route_unsupported' },
      { tool: 'web_fetch', reason: 'proxy_configured' },
    ]
    assertBothAccept(unavailable, 'unavailable web fetch')
    const assembled = structuredClone(unavailable)
    assembled.tools.push({ id: 'web_fetch', version: '1.0.0' })
    assert.throws(() => compileRuntimeManifest(assembled), /both unavailable and assembled: web_fetch/)
    const mismatched = baseManifest()
    mismatched.unavailable_tools = [{ tool: 'web_fetch', reason: 'model_route_unsupported' } as never]
    assert.throws(() => compileRuntimeManifest(mismatched), /unavailable_tools.reason is invalid/)
  })

  it('记录默认模型不能看图时未装配的读取图片；image_input 只接受 true', () => {
    const unavailable = baseManifest()
    unavailable.tools = unavailable.tools.filter(tool => tool.id !== 'read_image')
    unavailable.unavailable_tools = [{ tool: 'read_image', reason: 'model_route_unsupported' }]
    assertBothAccept(unavailable, 'unavailable read_image')
    unavailable.tools.push({ id: 'read_image', version: '1.0.0' })
    assert.throws(() => compileRuntimeManifest(unavailable), /both unavailable and assembled: read_image/)
    const route = {
      route_id: 'route-default', route_key: 'default', provider_key: 'acme-llm', provider_type: 'openai-completions' as const,
      model_key: 'acme-vision', base_url: 'https://llm.acme.example/v1', credential_ref_id: 'credential-acme', trust_level: 'external' as const,
    }
    const vision = baseManifest()
    vision.model_route_id = route.route_id
    vision.model_route = { ...route, image_input: true }
    assertBothAccept(vision, 'image input route')
    vision.model_route = { ...route, image_input: false as never }
    assert.throws(() => compileRuntimeManifest(vision), /model_route.image_input is invalid/)
  })

  it('pins model requirements and rejects unknown, repeated or malformed declarations', () => {
    assertBothAccept({ ...baseManifest(), model_requirements: ['long-context', 'structured-output'] }, 'declared requirements')
    assertBothAccept({ ...baseManifest(), model_requirements: [] }, 'no extra requirements')
    for (const value of [['unknown'], ['long-context', 'long-context'], 'structured-output', null]) {
      assertBothReject({ ...baseManifest(), model_requirements: value } as RuntimeManifest, /model_requirements/, 'invalid model requirements')
    }
  })

  it('PF-04 pins a bounded approval checkpoint in a resumed Attempt', () => {
    const manifest = baseManifest()
    manifest.attempt_id = 'attempt-resumed'
    const checkpointContext = {
      pending_action: { arguments: { orderId: '42', expectedVersion: 'etag-v1' } },
      completed_tool_results: [{
        call_id: 'call-read-1', tool_name: 'erp.read', parameter_digest: 'c'.repeat(64),
        result: { status: 'open' },
      }],
      workspace_files: [{
        path: 'output/库存报告.md', content: '# Draft\n',
        sha256: createHash('sha256').update('# Draft\n').digest('hex'),
      }],
      assistant_output: '已读取订单，等待更新审批。',
    }
    const parameterDigest = createHash('sha256').update(canonicalJson(checkpointContext.pending_action.arguments)).digest('hex')
    const checkpointContextSha256 = createHash('sha256').update(canonicalJson(checkpointContext)).digest('hex')
    manifest.resume = {
      strategy: 'new-attempt-context-v1', checkpoint_id: 'checkpoint-1', checkpoint_digest: 'a'.repeat(64),
      source_attempt_id: 'attempt-1', approval_id: 'approval-1', action_name: 'erp.update',
      parameter_digest: parameterDigest, resource_ref: 'erp://orders/42', data_version: 'etag-v1',
      approved_by: 'usr-admin', approved_at: '2026-09-22T10:00:00.000Z',
      checkpoint_context_sha256: checkpointContextSha256,
      checkpoint_context: checkpointContext,
    }
    assertBothAccept(manifest, 'persistent approval resume')
    const traversal = structuredClone(manifest)
    traversal.resume!.checkpoint_context.workspace_files[0]!.path = 'output/../库存报告.md'
    assertBothReject(traversal, /workspace file|pattern/, 'checkpoint traversal path')
    assertBothReject({ ...manifest, resume: { ...manifest.resume, parameter_digest: 'changed' } } as RuntimeManifest, /digest/, 'invalid resume digest')
    const tampered = {
      ...manifest,
      resume: {
        ...manifest.resume,
        checkpoint_context: {
          ...manifest.resume.checkpoint_context,
          pending_action: { arguments: { orderId: 'changed' } },
        },
      },
    } as RuntimeManifest
    assert.equal(schemaErrors(tampered).valid, true, 'JSON Schema owns structure; compiler owns checkpoint digest integrity')
    assert.throws(() => compileRuntimeManifest(tampered), /digest/, 'tampered checkpoint action should fail content integrity')
  })

  it('PF-05 pins only bounded reviewed memory versions', () => {
    const manifest = baseManifest()
    manifest.memory_context = [{
      memoryVersionId: 'memory-version-1',
      title: '报告展示偏好',
      version: 2,
      kind: 'preference',
      visibility: 'private',
      contentDigest: 'd'.repeat(64),
      excerpt: '报告先给结论，再列证据和待确认项。',
    }]
    assertBothAccept(manifest, 'controlled memory context')
    const duplicate = structuredClone(manifest)
    duplicate.memory_context!.push(structuredClone(duplicate.memory_context![0]!))
    assert.equal(schemaErrors(duplicate).valid, true, 'field-level uniqueness belongs to the compiler')
    assert.throws(() => compileRuntimeManifest(duplicate), /duplicate versions/)
    assertBothReject({
      ...manifest,
      memory_context: [{ ...manifest.memory_context[0]!, contentDigest: 'not-a-digest' }],
    } as RuntimeManifest, /contentDigest/, 'invalid memory digest')
  })

  it('全局规则：结构、上限、适用的运行目的与摘要', () => {
    const items = [{ id: 'agent-rule-1', content: '对外文字用公司全称。' }, { id: 'agent-rule-2', content: '😀'.repeat(2000) }]
    const rules = (value: typeof items) => ({ revision: 2, sha256: platformRulesSha256(value), items: value })
    const manifest = { ...baseManifest(), platform_rules: rules(items) }
    assertBothAccept(manifest, 'platform rules')
    const invalid = (platform_rules: unknown, label: string) => assertBothReject({ ...manifest, platform_rules } as RuntimeManifest, /platform_rules/, label)
    invalid(rules([]), 'no rules')
    invalid({ ...rules(items), revision: 0 }, 'revision')
    invalid({ ...rules(items), extra: true }, 'unknown field')
    invalid(rules([{ id: 'agent-rule-1', content: '字'.repeat(2001) }]), 'rule too long')
    invalid(rules([{ id: 'agent-rule-1', content: ' ' }]), 'blank rule')
    invalid(rules([{ ...items[0]!, name: '名称' } as typeof items[number]]), 'rule name must not be sent')
    // 摘要、合计字数、重复与运行目的由编译器检查。
    const compile = (value: Partial<RuntimeManifest>) => () => compileRuntimeManifest({ ...manifest, ...value })
    assert.throws(compile({ platform_rules: { ...rules(items), sha256: 'a'.repeat(64) } }), /sha256/)
    assert.throws(compile({ platform_rules: rules([items[0]!, items[0]!]) }), /duplicate/)
    assert.throws(compile({ platform_rules: rules([...items, { id: 'agent-rule-3', content: '字'.repeat(2000) }]) }), /too long/)
    assert.throws(compile({ purpose: 'admin-assistant' }), /not allowed/)
    assert.doesNotThrow(compile({ purpose: 'automation' }))
  })

  it('项目空间 S1 pins the project brief version with a matching digest', () => {
    const manifest = baseManifest()
    const content = '目标：本季度把华东区缺货率降到 3% 以下。'
    manifest.project_context = {
      brief: { version_id: 'wbrief-1', version_no: 2, content, content_sha256: sha256(content), due_date: '2026-12-31' },
    }
    assertBothAccept(manifest, 'project brief context')
    assertBothAccept({ ...manifest, project_context: { brief: { ...manifest.project_context.brief!, due_date: null } } }, 'brief without due date')
    const tampered = { ...manifest, project_context: { brief: { ...manifest.project_context.brief!, content: '已被篡改' } } }
    assert.equal(schemaErrors(tampered).valid, true, 'digest/body matching belongs to the compiler')
    assert.throws(() => compileRuntimeManifest(tampered), /content_sha256/)
    assertBothReject({
      ...manifest,
      project_context: { brief: { ...manifest.project_context.brief!, extra: true } },
    } as unknown as RuntimeManifest, /project_context|brief/, 'unknown brief field')
  })

  it('GC-S1 历史消息可带 sender 与 sent_at，个人对话可以没有', () => {
    const withHistory = (message: Record<string, unknown>) => ({
      ...baseManifest(),
      input: { message: 'summarize inventory', file_mounts: [], conversation_history: [{ role: 'user', content: '供应商说明天发货', ...message }] },
    }) as unknown as RuntimeManifest
    assertBothAccept(withHistory({}), 'history without sender')
    assertBothAccept(withHistory({ sender: '周启明', sent_at: '2026-12-25T16:30:00.000Z' }), 'history with sender and time')
    assertBothReject(withHistory({ sender: ' ' }), /sender or sent_at/, 'blank sender')
    assertBothReject(withHistory({ sent_at: '昨天' }), /sender or sent_at/, 'invalid time')
    assertBothReject(withHistory({ sent_at: '2026-12-26 00:30' }), /sender or sent_at/, 'local time without zone')
    assertBothReject(withHistory({ department: '采购部' }), /sender or sent_at/, 'unknown history field')
  })

  it('GC-S1 group_context 只接受群名、发问人、成员与当前 Agent 的名称', () => {
    const group = { name: '华东到货跟踪', asker: '林岚', members: ['林岚', '周启明'], agents: ['采购助手'], self: '采购助手' }
    const withGroup = (context: unknown) => ({ ...baseManifest(), group_context: context }) as unknown as RuntimeManifest
    assertBothAccept(withGroup(group), 'group context')
    assertBothReject(withGroup({ ...group, asker: '' }), /group_context/, 'blank asker')
    assertBothReject(withGroup({ ...group, members: ['林岚', ' '] }), /group_context/, 'blank member')
    assertBothReject(withGroup({ ...group, self: undefined }), /group_context/, 'missing self')
    assertBothReject(withGroup({ ...group, departments: ['采购部'] }), /group_context/, 'only names are carried')
  })

  it('GC-S2 quoted_message 只随群组出现，最多 4000 字；原文不可用时不带其他字段', () => {
    const group = { name: '华东到货跟踪', asker: '林岚', members: ['林岚', '周启明'], agents: ['采购助手'], self: '采购助手' }
    const quoted = { role: 'user', sender: '周启明', sent_at: '2026-12-26T06:05:00.000Z', content: '报价 12.5 元' }
    const withQuote = (value: unknown) => {
      const manifest = { ...baseManifest(), group_context: group }
      return { ...manifest, input: { ...manifest.input, quoted_message: value } } as unknown as RuntimeManifest
    }
    assertBothAccept(withQuote(quoted), 'quoted message')
    assertBothAccept(withQuote({ ...quoted, role: 'assistant', content: '长'.repeat(4000), truncated: true }), 'truncated quote')
    assertBothAccept(withQuote({ unavailable: true }), 'unavailable quote')
    assertBothReject(withQuote({ ...quoted, content: '长'.repeat(4001) }), /quoted_message/, 'too long')
    assertBothReject(withQuote({ ...quoted, content: ' ' }), /quoted_message/, 'blank content')
    assertBothReject(withQuote({ ...quoted, sender: '' }), /quoted_message/, 'blank sender')
    assertBothReject(withQuote({ ...quoted, sent_at: '昨天' }), /quoted_message/, 'invalid time')
    assertBothReject(withQuote({ ...quoted, truncated: false }), /quoted_message/, 'truncated only true')
    assertBothReject(withQuote({ ...quoted, message_id: 'm-1' }), /quoted_message/, 'unknown field')
    assertBothReject(withQuote({ unavailable: true, content: '原文' }), /quoted_message/, 'unavailable with content')
    const { group_context: _group, ...personal } = withQuote(quoted)
    assert.throws(() => compileRuntimeManifest(personal as RuntimeManifest), /quoted_message requires group_context/)
  })

  it('GC-S3 answered_by 是一个名称；unavailable_files 是非空的文件名列表，只随群组出现', () => {
    const group = { name: '华东到货跟踪', asker: '林岚', members: ['林岚', '周启明'], agents: ['采购助手'], self: '采购助手' }
    const withAnswer = (answeredBy: unknown, files?: unknown) => {
      const manifest = baseManifest()
      return {
        ...manifest, group_context: { ...group, answered_by: answeredBy },
        input: { ...manifest.input, ...(files === undefined ? {} : { unavailable_files: files }) },
      } as unknown as RuntimeManifest
    }
    assertBothAccept(withAnswer('周启明'), 'answered by a colleague')
    assertBothAccept(withAnswer('周启明', ['报价.pdf']), 'unavailable files')
    assertBothReject(withAnswer(' '), /group_context/, 'blank answerer')
    assertBothReject(withAnswer(1), /group_context/, 'answerer is not a name')
    assertBothReject(withAnswer('周启明', []), /unavailable_files/, 'empty list')
    assertBothReject(withAnswer('周启明', ['报价.pdf', ' ']), /unavailable_files/, 'blank file name')
    assertBothReject(withAnswer('周启明', '报价.pdf'), /unavailable_files/, 'not a list')
    const { group_context: _group, ...personal } = withAnswer('周启明', ['报价.pdf'])
    assert.throws(() => compileRuntimeManifest(personal as RuntimeManifest), /unavailable_files requires group_context/)
  })

  it('GC-S4 knowledge_group_paused 只接受 true，只随群组出现', () => {
    const group = { name: '华东到货跟踪', asker: '林岚', members: ['林岚'], agents: ['群助手'], self: '群助手' }
    const paused = (value: unknown) => ({ ...baseManifest(), group_context: group, knowledge_group_paused: value }) as unknown as RuntimeManifest
    assertBothAccept(paused(true), 'some group knowledge bases are paused')
    assertBothReject(paused(false), /knowledge_group_paused/, 'only true')
    const { group_context: _group, ...personal } = paused(true)
    assert.throws(() => compileRuntimeManifest(personal as RuntimeManifest), /knowledge_group_paused/)
  })

  it('project_task_thread 只接受 true', () => {
    assertBothAccept({ ...baseManifest(), project_task_thread: true }, 'project task thread')
    assertBothReject({ ...baseManifest(), project_task_thread: false } as unknown as RuntimeManifest, /project_task_thread/, 'false marker')
  })

  it('项目档案已删除：project_context 只接受项目简报', () => {
    const manifest = baseManifest()
    const items = ['缺货集中在高周转 SKU 类目。']
    assertBothReject({ ...manifest, project_context: { archive: { version_id: 'warch-1', version_no: 3, items, items_sha256: sha256(items.join('\n')) } } } as unknown as RuntimeManifest,
      /project_context/, 'retired archive context')
    assertBothReject({ ...manifest, project_context: {} } as RuntimeManifest, /project_context|required/, 'empty project context')
  })

  it('accepts up to 6 knowledge_context documents and rejects 7 in both schema and compiler', () => {
    const makeDoc = (index: number) => ({
      documentId: `weknora:doc-${index}`,
      title: `制度文档 ${index}`,
      version: '20260801.0000',
      effectiveDate: '2026-08-01',
      source: 'knowledge:供应链制度库',
      contentChecksum: sha256(`excerpt-${index}`),
      excerpt: `第 ${index} 篇制度摘要内容。`,
    })
    const six = { ...baseManifest(), knowledge_context: Array.from({ length: 6 }, (_, index) => makeDoc(index + 1)) }
    assertBothAccept(six, '6 knowledge documents')
    const seven = { ...baseManifest(), knowledge_context: Array.from({ length: 7 }, (_, index) => makeDoc(index + 1)) }
    assertBothReject(seven, /at most 6|must NOT have more/, '7 knowledge documents')
  })

  it('D2 截断方案 A：knowledge_truncated 是 Manifest 根布尔字段，编译原样保留且不得放进 knowledge_context', () => {
    const truncated = baseManifest()
    truncated.knowledge_truncated = true
    assertBothAccept(truncated, 'truncated knowledge scope')
    const compiled = compileRuntimeManifest(truncated)
    assert.equal(compiled.manifest.knowledge_truncated, true)
    assert.deepEqual(JSON.parse(compiled.canonicalJson).knowledge_truncated, true)
    assertBothAccept({ ...baseManifest(), knowledge_truncated: false }, 'explicitly not truncated')
    assertBothReject({ ...baseManifest(), knowledge_truncated: 'true' } as unknown as RuntimeManifest, /knowledge_truncated/, 'string truncation flag')
    // 截断标记只允许在 Manifest 顶层：knowledge_context 的 item schema 是封闭的。
    const nested = baseManifest()
    nested.knowledge_context = [{
      documentId: 'weknora:doc-1', title: '制度', version: '1', effectiveDate: '2026-12-01',
      dataScope: 'knowledge:制度库', contentChecksum: 'a'.repeat(64), excerpt: '内容',
      knowledge_truncated: true,
    } as unknown as RuntimeManifest['knowledge_context'][number]]
    assert.equal(schemaErrors(nested).valid, false, 'knowledge_truncated must stay at the manifest root')
  })

  it('retrieval diagnostics accept finite metadata and reject malformed values in both contracts', () => {
    const manifest = { ...baseManifest(), knowledge_hits: 5, knowledge_top_score: 0.48, knowledge_degraded_reason: 'below_threshold' }
    assertBothAccept(manifest, 'retrieval diagnostics')
    assertBothAccept({ ...manifest, knowledge_hits: 0, knowledge_top_score: null }, 'empty retrieval')
    assertBothReject({ ...manifest, knowledge_hits: -1 }, /knowledge_hits|>= 0/, 'negative hits')
    assertBothReject({ ...manifest, knowledge_hits: 0.5 }, /knowledge_hits|integer/, 'fractional hits')
    assert.throws(() => compileRuntimeManifest({ ...manifest, knowledge_top_score: Infinity }), /knowledge_top_score/)
    assertBothReject({ ...manifest, knowledge_top_score: 'invalid' } as unknown as RuntimeManifest, /knowledge_top_score|number/, 'non-number score')
    assertBothReject({ ...manifest, knowledge_degraded_reason: 'private question?' }, /knowledge_degraded_reason|pattern/, 'unsafe reason')
  })

  it('rejects the removed Agent delegation fields' , () => {
    const manifest = { ...baseManifest(), delegation_policy: { allowed_agent_version_ids: [] } } as unknown as RuntimeManifest
    assert.equal(schemaErrors(manifest).valid, false)
  })
})
