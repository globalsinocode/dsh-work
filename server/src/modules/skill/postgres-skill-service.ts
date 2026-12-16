import { tenantId } from '../../domain/tenant.ts'
import { authorizationDenied } from '../../domain/authorization-errors.ts'
import { SkillError, skillNotFound, skillConflict, skillInvalid, skillUnavailable, skillInternalFailure } from './skill-errors.ts'
import { ExecutionCapabilityUnavailableError } from '../runtime/execution-capabilities.ts'
import type { RuntimeManifest } from '../runtime/runtime-types.ts'
import { normalizeSkillTestScenario, type SkillTestScenario } from '../../domain/skill-test-scenario.ts'
import { undeclaredPythonEntry } from '../../domain/skill-python-entries.ts'
import { RequestError } from '../../domain/request-errors.ts'
import { assertStartedSkillTest, runtimeSkillFingerprint, SKILL_TEST_EVIDENCE_POLICY, SKILL_TEST_SCENARIO_POLICY, evaluateAttemptEvidence } from './skill-test-evidence.ts'
import { readSkillActivationEvidence } from './skill-activation-evidence.ts'
import type { SkillPackageArtifact } from './skill-package.ts'
import { createHash, randomUUID } from 'node:crypto'

import type {
  PublishStatus,
  SkillDefinition,
  SkillReleaseRecord,
  SkillVersionRecord,
} from '../../domain/types.ts'
import type { DatabaseClient, DatabaseTransaction } from '../../infrastructure/postgres/database.ts'
import { requireAdminModuleActor } from '../authorization/admin-actor.ts'
import type { ResourceVisibility } from '../../domain/types.ts'
import type { AuditTrail } from '../../domain/audit-trail.ts'
import { invalidSkillToolReferences } from '../runtime/builtin-tools.ts'
import type { SkillArtifactStore } from './skill-artifact-store.ts'
import { DEFAULT_SKILL_TEST_PROMPT, lockInstallationKey } from './skill-identity.ts'
import { missingPythonDependencies } from './skill-installation-plan.ts'
import { normalizeSkillCategory } from './skill-categories.ts'
import type { PythonModuleIndex } from '../runtime/execution-backend.ts'
import { normalizeBuiltinSkillScenarios } from './builtin-skills.ts'
import { describeVisibility, emptyVisibility, isEmptyVisibility, normalizeVisibility, readOneVisibility, readVisibility, replaceVisibility, visibleToUserSql } from '../authorization/resource-visibility.ts'


interface SkillRow {
  id: string
  activeArtifact?: SkillPackageArtifact | null
  missingPythonDependencies?: string[]
  name: string
  /** 版本分类只作不可变历史元数据；管理列表和广场展示 Skill 级当前分类。 */
  category: string
  skillCategory: string
  description: string
  instructions: string
  owner: string
  packageSha256?: string
  installationId: string | null
  isInstallationRoot: boolean
  installationRole: 'standalone' | 'root' | 'dependency'
  dependencies: SkillDefinition['dependencies']
  artifact: SkillPackageArtifact | null
  /** 当前版本（有草稿时为草稿）带 installationId：经安装或员工提交进入，可严格试运行。 */
  strictTest: boolean
  persistedStatus: PublishStatus
  activeVersionId: string | null
  draftVersionId: string | null
  versionId: string
  version: string
  activeVersion: string | null
  toolIds: string[]
  testPrompt: string
  coveredBuiltinScenarios: string[]
  visibility?: ResourceVisibility
  /** 待发布版本来自员工提交（功能规则 5.6）：只能经“待审核”通过发布。 */
  submissionDraft: boolean
  updatedAt: Date
}

type SkillFingerprintSource = Pick<SkillRow,
  | 'versionId'
  | 'name'
  | 'category'
  | 'description'
  | 'instructions'
  | 'toolIds'
  | 'testPrompt'
  | 'artifact'
>

type LockedSkillDraft = SkillFingerprintSource & { id: string; artifact: SkillPackageArtifact | null }

interface VersionRow {
  id: string
  skillId: string
  version: string
  name: string
  category: string
  description: string
  instructions: string
  toolIds: string[]
  testPrompt: string
  status: PublishStatus
  createdAt: Date
  createdBy: string
  publishedAt: Date | null
  publishedBy: string | null
  sourceVersion: string | null
  summary: string
  artifact: SkillPackageArtifact | null
}

interface SkillDependencyRow {
  parentVersionId: string
  versionId: string
  id: string
  name: string
  version: string
  status: PublishStatus
}

export interface SkillTestResult {
  id: string
  skillId: string
  version: string
  status: 'passed' | 'failed'
  resultSummary: string
  testedAt: string
}

export interface SkillTestRunProgress {
  runId: string
  skillId: string
  version: string
  status: 'queued' | 'running' | 'waiting' | 'cancel_requested' | 'passed' | 'failed' | 'cancelled'
  resultSummary?: string
  testedAt?: string
  steps: Array<{
    id: string
    title: string
    description: string
    status: 'pending' | 'running' | 'completed' | 'failed'
    occurredAt?: string
  }>
}

export interface RuntimeSkillConfiguration {
  testScenario?: SkillTestScenario
  id: string
  name?: string
  description?: string
  version: string
  instructions: string
  tools: string[]
  artifact?: SkillPackageArtifact
  files?: SkillPackageArtifact['files']
  dependencies?: string[]
  dependencySkills?: RuntimeSkillConfiguration[]
  disableModelInvocation?: boolean
}

export interface WorkbenchSkillDefinition {
  id: string
  /** 广场展示时固定的精确版本引用。 */
  reference: string
  name: string
  version: string
  category: string
  description: string
  owner: string
  testPrompt: string
  updatedAt: string
}

interface WorkbenchSkillRow extends Omit<WorkbenchSkillDefinition, 'updatedAt'> {
  updatedAt: Date
}

/** 已发布 Skill 包指令正文的缓存条数（每条为一个 Skill 版本）。 */
const ARTIFACT_INSTRUCTIONS_CACHE_SIZE = 500

export class PostgresSkillService {
  private publicationAvailabilityChecker?: (references: string[], requiredPackages: string[]) => Promise<void>
  private pythonEnvironment: { image: string; packages: readonly string[]; modules: PythonModuleIndex | null } | null = null
  private readonly pythonGaps = new Map<string, string[]>()
  private readonly artifactInstructions = new Map<string, string>()
  setPublicationAvailabilityChecker(checker: (references: string[], requiredPackages: string[]) => Promise<void>) { this.publicationAvailabilityChecker = checker }

  /**
   * 当前执行镜像与其中的 Python 包（2026-11-04 依赖登记）：试运行指纹带上镜像，已发布 Skill 按镜像复查依赖，
   * 缺包的 Skill 在运行前被拒绝。未设置（没有执行容器）时不复查。
   */
  setPythonEnvironment(environment: { image: string; packages: readonly string[]; modules: PythonModuleIndex | null } | null) {
    this.pythonEnvironment = environment
    this.pythonGaps.clear()
  }

  private runtimeFingerprint(skill: RuntimeSkillConfiguration) {
    return runtimeSkillFingerprint(skill, this.pythonEnvironment?.image)
  }

  /**
   * 已发布 Skill 包的指令正文。包内容按 artifactRef 与指令摘要寻址、发布后不可变，按此缓存，
   * 运行快照不必每次从包存储读取；Skill 与版本是否仍已发布每次实时查询，不受缓存影响。
   */
  private async publishedArtifactInstructions(artifact: SkillPackageArtifact): Promise<string> {
    const key = `${artifact.artifactRef}#${artifact.instructionsSha256}`
    const cached = this.artifactInstructions.get(key)
    if (cached !== undefined) {
      // 最近使用的移到末尾，超出容量时淘汰最早的。
      this.artifactInstructions.delete(key)
      this.artifactInstructions.set(key, cached)
      return cached
    }
    const { instructions } = await this.requireArtifactStore().read(artifact)
    this.artifactInstructions.set(key, instructions)
    if (this.artifactInstructions.size > ARTIFACT_INSTRUCTIONS_CACHE_SIZE) {
      this.artifactInstructions.delete(this.artifactInstructions.keys().next().value!)
    }
    return instructions
  }

  /** 某个 Skill 版本（`id@version`）在当前镜像中缺少的 Python 依赖（声明的包与重新扫描的 import）；按版本缓存。 */
  private async pythonDependencyGaps(reference: string, artifact?: SkillPackageArtifact | null): Promise<string[]> {
    const environment = this.pythonEnvironment
    if (!environment || !artifact || !artifact.files.some(file => file.path.endsWith('.py'))) return []
    const cached = this.pythonGaps.get(reference)
    if (cached) return cached
    const content = await this.requireArtifactStore().read(artifact)
    const gaps = missingPythonDependencies({ requirements: artifact.requirements ?? [], files: content.files, packages: environment.packages, modules: environment.modules })
    this.pythonGaps.set(reference, gaps)
    return gaps
  }

