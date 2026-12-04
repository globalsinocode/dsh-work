# 生产回填判读与计划 v5 修订建议（2026-12-02）

> 本文件判读生产端回填的诊断清单与证据（`2026-12-02-production-diagnostics-checklist.md` 与 `evidence/01`～`08`），并给出计划 v4 → v5 的修订建议与待签署决策。
> **状态更新（2026-12-02）**：用户已确认 D-1（实现基线 `027a5de4`）与 D-2（A 按归档空间/非成员重定界），计划已据此更新为 **v5**；按用户要求**暂不改代码**，D-3～D-6 与 §9.3 其余签署仍待确认。

| 项 | 内容 |
|---|---|
| 输入 1 | 回填清单：`2026-12-02-production-diagnostics-checklist.md`（仓库根目录，v2，自动化只读取证，非人工签署） |
| 输入 2 | 证据附件：`evidence/01`～`evidence/08`（8 份，2026-12-02 15:32–16:10 CST） |
| 判读对象 | [2026-12-02-remediation-and-knowledge-hierarchy-plan.md](2026-12-02-remediation-and-knowledge-hierarchy-plan.md)（已更新为 v5） |
| 工作区状态 | `main` @ `edb4f823`；已用 `openssl` TLS 后端 fetch 到 `origin/main` = `027a5de4`（`v2026.12.02-01`） |
| 结论 | **计划不能按 v4 原样实施**：基线已前进、A 的根因叙事不成立、迁移 0142 编号撞号、OpenAPI 契约文件已被删除；B/C/D 主体仍成立，但需按本报告修订 |

## 0. 判读结论（先看）

1. **基线已改变，且生产与最新发布不同步**：生产部署仍是 `v2026.12.01-01`（`edb4f823`）；`origin/main` 已到 `v2026.12.02-01`（`027a5de4`，46 个提交，其中 42 个非合并提交），且该版本**已发布但未部署**。v4 的“基线 = `edb4f823`”必须改为基线决策（见 §2、§6 的 D-1）。
2. **迁移编号撞号**：`027a5de4` 把下游自有迁移 `0136～0141` 重编号为 `0143～0148`，并新增上游 `0136～0142` 共 7 个迁移。计划里的 `0142_knowledge_base_hierarchy.sql` 与上游 `0142_retention_purge_indexes.sql` 冲突，**必须改为 `0149`**；生产升级到 `027a5de4` 会先经历账本重命名与 7 个新迁移。
3. **A（空间 403）的根因叙事不成立**：生产 45 天窗口内 178 次 403，**没有一条**是计划所述“工作空间不存在、已归档或当前用户无权访问”；`department_manager` 角色 **0 名持有人**；`POST /sessions` 的 403 全部是 **MCP Connector 不可用、Agent 角色、工具不可用**；能对上“空间访问”的只有 **2 个已归档团队空间（成员仍在）** 与 1 条旧文案“工作空间不存在、已归档或当前用户不是成员”。
4. **原始“发起对话 403”更可能来自 C（MCP）而不是 A**：用户报告的 403 与回填的 `POST /sessions` 样本（“已选 MCP Connector 不可用或已变化：WK知识库…”）直接对应；A 的修复仍有价值（归档/非成员空间的错误提示收敛），但优先级与验收对象要改。
5. **B（授权复核）确认接线缺失，但当前未复现故障**：`AUTHORIZATION_CHECK_UNAVAILABLE` 15 次全部在 11-24 部署前；11-24 部署后 8 天 **0 次**。11-26-02 部署（无部署日志）后接线丢失，故障变为**潜在回归**。与此同时 `automation_executions` 近 14 天有 **17 次 `authorization_denied`**，最新 2026-12-02 09:00——问题换了出口，需并入 B 排查。
6. **C 三项病情属实**：WK 连接器 401 且 disabled（凭据 secret v1，WeKnora 侧 key 已到 v2，不同源）；SRM `user_oauth` 行 disabled 且无凭据；SRM bearer 8770 disabled。另有 `mold` 连接器 `auth_type=none` 却 healthy、历史 0057 自动置 healthy 的行仍存在，认证类型守卫确有必要。
7. **D 的迁移前置已取到，且与计划草案有偏差**：`status` CHECK 真实名称 `external_knowledge_bases_status_check`，值域 `active/deleted/unavailable`（不含 `deleting`）；`(tenant_id,id)` 唯一约束存在；`owner_check` 存在但**并不与父子树冲突**（见 §1.2 纠正）；`configuration_revision` 不存在；`last_rerank_*` 已存在。数据量小：10 个库（5 active / 5 deleted）、0 个人库、0 `unavailable`、17 条有效授权、4 条引用。
8. **OpenAPI 契约文件已被删除**：`027a5de4` 删除 `docs/development/openapi-{admin,workbench,auth,mobile-h5}.json`，改为“以路由代码与前端类型为准”，由 `route-registration.test.ts`/`api-contract.test.ts` 校验。计划 §3.6/§6.5/§7 的 OpenAPI 文档任务需整体替换。
9. **证据质量**：8 份附件齐全，关键查询可复核（账本 192 行、`only_in_release=0`、`only_in_ledger=50` 已在本地用同一份账本与仓库 142 个迁移文件验证一致）。但 S-01～S-13 与整体放行仍是 `待决策`/`待签署`，按计划 §8.1 **PR-1～PR-5 仍不得开工**。
10. **生产当前另有活跃故障**：WeKnora 连接 `last_failure_at=2026-12-02 03:15Z`，当天多次 `503 dependency_unavailable`（知识库文档上传）；这与 D 的验收环境直接相关，需先恢复连接。

