import { summarizeKnowledgeTree } from '../../modules/knowledge/knowledge-tree-statistics.ts'
import { accessDenied, invalidRequest, notFound, stateConflict } from '../../domain/request-errors.ts'
import type { KnowledgeLevel } from '../../modules/knowledge/knowledge-access.ts'
import type {
  KnowledgeBaseService,
  KnowledgeBaseView,
  KnowledgeDocumentStatus,
  KnowledgeDocumentView,
  KnowledgeGrantView,
  SessionKnowledgeBaseView,
} from '../../modules/knowledge/knowledge-base-service.ts'
import { maxSessionKnowledgeBases } from '../../modules/knowledge/knowledge-base-service.ts'
import type { WorkspaceKnowledgeBases, WorkspaceKnowledgeService } from '../../modules/knowledge/postgres-workspace-knowledge-service.ts'
import { mockTasks } from './data.ts'

interface MemoryBase {
  id: string
  name: string
  description: string
  scope: 'department' | 'personal'
  ownerDepartmentId: string | null
  ownerUserId?: string
  ownerName?: string
  updatedAt: string
  deleted: boolean
  parentId?: string | null
  /** 上级对当前测试身份不可见（对应 PostgreSQL 的“父库未授权给员工部门”），只能作为隐藏祖先参与真实深度计算。 */
  hiddenFromEmployee?: boolean
  grants: KnowledgeGrantView[]
  documents: KnowledgeDocumentView[]
}

/** 平台父子库最多层数（根 0、子 1、孙 2）。 */
const maxTreeDepth = 3

const departments = {
  plan: { id: 'dept-plan', name: '计划组' },
  procurement: { id: 'dept-procurement', name: '采购组' },
  supply: { id: 'dept-supply', name: '供应链部' },
  general: { id: 'dept-general', name: '综合管理部' },
  finance: { id: 'dept-finance', name: '财务部' },
}
/** 测试身份直接所属的部门：计划组（主）与采购组。 */
const myDepartments = [departments.plan, departments.procurement]
const levelRank: Record<KnowledgeLevel, number> = { none: 0, view: 1, bases: 2 }

/**
 * P0 冒烟用的企业知识库（验收目录 KB-P0-01、KB-P0-02、KB-10）：测试身份可见的一组确定性知识库与文档，
 * 只用于页面冒烟，随 `/api/testing/p0/reset` 重建。按部门的可见范围、WeKnora 转发与审计由
 * PostgreSQL 实现与 KB-01～KB-06 集成测试保证；这里的权限级别可由测试专用端点切换。
 *
 * KB-10 的树 fixture：计划组工作手册是根库，带一个可见子库“计划组排产规范”；
 * “销售报价审批规范”的真实祖先（销售部内部政策库 → 销售合同评审办法）对员工不可见，
 * 因此它作为顶层展示并标“上级库不可见”，且 `trueDepth=2` 让新建子库入口按 `canCreateChild=false` 隐藏。
 */
export class MemoryKnowledgeBaseStore implements KnowledgeBaseService {
  level: KnowledgeLevel = 'bases'
  /** 测试身份是否为本部门知识库的维护人（RO-S5b：文档管理只属于维护人）。 */
  maintainer = true
  private readonly bases: MemoryBase[]
  private readonly sessions = new Map<string, string[]>()
  private readonly workspaceSelections = new Map<string, string[]>()
  private sequence = 1