  /** 服务启动时：用当前执行镜像复查所有已发布 Skill 的活动版本，返回缺少依赖的 Skill（并写日志）。 */
  async recheckPublishedPythonDependencies() {
    if (!this.pythonEnvironment) return []
    const rows = await this.database<{ skillId: string; name: string; version: string; artifact: SkillPackageArtifact | null }[]>`
      select s.id as "skillId", sv.name, sv.version, sv.manifest->'artifact' as artifact
        from skills s join skill_versions sv on sv.tenant_id = s.tenant_id and sv.id = s.active_version_id
       where s.tenant_id = ${tenantId} and s.status = 'published'
    `
    const affected: Array<{ skillId: string; name: string; version: string; missing: string[] }> = []
    for (const row of rows) {
      const missing = await this.pythonDependencyGaps(`${row.skillId}@${row.version}`, row.artifact)
      if (missing.length) affected.push({ skillId: row.skillId, name: row.name, version: row.version, missing })
    }
    for (const item of affected) {
      console.warn(`skill python dependencies missing in execution image: ${item.name}@${item.version} (${item.skillId}) needs ${item.missing.join(', ')}`)
    }
    return affected
  }
  private packageTester?: (userId: string, skill: RuntimeSkillConfiguration, prompt: string) => Promise<{ passed: boolean; summary: string; runId: string; attemptId?: string; evidencePolicy?: string }>
  private packageTestLifecycle?: {
    start: (userId: string, skill: RuntimeSkillConfiguration, prompt: string) => Promise<{ runId: string; status: string; steps: SkillTestRunProgress['steps'] }>
    progress: (userId: string, skill: RuntimeSkillConfiguration, runId: string) => Promise<{ runId: string; attemptId?: string; status: string; passed?: boolean; summary?: string; evidencePolicy?: string; steps: SkillTestRunProgress['steps'] }>
  }
  setPackageTester(tester: NonNullable<PostgresSkillService['packageTester']>) { this.packageTester = tester }
  setPackageTestLifecycle(lifecycle: NonNullable<PostgresSkillService['packageTestLifecycle']>) { this.packageTestLifecycle = lifecycle }
  private readonly database: DatabaseClient
  private readonly operations?: AuditTrail
  private readonly artifactStore?: SkillArtifactStore

  constructor(
    database: DatabaseClient,
    operations?: AuditTrail,
    artifactStore?: SkillArtifactStore,
  ) {
    this.database = database
    this.operations = operations
    this.artifactStore = artifactStore
  }

  async getSkills(): Promise<SkillDefinition[]> {
    return (await this.readSkillRows()).map(toSkillDefinition)
  }

  /** 员工在 Skill 广场可选用的 Skill：已发布、为安装根节点，且员工在可见范围内（RO-S2）。 */
  async listWorkbenchSkills(userId: string): Promise<WorkbenchSkillDefinition[]> {
    const rows = await this.database<WorkbenchSkillRow[]>`
      select s.id, sv.name, sv.version, s.category, sv.description,
             s.id || '@' || sv.version as reference,
             owner.display_name as owner, sv.test_prompt as "testPrompt",
             s.updated_at as "updatedAt"
        from skills s
        join skill_versions sv on sv.tenant_id = s.tenant_id and sv.id = s.active_version_id
        join users owner on owner.tenant_id = s.tenant_id and owner.id = s.owner_user_id
       where s.tenant_id = ${tenantId} and s.status = 'published' and sv.status = 'published'
         and (
           not (sv.manifest ? 'installationId')
           or exists (
             select 1 from skill_installations installation
              where installation.tenant_id = s.tenant_id and installation.skill_id = s.id
                and installation.status = 'installed'
           )
         )
         and ${visibleToUserSql(this.database, 'skill', 's.id', userId)}
       order by s.updated_at desc, sv.name asc
    `
    // 安装与员工提交的 Skill 默认带平台的试运行提示语，它面向管理员验证，不作为员工的“推荐提问”。
    return rows.map(row => ({
      ...row,
      category: normalizeSkillCategory(row.category),
      testPrompt: row.testPrompt === DEFAULT_SKILL_TEST_PROMPT ? '' : row.testPrompt,
      updatedAt: formatDateTime(row.updatedAt),
    }))
  }

  /**
   * 会话选择 Skill：前端传广场展示的精确 id@version；发送前版本已变化/撤回时拒绝，不静默升级。
   * 可见范围同 Skill 广场的口径；Skill 存在但员工不在可见范围内时按无权限拒绝。
   */
  async resolveWorkbenchSkillVersion(reference: string, userId: string) {
    assertSkillId(reference)
    // 不带版本时取当前发布版本（上游口径）；带 id@version 时锁定该版本。
    const requested = reference.includes('@') ? parseReference(reference) : { id: reference, version: null }
    const [row] = await this.database<{ id: string; skillId: string; version: string; visible: boolean }[]>`
      select sv.id, sv.skill_id as "skillId", sv.version, ${visibleToUserSql(this.database, 'skill', 's.id', userId)} as visible
        from skills s
        join skill_versions sv on sv.tenant_id = s.tenant_id and sv.id = s.active_version_id
       where s.tenant_id = ${tenantId} and s.id = ${requested.id}
         and (${requested.version}::text is null or sv.version = ${requested.version})
         and s.status = 'published' and sv.status = 'published'
         and (
           not (sv.manifest ? 'installationId')
           or exists (
             select 1 from skill_installations installation
              where installation.tenant_id = s.tenant_id and installation.skill_id = s.id
                and installation.status = 'installed'
           )
         )
    `
    if (!row) throw skillNotFound('Skill 不存在、未发布或已停用')
    if (!row.visible) throw authorizationDenied('你不在所选 Skill 的可见范围内，不可使用')
    return { id: row.id, reference: `${row.skillId}@${row.version}` }
  }

  /** 分类是 Skill 级可变治理属性，不修改或回写任何不可变 Skill Version。 */
  async setCategory(input: { skillId: string; category: unknown; reason: unknown; actor: string }) {
    const actor = await this.requireActor(input.actor)
    assertSkillId(input.skillId)
    const reason = typeof input.reason === 'string' ? input.reason.trim() : ''
    if (!reason || reason.length > 500) throw skillInvalid('请填写 1～500 字的调整原因')
    if (typeof input.category !== 'string' || normalizeSkillCategory(input.category) !== input.category.trim()) {
      throw skillInvalid('请选择平台分类清单中的分类')
    }
    const category = normalizeSkillCategory(input.category)
    const [current] = await this.database<{ category: string }[]>`
      select category from skills where tenant_id = ${tenantId} and id = ${input.skillId}`
    if (!current) throw skillNotFound(`Skill 不存在：${input.skillId}`)
    const previous = normalizeSkillCategory(current.category)
    if (previous === category) throw skillConflict('Skill 已经属于该分类')
    await this.database`
      update skills set category = ${category}, updated_at = now()
       where tenant_id = ${tenantId} and id = ${input.skillId}`
    await this.audit(actor.id, 'skill.category.update', input.skillId, 'success',
      `分类：${previous} → ${category}；原因：${reason}`)
    return this.requireSkill(input.skillId)
  }

  /**
   * 管理员设置 Skill 可见范围（功能规则 5.3）：Skill 级配置，不随版本固定，立即作用于
   * Skill 广场与之后的执行前复核。`roleIds` 为 null 表示全员；否则须为非空、现存且启用的角色。
   * 只约束员工选用，Agent 固定引用不受限。
   */
  /**
   * 管理员设置 Skill 可见范围（功能规则 5.3，RO-S2）：Skill 级配置，不随版本固定，立即作用于
   * Skill 广场与之后的执行前复核。须为全体员工或非空的部门与人员。只约束员工选用，Agent 固定引用不受限。
   */
  async setVisibility(input: { skillId: string; visibility: unknown; reason: unknown; actor: string }) {
    const actor = await this.requireActor(input.actor)
    assertSkillId(input.skillId)
    const reason = typeof input.reason === 'string' ? input.reason.trim() : ''
    if (!reason || reason.length > 500) throw skillInvalid('请填写 1～500 字的调整原因')
    const visibility = await this.normalizeSkillVisibility(input.visibility)
    await this.database.begin(async transaction => {
      const [found] = await transaction<{ id: string }[]>`
        select id from skills where tenant_id = ${tenantId} and id = ${input.skillId} for update
      `
      if (!found) throw skillNotFound(`Skill 不存在：${input.skillId}`)
      await replaceVisibility(transaction, 'skill', input.skillId, visibility, actor.id)
      await transaction`update skills set updated_at = now() where tenant_id = ${tenantId} and id = ${input.skillId}`
    })
    const saved = await readOneVisibility(this.database, 'skill', input.skillId)
    await this.audit(actor.id, 'skill.visibility.update', input.skillId, 'success',
      `可见范围：${describeVisibility(saved)}；原因：${reason}`)
    return this.requireSkill(input.skillId)
  }

  /** Skill 可见范围：全体员工，或非空的部门与人员。 */
  async normalizeSkillVisibility(value: unknown) {
    const visibility = await normalizeVisibility(this.database, value, 'Skill 可见范围')
    if (isEmptyVisibility(visibility)) throw skillInvalid('请选择全体员工，或至少一个部门或人员')
    return visibility
  }

  async getSkillVersions(): Promise<SkillVersionRecord[]> {
    const rows = await this.database<VersionRow[]>`
      select sv.id, sv.skill_id as "skillId", sv.version, sv.name, sv.category,
             sv.description, sv.instructions, sv.tool_refs as "toolIds",
             sv.test_prompt as "testPrompt", sv.status, sv.created_at as "createdAt",
             creator.display_name as "createdBy", sv.published_at as "publishedAt",
             publisher.display_name as "publishedBy", sv.source_version as "sourceVersion",
             sv.change_summary as summary, sv.manifest->'artifact' as artifact
        from skill_versions sv
        join users creator on creator.tenant_id = sv.tenant_id and creator.id = sv.created_by
        left join users publisher on publisher.tenant_id = sv.tenant_id and publisher.id = sv.published_by
       where sv.tenant_id = ${tenantId}
       order by sv.created_at desc
    `
    for (const row of rows) if (row.artifact) row.instructions = (await this.requireArtifactStore().read(row.artifact)).instructions
    return rows.map(toVersionRecord)
  }