## 1. 证据核验与三处纠正

### 1.1 已核对一致的事实

| 事实 | 证据 | 与计划关系 |
|---|---|---|
| 生产版本 `v2026.12.01-01` = `edb4f823`；tar sha256 与 Release 资产一致 | `evidence/08` §A/C | §2.1 基线成立，但已被 `027a5de4` 超越 |
| 生产部署历史：11-24-01/02、11-26-02、12-01-01 已部署；11-25-01、11-26-01 **未部署**；11-26-02 **无部署日志** | `evidence/08` §B/D/E | 修正 §2.3 的生产窗口口径（见 §3.2） |
| B 接线确实缺失：`main.ts` 无 `authorizationCheckTimeoutMs`；tool policy 仍硬编码 6000ms；Adapter 仍 `Promise.race(..., 5000)`；`scheduleAuthorizationCheck` 在 `client.initialize()` 之前 | 生产构件 0 处引用；本地 HEAD 与 `027a5de4` 均如此 | §4.1 恢复清单成立 |
| 日志：`http.request.failed` 4020 条，仅 534 条带 `at`、2477 条旧 `timestamp`、1009 条只有控制台前缀；4xx 为 error；无 origin/host/IP 诊断字段 | `evidence/06` | §4.2/§4.5 成立 |
| 421：全窗 65 条；nginx **未设置** `X-Forwarded-*`；后端 Host 为 `192.168.65.254:4190`；已确认有内部探针触发的 421 | `evidence/06`、回填 B-07/B-08 | §4.2 的诊断字段与配置核查方向成立 |
| 知识库约束：`external_knowledge_bases_status_check` 不含 `deleting`；`(tenant_id,id)` 唯一约束存在；`external_knowledge_connections_one_per_tenant` 存在；无 `configuration_revision` | `evidence/03` | 0142/0149 定稿依据 |
| 账本：192 行、`checksum` 无 NULL、尾 `0141`；`only_in_release=0`、`only_in_ledger=50`；0082–0131 区间账本行 100（50 release + 50 dev） | `evidence/02` + 本地集合比对 | §2.1 偏离记录口径正确；“100 vs 50”不是矛盾 |
| 数据：10 库（5 active/5 deleted）、0 个人库、0 `unavailable`、17 条有效授权、50 条会话选择、4 条引用 | `evidence/01/04` 与回填 D-04 | §6.2 的数据风险评估 |
| 连接 1 行、`base_url` 于 11-26 变更、旧端点未保存；`last_failure=2026-12-02 03:15Z` | `evidence/04` | 0149 旧端点快照设计有现实依据；当前 WeKnora 故障 |
| 7 个 MCP 连接器；WK 401/disabled、SRM oauth disabled 无凭据、SRM bearer disabled；`mold` `auth_type=none` healthy | `evidence/05` | §5 运营与守卫范围 |