  constructor() {
    const doc = (id: string, title: string, fileName: string, uploadedBy: string, updatedAt: string, status: KnowledgeDocumentStatus): KnowledgeDocumentView => ({
      id, title, fileName, fileSize: 120_000, status, retrievalState: id === 'doc-replenish' ? 'images_only' : 'unknown', errorMessage: status === 'failed' ? '未能识别文字内容' : null, uploadedBy, updatedAt,
    })
    this.bases = [
      {
        id: 'kb-plan', name: '计划组工作手册', description: '计划组的排产、补货与例会规范', scope: 'department', ownerDepartmentId: departments.plan.id,
        updatedAt: '2026-10-28T09:30:00Z', deleted: false,
        grants: [
          { id: 'grant-plan', departmentId: departments.plan.id, departmentName: departments.plan.name, includeDescendants: true, grantedVia: 'employee' },
          { id: 'grant-plan-finance', departmentId: departments.finance.id, departmentName: departments.finance.name, includeDescendants: false, grantedVia: 'admin' },
        ],
        documents: [
          doc('doc-replenish', '补货会议规则', '补货会议规则.docx', '林岚', '2026-10-28T09:30:00Z', 'completed'),
          doc('doc-forecast', '需求预测评审流程', '需求预测评审流程.pdf', '周衡', '2026-10-12T16:05:00Z', 'completed'),
          doc('doc-template', '排产计划模板说明', '排产计划模板说明.xlsx', '林岚', '2026-10-30T11:20:00Z', 'parsing'),
          doc('doc-legacy', '旧版补货口径（扫描件）', '补货口径-2024.pdf', '周衡', '2026-09-02T14:12:00Z', 'failed'),
        ],
      },
      {
        id: 'kb-plan-shift', name: '计划组排产规范', description: '计划组的排产模板与班组交接规范', scope: 'department', ownerDepartmentId: departments.plan.id,
        updatedAt: '2026-10-27T15:20:00Z', deleted: false, parentId: 'kb-plan',
        grants: [{ id: 'grant-plan-shift', departmentId: departments.plan.id, departmentName: departments.plan.name, includeDescendants: true, grantedVia: 'employee' }],
        documents: [
          doc('doc-shift', '班组交接规范', '班组交接规范.docx', '林岚', '2026-10-27T15:20:00Z', 'completed'),
        ],
      },
      {
        id: 'kb-supply', name: '供应链制度库', description: '供应链部发布的制度与流程', scope: 'department', ownerDepartmentId: departments.supply.id,
        updatedAt: '2026-10-20T10:00:00Z', deleted: false,
        grants: [{ id: 'grant-supply', departmentId: departments.supply.id, departmentName: departments.supply.name, includeDescendants: true, grantedVia: 'employee' }],
        documents: [
          doc('doc-outsourcing', '委外加工业务管理办法', '委外加工业务管理办法.pdf', '许宁', '2026-10-20T10:00:00Z', 'completed'),
          doc('doc-warehouse', '仓储出入库操作规范', '仓储出入库操作规范.docx', '许宁', '2026-09-18T15:40:00Z', 'completed'),
        ],
      },
      {
        id: 'kb-all', name: '全员制度汇编', description: '人事、行政、财务通用制度', scope: 'department', ownerDepartmentId: departments.general.id,
        updatedAt: '2026-09-30T09:00:00Z', deleted: false,
        grants: [{ id: 'grant-all', departmentId: 'dept-root', departmentName: '全公司', includeDescendants: true, grantedVia: 'admin' }],
        documents: [doc('doc-travel', '差旅报销管理办法', '差旅报销管理办法.pdf', '陈默', '2026-09-30T09:00:00Z', 'completed')],
      },
      // KB-10：隐藏祖先链（销售部两个库对员工不可见）下的可见子库；真实深度 2，可见深度 0。
      {
        id: 'kb-hidden-root', name: '销售部内部政策库', description: '销售部内部政策，不授给其他部门', scope: 'department', ownerDepartmentId: departments.supply.id,
        updatedAt: '2026-07-01T09:00:00Z', deleted: false, hiddenFromEmployee: true,
        grants: [{ id: 'grant-hidden-root', departmentId: departments.supply.id, departmentName: departments.supply.name, includeDescendants: false, grantedVia: 'admin' }],
        documents: [],
      },
      {
        id: 'kb-hidden-mid', name: '销售合同评审办法', description: '销售合同内部评审流程', scope: 'department', ownerDepartmentId: departments.supply.id,
        updatedAt: '2026-07-02T09:00:00Z', deleted: false, parentId: 'kb-hidden-root', hiddenFromEmployee: true,
        grants: [{ id: 'grant-hidden-mid', departmentId: departments.supply.id, departmentName: departments.supply.name, includeDescendants: false, grantedVia: 'admin' }],
        documents: [],
      },
      {
        id: 'kb-hidden-leaf', name: '销售报价审批规范', description: '报价审批口径，员工所在计划组可查看', scope: 'department', ownerDepartmentId: departments.plan.id,
        updatedAt: '2026-07-03T09:00:00Z', deleted: false, parentId: 'kb-hidden-mid',
        grants: [{ id: 'grant-hidden-leaf', departmentId: departments.plan.id, departmentName: departments.plan.name, includeDescendants: true, grantedVia: 'employee' }],
        documents: [
          doc('doc-quote', '报价审批口径', '报价审批口径.pdf', '林岚', '2026-07-03T09:00:00Z', 'completed'),
        ],
      },
      {
        id: 'kb-personal', name: '我的个人资料库', description: '只给自己看的参考资料', scope: 'personal',
        ownerDepartmentId: null, ownerUserId: 'U00001', ownerName: '林岚',
        updatedAt: '2026-10-31T08:00:00Z', deleted: false, grants: [],
        documents: [doc('doc-personal-note', '个人工作笔记', '个人工作笔记.md', '林岚', '2026-10-31T08:00:00Z', 'completed')],
      },
    ]
  }