  async getReleaseRecords(): Promise<SkillReleaseRecord[]> {
    const rows = await this.database<{
      id: string
      skillId: string
      version: string
      action: SkillReleaseRecord['action']
      actor: string
      time: Date
      note: string
    }[]>`
      select srr.id, srr.skill_id as "skillId", sv.version, srr.action,
             u.display_name as actor, srr.created_at as time, srr.note
        from skill_release_records srr
        join skill_versions sv on sv.tenant_id = srr.tenant_id and sv.id = srr.skill_version_id
        join users u on u.tenant_id = srr.tenant_id and u.id = srr.actor_id
       where srr.tenant_id = ${tenantId}
       order by srr.created_at desc
    `
    return rows.map(row => ({ ...row, time: formatDateTime(row.time) }))
  }

  async testSkill(input: { skillId: string; prompt?: string; actor: string; scenario?: unknown }): Promise<SkillTestResult> {
    const { actor, skill, prompt, fingerprint, runtimeSkill } = await this.strictTestContext(input)
    if (input.scenario !== undefined) runtimeSkill.testScenario = await this.normalizeTestScenario(input.scenario, runtimeSkill)
    if (!this.packageTester) throw skillUnavailable('DSH Skill 试运行不可用')
    const runtimeFingerprint = this.runtimeFingerprint(runtimeSkill)
    const result = await this.packageTester(actor.id, runtimeSkill, prompt)
    const evidencePolicy = result.evidencePolicy ?? SKILL_TEST_EVIDENCE_POLICY
    if (result.passed && !result.attemptId) throw skillConflict('严格试运行缺少精确 Attempt 证据，请重新测试', 'skill_test_evidence_required')
    let testId = `skill-test-${randomUUID()}`
    let runtimeRunId: string | null = null
    let runtimeAttemptId: string | null = null
    if (result.attemptId) {
      await this.bindStrictTest(result.runId, skill.id, skill.draftVersionId!, fingerprint, runtimeFingerprint, prompt, actor.id)
      runtimeRunId = result.runId
      runtimeAttemptId = result.attemptId
      testId = `skill-test-${result.attemptId}`
    }
    const status: 'passed' | 'failed' = result.passed ? 'passed' : 'failed'
    const summary = `DSH 试运行${result.passed ? '完成' : '失败'}（${result.runId}）：\n${result.summary}`
    // 没有 Attempt 的失败记录仍标 'legacy'：库约束要求 attempt-v2 / scenario-v1 证据带精确 Attempt。
    const [inserted] = await this.database<{ id: string }[]>`
      insert into skill_test_runs (
        id, tenant_id, skill_id, skill_version_id, configuration_fingerprint,
        test_prompt, status, result_summary, tested_by, runtime_run_id, runtime_attempt_id, evidence_policy
      ) select
        ${testId}, ${tenantId}, ${skill.id}, ${skill.draftVersionId}, ${fingerprint},
        ${prompt}, ${status}, ${summary}, ${actor.id}, ${runtimeRunId}, ${runtimeAttemptId},
        ${runtimeAttemptId ? evidencePolicy : 'legacy'}
      where (${runtimeAttemptId}::text is null or exists (
        select 1 from runs where tenant_id = ${tenantId} and id = ${runtimeRunId} and current_attempt_id = ${runtimeAttemptId}
      ))
      on conflict (id) do nothing returning id
    `
    if (!inserted) {
      const [stored] = await this.database`select id from skill_test_runs where tenant_id = ${tenantId} and id = ${testId}`
      if (!stored) throw skillConflict('试运行 Attempt 已变化，请重新测试', 'skill_test_attempt_changed')
    }
    await this.audit(actor.id, 'skill.test', skill.id, status === 'passed' ? 'success' : 'failed', `DSH Skill 试运行 ${status}`)
    return {
      id: testId,
      skillId: skill.id,
      version: skill.version,
      status,
      resultSummary: summary,
      testedAt: new Date().toISOString(),
    }
  }

  /**
   * 试运行场景要求的 Python 入口须是该 Skill 登记的入口（功能规则第 6 节 python-entries）：
   * 否则 python_execute 会在执行前拒绝，试运行只能以“缺少成功证据”失败。
   */
  private async normalizeTestScenario(value: unknown, runtimeSkill: RuntimeSkillConfiguration): Promise<SkillTestScenario> {
    const catalog = [runtimeSkill, ...flattenRuntimeDependencies(runtimeSkill)]
    const scenario = normalizeSkillTestScenario(value, catalog)
    for (const required of scenario.requiredPythonEntries) {
      const artifact = catalog.find(skill => `${skill.id}@${skill.version}` === required.skill)?.artifact
      if (!artifact) continue
      const refusal = undeclaredPythonEntry((await this.requireArtifactStore().read(artifact)).files, required.entry)
      if (refusal) throw new RequestError(422, 'invalid_test_scenario', `试运行场景无效：${refusal}`)
    }
    return scenario
  }

  async startSkillTest(input: { skillId: string; prompt?: string; actor: string; scenario?: unknown }): Promise<SkillTestRunProgress> {
    const context = await this.strictTestContext(input)
    if (input.scenario !== undefined) context.runtimeSkill.testScenario = await this.normalizeTestScenario(input.scenario, context.runtimeSkill)
    if (!this.packageTestLifecycle) throw skillUnavailable('DSH Skill 试运行进度服务不可用')
    const runtimeFingerprint = this.runtimeFingerprint(context.runtimeSkill)
    const progress = await this.packageTestLifecycle.start(context.actor.id, context.runtimeSkill, context.prompt)
    await this.bindStrictTest(progress.runId, context.skill.id, context.skill.draftVersionId!, context.fingerprint,
      runtimeFingerprint, context.prompt, context.actor.id)
    if (['succeeded', 'failed', 'cancelled'].includes(progress.status)) {
      return this.getSkillTestProgress({ skillId: context.skill.id, runId: progress.runId, actor: context.actor.id })
    }
    return { runId: progress.runId, skillId: context.skill.id, version: context.skill.version, status: normalizeTestRunStatus(progress.status), steps: progress.steps }
  }

  async getSkillTestProgress(input: { skillId: string; runId: string; actor: string }): Promise<SkillTestRunProgress> {
    const context = await this.strictTestContext({ skillId: input.skillId, actor: input.actor })
    if (!this.packageTestLifecycle) throw skillUnavailable('DSH Skill 试运行进度服务不可用')
    const [binding] = await this.database<{ versionId: string; fingerprint: string; runtimeFingerprint: string; prompt: string }[]>`
      select skill_version_id as "versionId", configuration_fingerprint as fingerprint,
             runtime_fingerprint as "runtimeFingerprint", test_prompt as prompt
        from skill_test_bindings
       where tenant_id = ${tenantId} and run_id = ${input.runId} and skill_id = ${input.skillId} and created_by = ${context.actor.id}
    `
    assertStartedSkillTest({ versionId: context.skill.draftVersionId!, fingerprint: context.fingerprint,
      runtimeFingerprint: this.runtimeFingerprint(context.runtimeSkill) }, binding)
    if (!binding) throw skillConflict('试运行启动快照不存在，请重新测试', 'skill_test_snapshot_changed')
    const progress = await this.packageTestLifecycle.progress(context.actor.id, context.runtimeSkill, input.runId)
    if (!progress.attemptId) throw skillConflict('严格试运行缺少精确 Attempt 证据，请重新测试', 'skill_test_evidence_required')
    const status = progress.status === 'succeeded' ? (progress.passed ? 'passed' : 'failed') : normalizeTestRunStatus(progress.status)
    if (!['passed', 'failed'].includes(status)) {
      return { runId: progress.runId, skillId: context.skill.id, version: context.skill.version, status, steps: progress.steps }
    }

    const resultSummary = progress.summary ?? 'DSH 试运行未产生结果'
    const testId = `skill-test-${progress.attemptId}`
    const [inserted] = await this.database<{ createdAt: Date }[]>`
      insert into skill_test_runs (
        id, tenant_id, skill_id, skill_version_id, configuration_fingerprint,
        test_prompt, status, result_summary, tested_by, runtime_run_id, runtime_attempt_id, evidence_policy
      ) select
        ${testId}, ${tenantId}, ${context.skill.id}, ${binding.versionId}, ${binding.fingerprint},
        ${binding.prompt}, ${status}, ${resultSummary}, ${context.actor.id}, ${input.runId}, ${progress.attemptId}, ${progress.evidencePolicy ?? SKILL_TEST_EVIDENCE_POLICY}
      from runs r
      where r.tenant_id = ${tenantId} and r.id = ${input.runId} and r.current_attempt_id = ${progress.attemptId}
      on conflict (id) do nothing returning created_at as "createdAt"
    `
    const [stored] = inserted ? [inserted] : await this.database<{ createdAt: Date }[]>`
      select created_at as "createdAt" from skill_test_runs where tenant_id = ${tenantId} and id = ${testId}
    `
    if (!stored) throw skillConflict('试运行 Attempt 已变化，请刷新进度', 'skill_test_attempt_changed')
    if (inserted) await this.audit(context.actor.id, 'skill.test', context.skill.id, status === 'passed' ? 'success' : 'failed', `DSH Skill 试运行 ${status}`)
    return {
      runId: progress.runId,
      skillId: context.skill.id,
      version: context.skill.version,
      status,
      resultSummary,
      testedAt: (stored?.createdAt ?? new Date()).toISOString(),
      steps: progress.steps,
    }
  }