### 1.2 需要纠正的三处（回填清单表述）

| # | 回填清单表述 | 纠正 |
|---|---|---|
| 1 | D-02：“`owner_check` 与父子树模型**直接冲突**，0142 必须处理” | **不成立**。`owner_check CHECK (num_nonnulls(owner_department_id, owner_user_id) = 1)` 只要求每行恰好一个归属；子库仍继承同一归属（部门或同一人），0149 不需要也不应删除/放宽该约束。真正需要处理的是 §6.3 的“同 scope”服务层校验与“有树时禁止转部门”的 409。 |
| 2 | B-01：“`DSH_WORK_DSH_PREFLIGHT_TIMEOUT_MS`、`DSH_WORK_MCP_INSPECTION_TIMEOUT_MS` 也不存在，不是没设置而是没实现” | 这两个是**本计划新增**的变量（§4.3/§5.5），当前不存在属预期；只有 `DSH_AUTHORIZATION_PROBE_TIMEOUT_MS` 属于**同源回归丢失**，必须在 B 中恢复读取侧。把三者并称会误导范围。 |
| 3 | D-05：“0082–0131 原始行数 100——50 与 100 是两个口径，需评审确认” | 口径已可闭环：100 是该区间账本行数（50 个 release 版本 + 50 个 dev 版本），**50 = `only_in_ledger`**，与 11-24 记录的“多 50 条”一致；无需重新裁决，只需在部署门禁同时记录两个指标。 |

## 2. 基线：`edb4f823` → `027a5de4`（关键决策）

| 项 | 生产当前 | 最新发布 |
|---|---|---|
| 版本 | `v2026.12.01-01` | `v2026.12.02-01`（2026-12-02 05:53Z 发布，GitHub `prerelease=false`） |
| commit | `edb4f823` | `027a5de4`（`origin/main`，46 commits；42 个非合并提交） |
| 部署状态 | 已部署（2026-12-01 22:06–22:07） | **未部署**（`active-release` 仍指向 12-01） |
| 迁移集合 | 0142 之前的旧编号；账本 192 行 | 149 个迁移文件；`0136–0141` 重编号为 `0143–0148`，新增上游 `0136–0142` |
| 契约文档 | 已删除 `docs/development/openapi-*.json` | 以路由代码/前端类型为准，`route-registration.test.ts` 校验 |

**对计划的影响**：

- 计划中大量引用的文件在 `027a5de4` 已变化：`conversation-routes.ts`（含读轨 `readableWorkspaceTypeOf`/`routePermissionDenied`）、`dsh-acp-runtime-adapter.ts`（+367 行）、`CapabilityManagementView.vue`（+259/-）、`weknora-knowledge-provider.ts`（+32/-10）、`feature-rules.md`（+35/-19）、`openapi-*.json`（删除）。
- 计划的迁移 0142 与上游 0142 撞号；D1 的迁移必须是 **0149**，且部署前置多出“升级到 027a5de4 时执行 7 个上游迁移 + 账本重命名”。
- 结论：**建议把实现基线切到 `027a5de4`**（并在部署顺序中把 12-02 版本作为前置发布验证），而不是在 `edb4f823` 上改完再 rebase。若必须先在 12-01 上热修 A/C，则应单开 hotfix 分支并明确随后 rebase。

## 3. 工作流判读

### 3.1 A：空间访问 403（计划 §3）

**证据**：178 次 403（`permission_denied` 91 / `authorization_denied` 82 / `csrf_check_failed` 5）；计划文案出现 0 次；旧文案“工作空间不存在、已归档或当前用户不是成员”出现 1 次；`POST /sessions` 的 403 全是 MCP Connector（7）/Agent 角色（15）/工具（9）；`department_manager` 0 人；717 人有 `workbench:use`；10 名平台管理员中 3 名不在任何团队空间；2 个已归档团队空间（10-23）成员仍在；178 个 403 traceId 在 `audit_events` 中 0 行。