  async status() {
    return { enabled: this.level !== 'none', level: this.level }
  }

  async listDepartments() {
    return myDepartments.map((department, index) => ({ ...department, primary: index === 0 }))
  }

  async list(_userId?: string, options: { withStats?: boolean } = {}) {
    this.requireLevel('view')
    // 服务端只返回根库与“上级库不可见”的子库；可见父库的子库只能从父库详情的知识库树读取。
    return this.visible()
      .filter(base => !base.parentId || !this.visible().some(item => item.id === base.parentId))
      .map(base => this.view(base, options.withStats !== false))
  }

  async listChildren(_userId: string, knowledgeBaseId: string, options: { withStats?: boolean } = {}) {
    this.requireLevel('view')
    this.find(knowledgeBaseId)
    return this.visible()
      .filter(base => base.parentId === knowledgeBaseId)
      .map(base => this.view(base, options.withStats !== false))
  }

  async get(_userId: string, knowledgeBaseId: string, options: { withStats?: boolean } = {}) {
    this.requireLevel('view')
    return this.view(this.find(knowledgeBaseId), options.withStats !== false)
  }

  async create(userId: string, input: { name: string; description?: string; ownerDepartmentId?: string; includeDescendants?: boolean; parentId?: string }) {
    this.requireLevel('bases')
    const name = input.name.trim()
    if (!name || name.length > 60) throw invalidRequest('名称长度为 1～60 个字')
    const parent = input.parentId ? this.manage(input.parentId, 'bases') : undefined
    let department: { id: string; name: string } | undefined
    if (parent) {
      if (input.ownerDepartmentId && input.ownerDepartmentId !== parent.ownerDepartmentId) throw invalidRequest('子库必须与父库属于同一部门')
      if (parent.scope === 'personal') {
        if (input.ownerDepartmentId) throw invalidRequest('个人库的子库不能指定归属部门')
        if (parent.ownerUserId !== userId) throw accessDenied('只有个人库所有者本人可以新建子库')
      } else {
        department = myDepartments.find(item => item.id === parent.ownerDepartmentId)
        if (!department) throw accessDenied('只能管理归属你所在部门的知识库')
      }
      if (this.trueDepth(parent.id) >= maxTreeDepth - 1) throw invalidRequest('子库最多 3 层')
    } else {
      department = input.ownerDepartmentId
        ? myDepartments.find(item => item.id === input.ownerDepartmentId)
        : undefined
      if (input.ownerDepartmentId && !department) throw invalidRequest('归属部门必须是你所属的部门（不能是根部门）')
    }
    const id = `kb-new-${this.sequence++}`
    this.bases.push({
      id, name, description: (input.description ?? '').trim(),
      scope: department ? 'department' : 'personal',
      ownerDepartmentId: department?.id ?? null,
      ...(department ? {} : { ownerUserId: userId, ownerName: '林岚' }),
      updatedAt: new Date().toISOString(), deleted: false,
      parentId: parent?.id ?? null,
      grants: department
        ? [{ id: `grant-${id}`, departmentId: department.id, departmentName: department.name, includeDescendants: input.includeDescendants ?? true, grantedVia: 'employee' }]
        : [],
      documents: [],
    })
    return this.view(this.find(id))
  }