  private async bindStrictTest(runId: string, skillId: string, versionId: string, fingerprint: string,
    runtimeFingerprint: string, prompt: string, actor: string) {
    // Values were captured BEFORE launch. Failure/crash here leaves an unbound
    // test that cannot publish, rather than attaching it to a later draft.
    await this.database`
      insert into skill_test_bindings (tenant_id, run_id, skill_id, skill_version_id,
        configuration_fingerprint, runtime_fingerprint, test_prompt, created_by)
      select ${tenantId}, r.id, ${skillId}, ${versionId}, ${fingerprint}, ${runtimeFingerprint}, ${prompt}, ${actor}
        from runs r where r.tenant_id = ${tenantId} and r.id = ${runId} and r.requested_by = ${actor}
      on conflict (tenant_id, run_id) do nothing
    `
    const [stored] = await this.database<{ versionId: string; fingerprint: string; runtimeFingerprint: string }[]>`
      select skill_version_id as "versionId", configuration_fingerprint as fingerprint, runtime_fingerprint as "runtimeFingerprint"
        from skill_test_bindings where tenant_id = ${tenantId} and run_id = ${runId} and skill_id = ${skillId} and created_by = ${actor}
    `
    assertStartedSkillTest({ versionId, fingerprint, runtimeFingerprint }, stored)
  }

  private async strictTestContext(input: { skillId: string; prompt?: string; actor: string }) {
    const actor = await this.requireActor(input.actor)
    assertSkillId(input.skillId)
    const [skill] = await this.readSkillRows(input.skillId)
    if (!skill) throw skillNotFound(`Skill 不存在：${input.skillId}`)
    if (!skill.draftVersionId) throw skillConflict('当前 Skill 没有待测试的草稿版本', 'skill_draft_required')
    assertInstalledDraft(skill)
    assertSkillToolReferences(skill.toolIds)
    const prompt = normalizeTestPrompt(input.prompt, skill.testPrompt)
    const fingerprint = configurationFingerprint(skill)
    const [version] = await this.database<{ manifest: { artifact?: SkillPackageArtifact; dependencies?: string[] } }[]>`select manifest from skill_versions where tenant_id = ${tenantId} and id = ${skill.draftVersionId}`
    if (!version?.manifest.artifact) throw skillInternalFailure('Skill 文件夹索引缺失')
    const packageContent = await this.requireArtifactStore().read(version.manifest.artifact)
    const dependencySkills = await this.resolveTestRuntimeSkills(version.manifest.dependencies ?? [])
    assertSkillToolReferences([...skill.toolIds, ...dependencySkills.flatMap(item => [item, ...flattenRuntimeDependencies(item)]).flatMap(item => item.tools)])
    const runtimeSkill: RuntimeSkillConfiguration = { id: skill.id, name: skill.name, description: skill.description, version: skill.version, instructions: packageContent.instructions, tools: skill.toolIds, artifact: version.manifest.artifact, files: version.manifest.artifact.files, disableModelInvocation: version.manifest.artifact.disableModelInvocation, dependencies: version.manifest.dependencies ?? [], dependencySkills }
    return { actor, skill, prompt, fingerprint, runtimeSkill }
  }

  async setStatus(input: {
    skillId: string
    status: Extract<PublishStatus, 'published' | 'disabled'>
    actor: string
  }) {
    const actor = await this.requireActor(input.actor)
    assertSkillId(input.skillId)
    const [current] = await this.readSkillRows(input.skillId)
    if (!current) throw skillNotFound(`Skill 不存在：${input.skillId}`)

    if (!['published', 'disabled'].includes(input.status)) throw skillInvalid('Skill 状态必须为 published 或 disabled')
    if (input.status === 'disabled') {
      if (current.draftVersionId) throw skillConflict('存在待发布草稿时不能停用 Skill，请先发布或回滚')
      if (!current.activeVersionId) throw skillConflict('尚未发布的 Skill 不能停用')
      const activeVersionId = current.activeVersionId
      const release = await this.database.begin(async transaction => {
        const updated = await transaction`
          update skills set status = 'disabled', updated_at = now()
           where tenant_id = ${tenantId} and id = ${input.skillId}
             and status = 'published' and active_version_id = ${activeVersionId}
             and draft_version_id is null
           returning id
        `
        if (!updated.length) throw skillConflict('Skill 状态已发生变化，请刷新后重试')
        return this.appendRelease(transaction, activeVersionId, input.skillId, 'disabled', actor.id, '停用 Skill；既有 Agent Version 的固定引用不被改写。')
      })
      await this.audit(actor.id, 'skill.disable', input.skillId, 'success', release.note)
      return { skill: await this.requireSkill(input.skillId), release }
    }

    if (current.draftVersionId) {
      if (current.submissionDraft) throw skillConflict('待发布版本来自员工提交，请在“待审核”中审核后发布', 'skill_submission_review_required')
      return this.publishDraft(current, actor.id)
    }
    if (!current.activeVersionId || current.persistedStatus !== 'disabled') {
      throw skillConflict('当前 Skill 没有可发布草稿，也不处于停用状态')
    }
    const activeVersionId = current.activeVersionId
    const release = await this.database.begin(async transaction => {
      const updated = await transaction`
        update skills set status = 'published', updated_at = now()
         where tenant_id = ${tenantId} and id = ${input.skillId}
           and status = 'disabled' and active_version_id = ${activeVersionId}
         returning id
      `
      if (!updated.length) throw skillConflict('Skill 状态已发生变化，请刷新后重试')
      return this.appendRelease(transaction, activeVersionId, input.skillId, 'enabled', actor.id, '重新启用当前 Skill 版本。')
    })
    await this.audit(actor.id, 'skill.enable', input.skillId, 'success', release.note)
    return { skill: await this.requireSkill(input.skillId), release }
  }

  async rollback(input: { skillId: string; version: string; actor: string }) {
    const actor = await this.requireActor(input.actor)
    if (typeof input.version !== 'string' || !input.version.trim()) throw skillInvalid('Skill 版本必须为非空字符串')
    assertSkillId(input.skillId)
    const [current] = await this.readSkillRows(input.skillId)
    if (!current) throw skillNotFound(`Skill 不存在：${input.skillId}`)
    const [target] = await this.database<VersionRow[]>`
      select sv.id, sv.skill_id as "skillId", sv.version, sv.name, sv.category,
             sv.description, sv.instructions, sv.tool_refs as "toolIds",
             sv.test_prompt as "testPrompt", sv.status, sv.created_at as "createdAt",
             creator.display_name as "createdBy", sv.published_at as "publishedAt",
             publisher.display_name as "publishedBy", sv.source_version as "sourceVersion",
             sv.change_summary as summary
        from skill_versions sv
        join users creator on creator.tenant_id = sv.tenant_id and creator.id = sv.created_by
        left join users publisher on publisher.tenant_id = sv.tenant_id and publisher.id = sv.published_by
       where sv.tenant_id = ${tenantId} and sv.skill_id = ${input.skillId}
         and sv.version = ${input.version} and sv.status = 'published'
    `
    if (!target) throw skillNotFound(`已发布 Skill Version 不存在：${input.skillId}@${input.version}`, 'skill_version_not_found')

    const note = `活动版本由 v${current.activeVersion ?? current.version} 回滚到 v${target.version}。`
    const release = await this.database.begin(async transaction => {
      if (current.draftVersionId) {
        await transaction`update skill_versions set status = 'disabled' where tenant_id = ${tenantId} and id = ${current.draftVersionId} and status = 'draft'`
      }
      await transaction`
        update skills set active_version_id = ${target.id}, draft_version_id = null,
                          status = 'published', name = ${target.name},
                          description = ${target.description}, updated_at = now()
         where tenant_id = ${tenantId} and id = ${input.skillId}
      `
      return this.appendRelease(transaction, target.id, input.skillId, 'rollback', actor.id, note)
    })
    await this.audit(actor.id, 'skill.rollback', input.skillId, 'success', release.note)
    return { skill: await this.requireSkill(input.skillId), release }
  }

