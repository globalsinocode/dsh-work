import { invalidRequest, notFound, stateConflict } from '../../domain/request-errors.ts'
import type {
  KnowledgeAdminBase,
  KnowledgeAdminBaseList,
  KnowledgeAdminDepartment,
  KnowledgeAdminOverview,
  KnowledgeBaseReconcileInput,
  KnowledgeBaseReconcileResult,
} from '../../modules/knowledge/postgres-knowledge-admin-service.ts'

type MemoryAdminBase = Omit<
  KnowledgeAdminBase,
  'needsRebuild' | 'ownerDepartmentName' | 'ownerDepartmentActive' | 'status' | 'summaryModelConfigured' | 'scope' | 'ownerUserId' | 'ownerName'
  | 'allEmployees' | 'users' | 'maintainers'
> & {
  scope?: KnowledgeAdminBase['scope']
  ownerUserId?: string | null
  ownerName?: string | null
  status?: KnowledgeAdminBase['status']
  summaryModelConfigured?: boolean
  allEmployees?: boolean
  users?: KnowledgeAdminBase['users']
  maintainers?: KnowledgeAdminBase['maintainers']
}

/** 与冒烟组织架构（memory-organization.ts）中的员工一致，供可见范围选择器选人。 */
const people = [
  { id: 'U30001', name: '张伟' }, { id: 'U30002', name: '李娜' }, { id: 'U30003', name: '王磊' }, { id: 'U30004', name: '刘洋' },
  { id: 'U30005', name: '陈静' }, { id: 'U30006', name: '杨帆' }, { id: 'U30007', name: '黄强' }, { id: 'U30008', name: '吴昊' },
  { id: 'U30009', name: '徐丽' }, { id: 'U30010', name: '马超' }, { id: 'U30011', name: '朱琳' }, { id: 'U30012', name: '郭雪' },
]

const departments: Array<KnowledgeAdminDepartment & { active: boolean; name: string }> = [
  { id: 'dept-root', label: '全公司', name: '全公司', root: true, active: true },
  { id: 'dept-supply', label: '供应链部', name: '供应链部', root: false, active: true },
  { id: 'dept-plan', label: '供应链部 / 计划组', name: '计划组', root: false, active: true },
  { id: 'dept-procurement', label: '供应链部 / 采购组', name: '采购组', root: false, active: true },
  { id: 'dept-finance', label: '财务部', name: '财务部', root: false, active: true },
  { id: 'dept-sales', label: '销售部', name: '销售部', root: false, active: true },
  { id: 'dept-general', label: '综合管理部', name: '综合管理部', root: false, active: true },
  { id: 'dept-quality', label: '质量部', name: '质量部', root: false, active: false },
]

/**
 * P0 冒烟用的管理端企业知识库（验收目录 KB-ADM-P0）：一组确定性的连接与知识库，只用于页面冒烟，随
 * `/api/testing/p0/reset` 重建。加密凭据、权限与 WeKnora 转发由 PostgreSQL 实现与 KB-ADM-01/02 集成测试保证。
 *
 * D1 树 fixture：计划组工作手册下有一个部门子库“计划组排产规范”；另有一个 `deleting` 删除占位只在对账
 * 视图出现，普通列表必须排除。管理端只维护部门库树，个人库只出现在 `scope=personal` 治理视图。
 */