  async move(_userId: string, knowledgeBaseId: string, input: { parentId: string | null }) {
    const current = this.manage(knowledgeBaseId, 'bases')
    if (input.parentId === null) {
      current.parentId = null
      return this.view(current)
    }
    if (input.parentId === knowledgeBaseId) throw stateConflict('不能把知识库移动到它自己下面')
    const target = this.manage(input.parentId, 'bases')
    if (this.isDescendant(target.id, current.id)) throw stateConflict('不能把知识库移动到它自己的子库下')
    if (current.scope !== target.scope
      || (current.scope === 'personal' ? current.ownerUserId !== target.ownerUserId : current.ownerDepartmentId !== target.ownerDepartmentId)) {
      throw invalidRequest('只能移动到同一部门或同一个人的知识库下')
    }
    if (this.trueDepth(target.id) + 1 + this.subtreeHeight(current.id) > maxTreeDepth - 1) {
      throw invalidRequest('移动后知识库层级超过 3 层')
    }
    current.parentId = target.id
    return this.view(current)
  }

  async update(_userId: string, knowledgeBaseId: string, input: { name?: string; description?: string }) {
    const base = this.manage(knowledgeBaseId, 'bases')
    if (input.name !== undefined) {
      if (!input.name.trim() || input.name.trim().length > 60) throw invalidRequest('名称长度为 1～60 个字')
      base.name = input.name.trim()
    }
    if (input.description !== undefined) base.description = input.description.trim()
    return this.view(base)
  }

  async remove(_userId: string, knowledgeBaseId: string) {
    this.manage(knowledgeBaseId, 'bases').deleted = true
  }

  async addGrant(_userId: string, knowledgeBaseId: string, input: { departmentId: string; includeDescendants?: boolean }) {
    const base = this.manage(knowledgeBaseId, 'bases')
    if (base.scope === 'personal') throw stateConflict('个人库只能自己使用；如需共享请联系平台管理员转为部门库')
    const department = myDepartments.find(item => item.id === input.departmentId)
    if (!department) throw accessDenied('只能授给你所属的部门；授给其他部门或全公司请联系平台管理员')
    if (!base.grants.some(grant => grant.departmentId === department.id)) {
      base.grants.push({ id: `grant-${this.sequence++}`, departmentId: department.id, departmentName: department.name, includeDescendants: input.includeDescendants ?? true, grantedVia: 'employee' })
    }
    return this.view(base)
  }

  async revokeGrant(_userId: string, knowledgeBaseId: string, grantId: string) {
    const base = this.manage(knowledgeBaseId, 'bases')
    const grant = base.grants.find(item => item.id === grantId)
    if (!grant) throw notFound('授权不存在')
    if (grant.grantedVia === 'admin') throw accessDenied('平台管理员授予的可见范围只能由平台管理员撤销')
    if (base.grants.length <= 1) throw stateConflict('至少保留一个可见部门')
    base.grants = base.grants.filter(item => item.id !== grantId)
    return this.view(base)
  }

  async listDocuments(_userId: string, knowledgeBaseId: string, input: { keyword?: string; status?: string; page?: number; pageSize?: number }) {
    this.requireLevel('view')
    const keyword = input.keyword?.trim()
    const items = this.find(knowledgeBaseId).documents
      .filter(item => !input.status || input.status === 'all' || item.status === input.status)
      .filter(item => !keyword || item.title.includes(keyword) || item.fileName.includes(keyword))
    return { items: items.map(item => ({ ...item })), total: items.length, page: input.page ?? 1, pageSize: input.pageSize ?? 20 }
  }

  async uploadDocument(_userId: string, knowledgeBaseId: string, input: { fileName: string; mimeType: string; read: () => Promise<Buffer> }) {
    const base = this.manage(knowledgeBaseId, 'docs')
    const bytes = await input.read()
    if (base.documents.some(item => item.fileName === input.fileName)) throw stateConflict('该文档已存在')
    const document: KnowledgeDocumentView = {
      id: `doc-new-${this.sequence++}`, title: input.fileName.replace(/\.[^.]+$/, ''), fileName: input.fileName, fileSize: bytes.length,
      status: 'parsing', errorMessage: null, uploadedBy: '林岚', updatedAt: new Date().toISOString(),
    }
    base.documents.unshift(document)
    return { ...document }
  }