  /**
   * 放弃安装得到的待发布草稿（例如严格试运行未通过、需要重新上传修正包）。草稿版本与同一安装图中
   * 仍为草稿的依赖版本标为停用、该安装记录取消，释放待发布指针；版本记录与试运行证据保留，
   * 已发布版本不受影响。从未发布过的 Skill 放弃后不再出现在列表中，再次安装时沿用同一 Skill 并递增版本号。
   * 只能从产生该草稿的那次安装的入口 Skill 发起；同一安装图外仍有草稿依赖其中版本时拒绝。
   * 来自员工提交的草稿只能经“待审核”撤回或拒绝。
   */
  async discardDraft(input: { skillId: string; actor: string }) {
    const actor = await this.requireActor(input.actor)
    assertSkillId(input.skillId)
    const [current] = await this.readSkillRows(input.skillId)
    if (!current) throw skillNotFound(`Skill 不存在：${input.skillId}`)
    const draftVersionId = current.draftVersionId
    if (!draftVersionId) throw skillConflict('当前 Skill 没有待发布草稿')
    if (current.submissionDraft) throw skillConflict('待发布版本来自员工提交，请在“待审核”中撤回或拒绝', 'skill_submission_review_required')
    const installationId = current.installationId

    const discarded = await this.database.begin(async transaction => {
      // 入口按草稿所属的那次安装判断：同一 Skill 以前作为入口安装过，不代表这份草稿也是入口。
      if (installationId) {
        const [installation] = await transaction<{ skillId: string | null }[]>`
          select skill_id as "skillId" from skill_installations where tenant_id = ${tenantId} and id = ${installationId}
        `
        if (installation?.skillId !== input.skillId) throw skillConflict('这个草稿是安装其他 Skill 时一并带入的依赖，请放弃入口 Skill 的草稿')
      }
      // 与安装（installPlan）相同的锁顺序：先按名称键排序取安装锁，再锁 Skill 行，避免与并发安装死锁。
      const keys = await transaction<{ key: string }[]>`
        select distinct s.installation_key as key from skills s
         where s.tenant_id = ${tenantId} and s.installation_key is not null and (s.id = ${input.skillId} or exists (
           select 1 from skill_versions sv where sv.tenant_id = s.tenant_id and sv.id = s.draft_version_id
              and sv.status = 'draft' and sv.manifest->>'installationId' = ${installationId ?? ''}))
         order by key
      `
      for (const { key } of keys) await lockInstallationKey(transaction, tenantId, key)
      const [locked] = await transaction<{ draftVersionId: string | null }[]>`
        select draft_version_id as "draftVersionId" from skills where tenant_id = ${tenantId} and id = ${input.skillId} for update
      `
      if (locked?.draftVersionId !== draftVersionId) throw skillConflict('Skill 状态已发生变化，请刷新后重试')
      const graph = installationId ? await transaction<{ id: string; skillId: string }[]>`
        select sv.id, sv.skill_id as "skillId" from skill_versions sv
          join skills s on s.tenant_id = sv.tenant_id and s.id = sv.skill_id and s.draft_version_id = sv.id
         where sv.tenant_id = ${tenantId} and sv.status = 'draft' and sv.manifest->>'installationId' = ${installationId}
         order by s.installation_key
         for update of s
      ` : []
      const versions = [{ id: draftVersionId, skillId: input.skillId }, ...graph.filter(row => row.id !== draftVersionId)]
      const versionIds = versions.map(row => row.id)
      // 另一次安装复用了图中的依赖草稿（重复包）时，停用它会让那份草稿无法试运行或发布。
      const dependents = await transaction<{ name: string }[]>`
        select distinct parent.name from skill_version_dependencies d
          join skill_versions parent on parent.tenant_id = d.tenant_id and parent.id = d.skill_version_id
         where d.tenant_id = ${tenantId} and d.dependency_skill_version_id in ${transaction(versionIds)}
           and parent.id not in ${transaction(versionIds)} and parent.status <> 'disabled'
         order by parent.name
      `
      if (dependents.length) {
        throw skillConflict(`草稿中的依赖版本仍被其他 Skill 的版本使用：${dependents.map(row => `“${row.name}”`).join('、')}。请先发布或放弃这些 Skill 的草稿`)
      }
      await transaction`update skill_versions set status = 'disabled' where tenant_id = ${tenantId} and id in ${transaction(versionIds)} and status = 'draft'`
      await transaction`update skills set draft_version_id = null, updated_at = now() where tenant_id = ${tenantId} and draft_version_id in ${transaction(versionIds)}`
      if (installationId) {
        await transaction`update skill_installations set status = 'cancelled', updated_at = now() where tenant_id = ${tenantId} and id = ${installationId} and status = 'installed'`
      }
      return versions
    })
    const note = `放弃待发布草稿 v${current.version}${discarded.length > 1 ? `，连同同一安装带入的 ${discarded.length - 1} 个依赖草稿` : ''}；已发布版本不受影响。`
    await this.audit(actor.id, 'skill.draft.discard', input.skillId, 'success', note)
    const [skill] = await this.readSkillRows(input.skillId)
    return {
      skill: skill ? toSkillDefinition(skill) : null,
      discardedVersionIds: discarded.map(row => row.id),
      discardedSkillIds: [...new Set(discarded.map(row => row.skillId))],
    }
  }

  /**
   * 管理员设置已安装 Skill 的“覆盖内置场景”（功能规则 5.5）。Skill 级配置，不随版本固定，
   * 立即作用于新运行；不改变 Skill 版本、试运行证据或 Agent 验证结果。
   */
  async setCoveredBuiltinScenarios(input: { skillId: string; scenarios: unknown; actor: string }) {
    const actor = await this.requireActor(input.actor)
    assertSkillId(input.skillId)
    let scenarios: string[]
    try { scenarios = normalizeBuiltinSkillScenarios(input.scenarios) }
    catch (error) { throw skillInvalid(error instanceof Error ? error.message : '覆盖内置场景无效') }
    const updated = await this.database<{ id: string }[]>`
      update skills set covered_builtin_scenarios = ${this.database.json(scenarios)}, updated_at = now()
       where tenant_id = ${tenantId} and id = ${input.skillId}
       returning id
    `
    if (!updated.length) throw skillNotFound(`Skill 不存在：${input.skillId}`)
    await this.audit(actor.id, 'skill.builtin_cover.update', input.skillId, 'success', `覆盖内置场景：${scenarios.join('、') || '无'}`)
    return this.requireSkill(input.skillId)
  }

  /** 本次运行可覆盖内置 Skill 的场景，按 Skill ID 返回；未设置的 Skill 不出现。 */
  async readCoveredBuiltinScenarios(skillIds: string[]): Promise<Map<string, string[]>> {
    const ids = unique(skillIds)
    if (!ids.length) return new Map()
    const rows = await this.database<{ id: string; scenarios: string[] }[]>`
      select id, covered_builtin_scenarios as scenarios from skills
       where tenant_id = ${tenantId} and id in ${this.database(ids)}
         and jsonb_array_length(covered_builtin_scenarios) > 0
    `
    return new Map(rows.map(row => [row.id, row.scenarios]))
  }

  async assertPublishedReferences(references: string[]): Promise<void> {
    const [missing] = await this.unpublishedReferences(references)
    if (missing) throw skillConflict(`Agent 引用的 Skill 不存在、未发布或已停用：${missing}`, 'skill_dependency_unavailable')
  }

  /** 不存在、未发布或已停用的引用，按原顺序返回；一次查询校验全部引用（运行快照每次都会调用）。 */
  async unpublishedReferences(references: string[]): Promise<string[]> {
    // 格式错误的引用（例如缺少版本号的旧数据）同样记为不可用，不中断其余引用的校验。
    const malformed: string[] = []
    const parsed = unique(references).flatMap(reference => {
      try {
        return [{ reference, ...parseReference(reference) }]
      } catch {
        malformed.push(reference)
        return []
      }
    })
    if (!parsed.length) return malformed
    const rows = await this.database<{ id: string; version: string }[]>`
      select s.id, sv.version from skills s
      join skill_versions sv on sv.tenant_id = s.tenant_id and sv.skill_id = s.id
       where s.tenant_id = ${tenantId} and s.id in ${this.database(unique(parsed.map(item => item.id)))}
         and s.status = 'published'
         and sv.version in ${this.database(unique(parsed.map(item => item.version)))} and sv.status = 'published'
    `
    const published = new Set(rows.map(row => `${row.id}@${row.version}`))
    const unpublished = new Set([...malformed, ...parsed.filter(item => !published.has(`${item.id}@${item.version}`)).map(item => item.reference)])
    return unique(references).filter(reference => unpublished.has(reference))
  }

  /**
   * 解析运行用的 Skill 及其递归依赖。`dependencyGaps` 决定当前执行镜像缺少某个 Skill（含其依赖）需要的
   * Python 依赖时怎么办（2026-11-04 决策）：`reject`（默认，员工直接选用、Agent 验证与发布）拒绝；
   * `omit`（Agent 固定引用的 Skill）本次不装配该入口 Skill 并记入 `omitted`；`ignore`（保存 Agent 等配置校验）不检查。
   */
  async resolveRuntimeSkills(references: string[], options: {
    dependencyGaps?: 'reject' | 'omit' | 'ignore'
    omitted?: Array<{ reference: string; name: string; missing: string[] }>
  } = {}): Promise<RuntimeSkillConfiguration[]> {
    const mode = options.dependencyGaps ?? 'reject'
    if (mode === 'omit') {
      const merged = new Map<string, RuntimeSkillConfiguration>()
      for (const reference of unique(references)) {
        try {
          for (const skill of await this.resolveRuntimeSkills([reference])) merged.set(`${skill.id}@${skill.version}`, skill)
        } catch (error) {
          if (!(error instanceof SkillError) || error.code !== 'skill_python_dependency_missing') throw error
          // 记入口 Skill 自己的名称；缺口在它的依赖 Skill 里时，注明是哪个依赖缺什么。
          const detail = error as SkillError & { skillName?: string; missing?: string[] }
          const { id, version } = parseReference(reference)
          const [root] = await this.database<{ name: string }[]>`
            select name from skill_versions where tenant_id = ${tenantId} and skill_id = ${id} and version = ${version}`
          const name = root?.name ?? reference
          const missing = detail.missing ?? []
          options.omitted?.push({ reference, name, missing: detail.skillName && detail.skillName !== name ? missing.map(item => `${item}（依赖 Skill“${detail.skillName}”）`) : missing })
        }
      }
      return [...merged.values()]
    }
    const resolved: RuntimeSkillConfiguration[] = []
    const pending = [...unique(references)]
    const seen = new Set<string>()
    while (pending.length) {
      const reference = pending.shift()!
      if (seen.has(reference)) continue
      seen.add(reference)
      const { id, version } = parseReference(reference)
      const [row] = await this.database<{ name: string; description: string; instructions: string; tools: string[]; manifest: { artifact?: SkillPackageArtifact; dependencies?: string[] } }[]>`
        select name, description, instructions, tool_refs as tools, manifest from skill_versions
         where tenant_id = ${tenantId} and skill_id = ${id} and version = ${version}
           and status = 'published'
      `
      if (!row) throw skillConflict(`Runtime 无法解析已锁定的 Skill Version：${reference}`, 'skill_dependency_unavailable')
      const missing = mode === 'ignore' ? [] : await this.pythonDependencyGaps(`${id}@${version}`, row.manifest.artifact)
      if (missing.length) {
        throw Object.assign(
          skillConflict(`Skill“${row.name}”需要的 Python 依赖不在当前执行镜像中（${missing.join('、')}），暂时不能使用；请联系平台管理员`, 'skill_python_dependency_missing'),
          { skillName: row.name, missing },
        )
      }
      const artifactInstructions = row.manifest.artifact ? await this.publishedArtifactInstructions(row.manifest.artifact) : null
      pending.push(...(row.manifest.dependencies ?? []))
      resolved.push({ id, name: row.name, description: row.description, version, instructions: artifactInstructions ?? row.instructions, tools: row.tools,
        ...(row.manifest.artifact ? { artifact: row.manifest.artifact, files: row.manifest.artifact.files, disableModelInvocation: row.manifest.artifact.disableModelInvocation } : {}), ...(row.manifest.dependencies?.length ? { dependencies: row.manifest.dependencies } : {}) })
    }
    return resolved
  }