export class MemoryKnowledgeAdminStore {
  private sequence = 1
  private connection: KnowledgeAdminOverview['connection'] = {
    configured: true, baseUrl: 'https://weknora.internal.example.com', credentialHint: '7f3a',
    credentialExpiresAt: '2027-05-01T00:00:00.000Z', credentialSource: 'admin', embeddingModelId: '5d0f6c2a-7b1e-4c3d-9a8e-2f4b6d8c1a90', enabled: true,
    lastSuccessAt: new Date(Date.now() - 2 * 60_000).toISOString(), lastFailureAt: '2026-11-01T13:14:00.000Z', lastFailureReason: 'timeout',
    lastRerankOutcome: 'model_unavailable', lastRerankAt: new Date(Date.now() - 2 * 60_000).toISOString(),
    credentialReadable: true,
  }
  private bases: MemoryAdminBase[] = [
    { id: 'kb-plan', name: '计划组工作手册', description: '排产、补货与例会规范', ownerDepartmentId: 'dept-plan', documentCount: 4, updatedAt: '2026-10-28T09:30:00Z', embeddingModelId: '5d0f6c2a-7b1e-4c3d-9a8e-2f4b6d8c1a90', parentId: null,
      grants: [
        { id: 'grant-plan', departmentId: 'dept-plan', departmentName: '计划组', includeDescendants: true, grantedVia: 'employee' },
        { id: 'grant-plan-finance', departmentId: 'dept-finance', departmentName: '财务部', includeDescendants: false, grantedVia: 'admin' },
      ] },
    { id: 'kb-plan-shift', name: '计划组排产规范', description: '排产模板与班组交接规范', ownerDepartmentId: 'dept-plan', documentCount: 2, updatedAt: '2026-10-27T15:20:00Z', embeddingModelId: '5d0f6c2a-7b1e-4c3d-9a8e-2f4b6d8c1a90', parentId: 'kb-plan',
      grants: [{ id: 'grant-plan-shift', departmentId: 'dept-plan', departmentName: '计划组', includeDescendants: true, grantedVia: 'employee' }] },
    { id: 'kb-deleting', name: '旧版供应商手册', description: '已提交删除，等待受控对账', ownerDepartmentId: 'dept-sales', status: 'deleting', documentCount: 3, updatedAt: '2026-08-15T09:00:00Z', embeddingModelId: '5d0f6c2a-7b1e-4c3d-9a8e-2f4b6d8c1a90', parentId: null, grants: [] },
    { id: 'kb-supply', name: '供应链制度库', description: '供应链部发布的制度与流程', ownerDepartmentId: 'dept-supply', documentCount: 12, updatedAt: '2026-10-20T10:00:00Z', embeddingModelId: '5d0f6c2a-7b1e-4c3d-9a8e-2f4b6d8c1a90',
      grants: [{ id: 'grant-supply', departmentId: 'dept-supply', departmentName: '供应链部', includeDescendants: true, grantedVia: 'employee' }] },
    { id: 'kb-all', name: '全员制度汇编', description: '人事、行政、财务通用制度', ownerDepartmentId: 'dept-general', documentCount: 36, updatedAt: '2026-09-30T09:00:00Z', embeddingModelId: '5d0f6c2a-7b1e-4c3d-9a8e-2f4b6d8c1a90',
      grants: [{ id: 'grant-all', departmentId: 'dept-root', departmentName: '全公司', includeDescendants: true, grantedVia: 'admin' }] },
    { id: 'kb-quality', name: '旧版质量手册', description: '质量部撤并前的检验规范', ownerDepartmentId: 'dept-quality', documentCount: 9, updatedAt: '2026-06-12T08:00:00Z', embeddingModelId: '5d0f6c2a-7b1e-4c3d-9a8e-2f4b6d8c1a90', grants: [] },
    { id: 'kb-sales', name: '销售话术库', description: '产品介绍与常见问题', ownerDepartmentId: 'dept-sales', documentCount: 21, updatedAt: '2026-08-02T08:00:00Z', embeddingModelId: '9e1b3a7c-2d4f-4e6a-8b0c-1f3e5d7a9c2b',
      summaryModelConfigured: true,
      grants: [{ id: 'grant-sales', departmentId: 'dept-sales', departmentName: '销售部', includeDescendants: true, grantedVia: 'employee' }] },
    { id: 'kb-personal', name: '我的个人资料库', description: '只给员工本人看的参考资料', scope: 'personal', ownerDepartmentId: null,
      ownerUserId: 'U00001', ownerName: '林岚', documentCount: 1, updatedAt: '2026-10-31T08:00:00Z',
      embeddingModelId: '5d0f6c2a-7b1e-4c3d-9a8e-2f4b6d8c1a90', grants: [] },
  ]

  async overview(): Promise<KnowledgeAdminOverview> {
    return { connection: { ...this.connection }, health: { retrievals24h: 128, unavailable24h: 2, resilience: { state: 'open', consecutiveFailures: 3, nextProbeAt: new Date(Date.now() + 30_000).toISOString(), requests: 6, retries: 3, rejected: 2, startedAt: new Date().toISOString() } } }
  }