**判读**：

- 计划 §3.1 的“部门负责人角色导致 403”在当前生产**不成立**；但这不等于 A 的修复无效：归档空间成员发起对话、非成员发起对话仍会走到 `resolveWorkspace`，被通用建议“配置角色与数据范围”误导，这与计划的修复目标一致。
- 原始“发起对话 403”工单与证据匹配度最高的场景是：**已归档团队空间成员**，或 **MCP Connector 不可用**（后者属 C）。需要向报告人确认当时页面/空间/traceId。
- A 的代码改动（`workspace_access_denied`、前置校验、前端刷新兜底、四种拒绝不可枚举）仍然成立；验收对象应从“部门负责人非成员”改为“**已归档空间成员 + 非成员 + 他人个人空间 + 不存在**”，并补“归档空间成员不应看到配置角色建议”。
- §3.3 的调用点审计表必须按 `027a5de4` 重做：读轨新增 `readableWorkspaceTypeOf`、`canReadWorkspaceObject`、`routePermissionDenied` 等，原表部分行已过期。

### 3.2 B：授权复核、日志与 421（计划 §4）

**证据**：`AUTHORIZATION_CHECK_UNAVAILABLE` 15 次（11-18～11-24 11:20，全部在 11-24 部署前；部署后 0）；一条 5148ms `slow`（11-24 08:18Z）但 `outcome=slow`，不是失败；无 `recovered`/`late_success` 目录；`run_events` 的 `authorization_*` 键 0 行；`run.failed` 仅 `reason/elapsed_ms/error_code/timeout_seconds`；`automation_executions` 近 14 天 `skipped/authorization_denied` **17** 次（最新 12-02 09:00）；`run.timeout` 日志/事件不存在；`timeout_phase` 仅历史 114 行（最后 11-24）；4xx 仍 error；`at` 部分缺失；421 65 条，nginx 未设 `X-Forwarded-*`。

**判读**：

- B 的接线缺失成立，且 `027a5de4` 仍未修复；恢复 10s/5s/诊断字段/工具探测预算/周期复核时机仍必要。
- **生产影响窗口需改写**：11-25-01、11-26-01 未部署；11-26-02 于 2026-11-26 16:10 部署（无部署日志）。因此生产受影响起点是 **11-26-02 部署**，而不是 11-26-01；且部署后未再出现该错误码，属**潜在回归**而非正在发生的 P0 故障。
- 新增排查项：**自动化 `authorization_denied` 17 次**。这不是超时错误码，可能是定时任务执行身份/角色在受理后被撤销或解析失败；需单列调查，不能混入“接线恢复”就宣称解决。
- 6–8 秒样本构造：真实 `8636ms recovered` 已不存在且当前代码不产出该 outcome，**受控注入**几乎必需；B-05/B-06 的负责人需指定。
- 421：nginx 未设置转发头、后端 Host 为内部地址，是比“放宽白名单”更可能的根因方向；计划 §4.2 的诊断字段与“先查配置、不盲目放宽”一致。11-24 的 20 连击来源仍无法定位（日志无 IP/UA/host），新增字段后才能闭环。

### 3.3 C：MCP 连接器（计划 §5）

**证据**：7 个 MCP 连接器；WK 401/disabled（credential secret v1，last_verified 2026-10-23；WeKnora key 已 v2）；SRM user_oauth disabled 无凭据；SRM bearer 8770 disabled；SkillHive 12 Tool、mold 23（`auth_type=none`）、呆滞物料 3、零件投诉 6；全部 7 个 profile `approved` 且 digest 一致；管理端“全部检查”在 `027a5de4` 仍是 `Promise.all` 无并发上限；`DSH_WORK_MCP_INSPECTION_TIMEOUT_MS` 等尚未实现（预期，本 PR 新增）。

**判读**：