  private async resolveTestRuntimeSkills(references: string[], sql: DatabaseClient | DatabaseTransaction = this.database): Promise<RuntimeSkillConfiguration[]> {
    const result: RuntimeSkillConfiguration[] = []
    for (const reference of references) {
      const { id, version } = parseReference(reference)
      const [row] = await sql<{ name: string; description: string; instructions: string; tools: string[]; manifest: { artifact?: SkillPackageArtifact; dependencies?: string[] } }[]>`
        select name, description, instructions, tool_refs as tools, manifest from skill_versions
        where tenant_id = ${tenantId} and skill_id = ${id} and version = ${version}
          and status in ('draft', 'published')`
      if (!row) throw skillConflict(`试运行无法解析锁定的依赖 Skill Version：${reference}`, 'skill_dependency_unavailable')
      const artifactContent = row.manifest.artifact ? await this.requireArtifactStore().read(row.manifest.artifact) : null
      result.push({ id, name: row.name, description: row.description, version, instructions: artifactContent?.instructions ?? row.instructions, tools: row.tools,
        artifact: row.manifest.artifact, files: row.manifest.artifact?.files, disableModelInvocation: row.manifest.artifact?.disableModelInvocation, dependencies: row.manifest.dependencies ?? [], dependencySkills: await this.resolveTestRuntimeSkills(row.manifest.dependencies ?? [], sql) })
    }
    return result
  }

  private async readDependencyToolReferences(versionId: string): Promise<string[]> {
    const rows = await this.database<{ tools: string[] }[]>`
      with recursive dependency_graph as (
        select d.dependency_skill_version_id as version_id from skill_version_dependencies d
         where d.tenant_id = ${tenantId} and d.skill_version_id = ${versionId}
        union
        select d.dependency_skill_version_id from skill_version_dependencies d
        join dependency_graph g on g.version_id = d.skill_version_id where d.tenant_id = ${tenantId}
      )
      select sv.tool_refs as tools from dependency_graph g
      join skill_versions sv on sv.tenant_id = ${tenantId} and sv.id = g.version_id`
    return unique(rows.flatMap(row => row.tools))
  }

  private async requireScenarioPublicationCoverage(
    transaction: DatabaseTransaction, current: SkillRow, locked: LockedSkillDraft, fingerprint: string,
  ): Promise<{ id: string; runId: string; attemptId: string }> {
    // Root is already locked by publishDraft. Lock the complete dependency graph
    // before comparing all scenario start snapshots, just as the strict path does.
    await transaction`
      with recursive graph as (
        select dependency_skill_version_id as id from skill_version_dependencies
         where tenant_id = ${tenantId} and skill_version_id = ${locked.versionId}
        union
        select d.dependency_skill_version_id from skill_version_dependencies d
        join graph g on g.id = d.skill_version_id where d.tenant_id = ${tenantId}
      )
      select sv.id from skill_versions sv join graph g on g.id = sv.id
       where sv.tenant_id = ${tenantId} order by sv.id for update of sv
    `
    const [root] = await this.resolveTestRuntimeSkills([`${current.id}@${current.version}`], transaction)
    if (!root) throw skillConflict('测试配置或依赖已变化，请重新测试', 'skill_test_snapshot_changed')
    const expectedFingerprint = this.runtimeFingerprint(root)
    const rows = await transaction<{
      id: string; runId: string; attemptId: string; testStatus: string; runStatus: string;
      attemptStatus: string; runtimeFingerprint: string; manifest: RuntimeManifest
    }[]>`
      select t.id, r.id as "runId", ra.id as "attemptId", t.status as "testStatus",
             r.status as "runStatus", ra.status as "attemptStatus", b.runtime_fingerprint as "runtimeFingerprint", ra.manifest
        from skill_test_runs t
        join runs r on r.tenant_id = t.tenant_id and r.id = t.runtime_run_id and r.current_attempt_id = t.runtime_attempt_id
        join run_attempts ra on ra.tenant_id = r.tenant_id and ra.id = r.current_attempt_id and ra.run_id = r.id
        join skill_test_bindings b on b.tenant_id = r.tenant_id and b.run_id = r.id and b.skill_version_id = t.skill_version_id
       where t.tenant_id = ${tenantId} and t.skill_version_id = ${locked.versionId}
         and t.configuration_fingerprint = ${fingerprint} and b.configuration_fingerprint = ${fingerprint}
         and t.evidence_policy = ${SKILL_TEST_SCENARIO_POLICY}
       order by t.created_at desc, t.id desc for update of r
    `
    const coveredSkills = new Set<string>(), coveredPython = new Set<string>(), seenScenarios = new Set<string>()
    let selected: { id: string; runId: string; attemptId: string } | undefined
    for (const row of rows) {
      if (row.runtimeFingerprint !== expectedFingerprint || !row.manifest.test_scenario) continue
      const scenarioId = row.manifest.test_scenario.id
      // The latest finished evaluation of a named scenario replaces its earlier
      // result. A new failed evaluation cannot silently reuse an older pass.
      if (seenScenarios.has(scenarioId)) continue
      seenScenarios.add(scenarioId)
      if (row.testStatus !== 'passed') continue
      const activations = await readSkillActivationEvidence(transaction, { tenantId, runId: row.runId, attemptId: row.attemptId })
      const pythonExecutions = await transaction<{ attemptId: string; skillId: string; entry: string; succeeded: boolean }[]>`
        select attempt_id as "attemptId", skill_id as "skillId", entry_path as entry, succeeded
          from skill_python_executions where tenant_id = ${tenantId} and run_id = ${row.runId} and attempt_id = ${row.attemptId}
      `
      const events = await transaction<{ attemptId: string; eventType: string; displayMessage: string | null }[]>`
        select attempt_id as "attemptId", event_type as "eventType", display_message as "displayMessage"
          from run_events where tenant_id = ${tenantId} and run_id = ${row.runId} and attempt_id = ${row.attemptId}
           and safe_metadata->>'late' is distinct from 'true'
         order by stream_position, sequence
      `
      const result = evaluateAttemptEvidence({ ...row, activations, pythonExecutions, events })
      if (!result.passed) continue
      result.verifiedSkillReferences.forEach(reference => coveredSkills.add(reference))
      result.verifiedPythonSkillIds.forEach(id => coveredPython.add(id))
      selected ??= row
    }
    const catalog = [root, ...flattenRuntimeDependencies(root)]
    if (!selected || catalog.some(skill => !coveredSkills.has(`${skill.id}@${skill.version}`))
      || catalog.some(skill => skill.files?.some(file => file.path.endsWith('.py')) && !coveredPython.has(skill.id))) {
      throw skillConflict('场景测试覆盖不完整或配置/结果已变化：发布需覆盖全部锁定 Skill 与含 Python 的分支，请补充场景测试', 'skill_test_coverage_incomplete')
    }
    return selected
  }

  /**
   * 审核通过员工提交（功能规则 5.6）：沿用发布门禁，`apply` 在同一发布事务中、激活版本前执行，
   * 用于锁定提交、写入可见范围与审核结论，避免先以全员可见发布再收窄。
   */
  async publishSubmissionDraft(input: {
    skillId: string
    skillVersionId: string
    actor: string
    /** 发布事务开始时、锁定 Skill 之前执行，用于先锁定提交，与撤回、拒绝的加锁顺序一致。 */
    lock: (transaction: DatabaseTransaction) => Promise<void>
    apply: (transaction: DatabaseTransaction, actorId: string) => Promise<void>
  }) {
    const actor = await this.requireActor(input.actor)
    const [current] = await this.readSkillRows(input.skillId)
    if (!current || current.draftVersionId !== input.skillVersionId || !current.submissionDraft) {
      throw skillConflict('提交的待发布版本已变化，请刷新后重试', 'skill_test_snapshot_changed')
    }
    return this.publishDraft(current, actor.id, { lock: input.lock, apply: input.apply, note: '员工提交审核通过，严格试运行通过，发布当前 Skill 版本。' })
  }

