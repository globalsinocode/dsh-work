# 企业知识库父子库方案（D1）

**状态：** D1 设计与实施约定，**不是实现完成记录**；代码与迁移状态以对应 PR 和[迁移 `0183`（原 0150）](../../server/migrations/0183_knowledge_base_hierarchy.sql) 为准。D2 的检索展开、结果交付前二次授权与截断事件不在本文承诺范围内。
**依据：** [功能规则第 11 节](../development/feature-rules.md#11-企业知识库weknorawk-s1-起)、[数据模型](data-model.md)第 10 节、实施计划 `docs/release/2026-12-02-remediation-and-knowledge-hierarchy-plan.md` §6（本仓库发布计划，不是已实现能力）。
**更新日期：** 2026-12-03（D1 文档落点：数据模型、可见性与树规则、删除/对账、连接修订与凭据、D1/D2 分期、API/UI 字段、测试与验收）。

## 1. 结论与分期

WeKnora 侧知识库仍是并列的独立对象，平台只维护 `parent_id` 树、可见性与删除占位；**不修改 WeKnora**，也不引入 WeKnora 原生嵌套。D1 先交付建树、可见性、移动、删除限制与删除占位，D2 再交付检索展开与交付前授权。D1 与 D2 可分版本发布，**D1 不得提前宣称“父库包含子库”**。

| 能力 | D1（本文） | D2（另立交付与验收） |
| --- | --- | --- |
| 平台父子树 | `parent_id`、最多 3 层、移动、树形浏览、新建子库 | — |
| 可见性 | 子库独立授权、父库授权不下放、隐藏祖先展示 | — |
| 删除 | `deleting` 占位、对账收敛、连接/凭据守卫 | — |
| 检索 | 父库与子库都是独立直选库，父库只检索自身 | 父库展开当前可见子库、20 个上限、截断提示 |
| 授权边界 | 建库/移动在树锁与提交边界复核当前权限与固定连接快照 | 检索返回后与交付前的二次授权共享栅栏 |
| UI 数量字段 | 树形字段与“子库 N”展示 | `includedCount`、`含 N 个可见子库`、展开数量提示 |

## 2. 数据模型（迁移 `0183`（原 0150））

迁移 [`0183_knowledge_base_hierarchy.sql`](../../server/migrations/0183_knowledge_base_hierarchy.sql) 是 D1 唯一新增迁移，排在 [`0149_usage_terminals`](../../server/migrations/0149_usage_terminals.sql) 之后（上游 UO-S1 已占用 0149，本迁移不触碰 `product_events`/`runs` 的终端列）；字段与约束以 SQL 为准，本节只说明语义。

- `external_knowledge_connections.configuration_revision bigint not null default 1 check (> 0)`：连接地址与凭据配置的单调修订号。管理端换址、轮换/吊销受管凭据与部署配置 `ensureBootstrap` 换址时，在同一连接行事务内 `+1`；建库与进入删除占位时固定当时的修订值，远端调用返回后在树锁与连接行锁内复核。
- `external_knowledge_bases.parent_id text`：同租户自引用外键（`(tenant_id, parent_id) → (tenant_id, id)`），`check (parent_id <> id)`，部分索引 `external_knowledge_bases_parent_idx (tenant_id, parent_id) where status <> 'deleted'`。不新增 `depth` 列，层数由服务层递归真实父链计算（最多 3 层）。
- `status` CHECK 扩为 `active/deleted/unavailable/deleting`。`deleting` 是外部删除进行中的持久占位：普通列表、检索与员工可操作视图排除，只有受控对账入口可读；不得被恢复、再次删除或被挂入新子库。
- 删除快照列（仅 `status='deleting'` 时非空，CHECK 强制成组）：`deleting_previous_status`（只允许 `active`）、`deleting_connection_revision`、`deleting_connection_base_url`、`deleting_connection_fingerprint`（SHA-256 hex，长度/格式 CHECK）、`deleting_credential_ref`（复合 FK → `credential_refs (tenant_id, id)`）、`deleting_credential_version`。释放占位时整组清空；快照只固定引用/版本，不保存明文或旧密文。
- 无旧数据回填：迁移前所有知识库都是根库（`parent_id = null`），状态均为 `active/deleted/unavailable`。`owner_check`（部门/个人归属二选一）保留，子库继承同一归属。
- 迁移清单与表说明同步登记在[数据模型](data-model.md)（含 0133～0150 的迁移列表漂移；`0039` 是历史重复前缀，编号按文件名登记、不按文件数推算）。

## 3. 可见性与树规则

- **同连接、同 scope：** 子库必须与父库同 `connection_id`、同归属范围（部门库或同一人的个人库），由服务层校验；自引用 FK 只保证同租户，不代替连接/归属校验。
- **子库独立授权：** 子库按自己的 `external_knowledge_base_grants` 可见，**父库授权不自动下放**；父库可见但子库无授权时列表只显示父库。
- **最多 3 层：** 根 0、子 1、孙 2；父库真实深度必须 `< 2` 才允许建子库。视图同时给出可见 `depth`（仅展示）与 `trueDepth`/`canCreateChild`（真实深度与权限），前端只能用后者决定“新建子库”入口，避免隐藏祖先时按钮错误出现。
- **隐藏祖先：** 员工端列表只显示根库与“上级不可见的子库”；后者作为顶层展示并标“上级库不可见”，不泄露父库名称。
- **D1 直选：** 父库与子库都是独立直选库。添加父库只检索父库自身，不展开、不做“已随父库包含”归一化，不显示“含 N 个子库”或“将同时检索其可见子库”；选择处说明“当前仅检索所选知识库；选择子库需单独添加”。上述限制在 [功能规则](../development/feature-rules.md#11-企业知识库weknorawk-s1-起)与验收目录中同样写明。
- **管理端范围：** 管理端只维护部门库树（建/移/看部门子库）；个人库的父子关系只允许员工端所有者本人创建/移动。平台管理员保留既有个人库治理例外：只读查看个人库，仅对**无父子关系**的个人库保留显式转部门与必要的既有删除/恢复入口；有父子关系时转换/改归属均 409。普通模块管理员列表不返回个人库。
- **写入口的并发边界：** 创建根库/子库、移动、员工与管理员删除、管理员改归属及个人转部门共用同租户树级 advisory lock，固定锁顺序（树锁 → 连接行 → 按 id 的库行）；锁定后重读真实祖先/子树、状态、scope 与 owner 并复核。远端调用不放在持锁事务内，提交前复核固定连接快照与当前权限/部门成员资格。

## 4. 删除与对账状态机

```
active ──树锁内确认叶子并固化快照──▶ deleting ──固定旧实例删除成功/明确对象不存在──▶ deleted
                                      │
                                      ├─旧实例确认仍存在且连接修订未变─▶ active
                                      ├─旧实例仍存在但连接已换址/不可用─▶ unavailable（先清空 deleting_*）
                                      └─超时/外部效果未知──────────────▶ deleting（等待受控对账）
```

- **只删叶子、不级联：** 存在任何未删除直接子库（含 `unavailable`）时返回 409“该知识库下还有 N 个子库，请先删除或移出子库”，不调用 WeKnora；检查与状态占位在同一树锁内原子完成。
- **进入占位：** 只允许从 `active` 进入，固化原状态、连接修订、受控旧端点与受管凭据引用/版本；仅由部署环境变量提供 Key 且未迁入受管凭据的连接**不得进入占位**（先受控迁入并验证，否则返回明确阻断）。
- **收敛：** 只有固定旧实例删除成功或该实例返回**明确的对象不存在契约**（核对响应体/错误码，不是任意 404）才置 `deleted`；对端失败时先确认固定旧实例中该库是否仍存在并比较当前连接地址/修订，只有旧库确定仍存在且修订未变才恢复 `active`；连接已换址则降级 `unavailable` 并留证（这不是“恢复原状态”，须先清空全部 `deleting_*`）。外部效果无法确认时保持 `deleting`，不得凭新端点 404 宣称已删除。
- **存量 `unavailable` 库：** 无可信旧端点/凭据，不进入 `deleting`、不调用当前连接删除；平台管理员经受控对账确认“原实例已清理/该库已不存在”并记录确认人与证据后，才在树锁内直接置 `deleted`，否则保持 `unavailable` 待人工。
- **对账入口：** 只读诊断脚本 `scripts/ops/knowledge-deleting-reconcile.sql` 列出 `deleting` 库、父子关系、固定连接修订/凭据版本与当前配置是否一致（凭据可解密性由受控服务实际验证，只输出布尔结果）及建议动作，不泄露端点与 Key；管理端受控 `POST /api/admin/v1/knowledge/bases/:id/reconcile`（仅平台管理员、写审计）用于恢复/重试收敛。不提供直接改状态的通用接口。
- **删除期间守卫：** 存在 `deleting` 占位时禁止连接换址与凭据轮换/吊销；管理端连接变更返回 409“请先完成删除对账”，启动 `ensureBootstrap` 不得提交新地址/凭据、保持原连接并输出结构化告警；受管凭据版本不得覆盖、吊销或失去解密能力。守卫与连接修订 `+1`、凭据版本检查在同一锁/事务边界判断。
- **旧版回滚：** 新增列不直接删除既有数据，旧代码对既有状态的读取向前兼容；但一旦存在 `parent_id` 或 `deleting`，旧代码 `status <> 'deleted'` 的列表/写路径可能误处理，且不检查树关系。回滚前必须限写并清空占位、解除父子关系（门禁 SQL 见部署手册 §12.2）。

## 5. 连接修订与凭据规则

- **固定快照：** 员工/管理端新建根库或子库时，在远端建库前固定连接 ID、规范化地址、`configuration_revision`、受管凭据引用与版本（env-only 连接固定当前 Key 的受控指纹，不记录明文）、嵌入模型与原客户端；远端完成后在短事务中复核快照与当前连接一致，即使是根库也必须复核。
- **不一致即补偿：** 换址、凭据轮换、嵌入模型变化或权限/部门撤销先提交时，禁止把旧实例库插成新连接下的 `active` 行，也不得写默认 grant；只用**创建时原客户端**补偿删除旧实例新建库，补偿失败或效果不明登记受控孤库对账，不得用已切换的新客户端清理，也不得向新实例发送旧 ID。
- **按版本读取：** 进入占位前必须能按 `deleting_credential_version` 安全读取受管凭据；`PostgresEncryptedCredentialStore` 现有读取只校验 `algorithm` 与 `key_id`、不返回/校验版本，D1 需补齐按版本校验的读取（版本不一致即拒绝），并补“版本被轮换后占位重试被拒/告警”测试。
- **FK 与既有删除路径：** `deleting_credential_ref` 的复合 FK 是最后防线；`credential_refs` 的其他删除路径（如 MCP Connector 删除）在被占位库固定时必须把 FK 违例映射为可读的 409/422，不能落 500，并确认知识库凭据不在这些路径中。
- **敏感旧端点：** `deleting_connection_base_url` 可能包含内部地址，必须应用层加密后入库、仅受控删除/对账服务读取；普通列表、HTTP 错误、健康记录与审计详情不得出现，诊断只读 `deleting_connection_fingerprint`。

## 6. API 与前端字段

**员工端**

- `POST /api/workbench/v1/knowledge-bases` 请求增加可选 `parentId: string`；新增 `POST /api/workbench/v1/knowledge-bases/:knowledgeBaseId/move`，body `{ parentId: string | null }`。
- D1 视图（`KnowledgeBaseView`）增加：`parentId`（仅上级可见时返回）、`parentName`、`hasHiddenParent`、`ancestors`（可见祖先）、`depth`（可见链长度，仅展示）、`trueDepth`（真实深度）、`canCreateChild`（服务端按真实深度与权限计算）、`visibleChildCount`（当前用户可见的直接子库数）。`includedCount` 等真实展开数量字段只在 D2 提供。
- 错误：422 `invalid_request`（深度/scope）；409 `state_conflict`（删除有子库/移动成环/父库状态变化）；403/404 沿用现有权限/不可见语义。
- 前端：列表只显示根库与“上级不可见”的子库，父库卡片显示“子库 N”但不聚合子库文档数；详情页显示可见祖先面包屑与“子库”页签，“新建子库”按 `canCreateChild` 显示；选择器与 chip 只表达直选库，不出现“包含子库/含 N 个子库”。

**管理端**

- `POST /api/admin/v1/knowledge/bases` 请求增加可选 `parentId`；新增 `POST /api/admin/v1/knowledge/bases/:knowledgeBaseId/move`；`PATCH /bases/:knowledgeBaseId` 保持“修改归属”语义，不混入移动。
- `KnowledgeAdminBase` 增加 `parentId`/`parentName`/`depth`/`trueDepth`/`childCount`，状态联合类型补 `deleting`；列表按树缩进、显示“上级”列与“子库 N”，有子库时删除按钮禁用并提示原因；有父子关系时“调整归属/转为部门库”禁用并提示先解除。
- 存在 `deleting` 占位时 `PUT /api/admin/v1/knowledge/connection` 返回 409；普通列表排除 `deleting`，受控对账视图只读展示固定修订与当前配置差异，不提供直接改状态/恢复/普通删除。
- 契约以路由代码与前端类型为准（手写 OpenAPI JSON 已删除）：D1 在 `route-registration.test.ts` / `api-contract.test.ts` 覆盖 `parentId`/`move`/`reconcile`、`deleting`、`trueDepth`/`canCreateChild` 与直选库语义。

## 7. 迁移、部署与回滚

- **升级链：** 12-02-01（账本 199）→ 12-03-01（`0149_usage_terminals`，账本 200）→ 含 `0150` 的 D1 版本（账本 201）；每步核对 `only_in_release=0`、`checksum NULL=0`、`only_in_ledger=50`（升级后重新核对清单）。
- **执行：** `0150` 先按计划文档 §9.5 的 E-2 证据清单核对生产约束名、`(tenant_id, id)` 唯一约束、`credential_refs (tenant_id, id)` 唯一约束与连接列，再做一次性库预演并记录输出；`ALTER TABLE ... ADD/DROP CONSTRAINT` 需短暂 ACCESS EXCLUSIVE 锁，在维护窗口内执行并记录锁等待与时长。
- **回滚：** 迁移器只前向、不提供 down；验证方式为一次性库“备份 → 执行 `0150` → 旧代码读写回归 → 恢复备份”。生产回滚前先停止知识库写入并执行限写门禁 SQL（`parent_id is not null` 行数 = 0、`status='deleting'` 行数 = 0），再经审批解除/确认父子关系、核对 WeKnora 外部效果并用升级前备份恢复；不得声称自动回滚。部署步骤与备份/锁/回滚说明见[部署手册 §12.2](../release/mac-mini-deployment-runbook.md)。

## 8. 测试与验收

- **迁移：** `migration-runner.integration.test.ts` 覆盖 `0150` 执行、旧数据 `parent_id=null` 与连接修订默认 1、`deleting` 成员必须具备完整快照、释放占位后快照全空、FK 禁止跨租户父库，以及 12-02-01 → 12-03-01 → `0150` 的完整升级链（账本 201、checksum 无 NULL）。
- **服务端：** `knowledge-api.integration.test.ts` 覆盖带 `parentId` 建库、3 层上限、同 scope、移动成环、删除有子库 409、直选库语义与 `canCreateChild`/`trueDepth`；`knowledge-admin-api.integration.test.ts` 覆盖管理端部门树、移动、删除限制、`updateOwner`（含 `convertToDepartment` 参数）在父子关系下 409、个人库治理例外、reconcile 权限与连接修订分歧；`weknora-knowledge.integration.test.ts` 覆盖远端建库与提交之间换址/轮换/撤权、原客户端补偿、删除占位期间换址/轮换被拒、`unavailable` 存量不进占位、凭据版本不可读与 FK 违例映射。
- **P0 冒烟：** `server/src/testing/p0-smoke/memory-knowledge.ts`、`memory-knowledge-admin.ts` 补 `parentId`/`childCount`/`canCreateChild`/`deleting` 与父库+子库 fixture，保持直选库检索。
- **E2E 验收目录：** [`KB-10 父子库浏览与新建子库`](../../e2e/catalog/knowledge.md)（P0 冒烟）与 [`KB-ADM-07 管理端父子库、移动与删除限制`](../../e2e/catalog/knowledge.md)（P1）；D2 的父库展开检索与真实 WeKnora 用例（`KB-P2` 等）另行登记与留证；索引进 [TEST-CATALOG](../../e2e/TEST-CATALOG.md)。
- **验收判定：** D1 的完成标准是树、可见性、删除限制与占位/对账、连接与凭据守卫、直选库语义全部有对应测试与 P1/P2 证据；**不**把 D2 的“父库包含子库”检索、`includedCount`、20 展开上限或截断页脚计入 D1 完成。测试命令、运行层级与环境要求按功能规则、部署手册与验收目录执行，运行证据写入 PR/发布说明。