- 运营止血（WK 轮换 → 重新检查 → 11 Tool healthy → 启用；SRM bearer 重新检查 → 启用；OAuth 8780 不启用/改名或删除）仍成立。
- 需要补的代码守卫与计划一致：启用即探测、auth_type/status/凭据守卫、入口起算 30s 发现 deadline、`Promise.allSettled` + 并发 3。
- 历史 `0057` 自动置 healthy 的行确实存在（`user_oauth` 行 health 记录 healthy 但 disabled；`mold` `none` healthy），运营清理与运行时 422 守卫都要覆盖。
- 原始“员工发起对话 403”很可能由此处 WK 401/disabled 触发，C 的运营止血优先级应提升；但这只能由报告人确认。

### 3.4 D：企业知识库与 0149 迁移（计划 §6）

**证据**：约束/列/数据见 §1.1；账本 192 行；`only_in_release=0`；`only_in_ledger=50`；生产 `status` CHECK 无 `deleting`；`owner_check` 正常；无 `configuration_revision`；1 条连接、11-26 换址未保存旧端点；WeKnora 60 库/4958 文档、DSH 仅关联 10 库、rerank `all_below_threshold`；当前连接 `last_failure=2026-12-02 03:15Z` 且当天多次 503。

**判读**：

- 0142 → **0149**；SQL 修订要点见 §5。
- `owner_check` 保留；`(tenant_id,id)` 唯一约束可用于自引用 FK；`last_rerank_*` 已存在不要重复添加；`external_knowledge_connections_one_per_tenant` 不阻碍 `configuration_revision`。
- 数据风险低（0 个人库、0 `unavailable`、仅 5 个已删除库），但删除快照/对账仍要按计划设计。
- 生产升级到 `027a5de4` 的迁移顺序（重命名 + 7 个新迁移）必须写进 D1 部署前置；0149 在 0148 之后。
- **D 的真实环境验收需先恢复 WeKnora 连接**（当前 503），否则 KB-11/KB-P2 无法执行。

## 4. 计划 v4 → v5 修订清单

| 计划章节 | v4 现状 | 依据 | v5 建议 |
|---|---|---|---|
| §2.1 | 基线 = `edb4f823`；本地无 12 月 tag | 回填 G-01/G-02 | 改为“实现基线 = `027a5de4`（v2026.12.02-01），生产当前仍 `edb4f823`”；记录 42 tag 口径不再作为“未发布”证据 |
| §2.3 | 接线自 `v2026.11.26-01` 起缺失；11-26 是否部署待确认 | 回填 G-02 | 生产窗口改为“自 `v2026.11.26-02` 部署（2026-11-26 16:10）起”；11-25-01/11-26-01 未部署；11-26-02 无部署日志需补流程记录 |
| §3.1/§3.2/§3.7/§3.8 | 部门负责人 403 根因；测试用 `role-department-manager` | 回填 A-01～A-05 | 改写为“归档空间成员/非成员被通用建议误导”；验收改为归档空间 + 非成员 + 他人个人空间 + 不存在；补充“POST /sessions 实际 403 多为 MCP/Agent/工具” |
| §3.3 | 调用点审计表按旧读轨 | `027a5de4` 读轨变化 | 按 `readableWorkspaceTypeOf`/`canReadWorkspaceObject`/`routePermissionDenied` 重做审计表 |
| §3.6 / §6.5 / §7 | 修改 `openapi-workbench.json`/`openapi-admin.json` | 上游删除契约文件 | 删除 OpenAPI 文档任务；改为 `route-registration.test.ts`/`api-contract.test.ts` 与前端类型；错误响应描述写入路由测试与文档说明 |
| §4.1 | 恢复 10s/5s/字段/探测预算/周期复核 | 回填 B-01/B-04 + `027a5de4` 复核 | 保留；补充“当前未复现、属潜在回归”；明确 `DSH_AUTHORIZATION_PROBE_TIMEOUT_MS` 是回归项，另两个 env 是本 PR 新增 |
| §4.4 | 定时任务失败留痕 | 回填 B-10 | 追加“自动化 `authorization_denied` 17 次”调查项与验收 |
| §4.2 | 421 诊断字段 | 回填 B-07/B-08 | 追加配置核查结论（nginx 未设转发头、内部 Host、内部探针）；验收先定位来源再决定改配置 |
| §5 | MCP 运营与守卫 | 回填 C-01～C-09 | 事实更新（7 连接器、WK/SRM 状态、mold `none` healthy）；管理端并发上限行号更新 |
| §6.2 | 迁移 0142；生产核实待做 | 回填 D-01～D-05 | 迁移改为 **0149**；写入生产实际约束名；说明 `owner_check` 保留；补 027a5de4 升级顺序（重命名 + 0136–0142） |
| §6.4 | 检索二次授权/截断 | `027a5de4` provider 已改 | 按新 provider 重排接线清单 |
| §6.6 | 前端知识库 | `027a5de4` 视图已改 | 按新视图基线重排 UI 改动 |
| §8 | 发布顺序 B→A→C→D1→D2 | 迁移撞号/基线 | 增加“先验证 v2026.12.02-01 升级（含账本重命名与 0136–0142）”作为前置；0149 随 D1 |
| §9.1 | 假设 HEAD=edb4f823 即生产；0142 | 回填 | 更新假设与迁移编号；补充“生产 WeKnora 当前故障” |
| §10.3 | 证据索引 | 回填 | 登记回填清单、`evidence/` 与本报判读 |