  private async publishDraft(current: SkillRow, actorId: string,
    submission?: {
      lock: (transaction: DatabaseTransaction) => Promise<void>
      apply: (transaction: DatabaseTransaction, actorId: string) => Promise<void>
      note: string
    }) {
    assertInstalledDraft(current)
    const dependencyTools = current.draftVersionId ? await this.readDependencyToolReferences(current.draftVersionId) : []
    assertSkillToolReferences([...current.toolIds, ...dependencyTools])
    const release = await this.database.begin(async transaction => {
      if (submission) await submission.lock(transaction)
      const [locked] = await transaction<LockedSkillDraft[]>`
        select s.id, sv.id as "versionId", sv.name, sv.category, sv.description,
               sv.instructions, sv.tool_refs as "toolIds", sv.test_prompt as "testPrompt",
               sv.manifest->'artifact' as artifact
          from skills s
          join skill_versions sv on sv.tenant_id = s.tenant_id and sv.id = s.draft_version_id
         where s.tenant_id = ${tenantId} and s.id = ${current.id} and sv.status = 'draft'
         for update of s, sv
      `
      if (!locked) throw skillConflict('当前 Skill 草稿已发生变化，请重新测试后再发布', 'skill_test_snapshot_changed')
      // Link-origin dependencies can also be published via another root. Do not
      // let a ZIP/assistant parent bypass the draft-only availability gate.
      const publicationGraph = await transaction<{ status: string; linkOrigin: boolean; toolRefs: string[]; requirements: SkillPackageArtifact['requirements'] | null }[]>`
        with recursive graph as (
          select ${locked.versionId}::text as id
          union
          select d.dependency_skill_version_id from skill_version_dependencies d
          join graph g on g.id = d.skill_version_id where d.tenant_id = ${tenantId}
        )
        select sv.status, sv.tool_refs as "toolRefs", sv.manifest->'artifact'->'requirements' as requirements,
          (coalesce(sv.manifest->>'installationChannel', '') = 'link' or exists (
          select 1 from skill_installations i where i.tenant_id = sv.tenant_id and i.version_id = sv.id
            and i.channel = 'link' and i.status = 'installed'
        )) as "linkOrigin"
        from graph g join skill_versions sv on sv.id = g.id and sv.tenant_id = ${tenantId}
      `
      if (publicationGraph.some(row => row.status === 'draft' && row.linkOrigin)) {
        if (!this.publicationAvailabilityChecker) throw new ExecutionCapabilityUnavailableError('dsh')
        await this.publicationAvailabilityChecker(unique(publicationGraph.flatMap(row => row.toolRefs)),
          unique(publicationGraph.flatMap(row => (row.requirements ?? []).filter(r => r.type === 'external' && r.name.startsWith('python-package:'))
            .map(r => r.name.slice('python-package:'.length)))))
      }
      if (locked.artifact) locked.instructions = (await this.requireArtifactStore().read(locked.artifact)).instructions

      const fingerprint = configurationFingerprint(locked)
      const [attemptTest] = await transaction<{ id: string; runId: string; attemptId: string }[]>`
        select t.id, t.runtime_run_id as "runId", t.runtime_attempt_id as "attemptId" from skill_test_runs t
         where t.tenant_id = ${tenantId} and t.skill_version_id = ${locked.versionId}
           and t.configuration_fingerprint = ${fingerprint} and t.status = 'passed'
           and t.evidence_policy = ${SKILL_TEST_EVIDENCE_POLICY} and exists (
             select 1 from runs r join run_attempts ra on ra.tenant_id = r.tenant_id and ra.id = r.current_attempt_id
              where r.tenant_id = t.tenant_id and r.id = t.runtime_run_id and ra.id = t.runtime_attempt_id
                and ra.run_id = r.id and r.status = 'succeeded' and ra.status = 'succeeded'
           )
         order by t.created_at desc limit 1
      `
      // 没有单次严格试运行通过时，须由场景测试覆盖全部锁定 Skill；都没有时在此拒绝。
      const test = attemptTest ?? await this.requireScenarioPublicationCoverage(transaction, current, locked, fingerprint)
      const [run] = await transaction`
        select id from runs where tenant_id = ${tenantId} and id = ${test.runId}
          and current_attempt_id = ${test.attemptId} and status = 'succeeded' for update
      `
      if (!run) throw skillConflict('试运行 Attempt 已变化，请重新测试后发布', 'skill_test_attempt_changed')
      await transaction`
        with recursive graph as (
          select dependency_skill_version_id as id from skill_version_dependencies
           where tenant_id = ${tenantId} and skill_version_id = ${locked.versionId}
          union
          select d.dependency_skill_version_id from skill_version_dependencies d
          join graph g on g.id = d.skill_version_id where d.tenant_id = ${tenantId}
        )
        select sv.id from skill_versions sv join graph g on g.id = sv.id
         where sv.tenant_id = ${tenantId} order by sv.id for update of sv
      `
      const [binding] = await transaction<{ versionId: string; fingerprint: string; runtimeFingerprint: string }[]>`
        select skill_version_id as "versionId", configuration_fingerprint as fingerprint,
               runtime_fingerprint as "runtimeFingerprint" from skill_test_bindings
         where tenant_id = ${tenantId} and run_id = ${test.runId} and skill_id = ${current.id}
      `
      const [runtimeSkill] = await this.resolveTestRuntimeSkills([`${current.id}@${current.version}`], transaction)
      if (!runtimeSkill) throw skillConflict('测试的 Skill 版本已失效', 'skill_test_snapshot_changed')
      assertStartedSkillTest({ versionId: locked.versionId, fingerprint,
        runtimeFingerprint: this.runtimeFingerprint(runtimeSkill) }, binding)

      if (submission) await submission.apply(transaction, actorId)

      const dependencyVersions = await transaction<{ versionId: string; skillId: string }[]>`
        with recursive dependency_graph as (
          select d.dependency_skill_version_id as version_id
            from skill_version_dependencies d
           where d.tenant_id = ${tenantId} and d.skill_version_id = ${locked.versionId}
          union
          select d.dependency_skill_version_id
            from skill_version_dependencies d
            join dependency_graph g on g.version_id = d.skill_version_id
           where d.tenant_id = ${tenantId}
        )
        select sv.id as "versionId", sv.skill_id as "skillId"
          from dependency_graph g
          join skill_versions sv on sv.tenant_id = ${tenantId} and sv.id = g.version_id
         where sv.status = 'draft'
      `
      for (const dependency of dependencyVersions) {
        await transaction`update skill_versions set status = 'published', published_at = now(), published_by = ${actorId}
          where tenant_id = ${tenantId} and id = ${dependency.versionId} and status = 'draft'`
        await transaction`update skills set active_version_id = ${dependency.versionId}, draft_version_id = null, status = 'published', updated_at = now()
          where tenant_id = ${tenantId} and id = ${dependency.skillId} and draft_version_id = ${dependency.versionId}`
      }

      const published = await transaction<{ id: string }[]>`
        update skill_versions set status = 'published', published_at = now(), published_by = ${actorId}
         where tenant_id = ${tenantId} and id = ${locked.versionId} and status = 'draft'
         returning id
      `
      if (!published.length) throw skillConflict('Skill 草稿发布状态已发生变化，请刷新后重试')

      const activated = await transaction<{ id: string }[]>`
        update skills set active_version_id = ${locked.versionId}, draft_version_id = null,
                          status = 'published', updated_at = now()
         where tenant_id = ${tenantId} and id = ${current.id} and draft_version_id = ${locked.versionId}
         returning id
      `
      if (!activated.length) throw skillConflict('Skill 草稿指针已发生变化，请刷新后重试')
      return this.appendRelease(transaction, locked.versionId, current.id, 'published', actorId, submission?.note ?? '严格试运行通过，发布当前 Skill 版本。')
    })
    await this.audit(actorId, 'skill.publish', current.id, 'success', release.note)
    return { skill: await this.requireSkill(current.id), release }
  }

  private async appendRelease(
    transaction: DatabaseTransaction,
    versionId: string,
    skillId: string,
    action: SkillReleaseRecord['action'],
    actorId: string,
    note: string,
  ): Promise<SkillReleaseRecord> {
    const id = `skill-release-${randomUUID()}`
    const [row] = await transaction<{ version: string; actor: string; time: Date }[]>`
      with inserted as (
        insert into skill_release_records (
          id, tenant_id, skill_id, skill_version_id, action, actor_id, note
        ) values (${id}, ${tenantId}, ${skillId}, ${versionId}, ${action}, ${actorId}, ${note})
        returning skill_version_id, actor_id, created_at
      )
      select sv.version, u.display_name as actor, inserted.created_at as time
        from inserted
        join skill_versions sv on sv.tenant_id = ${tenantId} and sv.id = inserted.skill_version_id
        join users u on u.tenant_id = ${tenantId} and u.id = inserted.actor_id
    `
    if (!row) throw skillInternalFailure('Skill 发布记录写入失败')
    return { id, skillId, version: row.version, action, actor: row.actor, time: formatDateTime(row.time), note }
  }