  async updateDocument(_userId: string, knowledgeBaseId: string, documentId: string, input: { title: string }) {
    if (!input.title.trim()) throw invalidRequest('标题长度为 1～200 个字')
    this.document(this.manage(knowledgeBaseId, 'docs'), documentId).title = input.title.trim()
  }

  async reparseDocument(_userId: string, knowledgeBaseId: string, documentId: string) {
    const document = this.document(this.manage(knowledgeBaseId, 'docs'), documentId)
    document.status = 'parsing'
    document.errorMessage = null
  }

  async deleteDocument(_userId: string, knowledgeBaseId: string, documentId: string) {
    const base = this.manage(knowledgeBaseId, 'docs')
    this.document(base, documentId)
    base.documents = base.documents.filter(item => item.id !== documentId)
  }

  async downloadDocument(_userId: string, knowledgeBaseId: string, documentId: string) {
    this.requireLevel('view')
    const document = this.document(this.find(knowledgeBaseId), documentId)
    return { fileName: document.fileName, mimeType: 'application/octet-stream', bytes: Buffer.from(`冒烟测试文件：${document.title}`) }
  }

  async previewDocument(_userId: string, knowledgeBaseId: string, documentId: string) {
    this.requireLevel('view')
    const document = this.document(this.find(knowledgeBaseId), documentId)
    return { text: `${document.title}\n\n（冒烟测试的预览文本）`, truncated: false }
  }

  async sessionKnowledgeBases(_userId: string, sessionId: string): Promise<SessionKnowledgeBaseView[]> {
    this.requirePersonalSession(sessionId)
    return this.selected(sessionId)
  }

  async setSessionKnowledgeBases(_userId: string, sessionId: string, knowledgeBaseIds: string[]) {
    this.requireLevel('view')
    this.requirePersonalSession(sessionId)
    const ids = [...new Set(knowledgeBaseIds)]
    const current = this.sessions.get(sessionId) ?? []
    if (ids.some(id => !current.includes(id) && !this.visible().some(base => base.id === id))) throw notFound('知识库不存在或你没有查看权限')
    const normalized = this.normalizeSessionSelection(ids)
    const expanded = this.expandedSessionIds(normalized)
    if (expanded.length > maxSessionKnowledgeBases) {      throw invalidRequest(`选择的知识库及其可见子库共 ${expanded.length} 个，超过单次对话 ${maxSessionKnowledgeBases} 个上限，请改选子库`)
    }
    this.sessions.set(sessionId, normalized)
    return this.selected(sessionId)
  }

  /**
   * 群知识库（GC-S4）：冒烟群里已有的成员都在计划组。归属其他部门、没有授给全公司的知识库按“有成员看不到”处理；
   * 新加入的同事不在计划组，加入后只有授给全公司的还能检索。
   */
  readonly workspaces: WorkspaceKnowledgeService = {
    list: async (_userId, workspaceId) => this.workspaceBases(workspaceId),
    candidates: async (_userId, workspaceId) => {
      this.requireLevel('view')
      const added = this.workspaceIds(workspaceId)
      return this.visible().filter(base => !added.includes(base.id))
        .map(base => ({ id: base.id, name: base.name, available: this.visibleToMembers(base) }))
        .sort((a, b) => Number(b.available) - Number(a.available))
    },
    add: async (_userId, workspaceId, knowledgeBaseId) => {
      this.requireLevel('view')
      const base = this.find(knowledgeBaseId)
      if (!this.visibleToMembers(base)) throw stateConflict('部分成员无权访问这个知识库，不能添加到群里')
      this.workspaceSelections.set(workspaceId, [...new Set([...this.workspaceIds(workspaceId), base.id])])
      return this.workspaceBases(workspaceId)
    },
    remove: async (_userId, workspaceId, knowledgeBaseId) => {
      const ids = this.workspaceIds(workspaceId)
      if (!ids.includes(knowledgeBaseId)) throw notFound('知识库不存在或你没有查看权限')
      this.workspaceSelections.set(workspaceId, ids.filter(id => id !== knowledgeBaseId))
      return this.workspaceBases(workspaceId)
    },
    pausedByJoining: async (workspaceId, userIds) => userIds.length
      ? this.workspaceBases(workspaceId).items.filter(item => !item.paused && !this.grantedToAll(this.find(item.id))).map(item => item.name)
      : [],
  }