## 5. 迁移 0149 定稿建议（相对 v4 的 0142）

```sql
-- 0149_knowledge_base_hierarchy.sql（基于 027a5de4 / 生产实际 schema）

alter table external_knowledge_connections
  add column configuration_revision bigint not null default 1
    check (configuration_revision > 0);

alter table external_knowledge_bases
  add column parent_id text,
  add column deleting_previous_status text,
  add column deleting_connection_revision bigint,
  add column deleting_connection_base_url text,
  add column deleting_connection_fingerprint text,
  add constraint external_knowledge_bases_deleting_previous_status_check
    check (deleting_previous_status is null or deleting_previous_status in ('active', 'unavailable')),
  add constraint external_knowledge_bases_deleting_snapshot_check
    check ((status = 'deleting' and deleting_previous_status is not null
      and deleting_connection_revision is not null and deleting_connection_base_url is not null
      and deleting_connection_fingerprint is not null)
      or (status <> 'deleting' and deleting_previous_status is null
      and deleting_connection_revision is null and deleting_connection_base_url is null
      and deleting_connection_fingerprint is null)),
  add constraint external_knowledge_bases_deleting_revision_check
    check (deleting_connection_revision is null or deleting_connection_revision > 0),
  add constraint external_knowledge_bases_parent_not_self
    check (parent_id is null or parent_id <> id),
  add constraint external_knowledge_bases_parent_fk
    foreign key (tenant_id, parent_id)
    references external_knowledge_bases (tenant_id, id);

create index external_knowledge_bases_parent_idx
  on external_knowledge_bases (tenant_id, parent_id)
  where status <> 'deleted';

-- 生产真实约束名（已核实），直接按名替换，禁止 if exists 掩盖
alter table external_knowledge_bases
  drop constraint external_knowledge_bases_status_check,
  add constraint external_knowledge_bases_status_check
    check (status in ('active', 'deleted', 'unavailable', 'deleting'));

-- 保留 external_knowledge_bases_owner_check（num_nonnulls(...) = 1）：
-- 父子关系不改变每行恰好一个归属；同 scope 由服务层校验。
```

**部署顺序（写进部署手册 §12.2/§12.5）**：

1. 先升级到 `v2026.12.02-01`：启动时迁移器把账本 `0136–0141` 重命名为 `0143–0148`，并应用上游 `0136–0142`（7 个）。升级后账本应为 **199** 行（192 + 7）。
2. 再发布含 `0149` 的 D1 版本：账本 **200** 行。
3. 部署门禁同时记录：`only_in_release=0`、`checksum NULL=0`、`only_in_ledger=50`（升级后需重新核对 50 的清单是否仍成立）。
4. 0149 仍需一次性库预演、备份、限写门禁与回滚口径（计划 §6.2 不变）。