  async updateConnection(_actorId: string, input: { baseUrl: string; apiKey?: string; credentialExpiresAt?: string | null; embeddingModelId?: string | null; enabled: boolean }) {
    if (!/^https?:\/\//.test(input.baseUrl.trim())) throw invalidRequest('WeKnora 地址必须以 http 或 https 开头')
    const baseUrl = input.baseUrl.trim().replace(/\/+$/, '')
    // 功能规则第 11 节：更换地址后原有知识库标为“原连接已更换”。
    if (baseUrl !== this.connection.baseUrl) {
      for (const base of this.bases) if ((base.status ?? 'active') === 'active') base.status = 'unavailable'
    }
    this.connection = {
      ...this.connection,
      baseUrl,
      enabled: input.enabled,
      embeddingModelId: input.embeddingModelId?.trim() || null,
      ...(input.apiKey ? { credentialHint: input.apiKey.slice(-4), credentialSource: 'admin' as const } : {}),
      ...(input.credentialExpiresAt !== undefined ? { credentialExpiresAt: input.credentialExpiresAt } : input.apiKey ? { credentialExpiresAt: null } : {}),
    }
    return this.overview()
  }

  async testConnection() {
    return { ok: true, reason: null }
  }

  /** P0 冒烟的确定性替身：UUID 形状的 ID 视为有效，其余按解析失败返回。 */
  async verifyEmbeddingModel(_actorId: string, input: { embeddingModelId: string }) {
    const valid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.embeddingModelId.trim())
    return valid
      ? { ok: true, reason: null, detail: null, cleanupFailed: false }
      : { ok: false, reason: 'parse_failed', detail: 'model not found', cleanupFailed: false }
  }

  async departments(): Promise<KnowledgeAdminDepartment[]> {
    return departments.filter(item => item.active).map(({ id, label, root }) => ({ id, label, root }))
  }

  /**
   * 管理端知识库列表（D1）：默认排除个人库与 `deleting` 删除占位；`scope=personal` 只读个人库治理视图、
   * `status=deleting` 只读删除对账视图（P0 冒烟只有平台管理员身份，权限口径由 PostgreSQL 集成测试覆盖）。
   * 树字段 `parentId/parentName/depth/trueDepth/childCount/canCreateChild` 与 PostgreSQL 实现对齐。
   */
  async listBases(
    _actorId: string,
    options: { status?: 'deleting'; scope?: 'personal' } = {},
  ): Promise<KnowledgeAdminBaseList> {
    void _actorId
    const rows = this.bases.filter(base => {
      const status = base.status ?? 'active'
      if (options.status === 'deleting') return status === 'deleting'
      if (status === 'deleting') return false
      return options.scope === 'personal'
        ? (base.scope ?? 'department') === 'personal'
        : (base.scope ?? 'department') === 'department'
    })
    return {
      statsAvailable: true,
      items: rows.map(base => {
        const scope = base.scope ?? 'department'
        const owner = departments.find(item => item.id === base.ownerDepartmentId)
        const parent = base.parentId ? this.bases.find(item => item.id === base.parentId) : undefined
        const trueDepth = this.trueDepth(base.id)
        return {
          ...base, scope, ownerUserId: base.ownerUserId ?? null, ownerName: base.ownerName ?? null,
          grants: base.grants.map(grant => ({ ...grant })),
          ownerDepartmentName: scope === 'personal' ? null : owner?.name ?? null,
          ownerDepartmentActive: scope === 'personal' ? null : owner?.active ?? false,
          needsRebuild: Boolean(this.connection.embeddingModelId && base.embeddingModelId !== this.connection.embeddingModelId),
          status: base.status ?? 'active',
          summaryModelConfigured: base.summaryModelConfigured ?? false,
          parentId: parent?.id ?? null,
          parentName: parent?.name ?? null,
          // 管理端看到全部部门库，可见链与真实 parent_id 链一致；入口判断只能用 trueDepth。
          depth: trueDepth,
          trueDepth,
          childCount: this.bases.filter(item => item.parentId === base.id).length,
          canCreateChild: (base.status ?? 'active') === 'active' && scope === 'department' && trueDepth < 2,
          allEmployees: base.allEmployees ?? false,
          maintainers: base.maintainers ?? [],
          users: (base.users ?? []).map(user => ({ ...user })),
        }
      }),
    }
  }