  private async readSkillRows(skillId?: string): Promise<SkillRow[]> {
    const rows = await this.database<SkillRow[]>`
      select s.id, sv.name, sv.category, s.category as "skillCategory", sv.description, sv.instructions,
             owner.display_name as owner, s.status as "persistedStatus",
             s.active_version_id as "activeVersionId", s.draft_version_id as "draftVersionId",
             sv.id as "versionId", sv.version, active.version as "activeVersion",
             sv.tool_refs as "toolIds", sv.package_sha256 as "packageSha256", sv.manifest->'artifact' as artifact,
             sv.manifest->>'installationId' as "installationId",
             exists (
               select 1 from skill_installations installation
                where installation.tenant_id = s.tenant_id and installation.skill_id = s.id
                  and installation.status = 'installed'
             ) as "isInstallationRoot",
             (sv.manifest ? 'installationId') as "strictTest", sv.test_prompt as "testPrompt",
             s.covered_builtin_scenarios as "coveredBuiltinScenarios",
             (sv.id = s.draft_version_id and sv.manifest ? 'submissionVersionId') as "submissionDraft",
             active.manifest->'artifact' as "activeArtifact",
             s.updated_at as "updatedAt"
        from skills s
        join users owner on owner.tenant_id = s.tenant_id and owner.id = s.owner_user_id
        join skill_versions sv on sv.tenant_id = s.tenant_id
         and sv.id = coalesce(s.draft_version_id, s.active_version_id)
        left join skill_versions active on active.tenant_id = s.tenant_id and active.id = s.active_version_id
       where s.tenant_id = ${tenantId} ${skillId ? this.database`and s.id = ${skillId}` : this.database`
         and not (s.active_version_id is null and exists (
           select 1 from skill_submissions submission where submission.tenant_id = s.tenant_id and submission.skill_id = s.id
         ))`}
       order by s.updated_at desc
    `
    for (const row of rows) if (row.artifact) row.instructions = (await this.requireArtifactStore().read(row.artifact)).instructions
    const visibility = await readVisibility(this.database, 'skill', rows.map(row => row.id))
    for (const row of rows) row.visibility = visibility.get(row.id)
    for (const row of rows) {
      if (row.activeVersion) row.missingPythonDependencies = await this.pythonDependencyGaps(`${row.id}@${row.activeVersion}`, row.activeArtifact)
    }
    const dependencyRows = await this.database<SkillDependencyRow[]>`
      select d.skill_version_id as "parentVersionId", dependency.id as "versionId",
             dependency.skill_id as id, dependency.name, dependency.version,
             case when dependency_skill.status = 'disabled' then 'disabled' else dependency.status end as status
        from skill_version_dependencies d
        join skill_versions dependency on dependency.tenant_id = d.tenant_id and dependency.id = d.dependency_skill_version_id
        join skills dependency_skill on dependency_skill.tenant_id = dependency.tenant_id and dependency_skill.id = dependency.skill_id
       where d.tenant_id = ${tenantId}
    `
    const dependenciesByVersion = new Map<string, SkillDependencyRow[]>()
    for (const dependency of dependencyRows) {
      dependenciesByVersion.set(dependency.parentVersionId, [...(dependenciesByVersion.get(dependency.parentVersionId) ?? []), dependency])
    }
    for (const row of rows) {
      row.installationRole = !row.installationId ? 'standalone' : row.isInstallationRoot ? 'root' : 'dependency'
      row.dependencies = flattenDependencySummaries(row.versionId, dependenciesByVersion)
    }
    return rows
  }

  private requireArtifactStore() {
    if (!this.artifactStore) throw skillUnavailable('Skill 文件夹存储未配置')
    return this.artifactStore
  }

  /** Skill 模块修改权限校验（功能规则第 13 节），供审核员工提交复用同一口径。 */
  requireSkillAdmin(userId: string) {
    return this.requireActor(userId)
  }

  private async requireActor(userId: string) {
    return requireAdminModuleActor(this.database, userId, 'skill', 'write')
  }

  private async requireSkill(skillId: string): Promise<SkillDefinition> {
    const [row] = await this.readSkillRows(skillId)
    if (!row) throw skillNotFound(`Skill 不存在：${skillId}`)
    return toSkillDefinition(row)
  }

  private audit(actorId: string, action: string, skillId: string, result: 'success' | 'failed', detail: string) {
    return this.operations?.appendAudit(actorId, action, skillId, result, `trace-skill-${randomUUID()}`, detail)
      ?? Promise.resolve()
  }
}

/**
 * 草稿须来自安装或员工提交（版本 manifest 带 installationId）才能严格试运行与发布。已删除的文本
 * 创建/更新接口写入的旧草稿没有 DSH 激活证据可核对，明确拒绝，不再按配置校验放行；
 * 旧 Skill 已发布的版本不经过这里，照常使用、回滚、停用与启用。
 */
function assertInstalledDraft(skill: Pick<SkillRow, 'strictTest'>) {
  if (skill.strictTest) return
  throw skillConflict(
    '这个草稿由已删除的文本创建/更新接口写入，不能试运行或发布；请在“版本历史”中放弃该草稿后重新安装',
    'skill_legacy_draft_unsupported',
    '请在 Skill 详情的“版本历史”中放弃该草稿（已发布版本不受影响），再经 ZIP、链接或管理助手安装新包。',
  )
}

function normalizeTestRunStatus(status: string): SkillTestRunProgress['status'] {
  if (status === 'queued' || status === 'running' || status === 'waiting' || status === 'cancel_requested' || status === 'failed' || status === 'cancelled') return status
  return 'failed'
}

function toSkillDefinition(row: SkillRow): SkillDefinition {
  return {
    id: row.id,
    name: row.name,
    version: row.version,
    ...(row.activeVersion ? { activeVersion: row.activeVersion } : {}),
    category: normalizeSkillCategory(row.skillCategory),
    owner: row.owner,
    status: row.draftVersionId ? 'draft' : row.persistedStatus,
    description: row.description,
    instructions: row.instructions,
    toolIds: row.toolIds,
    ...(row.packageSha256 ? { packageSha256: row.packageSha256 } : {}),
    installationRole: row.installationRole,
    ...(row.dependencies?.length ? { dependencies: row.dependencies } : {}),
    testPrompt: row.testPrompt,
    coveredBuiltinScenarios: row.coveredBuiltinScenarios,
    visibility: row.visibility ?? emptyVisibility(),
    ...(row.submissionDraft ? { submissionDraft: true } : {}),
    ...(row.missingPythonDependencies?.length ? { missingPythonDependencies: row.missingPythonDependencies } : {}),
    updatedAt: formatDateTime(row.updatedAt),
  }
}

function flattenDependencySummaries(
  rootVersionId: string,
  dependenciesByVersion: Map<string, SkillDependencyRow[]>,
) {
  const result: NonNullable<SkillDefinition['dependencies']> = []
  const pending = (dependenciesByVersion.get(rootVersionId) ?? []).map(dependency => ({ dependency, depth: 1 }))
  const seen = new Set<string>([rootVersionId])
  while (pending.length) {
    const { dependency, depth } = pending.shift()!
    if (seen.has(dependency.versionId)) continue
    seen.add(dependency.versionId)
    result.push({ id: dependency.id, name: dependency.name, version: dependency.version, status: dependency.status, depth })
    pending.push(...(dependenciesByVersion.get(dependency.versionId) ?? []).map(child => ({ dependency: child, depth: depth + 1 })))
  }
  return result
}

function toVersionRecord(row: VersionRow): SkillVersionRecord {
  return {
    id: row.id,
    skillId: row.skillId,
    version: row.version,
    name: row.name,
    category: normalizeSkillCategory(row.category),
    description: row.description,
    instructions: row.instructions,
    toolIds: row.toolIds,
    testPrompt: row.testPrompt,
    status: row.status,
    createdAt: formatDateTime(row.createdAt),
    createdBy: row.createdBy,
    ...(row.publishedAt ? { publishedAt: formatDateTime(row.publishedAt) } : {}),
    ...(row.publishedBy ? { publishedBy: row.publishedBy } : {}),
    ...(row.sourceVersion ? { sourceVersion: row.sourceVersion } : {}),
    summary: row.summary,
  }
}

function configurationFingerprint(row: SkillFingerprintSource) {
  return createHash('sha256').update(JSON.stringify({
    versionId: row.versionId,
    name: row.name,
    category: row.category,
    description: row.description,
    instructions: row.instructions,
    toolIds: [...row.toolIds].sort(),
    testPrompt: row.testPrompt,
    packageSha256: row.artifact?.sha256 ?? null,
  })).digest('hex')
}

function parseReference(reference: string) {
  const separator = reference.lastIndexOf('@')
  if (separator <= 0 || separator === reference.length - 1) {
    throw skillInvalid(`Skill 引用必须锁定版本：${reference}`)
  }
  return { id: reference.slice(0, separator), version: reference.slice(separator + 1) }
}

function unique(values: string[]) {
  return [...new Set(values.map(value => value.trim()).filter(Boolean))]
}

function flattenRuntimeDependencies(skill: RuntimeSkillConfiguration): RuntimeSkillConfiguration[] {
  return (skill.dependencySkills ?? []).flatMap(item => [item, ...flattenRuntimeDependencies(item)])
}

function formatDateTime(value: Date) {
  return value.toISOString().slice(0, 16).replace('T', ' ')
}

/** HTTP JSON is untrusted even when the TypeScript input type says string. */
function assertSkillId(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !value.trim()) throw skillInvalid('skillId 必须为非空字符串')
}

function normalizeTestPrompt(value: unknown, fallback: string): string {
  const prompt = value === undefined ? fallback : value
  if (typeof prompt !== 'string') throw skillInvalid('测试问题必须为字符串', 'skill_test_prompt_invalid')
  if (prompt.trim().length < 4) throw skillInvalid('测试问题至少需要 4 个字符', 'skill_test_prompt_invalid')
  return prompt.trim()
}

/** Skill 只能引用平台注册表中可供 Skill 使用的内置工具。 */
function assertSkillToolReferences(references: readonly string[]) {
  const invalid = invalidSkillToolReferences(references)
  if (invalid.length) throw skillInvalid(`Skill 引用了平台不提供的工具：${invalid.join('、')}`)
}