## 6. 决策单（需人工签署）

### 6.1 实施决策

| 编号 | 决策 | 建议 | 需确认人 |
|---|---|---|---|
| D-1 | 实现基线 | **切到 `027a5de4`（v2026.12.02-01）**；12-02 发布作为前置验证，不做 `edb4f823` 上的长期实现 | 发布负责人 + 方案评审 |
| D-2 | A 的范围与叙事 | 保留 A 修复；根因改为“归档空间/非成员被通用建议误导”；验收改用归档+非成员场景；原始 403 先向报告人确认是否属 C | 方案评审 + 业务报告人 |
| D-3 | B 的验收与样本 | 保留 B；标注“潜在回归、当前未复现”；6–8 秒样本用受控注入；追加自动化 `authorization_denied` 调查 | 方案评审 + 运维 |
| D-4 | C 的运营执行 | 先 WK 轮换/启用、SRM bearer 启用、OAuth 清理；再代码 PR | 运维 + 安全 |
| D-5 | D 的迁移编号与 SQL | 0142 → **0149**；按 §5 修订；保留 `owner_check`；部署顺序含 027a5de4 升级 | DBA + 方案评审 |
| D-6 | OpenAPI 任务 | 删除 OpenAPI 文档修改任务，改由 `route-registration`/`api-contract` 与前端类型覆盖 | 方案评审 |

### 6.2 计划 §9.3 待决项建议

| 编号 | 建议结论 | 备注 |
|---|---|---|
| S-01 | 接受 | 403 现有 3 种 code 混用，统一 `workspace_access_denied` 有价值；读路径按类型重包 |
| S-02 | 需补治理责任人 | 10 名平台管理员中 3 名不在任何团队空间；平台管理员加入需明确审批人 |
| S-03 | 接受（受控注入） | 真实 `8636ms recovered` 已不存在；由运维构造 6–8 秒样本并记录 |
| S-04 | 需指定 owner | `user_oauth` 行 disabled 无凭据；WK `tenant_id`/写工具口径另立变更 |
| S-05 | 接受 | 30s 管理发现与 120s setup 分离；异步清理责任人需指定 |
| S-06 | 接受方案 A | 事件落库确认 + Manifest 字段；无确认时按约定降级 |
| S-07 | 接受 | 个人库 0 个，迁移风险低；保留平台管理员治理入口 |
| S-08 | 需产品确认人 | 3 层/20 个/同 scope/独立授权需记录确认人 |
| S-09 | 接受，补责任人 | 先改 `status` CHECK（0149）再谈 reconcile 入口 |
| S-10 | 接受 | 删除占位期间禁止换址/轮换；连接只有 1 行，冻结代价可评估 |
| S-11 | 接受 | 当前 `unavailable` 0 个；规则保留 |
| S-12 | 接受 | PG 17.11 支持 SERIALIZABLE；连接池行为待实现验证 |
| S-13 | 接受 | D1/D2 拆分不变；D1 迁移 0149 先行 |

## 7. 下一步

1. **签署 D-1～D-6 与 S-01～S-13**（至少 D-1/D-2/D-5 与整体放行先签）。
2. 我按签署结果把计划修订为 **v5**（基线、A 叙事、0149、OpenAPI、部署顺序、证据索引）。
3. 代码开工顺序建议仍为 **B → A → C → D1 → D2**；B 可在 027a5de4 上先做（无迁移），D1 的 0149 在生产 12-02 升级验证后单独版本上线。
4. 在 B/C 开工前先完成两项运营动作：**恢复 WeKnora 连接**（当前 503）与 **WK/SRM 凭据与启用**，否则 C/D 的验收没有真实环境。

---

**判读记录**

| 版本 | 时间 | 说明 |
|---|---|---|
| v1（本稿） | 2026-12-02 | 判读回填清单与 `evidence/01`～`08`；给出 v5 修订建议与决策单；未改代码 |