  /** 管理端新建部门库/部门子库（D1）：子库继承父库归属并校验 3 层上限；个人库树只由员工端维护。 */
  async createBase(_actorId: string, input: { name: string; description?: string; ownerDepartmentId?: string; parentId?: string | null }) {
    const name = input.name.trim()
    if (!name) throw invalidRequest('名称长度为 1～60 个字')
    const parent = input.parentId ? this.find(input.parentId) : undefined
    let owner: (typeof departments)[number]
    if (parent) {
      if ((parent.scope ?? 'department') === 'personal') throw invalidRequest('个人库不能新建子库')
      if ((parent.status ?? 'active') !== 'active') throw invalidRequest('上级知识库不可用，不能新建子库')
      if (this.trueDepth(parent.id) >= 2) throw invalidRequest('子库最多 3 层')
      const inherited = departments.find(item => item.id === parent.ownerDepartmentId && item.active)
      if (!inherited) throw invalidRequest('上级知识库归属部门不可用')
      owner = inherited
    } else {
      owner = this.activeDepartment(input.ownerDepartmentId ?? '', false)
    }
    this.bases.push({
      id: `kb-admin-${this.sequence++}`, name, description: (input.description ?? '').trim(), ownerDepartmentId: owner.id,
      parentId: parent?.id ?? null,
      documentCount: 0, updatedAt: new Date().toISOString(), embeddingModelId: this.connection.embeddingModelId,
      grants: [{ id: `grant-admin-${this.sequence++}`, departmentId: owner.id, departmentName: owner.name, includeDescendants: true, grantedVia: 'admin' }],
    })
    return this.listBases(_actorId)
  }

  async updateOwner(_actorId: string, knowledgeBaseId: string, ownerDepartmentId: string, convertToDepartment = false) {
    const base = this.find(knowledgeBaseId)
    const owner = this.activeDepartment(ownerDepartmentId, false)
    if (this.bases.some(item => item.parentId === knowledgeBaseId)) {
      throw stateConflict('有子库的知识库不能修改归属，请先解除父子关系')
    }
    if (convertToDepartment) {
      if ((base.scope ?? 'department') !== 'personal') throw stateConflict('知识库已经是部门库，不能重复转换')
      base.scope = 'department'
      base.ownerDepartmentId = owner.id
      base.ownerUserId = null
      base.ownerName = null
      base.grants = [{ id: `grant-convert-${this.sequence++}`, departmentId: owner.id, departmentName: owner.name, includeDescendants: true, grantedVia: 'admin' }]
      return this.listBases(_actorId)
    }
    if ((base.scope ?? 'department') === 'personal') throw invalidRequest('个人库转为部门库需要先确认转换为部门库')
    base.ownerDepartmentId = owner.id
    return this.listBases(_actorId)
  }

  async addGrant(_actorId: string, knowledgeBaseId: string, input: { departmentId: string; includeDescendants?: boolean }) {
    const base = this.find(knowledgeBaseId)
    if ((base.scope ?? 'department') === 'personal') throw stateConflict('个人库只能自己使用；如需共享请先转为部门库')
    const department = this.activeDepartment(input.departmentId, true)
    const existing = base.grants.find(grant => grant.departmentId === department.id)
    if (existing) Object.assign(existing, { includeDescendants: input.includeDescendants ?? true, grantedVia: 'admin' as const })
    else {
      base.grants.push({ id: `grant-admin-${this.sequence++}`, departmentId: department.id, departmentName: department.name, includeDescendants: input.includeDescendants ?? true, grantedVia: 'admin' })
    }
    return this.listBases(_actorId)
  }

  async setAudience(actorId: string, knowledgeBaseId: string, input: { allEmployees: boolean; userIds: string[] }) {
    const base = this.find(knowledgeBaseId)
    if ((base.scope ?? 'department') === 'personal') throw stateConflict('个人库只能自己使用；如需共享请先转为部门库')
    base.allEmployees = input.allEmployees
    base.users = input.allEmployees ? [] : input.userIds.map(id => {
      const person = people.find(item => item.id === id)
      if (!person) throw invalidRequest('知识库可见范围包含不存在或已停用的人员')
      return { ...person, active: true }
    })
    return this.listBases(actorId)
  }