  private workspaceIds(workspaceId: string) {
    return this.workspaceSelections.get(workspaceId) ?? []
  }

  private workspaceBases(workspaceId: string): WorkspaceKnowledgeBases {
    const items = this.visible().filter(base => this.workspaceIds(workspaceId).includes(base.id))
      .map(base => ({ id: base.id, name: base.name, paused: !this.visibleToMembers(base) }))
    return { items, hiddenCount: 0 }
  }

  private grantedToAll(base: MemoryBase) {
    return base.grants.some(grant => grant.departmentId === 'dept-root')
  }

  private visibleToMembers(base: MemoryBase) {
    return this.grantedToAll(base) || base.ownerDepartmentId === departments.plan.id
  }

  /** 当前用户可见的 active 后代（不含自身）。 */
  private visibleDescendants(knowledgeBaseId: string): MemoryBase[] {
    const byParent = new Map<string, MemoryBase[]>()
    for (const base of this.visible()) {
      if (!base.parentId) continue
      const list = byParent.get(base.parentId) ?? []
      list.push(base)
      byParent.set(base.parentId, list)
    }
    const result: MemoryBase[] = []
    const stack = [...(byParent.get(knowledgeBaseId) ?? [])]
    while (stack.length) {
      const base = stack.shift()!
      result.push(base)
      stack.push(...(byParent.get(base.id) ?? []))
    }
    return result
  }

  /** 只有当前可见的祖先覆盖已选后代时才归一为祖先；不静默改写隐藏祖先的子树。 */
  private normalizeSessionSelection(ids: string[]): string[] {
    const visible = this.visible()
    return ids.filter(id => {
      const base = visible.find(item => item.id === id)
      if (!base) return true
      let parentId = base.parentId
      while (parentId) {
        if (ids.includes(parentId) && visible.some(item => item.id === parentId)) return false
        parentId = visible.find(item => item.id === parentId)?.parentId ?? null
      }
      return true
    })
  }

  /** 按选择顺序展开可见 active 子树；调用方负责稳定截断到 20。 */
  private expandedSessionIds(ids: string[]): string[] {
    const result: string[] = []
    for (const id of ids) {
      const base = this.visible().find(item => item.id === id)
      if (!base) continue
      result.push(base.id, ...this.visibleDescendants(base.id).map(item => item.id))
    }
    return result
  }

  private selected(sessionId: string): SessionKnowledgeBaseView[] {
    const selected = this.sessions.get(sessionId) ?? []
    const expanded = this.expandedSessionIds(selected)
    const truncated = expanded.length > maxSessionKnowledgeBases
    const result: SessionKnowledgeBaseView[] = []
    for (const id of selected) {
      const base = this.visible().find(item => item.id === id)
      if (!base) {
        // 选中库当前不可见：保留用户选择，执行时整棵跳过并提示重新选择；不泄露隐藏祖先名称。
        result.push({ id, name: '已不可见的知识库', available: false, includedCount: 1, hiddenParentSkipped: true })
        continue
      }
      result.push({
        id: base.id,
        name: base.name,
        available: !base.deleted,
        includedCount: 1 + this.visibleDescendants(base.id).length,
        ...(truncated ? { truncated: true } : {}),
      })
    }
    return result
  }

  /** 冒烟数据中属于团队空间的会话；其余（含新建的个人对话）按个人空间处理。 */
  private requirePersonalSession(sessionId: string) {
    const task = mockTasks.find(item => item.sessionId === sessionId)
    if (task && !task.workspaceId.startsWith('ws-personal')) throw invalidRequest('目前只能在个人空间的对话中添加知识库')
  }

  private requireLevel(minimum: KnowledgeLevel) {
    if (levelRank[this.level] < levelRank[minimum]) {
      throw accessDenied(minimum === 'view' ? '你没有查看企业知识库的权限' : '你没有执行此操作的知识库权限')
    }
  }

  /** 当前测试身份可见的知识库（未删除且不是被隐藏的祖先库）；隐藏祖先只参与 `trueDepth` 等树计算。 */
  private visible() {
    return this.bases.filter(base => !base.deleted && !base.hiddenFromEmployee)
  }

  private find(knowledgeBaseId: string) {
    const base = this.visible().find(item => item.id === knowledgeBaseId)
    if (!base) throw notFound('知识库不存在或你没有查看权限')
    return base
  }