  async setMaintainers(actorId: string, knowledgeBaseId: string, userIds: string[]) {
    const base = this.find(knowledgeBaseId)
    if ((base.scope ?? 'department') === 'personal') throw stateConflict('个人库只能自己使用；如需共享请先转为部门库')
    if (userIds.length > 20) throw invalidRequest('维护人最多 20 人')
    base.maintainers = [...new Set(userIds)].map(id => {
      const person = people.find(item => item.id === id)
      if (!person) throw invalidRequest('维护人包含不存在、已停用或非业务员工的账号')
      return { ...person, active: true }
    })
    return this.listBases(actorId)
  }

  async revokeGrant(_actorId: string, knowledgeBaseId: string, grantId: string) {
    const base = this.find(knowledgeBaseId)
    if (!base.grants.some(grant => grant.id === grantId)) throw notFound('授权不存在')
    base.grants = base.grants.filter(grant => grant.id !== grantId)
    return this.listBases(_actorId)
  }

  /** 内存数据中原地址的知识库在新连接中都视为存在，恢复总是成功；删除占位不可恢复。 */
  async restoreBase(_actorId: string, knowledgeBaseId: string) {
    const base = this.find(knowledgeBaseId)
    if ((base.status ?? 'active') === 'deleting') throw stateConflict('删除处理中的知识库不能恢复，请先完成删除对账')
    if ((base.status ?? 'active') !== 'unavailable') throw invalidRequest('知识库不需要恢复')
    base.status = 'active'
    return this.listBases(_actorId)
  }

  async deleteBase(_actorId: string, knowledgeBaseId: string) {
    const base = this.find(knowledgeBaseId)
    if ((base.status ?? 'active') === 'deleting') throw stateConflict('删除处理中的知识库不能重复删除')
    if (this.bases.some(item => item.parentId === knowledgeBaseId)) {
      throw stateConflict('有子库的知识库不能删除，请先删除或移出子库')
    }
    this.bases = this.bases.filter(item => item.id !== base.id)
    return this.listBases(_actorId)
  }

  /**
   * 受控删除对账（D1）。P0 冒烟没有外部旧实例：`retry` 保持删除占位不变；只有在提供外部证据并显式确认时
   * 才按 `verified_deleted` 收敛为已删除，且不直接恢复为 `active`。
   */
  async reconcileBase(
    _actorId: string,
    knowledgeBaseId: string,
    input: KnowledgeBaseReconcileInput,
  ): Promise<KnowledgeBaseReconcileResult> {
    const base = this.find(knowledgeBaseId)
    if ((base.status ?? 'active') !== 'deleting') throw invalidRequest('知识库不在删除占位状态，无法对账')
    if (input.outcome === 'verified_deleted') {
      if (input.confirmed !== true || !input.evidence?.trim()) {
        throw invalidRequest('标记已删除需要外部实例证据并再次确认')
      }
      this.bases = this.bases.filter(item => item.id !== base.id)
      return { id: base.id, status: 'deleted', changed: true, detail: '已按外部证据标记为已删除' }
    }
    return { id: base.id, status: 'deleting', changed: false, detail: '外部删除效果仍未知，保持删除占位' }
  }

  private find(knowledgeBaseId: string) {
    const base = this.bases.find(item => item.id === knowledgeBaseId)
    if (!base) throw notFound('知识库不存在')
    return base
  }

  /** 真实 parent_id 链深度（根 0），不受个人库治理视图影响。 */
  private trueDepth(knowledgeBaseId: string): number {
    let depth = 0
    let current = this.bases.find(item => item.id === knowledgeBaseId)?.parentId ?? null
    const seen = new Set<string>([knowledgeBaseId])
    while (current && depth < 32 && !seen.has(current)) {
      seen.add(current)
      depth += 1
      current = this.bases.find(item => item.id === current)?.parentId ?? null
    }
    return depth
  }

  private activeDepartment(departmentId: string, allowRoot: boolean) {
    const department = departments.find(item => item.id === departmentId && item.active)
    if (!department) throw invalidRequest('部门不存在或已删除')
    if (department.root && !allowRoot) throw invalidRequest('归属部门不能是根部门')
    return department
  }
}