  private manage(knowledgeBaseId: string, minimum: 'docs' | 'bases') {
    this.requireLevel('view')
    const base = this.find(knowledgeBaseId)
    const personal = base.scope === 'personal'
    const owned = personal || myDepartments.some(item => item.id === base.ownerDepartmentId)
    if (minimum === 'docs' && !(personal || (owned && this.maintainer))) throw accessDenied('只有该知识库的维护人可以管理文档')
    if (minimum === 'bases' && (this.level !== 'bases' || !owned)) throw accessDenied('只能管理归属你所在部门的知识库')
    return base
  }

  private document(base: MemoryBase, documentId: string) {
    const document = base.documents.find(item => item.id === documentId)
    if (!document) throw notFound('文档不存在')
    return document
  }

  /** 真实 parent_id 链深度（根 0），不受可见性影响。 */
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

  private subtreeHeight(knowledgeBaseId: string): number {
    const childDepths = this.bases
      .filter(item => item.parentId === knowledgeBaseId)
      .map(item => 1 + this.subtreeHeight(item.id))
    return childDepths.length ? Math.max(...childDepths) : 0
  }

  private isDescendant(candidateId: string, ancestorId: string): boolean {
    let current = this.bases.find(item => item.id === candidateId)?.parentId ?? null
    const seen = new Set<string>([candidateId])
    while (current && !seen.has(current)) {
      if (current === ancestorId) return true
      seen.add(current)
      current = this.bases.find(item => item.id === current)?.parentId ?? null
    }
    return false
  }

  private view(base: MemoryBase, withStats = true): KnowledgeBaseView {
    const visible = this.visible()
    const summaries = summarizeKnowledgeTree(
      visible.map(item => ({ id: item.id, externalId: item.id, parentId: item.parentId ?? null })),
      new Map(visible.map(item => [item.id, { knowledgeCount: item.documents.length, processingCount: item.documents.filter(doc => doc.status === 'parsing').length }])),
    )
    const owned = base.scope === 'personal' || myDepartments.some(item => item.id === base.ownerDepartmentId)
    const owner = Object.values(departments).find(item => item.id === base.ownerDepartmentId)
    const parent = base.parentId ? this.visible().find(item => item.id === base.parentId) : undefined
    const ancestors: Array<{ id: string; name: string }> = []
    let current: string | null = base.parentId ?? null
    const chain: Array<{ id: string; name: string }> = []
    const seen = new Set<string>()
    while (current && !seen.has(current) && chain.length < 32) {
      const id: string = current
      seen.add(id)
      const found = this.bases.find(item => item.id === id)
      const visible = found && !found.deleted && !found.hiddenFromEmployee ? found : undefined
      if (visible) chain.push({ id: visible.id, name: visible.name })
      current = found?.parentId ?? null
    }
    ancestors.push(...chain.reverse())
    const trueDepth = this.trueDepth(base.id)
    return {
      id: base.id, name: base.name, description: base.description,
      scope: base.scope,
      ownerDepartmentId: base.ownerDepartmentId, ownerDepartmentName: owner?.name ?? null,
      ownerUserId: base.ownerUserId ?? null, ownerName: base.ownerName ?? null,
      canManageDocuments: base.scope === 'personal' || (owned && this.maintainer),
      canManageBase: owned && this.level === 'bases',
      subtreeDocumentCount: withStats ? summaries.get(base.id)?.subtreeDocumentCount ?? null : null,
      subtreeProcessingCount: withStats ? summaries.get(base.id)?.subtreeProcessingCount ?? null : null,
      documentCount: base.documents.length,
      processingCount: base.documents.filter(item => item.status === 'parsing').length,
      updatedAt: base.updatedAt,
      grants: base.grants.map(grant => ({ ...grant })),
      parentId: parent?.id ?? null,
      parentName: parent?.name ?? null,
      hasHiddenParent: Boolean(base.parentId) && !parent,
      ancestors,
      depth: parent ? ancestors.length : 0,
      trueDepth,
      canCreateChild: owned && this.level === 'bases' && trueDepth < maxTreeDepth - 1,
      visibleChildCount: this.visible().filter(item => item.parentId === base.id).length,
    }
  }
}
