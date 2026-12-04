# dsh-work 生产问题修复与企业知识库父子库方案（实施计划 v11）

| 项 | 内容 |
|---|---|
| 文档状态 | 实现完成（v11，2026-12-03；B/A/C/D1/D2 代码与本地验证已完成，迁移 `0150` 未上生产）；待 §9.5 E-1/E-2/E-4 生产证据、12-02-01→12-03-01 升级与部署验证 |
| 审阅记录 | `docs/release/2026-12-02-remediation-and-knowledge-hierarchy-plan-review.md`（v1 审阅意见）；第二轮复审意见为外部评审，第三轮意见并入 v4，生产回填判读见 2.6 与 `docs/release/2026-12-02-production-diagnostics-findings.md`；第四轮只读审阅并入 v6；第五轮只读审阅并入 v7；**第六轮（2026-12-03）复核 GitHub `globalsinocode/dsh-work` 最新主线与 Release：PR #21 已合入 `1588446`（版本 2026.12.03-01，Manual release 待产出），上游把终端统计迁移定为 `0149_usage_terminals`，与本计划原 `0149` 撞号；本计划迁移改为 `0150`，基线与发布顺序同步前移，见 2.1、2.7、10.4**；**第七轮（2026-12-03）只读审阅补齐建库期间连接换址及权限撤销的提交边界复核、B 三层调度失败日志字段、A 的 P1 浏览器运行入口与发布前完整浏览器门禁，见 3.6–3.8、4.4、6.3、6.8、8、10.4**；**第八轮（2026-12-03，按已 fetch 的 `1588446` 复核）只读审阅修正 12-03-01 对 `main.ts` 的改动范围、A 的 P1 浏览器入口命令与配置、B 自动化日志落点与启动首次 tick 覆盖，并复核 Release/tag 仍待产出，见 2.1、2.7、3.6–3.7、4.1、4.4、8、10.4**；**v11（2026-12-03）按单开发者/证据驱动改为：取消评审签署门禁，设计项按 §9.3 默认方案执行并在 PR 记录，事实性未知按 §9.5 证据清单取证；证据到位后按 B→A→C→D1→D2 开工** |
| 适用版本 | 线上 `v2026.12.01-01`（`edb4f823`，已部署；Release 已标 prerelease 并注明“请勿部署”）；最新**已发布** Release `v2026.12.02-01`（`027a5de4`，未部署；2026-12-03T01:30Z 复查仍为最新）；**主线 `1588446`＝版本 `2026.12.03-01`（12-03 00:13Z 合入，Manual release 待产出）** |
| 源码基线 | 工作区 `main` @ `edb4f823`；线上 `origin/main` 已到 `1588446`（2026-12-03，含 PR #21；相对 `027a5de4` 11 个提交、63 个文件），本轮审阅已 fetch，`origin/main` 已更新为 `1588446`（其它克隆仍需先 fetch 后切换）；**本计划实施基线改为 `1588446`（12-03-01）**，见 2.1 |
| 输入材料 | 空间访问 403 修复草案、MCP 诊断报告、11-23～11-29 报错周报、同周日志包；**生产回填清单（仓库根目录 `2026-12-02-production-diagnostics-checklist.md`，v2 已回填）与根目录 `evidence/01`～`08`（2026-12-02；`docs/release/` 下同名清单为未回填 v1 副本）**；**GitHub Release/PR 查询（2026-12-03：v2026.12.02-01 Release 资产与 sha256、PR #21 变更清单、`0149_usage_terminals` 迁移）** |
| 数据库变更 | 计划只新增迁移 **`0150`**（原 v6–v7 的 `0149` 被上游 PR #21 的 **`0149_usage_terminals`** 占用而再改号；知识库父子关系、删除占位状态及删除连接修订/旧端点/原状态/受管凭据引用与版本快照）；A/B/C 无 schema 变更。上游 `0149_usage_terminals` 只给 `product_events.terminal`、`runs.client_terminal` 加可空列与 CHECK，本计划 `0150` 不修改这两列。仅环境变量提供 Key 的连接须先迁入受管凭据，未满足时禁止进入删除占位；见 6.2、9.3。`credential_refs (tenant_id, id)` 唯一约束已在仓库迁移 `0001` 核实，生产侧按 §9.5 E-2 只读确认 |
| 范围 | 403、运行时/可观测、MCP、企业知识库父子库、必要的测试与运维文档 |

> 本文是实施计划（v11，证据驱动），不是实施完成记录。v5 按 2026-12-02 生产回填证据修订基线/迁移/事实；v6 按第四轮只读审阅补充撤权交付栅栏待裁决、受管旧凭据版本门禁、D1/D2 检索分期和归档空间真实浏览器前置；v7 按第五轮只读审阅把文档落点与 `027a5de4` 对齐（12.5、Manifest 根字段、删除占位语义、凭据版本读取等，见 10.4）；**v8 按 2026-12-03 上游同步复核：实现基线前移到 `1588446`（版本 2026.12.03-01，Release 待产出），上游 `0149_usage_terminals` 占用 0149，本计划迁移改为 `0150`，发布顺序改为 12-01-01→12-02-01→12-03-01→D1，并列出上游改动与本计划的文件/行号重叠点（见 2.1、2.7、10.4）**。**v9 按第七轮只读审阅补充 D1 建库连接快照及当前授权的提交边界复核、B 分层失败日志契约与 A 的 P1/发布前完整浏览器门禁；仅修订计划，未实施或签署（见 3.6–3.8、4.4、6.3、6.8、8、10.4）**。**v10 按第八轮只读审阅修订：按已 fetch 的 `1588446` 复核 12-03-01 变更范围，修正 A 的 P1 浏览器入口（无 `test:e2e:project-space`/独立 config）、`main.ts` 的终端统计改动、B 自动化日志落点（`markAdmission` 在 repository）与启动首次 tick 覆盖、若干行号/路径与浏览器门禁口径；复核 `v2026.12.03-01` Release 仍为 404（见 2.1、2.7、3.6–3.7、4.1、4.4、8、10.4）；**v11 按单开发者/证据驱动简化：§9.3 设计项按默认方案直接采纳，不再要求评审会签署；只需按 §9.5 取回生产/真实环境证据，证据到位即按 B→A→C→D1→D2 开工**。

## 1. 结论与优先级

| 优先级 | 问题 | 结论 | 主要修复 |
|---|---|---|---|
| P0-A | 团队空间发起对话 403（回填后修正：生产证据指向已归档空间/非成员，非“部门负责人”） | “角色”不等于“空间成员”；服务端空间拒绝被统一套上“配置角色与数据范围”，且 403 不留审计 | 新增 `workspace_access_denied`、`POST /sessions` 前置校验、前端刷新兜底；验收改为归档空间/非成员；原始工单先确认是否属 C（MCP） |
| P0-B | `AUTHORIZATION_CHECK_UNAVAILABLE` 5 秒误判 | 11-24 授权复核热修自 `v2026.11.26-01` 起在代码中缺失（`d6ea8c1e` 合并上游 adapter 时丢失）；生产受影响窗口自 `v2026.11.26-02` 部署（11-26 16:10，无部署日志）起；`027a5de4` 仍硬编码 5000ms，工具探测预算读取侧与周期复核时机一并丢失。11-24 后该错误码 0 次，属**潜在回归** | 恢复 10s 硬超时 + 5s 慢日志 + 结构化字段，恢复工具策略对 `DSH_AUTHORIZATION_PROBE_TIMEOUT_MS` 的读取与周期复核时机，并加静态/行为防回归检查；追加自动化 `authorization_denied` 排查 |
| P0-C | MCP 一启用就拖垮对话 | 启用不探测、`auth_type` 运行时无守卫、单连接器可吃掉 120s 启动预算 | 先运营止血；启用即探测、认证类型守卫、独立发现超时；运行期快速失败须先解决真实员工身份与协议契约，不在本次承诺普遍 8 秒 |
| P1-D | 企业知识库不能建子库 | 当前数据模型是扁平的，WeKnora 客户端建库没有 parent 字段；可以做**平台级父子库**，不改 WeKnora | 迁移 **`0150`**（上游 12-03-01 的 `0149_usage_terminals` 已占用 0149）增加 `parent_id`、删除占位/连接修订快照；共用树锁、结果交付前复核、受控回滚、树形浏览、父库含可见子库检索 |
| P1 | 421 Origin、RUN_TIMEOUT、定时任务无痕、日志噪声 | 现有日志缺少 Origin/阶段/失败原因，4xx 全部按 error 记录 | 补诊断字段、超时结构化日志、自动化失败留痕、4xx 降为 warn |
| P2 | 日志去重采样、`workbench:manage` 语义、部门→空间自动授权 | 非本次故障必需，涉及产品决策或较大设计 | 列为后续项，不在本计划实施 |

一句话：先修两个直接影响员工使用的 P0（空间 403、授权复核回归，后者的生产窗口与严重度按 2.3 修正），再做 MCP 稳定性与知识库层级功能；所有结论以 `027a5de4` 实现基线源码为准，不按旧草案的行号直接改。

v2 修订摘要（2026-12-02）：修正 §2.3 的回归版本窗口（自 `v2026.11.26-01` 起，而非 12-01 相对 11-26 回归）；按真实建会话调用链重写 A 的错误码落点与共享门禁改造机制；把“管理端并发上限 3”从现状改为待实现项；重建可执行的测试命令表；补齐 0149 的生产 schema 核实、迁移单独评审与部署手册更新；明确 `depth`（真实深度 vs 可见深度）、`updateOwner` 与 `convertToDepartment` 同一操作、`knowledge_truncated` 双轨判据与 `deleting` 对账交付物；补充规范合规与待评审决策。

v3 修订摘要（2026-12-02）：要求 WeKnora 搜索/元数据返回后、交付片段及落引用前再次复核员工/Agent/子库权限；将 `deleting` 删除与连接换址按配置修订及对账收敛；截断事件须有落库确认才能用作页脚依据；管理发现预算改为入口起算的端到端发现 deadline（不含后续写库）；授权工具探测预算须实际注入 Worker env 并受测试保护；保留平台管理员查看/转换无树个人库的既有入口，同时禁止其创建、移动个人库树；统一 A 的 suggestion 文案与断言。

v4 修订摘要（2026-12-02，按第三轮只读复审修订）：①B 补回工具探测预算的读取侧（`server/config/dsh/dsh-work-tool-policy.js` 及测试）与周期复核时机，并把部署手册 §8.1–§8.4 一并恢复、对齐 incident §9 的验收口径；②A 修正 `workspace-member-routes` 过期事实，把 usage/content/`requireSessionAccess`/activity/timeline 纳入落点审计，OpenAPI 改为新增 403 响应；③D 定案删除占位期间禁止连接换址/凭据轮换、存量 `unavailable` 库删除只能经受控对账、引用提交边界采用同事务 SERIALIZABLE，补全截断事件的 schema/投影/注入路径，明确回滚验证方式并把 PR-4 拆为 D1/D2；④补充迁移锁/备份、员工端可见性提示、测试命令与签署要求（修订见 10.4）。

v5 修订摘要（2026-12-02，按生产回填证据修订）：①基线从 `edb4f823` 改为实现基线 `027a5de4`（`v2026.12.02-01`，已发布未部署；生产仍 `edb4f823`），并记录 46 个提交、迁移重编号（`0136–0141` → `0143–0148`，新增上游 `0136–0142`）与 OpenAPI 契约文件删除；②A 的根因叙事按证据改写：生产 45 天窗口无计划文案的 403、`department_manager` 0 人、`POST /sessions` 的 403 全部来自 MCP/Agent/工具，实际可对上的空间场景是已归档团队空间成员；修复目标保留，验收对象改为归档空间/非成员；③B 标注为“潜在回归、当前未复现”（11-24 后 0 次），新增自动化 `authorization_denied` 17 次调查项，6–8 秒样本改为受控注入；④C/D 事实按生产回填更新：7 个 MCP 连接器状态、`mold` `auth_type=none` healthy、0057 历史行、知识库 10 库/0 个人库/0 `unavailable`、约束与账本、连接 11-26 换址与 WeKnora 当前 503；⑤迁移 `0142` → `0149`，`owner_check` 保留（不与树冲突），部署顺序增加“先升级 2026.12.02-01（重命名 + 7 个上游迁移）”；⑥OpenAPI 文档任务改为 `route-registration.test.ts`/`api-contract.test.ts` 与前端类型；⑦记录已确认决策 D-1（基线 027a5de4）、D-2（A 重定界），其余决策与 §9.3 签署仍待确认。

v6 修订摘要（2026-12-02，按第四轮只读审阅）：①D2 不再以 SERIALIZABLE 单独保证撤权后不交付，交付栅栏与实际 DSH handoff 线性化点列为开工前安全裁决；②D1 0149 增受管凭据引用/版本快照，env-only Key 须先受控迁入，存量无可信旧端点的 `unavailable` 库不再进入 `deleting`，只走人工证据对账；③D1 父库仅直选自身，D2 才启用包含子库的检索/数量提示；④归档详情不挂载新对话入口，浏览器验收改为打开后撤权竞态，归档固定 403 由 API 验收；⑤MCP 表格“其余 4 个”改为 3 个。上述安全边界仍待 §9.3 签署，不把计划修订当作实现完成。

v7 修订摘要（2026-12-02，按第五轮只读审阅，基于实现基线 `027a5de4` 逐符号复核）：①**文档落点**：`027a5de4` 部署手册 §12.4 已被 RP-S3（登录会话有效期）占用，A 的新章节改用 **12.5**，D 如需独立章节用 **12.6**；§12.2 已写入 027a5de4 的账本重命名与 0136–0148 兼容性说明，D1 只需追加 0149；§8.1–§8.4 在 027a5de4 仍缺，B 的恢复任务不变。②**A**：`resolveWorkspaceType` 在 027a5de4 只认 `status='active'`＋本人个人库/现任成员（`:727-749`），四种拒绝的前置校验成立；界面名称按 `feature-rules.md` 第 3 节为“项目空间”，suggestion 不再引用不存在的「工作空间 → 成员」导航；补 `requireSessionAccess:247` 直接抛空间拒绝的审计行。③**B/C/D2 行号**：Adapter 因拆分 `dsh-prompt-rendering.ts` 大幅移位，`inspectMcpConnection` 相关旧行号（如 `:2430-2457`）在 2205 行文件中不可达，全部按 027a5de4 符号重锚；`9e794eb8` 对应行改为 `:821/:845`、策略读取侧 `:268-279`。④**D**：`knowledge_truncated` 必须加在 Manifest **根**字段（根 `additionalProperties: false` 在 `:1099`），`knowledge_context` 是片段数组；`deleting` 只从 `active` 进入，`deleting_previous_status` 仅允许 `active`，竞态下转 `unavailable` 不是“恢复原状态”；`deleting_connection_base_url` 须可受控读取（加密存储＋摘要列），不能只存 HMAC；`PostgresEncryptedCredentialStore.readBearerToken` 不返回版本，需新增版本校验读取，且新增 FK 会阻断 `credential_refs` 的既有删除路径（connector 删除 `:326-336`），须审计并映射为可读错误；生产连接已使用受管凭据 `credential-weknora-api-key`（`evidence/04`），env-only 迁移门禁主要面向部署配置 Key 的环境。⑤**文档同步**：`data-model.md` 迁移清单止于 0132，需登记 0133–0149（不止 0143/0148/0149）；重复前缀 0039 已核实。

v8 修订摘要（2026-12-03，上游同步复核）：①**新 release 事实**：GitHub 最新**已发布** Release 仍为 `v2026.12.02-01`（`027a5de4`）；主线 `1588446` 为 PR #21“sync: 合并上游 #213～#220，版本 2026.12.03-01”，2026-12-03T00:13:04Z 合入，`server/package.json` releaseVersion 已改为 `2026.12.03-01`，但 **v2026.12.03-01 的 tag/Release 在 2026-12-03T00:42Z 查询时仍为 404**，PR 说明合入后需手动运行 Manual release。②**功能更新**：员工侧回答排版约定与标题样式（#213/#214）、执行中回复归属与步骤默认收起（#215/#216）、运营概览改版与终端统计（#217～#219：4 指标、双轴趋势、终端分布、新增“运行治理 › 员工使用”、页面访问/运行记录终端、Session 按员工筛选）、终端统计迁移 **`0149_usage_terminals`**（上游原 0143，与本仓库 0143～0148 撞号后改为 0149）、部署手册 §12.2 补 0149 说明与示例版本（附加提交）。③**冲突处理**：本计划迁移 **`0149` → `0150`**（`0150_knowledge_base_hierarchy.sql`），账本顺序 192→199（12-02-01）→200（12-03-01 的 `0149_usage_terminals`）→201（D1 的 `0150`）；实现基线前移到 `1588446`，发布前置增加 12-03-01 升级；A 的 `conversation-routes.ts`/`router.ts`/`run-orchestration-service.ts`/`team-workspace-discussion-api.integration.test.ts`、D2 的 `postgres-run-repository.ts`/`dsh-prompt-rendering.ts` 等文件被 12-03-01 改动，需按新基线重锚行号（语义冲突见 2.7）。④**发布记录**：`v2026.12.01-01` 已由发布方于 2026-12-02T05:18Z 标为 **prerelease** 并写入“请勿部署（迁移撞号）”，修正了 v7 指出的记录矛盾；生产仍运行该预发布版本，需在发布记录中如实登记。⑤其余 A/B/C/D 技术结论不变；`0150` 与上游 `0149_usage_terminals` 不涉及同表同列，无 schema 语义冲突。

v9 修订摘要（2026-12-03，按第七轮只读审阅）：①D1 的员工/管理端新建根库及子库均在远端建库前固定连接地址、配置修订和受管凭据版本；远端完成后在树锁与连接行锁内复核，换址或凭据变更时只向原实例补偿删除，不把旧实例库插成新连接的 `active` 行；同一提交边界重验员工/管理员当前权限、部门成员与父库管理资格，移动等待树锁后也重验；②B 三处 catch 改为扫描级、自动化任务级、项目任务级分别记结构化事件，只有可确认已有执行记录时才写真实 `execution_id`、落库后才宣称 `reason_code`，不伪造 ID；③A 扩展既有可丢弃 PostgreSQL 的 `project-space` P1 浏览器旅程（`pnpm exec playwright test --project=project-space`，复用 `e2e/project-space.integration.spec.ts` 与 `scripts/testing/project-space-browser.ts`）及失败证据入口，发布前完整运行 `pnpm test:e2e`（P0）与 `pnpm test:e2e:p1`（全部 P1；CI 拆 `test:e2e:p1:workbench` 与 `test:e2e:p1:admin`），P2 另留真实验收证据。以上是计划修订，仍待 §9.3 签署和实施验证。

v10 修订摘要（2026-12-03，按第八轮只读审阅；本轮已 `git fetch` 到实现基线 `1588446` 并逐项复核）：①**A 的 P1 浏览器入口纠正**：仓库只有统一的 `playwright.config.ts`（`project-space` project）、`e2e/project-space.integration.spec.ts` 与 `scripts/testing/project-space-browser.ts`，**不存在** `playwright.project-space.config.ts` 或 `test:e2e:project-space` 脚本；A 的 P1 入口改为 `pnpm exec playwright test --project=project-space`，发布前 P1 全量为 `pnpm test:e2e:p1`（CI 拆 `test:e2e:p1:workbench` 与 `test:e2e:p1:admin`，共 13 个 P1 project），见 3.6–3.7、8、10.1–10.2。②**12-03-01 变更范围纠正**：`main.ts` 在 12-03-01 确有 1 行改动（`recordPageViews(..., terminal)` 终端统计参数，`:228`），此前“B 核心文件均未改动”不成立；该改动不涉及授权接线与 `:451` 的 Adapter 组装，B 仍可直接基于 `1588446`，但 rebase 需复核；另核实部署手册 §12.2 只写“0149”迁移说明，未出现文件名 `0149_usage_terminals`，且手册头部“更新时间”未更新，见 2.7、4.1、8。③**B 自动化日志落点纠正**：`markAdmission` 定义在 `server/src/modules/automation/postgres-automation-repository.ts:451`（由 `automation-service.ts` 调用），非 `automation-service.ts`；通知判断在同文件 `:464`；`automation-trigger-sweep.ts` 三处 catch 实为 `:80-82`/`:121-123`/`:126-128`，另有 `start()` 内首次 `tick()` 的 `:73-78` catch（关闭并 rethrow）不在周期扫描范围，需明确其结构化日志归属，见 4.4。④**行号与措辞校正**：`authorization-check.ts` 的 `resolveAuthorizationCheckTimeoutMs` 实际 `:46-56`；`verifyExecutionAuthorization` 当前只有两参、`phase` 为新增；`CapabilityManagementView.refreshHealth` 实际 `:650-667`（`Promise.all` 在 `:653`，按钮 `:720`）；`postgres-knowledge-admin-service.updateConnection` 方法 `:174-243`（事务 `:194-238`）；`PostgresEncryptedCredentialStore.readBearerToken` 校验 `algorithm`+`key_id` 但不校验 `version`；`citation-footer.ts` 仅 `stripCitationFooters` 为导出函数；`postgres-run-repository` 的引用插入在 `createAttemptWithinTransaction`；回填清单 v2 在仓库根目录（`docs/release/` 下同名文件是未回填 v1 副本）。⑤**发布状态复核**：2026-12-03T01:30Z 复查 GitHub，`v2026.12.03-01` 的 Release 仍为 404、tag 列表最新仍为 `v2026.12.02-01`，Manual release 仍待产出；本机 `origin/main` 已由 `027a5de4` 更新为 `1588446`（其它克隆仍需先 fetch）。以上仅修订计划，未实施、未签署；§9.3 设计项按默认方案执行（v11 起不再要求评审签署）。

v11 修订摘要（2026-12-03，按单开发者/证据驱动流程）：①**取消评审签署门禁**：§9.3 的 14 项设计选择全部按本文默认方案采纳，实施时在 PR 记录取舍；不再要求评审会逐项签字，§9.4 改为“决策与证据状态”。②**改为证据门禁**：只有当前事实未知（生产版本/约束/账本/凭据可读性、Release 是否产出、真实环境状态）才需要取证，新增 §9.5 证据清单（E-1～E-6），每项注明获取方式、阻塞的 PR 与当前状态。③**开工判定**：B/A/C 的代码事实已在 `1588446` 逐项核对、2026-12-02 生产证据足以支撑，证据视为已齐，可立即开工（验证需一次性 PostgreSQL）；D1 需 E-2（`0150` 生产前置只读证据）与 12-03-01 升级验证；D2 需 D1 完成及交付栅栏实现（若不能证明撤权后不交付，则缩窄承诺并按 §9.5 记录）。④发布动作（Manual release、生产升级窗口、MCP 运营）仍需有生产/发布权限的人执行，但不设评审会签署。

## 2. 基线与对现有材料的纠正

### 2.1 基线

- **生产实际**：线上运行 `v2026.12.01-01` = `edb4f823ea96cbd089e1a31d19d88fe77ce56c90`（`release.json.commit` 与部署包 tar sha256 双向核对一致）；部署时间 2026-12-01 22:06–22:07。该版本 Release 已在 2026-12-02T05:18:05Z 被发布方标为 **`prerelease: true`** 并写入“**请勿部署（2026-12-02）**：下游迁移 0136～0141 与上游撞号，请使用 v2026.12.02-01 或更新版本”，此前“记录矛盾”已由发布方修正；生产仍运行该预发布版本，发布记录中应如实登记。注意：`v2026.12.02-01` 的 Release body 写明 “Mac mini public Release watcher deploys it automatically after publication”，而 `evidence/08` 的 `active-release` 仍为 12-01；开工前须再核对生产 `release.json`/`active-release` 与部署日志，不得把“已发布未部署”当作长期事实。
- **最新已发布 Release（2026-12-03 查询）**：`v2026.12.02-01`＝`027a5de44c54a9d73f76f52b40f1b8c9157e20e0`，发布于 2026-12-02T05:53:17Z，`prerelease=false`，资产 `dsh-work-v2026.12.02-01.tar.gz`（7,655,174 bytes，sha256 `d9dec61b…f92c5`）；**已发布未部署**（生产 `active-release` 仍指向 12-01）。本地工作区仍停在 `edb4f823`；本轮审阅已 fetch，`origin/main` 由 `027a5de4` 更新为 `1588446`。**2026-12-03T01:30Z 复查**：GitHub 上 `v2026.12.03-01` 的 Release 仍为 404、tag 列表最新仍为 `v2026.12.02-01`，Manual release 仍待产出。
- **实现基线（v8 前移）**：线上 `origin/main` 已到 **`158844600807951dcd8f3c25c3f7daeb4c0a9f88`**（2026-12-03T00:13:04Z，PR #21 “sync: 合并上游 #213～#220，版本 2026.12.03-01”），`server/package.json` 的 `releaseVersion` 已改为 `2026.12.03-01`；**Manual release 尚未产出**（PR 说明合入后在 Actions 手动运行，版本号 2026.12.03-01）。本次以 `1588446` 作为实施基线并直接开工；若 Release 长期不产出，默认以该 commit 构建上线并在部署手册/发布记录写明 commit。只有坚持“仅已发布版本”时才先以 `027a5de4` 开发、12-03-01 Release 产出后 rebase，但**迁移编号必须从 `0150` 起**，不能沿用 v7 的 `0149`。本轮审阅已在工作区用 `git -c http.sslBackend=openssl fetch --no-tags origin main` 取到 `1588446` 并把 `origin/main` 更新到该 commit（默认 schannel 会报 `SEC_E_NO_CREDENTIALS`）；其它克隆仍需先 fetch 后再切到该 commit。
- **迁移编号（v8 修正）**：12-02-01（`027a5de4`）把上游 `0136–0142`（7 个）加入、把下游自有 `0136–0141` 重编号为 `0143–0148`，账本 192 → **199**；12-03-01（`1588446`）新增 **`0149_usage_terminals`**（上游原 0143，与本仓库 `0143–0148` 撞号后改为 0149，SQL 使用 `add column if not exists`、注释说明旧编号环境会幂等重跑），账本 199 → **200**；本计划唯一新增迁移改为 **`0150_knowledge_base_hierarchy.sql`**，账本 200 → **201**。部署门禁每一步都需核对 `only_in_release=0`、`checksum NULL=0`、`only_in_ledger=50`（升级后重新核对清单）。
- 403 草案里“本地 `main@8d8f77a0` 已落后、需要重新 fetch 线上 commit”是旧状态：`8d8f77a0` 是 `v2026.11.24-01` 的发布目标，不是当前 `main`。
- 行号会随基线漂移：v7 的锚点基于 `027a5de4`；`1588446` 又改动了 A/D2 会碰到的多个文件（见 2.7），实施时一律按**符号**定位，本文行号仅作定位提示。
- 生产 schema 存在历史偏离：`docs/release/migration-ledger-deviation-2026-11-24.md` 记录生产账本比 release 多 50 条 dev 时期迁移（0082–0131）。**2026-12-02 已生产只读核实**：`external_knowledge_bases_status_check` 真实名称与定义（`active/deleted/unavailable`，不含 `deleting`）、`(tenant_id, id)` 唯一约束（`external_knowledge_bases_tenant_id_id_key`）、`owner_check`、连接表 16 列（无 `configuration_revision`，`last_rerank_*` 已存在）、数据量（10 库：5 active/5 deleted；0 个人库；0 `unavailable`；17 条有效授权）。证据见 `evidence/01`～`04` 与 2.6。
- 本计划只新增一个迁移 **`0150`**（v6–v7 为 `0149`，因上游 12-03-01 占用 0149 而再改号；知识库父子关系、删除占位状态约束及仅在删除期间使用的连接修订/旧端点/原状态/受管凭据引用与版本快照）；A/B/C 均无 schema 变更。`0150` **不修改**上游 `0149_usage_terminals` 新增的 `product_events.terminal`、`runs.client_terminal`，避免同表列冲突。知识库父子库不修改 WeKnora 本身。新增迁移属于“release 迁移文件集合与已部署版本不一致”，按偏离记录 §3 须单独评审并在部署手册登记。
- **OpenAPI 契约文件已删除**：`027a5de4` 删除 `docs/development/openapi-{admin,workbench,auth,mobile-h5}.json`，改为“以路由代码与前端类型为准”，由 `server/src/http/route-registration.test.ts` 与 `api-contract.test.ts` 校验；12-03-01 的上游改动继续沿用该口径；本计划不再修改这些 JSON，契约任务改为测试与类型同步（见 3.6、6.5、7）。

### 2.2 对 403 草案的纠正

| # | 草案写法 | 实际情况 / 纠正 |
|---|---|---|
| 1 | 前端 `blockedReason` 增加“空间不在 store”检查 | `ConversationStarter` 同时挂载在 `WorkspaceDetailView`（空间详情，渲染条件是 `showConversationStarter`）和 `WorkbenchView`（`/workbench` 个人入口，页面本身没有 workspace 对象）。加“空间不在 store”检查会把 `/workbench` 个人对话误判为不可用，并破坏现有未 seed store 的组件测试。正确做法只保留 403 后的刷新兜底，且该兜底仅在详情页有意义（`/workbench` 不携带 `workspaceId`，不会触发本 403）。 |
| 2 | 服务端“删除后续重复的 `resolveWorkspaceType` 调用” | 当前 `POST /sessions` 只调用一次（`027a5de4` 的 `conversation-routes.ts:140`）；变更是把它前移到 Skill/Agent 解析之前并复用结果。 |
| 3 | `normalizeWorkspaceId` 合并两份实现 | 授权服务那份**不 trim**；共享 helper 必须 trim，并保留 `''`/`standalone` → null。 |
| 4 | 替换 11 处错误码为 `workspace_access_denied` | 过宽。角色不足、文件/成果不存在、对象级“不可访问”必须继续是 `permission_denied`；只改空间访问/成员关系门禁。 |
| 5 | `workspaceId` 为空 / `null` 走个人空间 | 空串/`standalone` 走个人空间；`workspaceId: null` 在请求体校验阶段就是 422，不会进入个人空间路径。 |
| 6 | 通过 `audit_events` 查 `authorization.workbench blocked` | 该 403 当前不写 `audit_events`：`authorizeWorkbench` 未带 `workspaceId`，`resolveWorkspaceType`/`resolveWorkspace` 也不写审计。运维应改用响应 `traceId` + `http.request.failed` 日志 + 成员表查询。注意边界：若实施中改为带 `workspaceId` 调 `authorizeWorkbench`，其 `recordDecision` 会写审计，届时需同步修正运维口径，且 3.4 不采用该方案。 |
| 7 | 部署手册补 12.2 节 | 12.2 是 AH-S1 升级步骤；027a5de4 的 **12.4 已被 RP-S3（登录会话有效期）占用**，新增空间访问章节改用 **12.5**，D 如需独立章节用 **12.6**。 |
| 8 | 引用 `docs/design/org-structure-plan.md` 的 OD4/OD5 | 该文件在仓库中不存在；不要在方案里继续引用不存在的设计文档。 |

### 2.3 运行时热修已丢失（关键发现）

- commit `9e794eb8`（授权复核 5s 慢日志 + 10s 硬超时 + `authorization_*` 事件字段 + HTTP 日志 `at`）**是** `v2026.11.24-01` 起各 tag 的祖先，但“commit 被 tag 包含”不等于“该 tag 的源码含此改动”：
- 按 tag 源码树逐版本核对（`git grep`）：

| tag | `main.ts` 中 `authorizationCheckTimeoutMs` | `dsh-acp-runtime-adapter.ts` 中同符号 | `http-error-log.ts` 的 `at` |
|---|---|---|---|
| `v2026.11.24-01`、`v2026.11.24-02`、`v2026.11.25-01` | 有（各 3 处） | 有（各 4 处） | 有 |
| `v2026.11.26-01`、`v2026.11.26-02` | **0** | **0** | **0** |

- 丢失发生在 `d6ea8c1e`（2026-11-26，同步上游至 #173）：该 merge 的 `dsh-acp-runtime-adapter.ts` 与 `http-error-log.ts` blob 与上游父提交完全一致，`main.ts` 冲突解决后也未带回接线，`authorization-check.ts` 成为仅被测试 import 的孤儿文件。`git tag --contains d6ea8c1e` 仅 `v2026.11.26-01`、`v2026.11.26-02`。
- 实现基线 `027a5de4`（生产 `edb4f823` 同状态；**12-03-01 `1588446` 未改动下列 B 核心文件，结论同样成立**，见 2.7）：
  - `server/src/modules/runtime/authorization-check.ts` 存在（含 10s/5s 默认值与 `recovered`/`late_success`/`late_error`/`timeout` 词表），但**只被测试 import**；
  - `server/src/modules/runtime/dsh-acp-runtime-adapter.ts` 的 `verifyExecutionAuthorization`（`027a5de4` 约 1147-1180 行）仍用 `Promise.race(..., 5000)`——**生产当前实际硬超时是 5000ms，不是 10000ms**；10s 仅是孤儿模块的默认值；
  - `server/src/main.ts` 没有把 `authorizationCheckTimeoutMs`/`authorizationLog` 传入 Adapter；
  - `server/src/http/http-error-log.ts` 的 `http.request.failed` 没有 `at`；
  - `server/config/dsh/dsh-work-tool-policy.js` 丢了探测预算读取：`authorizeCurrentExecution` 仍硬编码 `AbortSignal.timeout(6000)`（`:797`），`DSH_AUTHORIZATION_PROBE_TIMEOUT_MS` 在受跟踪代码与生产构件中均不存在；
  - Adapter 的周期复核仍在 `client.initialize()` 之前启动（`027a5de4` 的 `dsh-acp-runtime-adapter.ts:821-822`），没有回到 9e794eb8 的“`pre_start` 检查 + `run.started` 后启动”顺序（9e794eb8 的 `client.initialize()` 在 `:821`、`scheduleAuthorizationCheck` 在 `:845`）。
- **生产回填证据（2026-12-02）**：`AUTHORIZATION_CHECK_UNAVAILABLE` 共 15 次，全部在 11-24 14:16 部署前（11-18～11-24 11:20）；11-24 部署后 8 天 **0 次**。窗口内有一条 5148ms `slow`（`2026-11-24T08:18:52Z`，`outcome=slow`，不是失败），`recovered`/`late_success` 日志不存在（当前接线丢失后不再产出 `authorization.check`）。与此同时 `automation_executions` 近 14 天有 **17 次 `skipped/authorization_denied`**（最新 2026-12-02 09:00），说明授权问题换了出口，需在 B 中单列排查（见 4.4）。生产 env 未设置 `DSH_WORK_AUTHORIZATION_CHECK_TIMEOUT_MS`，生效值来自硬编码 5000，而不是 10s。
- **因此正确的结论是**：代码接线自 `v2026.11.26-01` 起缺失，`v2026.11.26-01/-02`、`v2026.12.01-01`、`027a5de4` 与 `1588446`（12-03-01）同状态；但**生产受影响窗口自 `v2026.11.26-02` 部署（2026-11-26 16:10）起**——11-25-01 与 11-26-01 **从未部署**，11-26-02 部署无部署日志（绕过流程）。该错误码在 11-24 后未再出现，故当前定性为**潜在回归**，不是正在发生的 P0 故障；修复仍必要（下一次慢授权就会命中 5s 误判），验收需用受控注入而不是声称已有生产故障样本。

### 2.4 MCP 事实核对

以下为**仓库内已核实事实**；连接器 token、端口、工具数等运营事实以 2026-12-02 生产只读回填为准（见 5.1 与 2.6）。

- `setMcpConnectorStatus` 启用时**不发探测**：直接写 `status='healthy'`（`server/src/modules/tool/postgres-mcp-connector-service.ts:399-423`，`027a5de4` 未改），bearer 仍会校验凭据后端/版本，不满足时 409；`isUsable` 只看 healthy + approved digest + 非空清单（`:799-801`），不看认证类型；启用路径同样没有 `auth_type` 守卫，历史非 bearer 行可被直接置 healthy。
- 当前登记入口会校验 `auth_type` 只能是 none/bearer（`postgres-mcp-connector-service.ts` 的 `inspectRegistrationInput`），但历史行可以绕过；运行时 `assertRuntimeCredential` 对非 bearer 直接放行（`:803-809`），直到 `server/src/modules/runtime/manifest-compiler.ts` 的 `compileRuntimeManifest` 才抛 `TypeError`（只拒绝 none/bearer 之外的值），最终成 500（`router.ts` 未把 `TypeError` 映射为 422）。另需注意：迁移 `server/migrations/0057_mcp_auto_activation.sql:39` 对 `auth_type <> 'bearer'` 的历史行曾按无需凭据自动置 healthy；生产回填确认仍存在这类行（`mold` `auth_type=none` 且 healthy、`user_oauth` 行 health 记录 healthy 但 disabled），运营核对要覆盖。
- `failOnStartupError: true` / `reconnect.enabled: false` 是平台注入的 DSH 配置（`server/src/modules/runtime/dsh-attempt-patch.ts` 的 patch 段）；DSH 客户端包不在本仓库，本次不改其语义；平台侧先做启用前探测、独立管理发现预算与错误可读，运行期普遍快速失败须另行通过身份与协议验收。
- 120 秒是 `DEFAULT_SETUP_TIMEOUT_MS`（`:74`），同时用于工具目录 `listTools`（`:508`）、MCP 发现 `inspectMcpConnection`（`:541`）和 Attempt 的 setup deadline（`:634`；另有 `:974` 用于模型网关令牌有效期，不是 setup deadline）；MCP 发现/健康检查没有独立预算（`server/src/modules/runtime/dsh-acp-runtime-adapter.ts:68` 及上述调用）。
- 管理端“全部检查”当前对全部连接器**无并发上限**地并发探测（`027a5de4` 的 `apps/admin-web/src/views/CapabilityManagementView.vue` 的 `refreshHealth` 仍是无限制 `Promise.all`（`:653`），函数 `:650-667`，按钮“全部检查”在 `:720`）。5.5 新增“并发上限 3”是**本 PR 的待实现项**，不是现状。
- **生产回填（2026-12-02）**：7 个 MCP 连接器。WK 知识库 401/disabled（连接器凭据 secret v1，2026-10-23 验证；WeKnora 侧 `credential-weknora-api-key` 已 v2，2026-11-11 轮换，不同源）；`xiekeyun_srm` OAuth 8780 disabled、无凭据；`xiekeyun_srm` bearer 8770 disabled（凭据 v1，last_verified 2026-11-12）；其余 4 个 healthy（mold 23（`auth_type=none`）、SkillHive 12 Tool、呆滞物料 3、零件投诉 6；其中 3 个已在 5.1 的“其余”行列出），7 个 profile 均 `approved` 且 digest 一致。原始“发起对话 403”样本指向 WK Connector 不可用，C 的运营止血优先级需提升。

### 2.5 知识库现状与计划采用的规则

**现状（仓库内已核实 + 2026-12-02 生产只读回填）：**

- `external_knowledge_bases` 是扁平表：没有 `parent_id`；主键 `id`，并有 `unique (tenant_id, id)` 与 `unique (connection_id, external_id)`（`server/migrations/0115_weknora_knowledge.sql:32-50`）。`0143_personal_knowledge_bases.sql`（原 0136，`027a5de4` 重编号）增加 `owner_user_id`、放宽 `owner_department_id` 非空，并加 `owner_check(num_nonnulls=1)`、`owner_user` FK 与按 owner 的部分索引，未引入层级。生产已应用该迁移，实测 14 列、`owner_user_id` 存在、无 `parent_id`/`deleting_*` 列。
- WeKnora 客户端建库只发 `name`/`description`/`type`（固定 `document`）/`embedding_model_id`（`server/src/modules/knowledge/weknora-client.ts:190-196` 的 `createKnowledgeBase`），没有父子字段；**平台当前无法通过 WeKnora 客户端表达父子关系**。生产 WeKnora 为 **v0.9.0**（`weknora-app-local:0.9.0-sharedmcp`，本机 Docker），60 个库/4958 篇文档，DSH 仅关联 10 个库；本方案不依赖 WeKnora 原生嵌套。
- 员工端列表、详情、对话选择器都是扁平结构；一个会话最多添加 20 个知识库（`server/src/modules/knowledge/knowledge-base-service.ts:90` 的 `maxSessionKnowledgeBases`，生产回填确认仍为 20）。
- 知识库可见性由 `external_knowledge_base_grants` + 本人/部门可见范围实时计算（`knowledge-access.ts` 的 `visibleBaseIdsSql`），不是写入的授权展开表。
- **生产数据（2026-12-02）**：知识库 10 个（5 `active` / 5 `deleted` / 0 `unavailable`）；个人库 **0**（`owner_user_id` 全空）；部门库 10；有效授权 17 条（另有 4 条 `invalid`）；会话选择 50 条；引用 4 条（近 7 天 0）。连接 1 行，`base_url` 于 2026-11-26 变更且未保存旧端点；`last_rerank_outcome=all_below_threshold`（重排序已启用）；当前 `last_failure_at=2026-12-02 03:15Z`，当天多次知识库文档上传 `503 dependency_unavailable`，D 的真实验收需先恢复连接。
- 做**平台级父子库**是可行的：父库和子库在 WeKnora 中仍是各自独立的知识库，平台只维护树和检索展开，不需要改 WeKnora。

**本计划采用的产品规则（评审需确认出处与确认人，见 9.3）：**

- 子库独立授权，父库授权不自动下放；对话中添加父库时，检索父库及其当前用户可见的子库。
- 最多 3 层（根库、子库、孙库）；子库与父库同 connection、同 scope（部门库或同一人的个人库）；单次对话最多 20 个知识库（含展开后的子库）。

### 2.6 生产回填证据（2026-12-02，只读取证）

证据：仓库根目录的已回填清单 `2026-12-02-production-diagnostics-checklist.md`（v2）与根目录 `evidence/01`～`08`（`docs/release/` 下另有同名的未回填 v1 副本，勿引用）；判读见 [生产回填判读与计划 v5 修订建议](2026-12-02-production-diagnostics-findings.md)。取证为自动化只读，非人工签署；§9.3 与整体放行仍待人工确认。

| 工作流 | 生产事实（证据） | 对计划的影响 |
|---|---|---|
| 基线/发布 | 生产 `edb4f823`（12-01 22:06 部署）；`027a5de4` 已发布未部署；主线已到 `1588446`（12-03-01，Release 待产出）；11-25-01/11-26-01 未部署；11-26-02 部署无日志；账本 192 行、`only_in_release=0`、`only_in_ledger=50` | 基线改为 `1588446`；迁移 `0149`（上游终端统计）与 `0150`（本计划）；补部署记录流程问题 |
| A | 45 天 178 次 403；计划文案 0 次；旧文案“不是成员”1 次；`department_manager` 0 人；717 人有 `workbench:use`；`POST /sessions` 403 全部来自 MCP（7）/Agent（15）/工具（9）；2 个已归档空间成员仍在；403 不写审计（0 行） | 根因改为归档空间/非成员；验收对象改写；原始 403 需确认是否属 C |
| B | `AUTHORIZATION_CHECK_UNAVAILABLE` 15 次（均 11-24 部署前），部署后 0；一条 5148ms `slow`；`run_events` 无 `authorization_*`；接线缺失（Adapter 硬编码 5000，env 未设置，探测预算读取侧丢失）；`automation_executions` 14 天 `authorization_denied` 17 次；421 全窗 65 条；nginx 未设 `X-Forwarded-*`；4xx 仍 error；`at` 仅部分存在 | 标注“潜在回归、当前未复现”；补自动化调查；6–8 秒样本受控注入；421 先查转发配置 |
| C | 7 个 MCP 连接器；WK 401/disabled（credential v1，WeKnora key v2）；SRM oauth disabled 无凭据；SRM bearer disabled；`mold` `auth_type=none` healthy；7 个 profile 全部 approved 且 digest 一致；“全部检查”仍无并发上限 | 运营止血事实更新；守卫与并发上限仍必要；原始 403 可能由此触发 |
| D | `status` CHECK 真实名 `external_knowledge_bases_status_check`（无 `deleting`）；`(tenant_id,id)` 唯一约束存在；`owner_check` 存在；无 `configuration_revision`；`last_rerank_*` 已有；10 库（5 active/5 deleted）、0 个人库、0 `unavailable`、17 有效授权；1 条连接、11-26 换址未保存旧端点；WeKnora 当前 `last_failure=2026-12-02 03:15Z` 且 503 | `0150` 定稿依据；`owner_check` 保留；数据风险低；D 验收需先恢复 WeKnora |

### 2.7 上游 2026-12-03 同步（`1588446`）与本计划的冲突处理（v8 新增）

> 复核时间 2026-12-03T00:42Z（GitHub API），T01:30Z 复查 Release/tag 状态仍同。PR #21 于 2026-12-03T00:13:04Z 合入 `globalsinocode/dsh-work` main：合并上游 `tonycc/dsh-work` main（至 `97adac4b`，#220），共 11 个提交、63 个文件、+1588/−370；PR 说明“合并无冲突，下游自有改动（含 `DSH_WORK_MOBILE_PORT=443` 放行、`renamedMigrations`）保持不变”。上游功能与对本计划的影响：

**先厘清“最新 release 包”**：截至查询时**最新已发布**的 Release 是 `v2026.12.02-01`（`027a5de4`，PR #20，2026-12-02），其功能为：入口页不缓存与升级后旧代码块自动刷新、运行参数与平台配置（RP-S1～S3）、架构/性能整改（连接池、N+1、保留期清理）、包合并为 `ui-core`、Playwright 配置合并与统一测试入口、删除手写 OpenAPI、Android 内部分发与移动端会话、钉钉/手机窄屏胶囊输入框等，迁移 `0136–0148`。这些内容 v5–v7 已作为基线处理（OpenAPI 删除、测试命令、`renamedMigrations`、RP-S3 占用 12.4 等），**无新增硬冲突**；真正的新变数是**尚未发布**的 `v2026.12.03-01`（`1588446`）：

| 上游变更 | 功能内容 | 与本计划的关系 / 处理 |
|---|---|---|
| #213 员工侧回答排版约定 | 员工阅读运行的系统提示词增加“回答排版”：分节用 `##` 标题、并列内容用“**要点**：一句话”列表、段落不超过三行；管理运行、会话摘要、项目档案员不加 | 修改 `server/src/modules/runtime/dsh-prompt-rendering.ts`（+19 行）。**D2** 要在同一函数追加“指定父库会包含其可见子库”，必须基于 12-03-01 版本追加并补测试；`runtime-adapter.test.ts` 已新增排版用例（+11），D2 的提示词验收需在新用例旁重跑 |
| #214 回答标题样式 | 员工端回复 `##/###` 18px、`#` 20px，标题间距与列表加粗要点色 | `apps/workbench-web/src/styles/conversation-thread.css`（+83）；与 A/D 前端无直接语义冲突，D2 页脚/chip 样式注意同文件 |
| #215 执行中回复归属 | 实时回复带本轮 AI 同事名称；执行中文字收进“正在处理”卡片；等待审批显示在审批说明上方；重试不合并上一 Attempt | `apps/workbench-web/src/components/conversation/{RunMessageList,RunProgressCard,RunProgressSteps}.vue`、`stores/tasks.ts`、P0 冒烟数据；与 A 的 `ConversationStarter` 无交集；A 的 PS-E2E-09 不受影响，但 E2E 需注意新增 `data-testid="run-progress-live-text"` / `run-progress-finished` |
| #216 执行步骤默认收起 | 已结束步骤折叠为一行，当前步骤始终显示 | 同上；不涉及本计划行为 |
| #217～#219 运营概览改版与终端统计 | 运营概览 4 指标、双轴趋势、终端分布；新增“运行治理 › 员工使用”（`/employee-usage`）；页面访问与员工发起运行记录终端；Session 列表按员工筛选；`usage-analytics` 接口增删字段 | 新增迁移 **`0149_usage_terminals`**（`product_events.terminal`、`runs.client_terminal`，可空列＋CHECK、幂等）；改 `postgres-run-repository.ts`、`run-orchestration-service.ts`、`postgres-project-service.ts`、`conversation-routes.ts`、`router.ts`、`feature-rules.md`、`data-model.md`、`internal-ports.md`；**A** 的审计行要改的 `conversation-routes.ts`/`router.ts`/`run-orchestration-service.ts`/`postgres-project-service.ts` 均在列，**语义不冲突但要 rebase 并重锚行号**；**D2** 的 `postgres-run-repository.ts`（执行前引用插入）行号漂移 |
| #220 + 附加提交 | 终端统计迁移改号 `0149`（上游原 0143）；`server/package.json` releaseVersion 改 `2026.12.03-01`；部署手册 §12.2 补迁移 0149 说明与示例版本 | **硬冲突**：本计划迁移 `0149` → **`0150`**；部署手册 §12.2 已有 0149 迁移说明（正文只写编号与功能，未出现文件名 `0149_usage_terminals`），D1 改为追加 `0150`；发布顺序增加 12-03-01 一步 |

- **B 的 rebase 点（v10 修正）**：B 的核心文件除 `main.ts` 外（`dsh-acp-runtime-adapter.ts`、`authorization-check.ts`、`http-error-log.ts`、`request-security.ts`、`automation-*`）在 12-03-01 中**均未改动**；`main.ts` 只有 1 行 `recordPageViews(..., terminal)` 终端统计接线（`1588446:server/src/main.ts:228`，+1/−1），不涉及授权接线与 `:451` 的 Adapter 组装，但 rebase 时需复核。C 的核心文件（`postgres-mcp-connector-service.ts`、`acp-json-rpc-client.ts`、`CapabilityManagementView.vue`）均未改动，B/C 的符号级改动可直接在 `1588446` 上实施。
- **需要 rebase / 重锚行号的 A 文件**（12-03-01 变更）：`conversation-routes.ts`（+4/−1）、`router.ts`（+6）、`run-orchestration-service.ts`（+13）、`team-workspace-discussion-api.integration.test.ts`（+4，A 的测试目标文件）、`postgres-project-service.ts`（+10）。A 涉及的 `resolveWorkspace`/`resolveWorkspaceType`/`requireTeamRole`/repository 本身未改动，§3.3 的行号需在 `1588446` 上按符号重取。
- **需要 rebase / 重锚行号的 D2 文件**：`postgres-run-repository.ts`（+5）、`dsh-prompt-rendering.ts`（+19）、`runtime-adapter.test.ts`（+11）、`internal-ports.md`、`data-model.md`、`feature-rules.md`、`mac-mini-deployment-runbook.md`（§12.2）。
- **迁移无同表冲突**：`0149_usage_terminals` 只加 `product_events.terminal`、`runs.client_terminal`；`0150` 只改 `external_knowledge_bases`/`external_knowledge_connections`。`0150` 的 data-model 与迁移清单必须与 `0149` 一起登记（**0133–0150 共 18 个版本**；其中 0149 为上游终端统计、0150 为本计划）。
- **发布与验收**：2026-12-03T00:42Z 首查、2026-12-03T01:30Z 复查，`v2026.12.03-01` 的 tag/Release 仍为 404（最新已发布 Release 仍为 `v2026.12.02-01`）；上线前等待 Manual release 产出并核对 tar sha256，若 D1 开工前仍未产出，可经批准以 `1588446` 构建并在部署手册/发布记录写明 commit。PR #21 本机验证：`typecheck`/`lint`/`verify`/`test:scripts` 通过，服务端单元 811 passed、管理端 244 passed、P0 E2E 104 passed；PostgreSQL 集成与 P1 以 CI 为准。12-03-01 先于 D1 发布时，A 的 P1/P2 旅程需在新前端上重跑，A 的 `workspace-access-denied` 断言不得与新增 testid 混用。

## 3. 工作流 A：空间访问 403（P0）

### 3.1 根因

`POST /api/workbench/v1/sessions` 的当前真实调用链：

1. `authorizeWorkbench`（`027a5de4` 的 `conversation-routes.ts:132`，只带角色/数据范围，**不带 `workspaceId`**）通过；
2. `resolveWorkspaceType(workspaceId, userId)`（同文件约 `:140`）只认“本人个人空间”或“团队空间现有成员”，其余返回 null；
3. 返回 null 时**不会在建会话前拒绝**，而是走“个人分支”，随后 `orchestration.createSession` → repository `resolveWorkspaceId`（`postgres-conversation-repository.ts:234-235`）→ `resolveAccessibleWorkspace` → `postgres-workspace-service.ts` 的 `resolveWorkspace`（v7 重锚：`:107-136`），在 `:134` 抛 `authorizationDenied('工作空间不存在、已归档或当前用户无权访问')`；
4. 该错误没有 suggestion，被 `router.ts` 的 403 默认建议覆盖为“请联系业务应用管理员，在 dsh-work 中为当前账号配置角色与数据范围。”——与真实原因无关。

（行号口径：以上为 `027a5de4`；`1588446` 的 `conversation-routes.ts` 顶部新增 1 行 import、`:322` 起新增 `clientTerminal` 透传，相关行号约 +1/+5，实施按符号定位。）

“角色”本身不产生任何空间成员资格；`workbench:manage` 也不参与服务端授权判断。因此：

- 普通员工、平台管理员从 `/workbench` 发起对话时不带 `workspaceId`，服务端回退到个人空间 → 正常。
- 被移出成员或非成员若仍从团队空间详情页发起（`workspaceLocked`），或页面打开后成员资格被移除/空间被归档，会在第 3 步被拒绝；若撤权/归档发生在预检之后，还会落到 repository 的空间状态分支或成员/角色分支（见 3.3 的可达点表）。**已归档空间重新打开的详情页不挂载 `ConversationStarter`**，不能从该页面直接提交；归档成员的固定 403 由 API 测试覆盖，浏览器只覆盖“打开后被归档、页面仍保留旧入口”的受控竞态。

**生产回填后的修正（v5，2026-12-02）**：上述“部门负责人”叙事**未被生产证据支持**。45 天日志窗口内：178 次 403，计划文案出现 **0 次**；旧文案“工作空间不存在、已归档或当前用户不是成员”仅 **1 次**；`department_manager` 角色 **0 名持有人**；`POST /sessions` 的 403 全部是 **MCP Connector 不可用（7）/当前用户角色不可使用所选 Agent（15）/工具不可用（9）**，没有一条是计划所述空间拒绝。能对上的空间场景是 **2 个已归档团队空间（2026-10-23 归档，成员仍在）** 的成员继续发起。403 不写审计（178 个 traceId 在 `audit_events` 中 0 行），与 2.2#6 一致。

结论：本工作流的**错误码与前置校验修复仍然成立**（归档空间成员/非成员会被通用建议“配置角色与数据范围”误导），但根因与验收对象改为“归档空间成员 + 非成员 + 他人个人空间 + 不存在”；原始“发起对话 403”工单优先向报告人确认页面/空间/traceId——若来自 MCP Connector，应按工作流 C 处理（见 2.6 与 5.1）。

### 3.2 目标与 HTTP 契约

`server/src/domain/authorization-errors.ts` **已存在**（含 `AuthorizationDeniedError`、`authorizationDenied`、`isAuthorizationDenial`），本工作流只新增错误码常量与工厂，不新建文件。保留 `AuthorizationDeniedError` 类型（撤权扫描按类型判断，`isAuthorizationDenial` 行为不变）：

```ts
export const WORKSPACE_ACCESS_DENIED = 'workspace_access_denied'
export function workspaceAccessDenied() {
  return authorizationDenied('工作空间不存在、已归档或当前用户无权访问', {
    status: 403,
    code: WORKSPACE_ACCESS_DENIED,
    suggestion: '请确认你已是该空间的成员。请联系项目空间负责人或管理员，在空间详情中把你加入为成员后再试；已归档空间只能查看历史内容。',
  })
}
```

- **界面名称口径（v7 新增，已核实）**：`docs/development/feature-rules.md` 第 3 节明确“界面名称为**项目空间**（代码、表与接口仍用 workspace / team）”。suggestion 与手册不得写成用户界面上不存在的「工作空间 → 成员」导航；成员由负责人/管理员在空间详情中添加（现文案直接写“空间详情”）。现有 `WorkspaceDetailView` 的空态标题仍是“工作空间不存在或你没有访问权限”，本次不改该标题，仅统一 403 suggestion；若后续要做全量术语迁移，应单列文案任务并同步测试与验收目录，不能只改一处。

- `POST /sessions` 的四种空间访问拒绝（不存在、已归档、他人个人空间、非成员团队空间），包括前置检查与之后创建会话期间发生的撤权/归档竞态，必须返回完全相同的 status/message/code/suggestion；统一使用上述**无参数**错误工厂，保持不可枚举。建会话路径上不得把 message 作为变量传给该工厂，也不得用其他路由的场景包装覆盖这四种拒绝的固定 body。
- 角色不足（viewer）仍是 403 `permission_denied`，文案不变；后置门禁须先区分成员关系/空间状态，再区分成员角色，不可把非成员误报为角色不足。
- 个人空间、`workspaceId` 缺省、`''`、`'standalone'` 行为不变。
- **连带影响（有意收敛）**：`resolveWorkspace` 同时服务 `resolveAccessibleWorkspace`（执行轨）与 `resolveReadableWorkspace`（读轨），统一错误后读路径的空间拒绝 code 也会变为 `workspace_access_denied`（文案统一）。相关读接口断言需同步更新（见 3.7）；若某读接口必须保留旧场景文案，只能在该路由捕获后显式重包，且不得出现在 `POST /sessions` 可达路径。

### 3.3 服务端改动

1. 新增共享 helper `server/src/domain/workspace-id.ts`：`normalizeWorkspaceId(value)`，trim 后把空串/`standalone` 归一为 null；替换 `postgres-workspace-service.ts:143-146`（已 trim）与 `postgres-authorization-service.ts:1133-1135`（不 trim）两份实现（已核实两份是当前唯一实现）。**行为变化需在 PR 说明**：授权侧此前对带前后空白的 id 按原样查询（查不到即拒绝），统一后会 trim 再解析；这是收敛而非绕过，若现有断言依赖旧行为需同步更新。
2. 在已存在的 `server/src/domain/authorization-errors.ts` 中新增 `WORKSPACE_ACCESS_DENIED` 常量与无参工厂 `workspaceAccessDenied()`；**不新建文件**，也不改 `isAuthorizationDenial`。
3. **统一规则**（本工作流的核心决策）：
   - 空间访问/成员关系门禁 → 抛 `workspaceAccessDenied()`（固定 code/message/suggestion）；
   - 成员角色不足（viewer 等）→ 保持 `permission_denied` 与角色文案；
   - 对象不存在/不可访问（文件、成果、Agent 等）→ 保持 `permission_denied` 与对象文案。
   - 共享方法只抛类型化错误、不拼接调用方文案；确有路由需要旧场景文案（读门禁、项目空间、归档写等）时，在**路由层**按类型捕获后显式重包（新增 `isWorkspaceAccessDenial(error)` 辅助判断），不在共享方法内加分支或参数。
4. **可达落点表**（以 `027a5de4` 实际调用链为准；行号仅定位提示）。**注意**：`027a5de4` 的读轨已引入 `readableWorkspaceTypeOf`、`canReadWorkspaceObject`、`routePermissionDenied`（`conversation-routes.ts`、`postgres-authorization-service.ts` 均有改动），下表部分旧行号与调用点需在实施时按符号重新审计，不能直接套用。**v8 追加**：实施基线已前移到 `1588446`（12-03-01），`conversation-routes.ts`、`router.ts`、`run-orchestration-service.ts`、`postgres-project-service.ts` 被 12-03-01 改动（见 2.7），上表行号需在 `1588446` 上按符号重取，语义不变；`resolveWorkspace`/`resolveWorkspaceType`/`requireTeamRole`/repository 本身未被 12-03-01 改动。

| 位置 | 可达性 / 调用方 | 处理 |
|---|---|---|
| `postgres-workspace-service.ts` `resolveWorkspace`（v7 重锚：`server/src/modules/workbench/application/postgres-workspace-service.ts:107-136`，`:134` 抛出；`resolveAccessibleWorkspace:84-89`/`resolveReadableWorkspace:100-105` 共用） | `POST /sessions` 最终落点（非成员/不存在/已归档/他人个人空间）；也服务内容上传/删除与读轨（`postgres-content-service.ts:442/704/815-816/932/1029/1154/1178/1485`、`postgres-workspace-usage-service.ts:189`、`postgres-workspace-timeline-service.ts:118`、`postgres-workspace-activity-service.ts:241`） | 抛 `workspaceAccessDenied()`；读轨 code 随之变化：`conversation-routes.ts` 读门禁、项目空间等需要旧文案处按类型重包，其余更新断言（见 3.7 审计表） |
| `postgres-conversation-repository.ts` `createSession`（v7 重锚：`server/src/modules/workbench/application/postgres-conversation-repository.ts:238-303`） | 建会话写入轨；`:288` 空间状态拒绝；`:295-297` 成员/角色判断（`!member` 与 `member.role === 'viewer'` 目前合并判断） | `:288` → `workspaceAccessDenied()`；`:295-297` **拆开**：`!member` → `workspaceAccessDenied()`，`member.role === 'viewer'` → 原角色文案（`permission_denied`） |
| `postgres-authorization-service.ts` `requireTeamRole`（v7 重锚：`server/src/modules/authorization/postgres-authorization-service.ts:792-820`；`:806/:813` 空间/成员缺失，`:814-819` 角色不足） | `POST /sessions` 团队分支在 `:145` 调用；A 的前置校验后，`POST /sessions` 实际可达的主要是角色不足（归档/非成员已在 `resolveWorkspaceType` 返回 null 时前置拒绝，仅剩竞态窗口）；空间/成员缺失分支主要服务其他路由，属纵深防御 | 空间/成员缺失 → `workspaceAccessDenied()`；角色不足不变 |
| `postgres-authorization-service.ts` `requireWorkspaceMembership`（v7 重锚：`:926-947`，`:945` 抛出） | 成员写路由等；不在 `POST /sessions` 主链 | 空间/成员缺失 → `workspaceAccessDenied()`；调用方若需“不是成员”场景文案，在路由层重包 |
| `run-orchestration-service.ts` `requireSessionAccess`（v7 重锚：`server/src/modules/run/run-orchestration-service.ts:243-260`；`:247` **本方法直接抛空间状态拒绝**，`:250` 调 `requireTeamRole`） | 会话线程读/写等非建会话路径；其拒绝有两个来源：`:247` 本地空间状态判断与 `:250` 的 `requireTeamRole` | **不能简单标“保留原文案”**：`:247` 的本地空间状态拒绝也属于空间门禁，必须与 `requireTeamRole` 的 code/文案一起裁决（按 `isWorkspaceAccessDenial` 重包或在审计表记录接受变更），不能在审计表只归因于 `requireTeamRole` 而漏掉 `:247` |
| `postgres-workspace-usage-service.ts` `assertUsageRole`（v7 重锚：`:203-212`） | 空间用量读路径；`resolveReadableWorkspace` 先执行，随后 `requireTeamRole` 做角色门禁 | 仅对“成员但角色不足”重包为用量文案；**注意现状 `:207` 的 catch 把任何 403 都改写为“仅负责人或管理员可以查看空间用量”**，空间/成员拒绝必须按 code/类型区分，不得把非成员/归档误报为角色不足 |
| `postgres-content-service.ts` `workspaceMemberRole`（v7 重锚：`:1296-1301`，抛“当前用户不是该空间的成员”） | 共享文件等多条读/写路径的成员门禁 | 显式裁决：统一 `workspaceAccessDenied()`，或作为对象级门禁保留 `permission_denied`；裁决写入审计表，不得遗漏 |
| `workspace-member-routes.ts` `:163` 的 `isTeamRoleDenial`（`:172-173` 已按 `isAuthorizationDenial` 类型判断，v7 核实不变） | 成员管理路由 | 不需要“改为按类型”；需确认统一后是否把 `workspace_access_denied` 重包回 `permission_denied`，以及重包后的 message 是否仍满足该接口文案 |
| `conversation-routes.ts` 读门禁（v7 重锚：`readableWorkspaceTypeOf`/`requireTeamRole` 约 `:59-75`、`:424-430`；运行/SSE 读门禁约 `:381-405`，含 `canReadWorkspaceObject:390`/`routePermissionDenied:391/:403`） | 读路径 | 保留“不是成员”场景文案，路由层显式重包为类型化拒绝（`permission_denied`）；若底层共享门禁已统一为 `workspace_access_denied`，必须在此重包，避免误改读语义 |
| `postgres-project-service.ts` 项目空间成员校验、`postgres-project-archive-service.ts` 归档空间写校验 | 项目空间（非本故障路径） | 已核实二者各自复制成员/角色校验、**不经过共享门禁**（`postgres-project-service.ts:1154-1156`、`postgres-project-archive-service.ts:520-522` 直接查 `workspace_members`）；保留原文案，无需重包（审计表记录“不经过共享门禁”） |
| `postgres-conversation-repository.ts` `requireWritableWorkspace`（v7 重锚：`:938` 声明、`:946` 抛出） | **唯一调用方是 `archiveSession`（删除会话），不是建会话** | 本工作流不改；不套用“建会话统一文案” |
| `postgres-workspace-activity-service.ts`（`:241`）、`postgres-workspace-timeline-service.ts`（`:118`）的 `resolveReadableWorkspace` 调用 | 动态/时间线读路径 | 读轨 code 随之变化：按需路由层重包或更新断言，并补对应测试（`027a5de4` 下用 `pnpm test:integration src/http` 覆盖 activity/timeline 文件；具名 `test:m5:*` 脚本已移除） |

5. **实施前置：调用点审计（交付物）**。grep `resolveWorkspace`、`resolveReadableWorkspace`、`resolveAccessibleWorkspace`、`resolveWorkspaceType`、`requireTeamRole`、`requireWorkspaceMembership` 的全部调用点，逐点标注“统一 code / 路由层重包 / 不改”，形成审计表并入 PR 说明；审计表至少覆盖上表全部行。**已核实** `workspace-member-routes.ts:172-173` 已是 `isTeamRoleDenial = isAuthorizationDenial`（按类型），原“按两种文案翻译、必须改为按类型”的描述是过期事实；真正待确认的是 `:163` 重包目标 code 与该接口文案。审计表还必须覆盖 `postgres-workspace-usage-service.ts` 的 `assertUsageRole`（现状 catch 把任意 403 改写为角色文案）、`postgres-content-service.ts` 的 `workspaceMemberRole`、`run-orchestration-service.ts` 的 `requireSessionAccess`（含其 `:247` 本地空间状态拒绝）、`resolveWorkspace` 的全部调用点（v7 grep：`postgres-content-service.ts` 4 处读/4 处写、activity/timeline/usage 各 1 处读、`postgres-conversation-repository.ts` 1 处执行轨；以实施时实际 grep 为准，不能只按历史清单），以及 activity/timeline 的读轨调用点。**v7 提醒**：`postgres-content-service.ts` 在 027a5de4 已减约 384 行，历史行号 `:1328` 等不可再用；一律按符号检索后记录新的行号。

**明确不改：**

- `requireTeamRole` 的角色不足分支、`postgres-project-service.ts`/`postgres-project-archive-service.ts` 的角色不足拒绝（二者已核实各自复制校验、不经过共享门禁，保留原文案并在审计表标注“不经过共享门禁”）；
- content-service 的文件/成果“不存在或不可访问”（对象级拒绝保持不变；`workspaceMemberRole` 属于空间/成员门禁，需在上表裁决，不得混入“对象级不改”）；
- `current-execution-authorization.ts` 与 execution authorization gate（执行期复核保持 `permission_denied`）；
- member/usage 路由里把授权拒绝重包成 `routePermissionDenied` 的包装层本身（只按上述规则调整重包判据；usage 服务的 `assertUsageRole` 必须按类型区分“空间/成员拒绝”与“角色不足”，不得统一改写为角色文案）。

### 3.4 `POST /sessions` 前置校验

在 `server/src/http/workbench/conversation-routes.ts` 的 `POST /sessions` 路由中：

```ts
const requestedWorkspaceId = normalizeWorkspaceId(body.workspaceId)
const workspaceType = await authorization.resolveWorkspaceType(requestedWorkspaceId, userId)
if (requestedWorkspaceId && workspaceType === null) throw workspaceAccessDenied()
```

- 位置：`authorizeWorkbench` 之后、`selectedSkillVersion` 解析之前；取代当前约 `:140` 的后置 `resolveWorkspaceType` 调用并复用同一结果（v7 核实：027a5de4 的 `conversation-routes.ts:132` 为 `authorizeWorkbench`、`:137-139` 解析 Skill、`:140` 为后置 `resolveWorkspaceType`、`:168` 建会话，前置化与“空间拒绝优先于 Skill/Agent 的 403/404/422”一致）。
- v7 核实：`resolveWorkspaceType(workspaceId, userId)`（`postgres-authorization-service.ts:727-749`）只接受 `status='active'` 的团队/个人空间，且要求本人个人库或现任成员；**空白/`null` 输入返回 `null`**，因此前置条件必须使用 normalize 后的 id（`requestedWorkspaceId && ...`），不能直接用原始 `body.workspaceId` 判断。前置检查覆盖四种拒绝（不存在/已归档/他人个人空间/非成员团队空间），且不写审计（仍用只读的 `resolveWorkspaceType`）；**不要**改成带 `workspaceId` 调 `authorizeWorkbench`（会改变审计行为，见 2.2#6）。
- 后续团队分支使用 `requestedWorkspaceId`，`orchestration.createSession` 传 `requestedWorkspaceId ?? undefined`。
- 预检到实际写入之间的撤权/归档竞态，由 3.3 的仓库层收敛：空间状态先判、成员缺失判为空间拒绝、只有“成员但 viewer”才返回角色拒绝；不得以角色不足覆盖非成员。
- 保留 repository 层的空间校验，作为项目任务、定时任务、试运行等调用方的纵深防御。
- 行为变化：空间拒绝优先于 Skill/Agent 的 403/404/422；这是有意的，避免向非成员泄露 Skill/Agent 信息。

### 3.5 前端改动

`apps/workbench-web/src/components/ConversationStarter.vue`：

- `submitTask` 的 `catch` 中，若 `code === 'workspace_access_denied'`，先 `await contentStore.refresh().catch(() => undefined)`，再照常 `notifyActionFailure`（v7 核实：`ConversationStarter.vue:210` 为 `submitTask`、`:261` 为 `notifyActionFailure`；`content.ts:32` 提供 `refresh()`）。
- 刷新成功后父组件 `workspace` 变为空，`apps/workbench-web/src/views/WorkspaceDetailView.vue` 已有“工作空间不存在或你没有访问权限”结果页（v7 核实：`:526-535` 的 `el-result`），无需新增业务分支。
- 组件同时挂载在 `WorkspaceDetailView`（详情页，`:693-694`，`v-if="showConversationStarter"`，`:236` 定义为 `!isArchived`）与 `WorkbenchView`（`/workbench` 个人入口，`:8`）；后者不携带 `workspaceId`，不会收到本 403，因此只在详情页路径验证“刷新 → 无访问权限页”。
- **不**在 `blockedReason` 中加入 store 存在性检查（原因见 2.2#1）。
- `WorkspaceDetailView.vue` 的该 `el-result` 补 `data-testid="workspace-access-denied"`。
- 回归：`/workbench` 个人对话在 store 未初始化时行为不变。

### 3.6 文档、运维与验收目录

1. 新增只读诊断脚本 `scripts/ops/workspace-access-diagnose.sql`（新建目录）：入参 `user_id`、`workspace_id`，只含 `SELECT`，输出：
   - `workspaces` 的类型/状态/创建人；
   - `workspace_members` 中该用户角色（无则为 null）；
   - `user_roles` + `roles.permissions` 中的 `workbench:use` / `workbench:manage`；
   - 是否命中 `readableWorkspacePredicate`。
2. 部署手册新增 **12.5 建会话 403：不是空间成员**（v7 修正：027a5de4 的 12.4 已被 RP-S3“登录会话有效期改到平台配置”占用，不能用 12.4）：
   - 症状与三种成因（非成员/已归档/不存在，对用户不可区分）；
   - 定位：响应 `traceId` → `server.stderr.log` 的 `http.request.failed`；不要声称有 `audit_events`；
   - 修复：由该空间现任 owner/admin 成员在空间详情的成员管理中添加（界面名称为“项目空间”，见 feature-rules 第 3 节；不要写不存在的「工作空间 → 成员」导航）；平台管理员若不是空间成员，不得假定其可通过普通成员接口直接加入，须走经审批的治理流程。SQL 兜底仅在受控审批后执行，需同事务 `team_auth_revision + 1`；
   - 明确规则：**角色（含部门负责人）不等于空间成员，需要显式加入**；本条款是通用规则，2026-12-02 生产回填显示 `department_manager` 当前 0 名持有人，不能把本次故障归因于该角色。
3. `e2e/catalog/project-space.md` 新增 `PS-E2E-09 被移出空间后的发起对话与权限收敛`（同一业务旅程分别定义 P1 隔离集成与 P2 真实环境验收；v7 核实当前最大编号为 `PS-E2E-08`，09 可用）：
   - 员工先打开仍活跃的团队空间，确认新对话入口已挂载；负责人在另一会话移除其成员资格，员工不刷新旧页面即提交；归档竞态如需覆盖，也必须先打开活跃空间、再由另一会话归档，不能从已归档详情页直接提交（归档时 `showConversationStarter=false`）。
   - 员工提交对话 → 403 可操作提示，刷新后落到“无访问权限”；**已归档空间成员的固定 403 body 单独用 API 集成测试验证**，不伪造归档页面上的提交入口。
   - 重新加入并恢复空间为活跃状态后，同一路径恢复 201；仅重新加入已归档空间不应预期 201。
   - 同步登记到 `e2e/TEST-CATALOG.md`；在该分册分别记录 P1 与 P2 的角色、前置数据、操作步骤、可观察结果及对应 spec/真实验收方式；其中新增 **P1 浏览器旅程**（一次性 PostgreSQL、真实授权路由与可控多会话状态）覆盖“打开后撤权 → 403 → 刷新 → 无访问页”，P0 内存身份不能冒充 P1 授权证据，不新增 P0 伪 403 测试。优先扩展现有 P1 `e2e/project-space.integration.spec.ts` 与 `scripts/testing/project-space-browser.ts`（套件定义在统一的 `playwright.config.ts` 的 `project-space` project；**没有** `playwright.project-space.config.ts` 或 `test:e2e:project-space` 脚本），用 `pnpm exec playwright test --project=project-space` 运行，不为同一项目空间旅程另建夹具。现有 P1 夹具使用可丢弃 PostgreSQL、真实授权路由及确定性合成 Runtime；员工与负责人分别在独立 browser context/测试登录态操作，准备并清理成员变更数据，不借用 P0 冒烟身份或开发/生产库。新增撤权场景须真实执行且未 skip；只通过 P0 不算 P1 通过。PR 记录命令、环境、trace 与阻塞原因；发布前完整浏览器门禁见 §8。
4. 契约与规则同步（**v5 修订**：上游已删除手写 OpenAPI 文档）：不再修改 `docs/development/openapi-*.json`；改为在 `server/src/http/route-registration.test.ts` / `api-contract.test.ts` 中覆盖 `POST /sessions` 的 201、401/403/422 错误语义与 `workspace_access_denied`/统一 suggestion，并同步前端 `apps/workbench-web` 的类型与错误处理；`docs/development/feature-rules.md` 第 3.2/3.8 节补“角色不等于空间成员、需显式加入”“四种拒绝对用户不可区分”；检查 `docs/development/overview.md` §10 是否需要补充边界说明。
5. E2E 工作流：验收目录条目先于代码写入（Spec → Code → Verify → Test → Green）；运行证据按 `e2e/catalog/verification-log.md` 约定写入 PR/发布说明，不写进旅程条目。
6. 章节分配（v8 修正）：部署手册 **12.5** 用于本工作流（12.4 已被 RP-S3 占用）；部署手册 §8.1–§8.4 的恢复由 B 负责（见 4.1）；D 的迁移说明并入 12.2 已有的版本迁移段落并追加 **`0150`**（12-03-01 已在该段写入上游 0149 迁移说明——页面访问/运行终端列；注意手册正文只写编号与功能，未出现文件名 `0149_usage_terminals`，见 2.7），如需新章节使用 **12.6**。

### 3.7 测试

- 基线：改动前先跑下列命令并记录失败基线；本机没有一次性 PostgreSQL / `DSH_WORK_TEST_DATABASE_URL` 时记录环境阻塞，先跑 typecheck/lint 与前端测试，不宣称集成通过。
- `server/src/http/team-workspace-discussion-api.integration.test.ts`（复用现有 `api`/`createTeamWorkspace`/`createDirectoryUser` harness）新增：
  1. 非成员、不存在、他人个人空间、已归档团队空间 → 403 `workspace_access_denied`，四者 `code/message/suggestion` 完全一致，`suggestion` 含“项目空间负责人”；另以检查后移出成员/归档的并发情形验证后置门禁仍返回相同 body，不泄漏成员或对象状态；
  2. owner/admin/member → 201；
  3. `standalone`、`''`、空白串、缺省 → 201 个人空间；
  4. viewer → 403 `permission_denied` 角色文案（回归）；
  5. 平台管理员但非成员 → 403（现有授权模型不变）；
  6. 读/事件/SSE/动态/时间线门禁回归：非成员读团队空间仍 403，且按 3.3 的表与审计表确认“统一 code / 路由层重包 / 不改”的实际结果与记录一致；`workspace-member-routes` 的重包结果与文案有断言；`postgres-workspace-usage-service` 的 `assertUsageRole` 不会把空间/成员拒绝误报为角色不足；`run-orchestration-service` 的 `requireSessionAccess` 与 activity/timeline 读轨结果符合审计表。
- `server/src/http/router-error-experience.test.ts`：补充“类型化 403 的显式 suggestion 优先于按状态默认值”。
- 检查并只在确实属于空间/成员拒绝时更新 `permission_denied` 断言：`team-workspace-shared-files-api`、`workspace-agent-member-api`、`team-workspace-usage-api`、`team-workspace-sessions-api`、`team-workspace-activity-api`、时间线、`run-revocation-sweep`、`workspace-member-api` 等；审计表是“是否更新断言”的唯一依据，不得按测试文件全量改 code。**v5 注意**：`027a5de4` 已删除 `test:m5:*`/`test:review:*` 等具名脚本，改用 `pnpm test:integration src/http` / `pnpm test:unit src/http`（文件按命名规则归类，见 `docs/development/development.md`）。
- 前端：`ConversationStarter.test.ts` 覆盖 403 后刷新与 `/workbench` 无 workspace 回归；`WorkspaceDetailView.test.ts` 覆盖无访问权限结果。
- 命令（`027a5de4` 起以根 `test:unit`/`test:integration` 按目录选择；直接 `node --test` 时必须带 `--env-file-if-exists=../.env`）：

```text
pnpm test:integration src/http
pnpm test:unit src/http
pnpm --filter @dsh-work/server typecheck
pnpm --filter @dsh-work/workbench-web test
pnpm --filter @dsh-work/workbench-web typecheck
pnpm exec playwright test --project=project-space  # 扩展现有 P1（统一 playwright.config.ts 的 project-space 套件）：可丢弃 PostgreSQL、真实授权路由、双 browser context；新增撤权用例未接线前不得声称已通过
pnpm lint
```

P1 在完成浏览器预演、编写 spec 与夹具后于隔离环境执行；真实环境 P2 `PS-E2E-09` 另行留证。发布前还须按 §8 运行完整浏览器套件，而非仅跑上述 A 定向命令或默认 P0 冒烟。

### 3.8 边界与验收

| 场景 | 期望 |
|---|---|
| `workspaceId` 缺省/`''`/`standalone`/空白 | 个人空间，201 |
| `workspaceId: null` | 422（现有请求体校验，不变） |
| 本人个人空间 | 201 |
| 团队 owner/admin/member | 201 |
| 团队 viewer | 403 `permission_denied`（角色拒绝） |
| 非成员/不存在/他人个人空间/已归档团队 | 403 `workspace_access_denied`，同一 body |
| 平台管理员但非成员 | 403（不新增绕过） |
| 页面打开期间被移出 | 提交 403 → 刷新 store → 无访问权限页 |
| 前端刷新失败 | 仍提示原 403，不吞错 |
| 加入成员后 | 同一请求 201 |
| 归档空间读路径（团队历史/事件/SSE） | 成员可读；非成员仍 403；若共享门禁统一，code 为 `workspace_access_denied`，否则按路由层重包记录为准 |
| `/workbench` 个人对话 | 不因本次改动产生新 403；store 未初始化行为不变 |

- [ ] 四种拒绝 status/message/code/suggestion 完全一致，不可枚举。
- [ ] 归档空间成员的 API 请求及非成员请求收到可执行 suggestion，不再出现“配置角色与数据范围”；已归档详情页不应出现新对话入口。
- [ ] 个人/团队成员/`standalone` 行为不变；viewer 角色拒绝不变。
- [ ] 前端 403 后刷新并收敛到无访问权限页。
- [ ] 新增/更新测试、typecheck、lint 通过。
- [ ] 12.5 手册与只读诊断脚本通过评审并实际执行一次（只读）。
- [ ] 调用点审计表已覆盖 §3.3 全部行（含 usage/content/`requireSessionAccess`/activity/timeline），并记录每处“统一 code / 路由层重包 / 不改”的结果与对应断言。
- [ ] 读路径（团队历史/事件/SSE/动态/时间线）按审计表结果回归，未把空间/成员拒绝误报为角色不足。
- [ ] `PS-E2E-09`（P2）与新增 P1 浏览器旅程分别留证（打开活跃空间后撤权的竞态；P2 与 P1 不互相替代），`pnpm exec playwright test --project=project-space` 的新增撤权用例在可丢弃数据库真实执行且未 skip；已归档空间固定 403 另有 API 集成证据。发布前完整 P0/P1 浏览器门禁见 §8。

## 4. 工作流 B：恢复运行时/可观测热修（P0）

### 4.1 恢复授权复核超时接线

参考 `git show 9e794eb8:server/src/modules/runtime/dsh-acp-runtime-adapter.ts`，**不要整分支 merge/cherry-pick**（该分支基于旧 main，当前 adapter 已有新功能）；按当前符号移植。**v7 提醒**：027a5de4 对 Adapter 做过大规模整理（净减约 370 行，提示词渲染拆到 `dsh-prompt-rendering.ts`），hotfix 时代的行号不能直接套用，一律先 `git grep` 符号再改；Adapter 组装在 `server/src/main.ts:451`。**v10 复核**：12-03-01 未改动 Adapter、`authorization-check.ts`、`http-error-log.ts`、`request-security.ts`、`automation-*`；`main.ts` 有 1 行终端统计接线（`recordPageViews(..., terminal)`，`1588446:server/src/main.ts:228`），不涉及授权接线与 `:451` 的 Adapter 组装，本节的 `027a5de4` 符号与行号在 `1588446` 仍可用，但 rebase 时需复核；12-03-01 另改了 `dsh-prompt-rendering.ts`（+19）与 `runtime-adapter.test.ts`（+11），不影响 B 的授权接线。

- `server/src/main.ts`：
  - `const authorizationCheckTimeoutMs = resolveAuthorizationCheckTimeoutMs(process.env.DSH_WORK_AUTHORIZATION_CHECK_TIMEOUT_MS)`（该解析函数在 `authorization-check.ts:46-56`，允许 7000–30000，默认 10000）；
  - 给 `DshAcpRuntimeAdapter` 传 `authorizationCheckTimeoutMs`、`authorizationToolProbeTimeoutMs(authorizationCheckTimeoutMs)`、`authorizationLog: writeAuthorizationCheckLog`。
- `server/src/modules/runtime/dsh-acp-runtime-adapter.ts`：
  - `verifyExecutionAuthorization(record, closeClientOnFailure, phase)` 用配置值替代 `5000`（当前基线签名只有 `record, closeClientOnFailure` 两参，`phase` 为本次新增；方法在 `:1147-1176`，`Promise.race(..., 5000)` 在 `:1153-1158`，且 `5000` 在 `:1158`）；
  - 5 秒只写 `authorization.check` `slow` 日志并继续等待；10 秒才 fail-closed；
  - 记录 `recovered`/`late_success`/`late_error`/`timeout`/`error`/`denied`；
  - phase 覆盖 `setup`/`pre_start`/`tool`/`permission`/`post_prompt`/`post_collect`/`scheduled`；
  - **恢复周期复核时机**：从“`client.initialize()` 之前启动”改回“`pre_start` 检查通过、`run.started` 之后启动”（`027a5de4` 在 `dsh-acp-runtime-adapter.ts:821-822`，`9e794eb8` 的 `client.initialize()` 在 `:821`、`scheduleAuthorizationCheck` 在 `:845`；incident §3 第 8 条），Worker 初始化窗口由 `pre_start` 检查兜底；
  - `run.failed` 增加 `authorization_phase`/`authorization_check_ms`/`authorization_slow_ms`/`authorization_timeout_ms`/`authorization_outcome`；
  - 取消/超时/关闭优先于授权硬超时；
  - 注入 DSH 工具探测预算 `authorizationTimeout + 5000ms`：由 `main.ts` 传入 `authorizationToolProbeTimeoutMs(authorizationCheckTimeoutMs)`，在 Adapter 实际 `AcpJsonRpcClient.launch` 的 Worker `env` 中写入 `DSH_AUTHORIZATION_PROBE_TIMEOUT_MS`。**读取侧也在本仓库且一并丢失**：恢复 `server/config/dsh/dsh-work-tool-policy.js` 的 `DSH_AUTHORIZATION_PROBE_TIMEOUT_MS` 解析（`9e794eb8` 该文件 `:29` 读取、`:68` 传入 `authorizeCurrentExecution`、`:268-279` 解析校验；校验必须大于历史 6000ms），`027a5de4` 仍是硬编码 `AbortSignal.timeout(6000)`（`:797`），同步恢复 `dsh-work-tool-policy.test.js`。仅计算 helper、或传配置但未进 Worker env、或进了 env 但策略不读取，都不算接线完成；6–8 秒授权样本的工具调用不得先被旧 6 秒探测预算截断。
- `server/config/dsh/dsh-work-tool-policy.js`（本次恢复的读取侧）：
  - 解析并校验 `DSH_AUTHORIZATION_PROBE_TIMEOUT_MS`，默认保留历史 6000ms，低于/等于 6000 或非整数报错；
  - 把预算传给 `authorizeCurrentExecution`（替换 `AbortSignal.timeout(6000)` 字面量）；
  - 同步更新 `config/dsh/dsh-work-tool-policy.test.js`（`test:runtime` 已包含该文件）。
- `deploy/runtime.env.example:63` 已有**被注释的示例行** `DSH_WORK_AUTHORIZATION_CHECK_TIMEOUT_MS=10000`（不是生产已设置）；10s 默认来自代码默认值（`authorization-check.ts:2` 的 `AUTHORIZATION_CHECK_TIMEOUT_MS`），但**当前生产未接线，实际硬超时是 Adapter 硬编码的 5000ms**；恢复接线后才是 10s。文档不要写成“部署 env 已生效”或“生产当前 10s”。
- `DshAcpRuntimeAdapter` 当前配置类型没有这三个授权字段：实施时须在配置接口新增 `authorizationCheckTimeoutMs`、`authorizationToolProbeTimeoutMs`、`authorizationLog`，并同步构造调用、测试替身与类型检查。否则只改 `main.ts` 会编译失败。
- 新增静态防回归检查 `scripts/checks/runtime-authorization-wiring.test.mjs` 并加入根 `test:scripts` 的显式文件列表：
  - `main.ts` 必须出现 `resolveAuthorizationCheckTimeoutMs(`、`authorizationToolProbeTimeoutMs(authorizationCheckTimeoutMs)` 与 `authorizationLog:`，并把探测预算传入 Adapter 配置；
  - `dsh-acp-runtime-adapter.ts` 的 `verifyExecutionAuthorization` 不得再出现硬编码 `5000`，且实际 `AcpJsonRpcClient.launch` 的 Attempt Worker `env` 必须含 `DSH_AUTHORIZATION_PROBE_TIMEOUT_MS`（由配置值生成，而非字面量）；`scheduleAuthorizationCheck` 必须在 `run.started` 之后调用；
  - `server/config/dsh/dsh-work-tool-policy.js` 必须解析 `DSH_AUTHORIZATION_PROBE_TIMEOUT_MS` 并把它实际传入 `authorizeCurrentExecution`（`authorizeCurrentExecution` 不得再硬编码 `6000`）；仅出现字符串不算通过；
  - `authorization-check.ts` 的默认值仍为 10_000/5_000；静态检查再配两项行为测试：用假 Worker 捕获实际 env（防只匹配字符串）、用假探测 socket 断言 `DSH_AUTHORIZATION_PROBE_TIMEOUT_MS=15000` 时探测等待按 15 秒（防策略不消费）。

验收引用 `docs/release/incident-2026-11-24-authorization-timeout.md` §5：

- 部署截点后 `run_attempts.error_code = 'AUTHORIZATION_CHECK_UNAVAILABLE'` 为 0；
- 若有失败，`run.failed.safe_metadata` 必须带 `authorization_phase/check_ms/timeout_ms/outcome`；
- `authorization.check` 日志的 `timeout_ms=10000`、`slow_ms=5000`；
- 6–8 秒慢授权样本能 `slow` → `recovered`，Run 最终成功；其中至少一例须经真实/受控 DSH Worker 的工具探测路径，核对 Worker 实收 `DSH_AUTHORIZATION_PROBE_TIMEOUT_MS=15000`（默认 10s 硬超时 + 5s 余量），不能只测 Adapter 内 `Promise.race`。**2026-12-02 回填确认**：真实的 5148ms `slow` 行仍在，但对应的 8636ms `recovered` 行在 45 天窗口内不存在（当前接线不产出该 outcome），因此该样本必须用**受控注入**构造，不能声称已有生产样本。

注意：incident §5 的 6–8 秒验收原本链接部署手册 §8.2，该节与热修同源丢失；同时丢失的还有 §8.1（发布前门禁）、§8.3（11-24-02 部署/就绪）与 §8.4（11-25-01 启动重试/就绪门禁），当前仓库多处文档仍引用它们（`incident-…authorization-timeout.md:41/:66/:115/:128`、`incident-…post-deploy-502-503.md:93`、`migration-ledger-deviation-2026-11-24.md:32`、`acceptance-2026-11-24-evidence.md:51`、`followup-plan-2026-11-25.md:145`）。本 PR 一并**恢复 §8.1–§8.4**（标题须保留既有锚点：§8.1 发布前门禁：迁移账本一致与自动部署已停止；§8.2 授权复核超时热修（2026.11.24-01）的观测与验收；§8.3 2026.11.24-02 补充：nginx、宿主后端与启动探针；§8.4 2026.11.25-01 补充：启动重试与部署就绪门禁）并修正全部链接；在恢复前不得声称该条验收有可执行文档。另需在 incident §5/§9 注明：11-24 的真实样本只有 5148ms `slow` 行（`outcome=slow`），**8636ms `recovered` 行在生产 45 天日志中不存在**，不能替代本次恢复后的受控注入验证；本条取代 incident §9“受控注入为可选、不阻塞”的旧口径。

### 4.2 421 `unknown_request_origin` 诊断

- `server/src/modules/identity/request-security.ts`：
  - 给 `IdentityAccessError` 增加只读 `diagnostics?: Record<string, string | number | boolean>`；
  - `resolveRequestOrigin`/`requestOrigin` 在 421 时附带：`reason`（`not_allowed`/`invalid_host`/`invalid_forwarded`）、`protocol`、`requestOrigin`、`host`（仅合法 host 形态）、`forwardedHostPresent`、`forwardedHostMultiple`、`forwardedProtoPresent`、`originHeaderPresent`、`allowedOriginCount`；
  - 不记录原始 Cookie、Authorization、完整转发链或查询串。
- `server/src/http/http-error-log.ts`：白名单接收上述字段，拒绝任意对象透传；保持现有 `diagnosticMessage` 脱敏。
- `server/src/http/router.ts` 已把原始 `error` 传给 `logHttpFailure`，无需改签名。
- 运维决策规则：
  - 若 `requestOrigin` 是内部探针/容器 host → 修探测来源，不改白名单；
  - 若是外部 host:port 与 `DSH_WORK_WORKBENCH_ORIGINS` 不一致 → 改部署配置；
  - 若 `forwardedHostMultiple` → 查双层反代（nginx `proxy_params` 的 `X-Forwarded-Host`）；
  - **不**自动重试 421，不盲目放宽白名单。
- **2026-12-02 生产回填**：全窗 421 共 65 条（11-24 当天 20 条）；应用侧 nginx **未设置任何 `X-Forwarded-*`**，后端看到的 Host 是内网 `192.168.65.254:4190`，而白名单是 `https://192.168.1.99:4174`、`https://dshw.globalsino.com.cn`、`https://dshwm.globalsino.com.cn`；已确认至少 2 条来自部署后直连容器的内部探针。实施时先核查 nginx 转发头配置与探针来源，再决定是否调整白名单；新增诊断字段用于区分内部探针/外部域名/多级反代。
- 注意：仓库内前端不重试 421；11-24 14:35 的 1 秒 20 连击来源只能靠新增字段定位（现有日志不记来源 IP/UA/host）。

### 4.3 启动预检预算可配置

- `server/src/modules/runtime/dsh-runtime-installation.ts` 新增 `resolveDshPreflightTimeoutMs(env)`：默认 30_000，允许 10_000–120_000，非法值启动失败。
- `server/src/main.ts` 用 `DSH_WORK_DSH_PREFLIGHT_TIMEOUT_MS` 解析后同时传入第一次 `preflightDshRuntime(installation, timeoutMs)` 与 `startExecutionContainers(baseInstallation, { ..., preflightTimeoutMs: timeoutMs })`；`server/src/modules/runtime/execution-container-startup.ts` 的叠加层第二次 `preflightDshRuntime(installation, options.preflightTimeoutMs)` 使用同一预算。不能只改首次探针：执行容器启动路径当前仍使用 30 秒默认值。
- 保留两处现有的 3 次尝试/2 秒间隔启动探针（`main.ts` 的 `startupProbeAttempts`/`delayMs`）；不加总 deadline 小于单次尝试的旧错误。测试分别覆盖原安装与容器叠加层两处预算传递；容器叠加层证据用 `pnpm --filter @dsh-work/server test:execution-container:e2e`（无 `DSH_RUNTIME_HOME`/镜像/Docker 时该套件会 skip，不算证据，需在受控环境执行并在 PR 记录环境条件）。
- 明确：探针只在启动时执行，失败后仍需重启恢复（与现状一致）；不在本次引入热恢复。

### 4.4 RUN_TIMEOUT 与定时任务失败留痕

- `dsh-acp-runtime-adapter.ts` 的 `timeout()` 增加结构化日志：

```json
{"event":"run.timeout","at":"...","run_id":"...","attempt_id":"...","timeout_phase":"setup|execution","timeout_ms":120000,"elapsed_ms":130300}
```

- `run.failed` 已带 `elapsed_ms`/`timeout_seconds`，`timeout_phase` 仅在 `cancelCause === 'timeout'` 时写入（条件字段，不是恒有），不新增 schema；周报查询改用 `run_events.safe_metadata` 的 `timeout_phase`，并允许该字段缺失。
- `server/src/modules/automation/automation-trigger-sweep.ts` 的**三处** catch（tick 周期约 `:80-82`、单自动化任务约 `:121-123`、项目任务约 `:126-128`）均改为带 `at`、`error_code`、脱敏 `message` 的结构化 JSON，但按发生层级分事件和标识，**不得伪造 ID 或用空字符串冒充已受理**：tick 在 `listDue` 前即可失败，记 `automation.sweep_failed`（可带扫描周期/锁上下文；无具体 `automation_id`/`execution_id`）；项目任务扫描不是 `automation_executions`，记 `project_task.schedule_sweep_failed`（只有实际取得项目任务 ID 时才附受控任务 ID，绝不写 `automation_id`/`execution_id`）；单自动化任务 catch 记 `automation.dispatch_failed` 并带真实 `automation_id=task.id`，只有已创建且可确认的执行记录才带真实 `execution_id`，仅在可证明记录尚未创建时标记 `stage=before_execution_record`；无法判断的标记 `stage=unknown`，不推断记录状态或虚构 `reason_code` 已落库。若要在 catch 中报告真实 `execution_id`，服务层须明确传递已持久化执行的标识/阶段，不能从异常文本猜测。三处均覆盖，不再只打带前缀的 `console.error`；结构化日志不代替已受理执行的持久化失败事实。**另需明确启动首次扫描的归属**：`start()` 内的 `await this.tick()`（`:72`）失败会经 `:73-78` 关闭锁连接并 rethrow，不经过上述周期 catch；应在该 catch 同样输出 `automation.sweep_failed`（无执行记录、无伪造 ID）或在启动失败日志中保留同等字段，不能只覆盖周期 tick。
- **仅对已创建的自动化执行记录**，`server/src/modules/automation/postgres-automation-repository.ts:451` 的 `markAdmission`（由 `automation-service.ts` 调用）将 `reason_code` 设为 `dispatch_interrupted:<安全错误码>`，仅接受明确白名单/格式校验的短错误码，不拼接原始异常 message；无法确定时使用固定 `unknown`。记录尚未创建或属于 tick/项目任务扫描失败时不伪写 `automation_executions.reason_code`，依对应分层日志定位并在下次扫描按现有恢复机制处理；若该失败需要持久业务告警，须另行定义真实关联键与收敛路径。保留 `dispatch_interrupted` 主码语义。同步修改同文件 `:464` 的通知判断（当前按 `reasonCode === AutomationReasonCodes.dispatchInterrupted` 严格等值）、员工端 `AutomationsView.vue` 与管理端 `AgentRoutinePanel.vue` 的 reason label 映射：按首个冒号之前的主码分类，detail 只作为受控诊断字段展示；否则现有严格等值判断会漏发所有带 detail 的派发失败通知，UI 也会显示原始 reason_code。为带 detail 的通知与页面展示补测试。
- **2026-12-02 生产回填（新增排查项）**：近 14 天无 `run.timeout` 日志/事件；`run_events.safe_metadata.timeout_phase` 只有历史 114 行（最后 2026-11-24）；`automation_executions` 近 14 天 `skipped/authorization_denied` **17 次**（最新 2026-12-02 09:00）、`dispatch_interrupted` 2 次；失败通知与员工端/管理端文案尚未实测。需单列排查“定时任务受理后执行身份/角色被撤销或解析失败（`authorization_denied`）”，不能把接线恢复当作已解决该现象；验收需同时覆盖带 detail 的 `dispatch_interrupted` 通知与 `authorization_denied` 归因。
- 不在 `run_events` 里伪造无 Attempt 的 `run.failed`（`attempt_id` NOT NULL + FK）；已受理且已创建记录的自动化失败通过 `automation_executions.reason_code`、审计和结构化日志归因；尚未创建记录的扫描/准备错误只有对应层级的真实日志及现有扫描恢复路径，不能宣称存在 `execution_id`、`reason_code` 或通知。

### 4.5 日志级别与时间戳

- `server/src/http/http-error-log.ts` 补 `at: new Date().toISOString()`（`027a5de4` 仍丢失），使 `console-timestamps` 保持纯 JSON 可解析。
- `logHttpFailure` 按状态选择级别：`status >= 500` → `console.error`，`4xx` → `console.warn`；`logErrorResult` 走同一函数，自动生效。
- 保持 traceId/code/path 字段不变；只新增字段，不删除现有键。
- **2026-12-02 生产回填**：`http.request.failed` 共 4020 条，仅 534 条带 `at`、2477 条用旧 `timestamp`、1009 条只有控制台前缀时间；4xx 仍全部按 `error` 记录；同文件混排“前缀 + JSON”与“纯 JSON”，并非纯 JSON 行。新增 `at` 后需保证新旧行可解析，并检查 `/console-timestamps/` 或实际读取方对前缀行的处理。
- 更新 `review-p2-error-logging.test.ts`、`review-p2-origin.test.ts`、`server/src/observability/console-timestamps.test.ts` 的断言与 spy；`review-p2-error-logging.test.ts` 对日志 record 的 key 集合做 deepEqual，且当前断言 409/421 也走 `console.error`，新增 `at`/`diagnostics` 与 4xx→warn 后必须同步；实现与测试期望在同一 PR 内按“先改测试、再改实现”排序并记录红→绿过程。
- `server/src/observability/console-timestamps.test.ts`、`authorization-check.test.ts` 在 `027a5de4` 已按文件名归入根 `test:unit`（不再有 `test:observability` 具名脚本，本 PR 不需新增脚本）；`config/dsh/dsh-work-tool-policy.test.js` 由 `test:runtime` 覆盖。PR 说明中写明实际执行命令（建议 `pnpm test:unit src/http` + `pnpm test:unit`）。
- 噪声去重/采样列为 P2，不在本次实施。

### 4.6 测试与验收

```text
pnpm test:unit src/http
pnpm test:unit
pnpm --filter @dsh-work/server test:runtime
pnpm test:integration src/infrastructure/postgres/automation.integration.test.ts
pnpm --filter @dsh-work/server test:execution-container:e2e
pnpm test:scripts
pnpm --filter @dsh-work/server typecheck
pnpm typecheck
pnpm lint
```

说明：`test:execution-container:e2e` 需要受控运行时（多数用例无 `DSH_RUNTIME_HOME`/镜像时 skip，但 artifact 提取用例只查镜像与 Docker；预算传递证据来自 `execution-container-startup.integration.test.ts`，不能用一个整包 skip 结论概括）；`pnpm test:unit` 是根入口，覆盖 `server/src/observability/console-timestamps.test.ts` 等所有非 integration 命名的单元测试（027a5de4 起不再有 `test:observability`）。

- [ ] `authorization.check` 日志出现 `slow_ms=5000`/`timeout_ms=10000`；慢请求不提前失败。
- [ ] `AUTHORIZATION_CHECK_UNAVAILABLE` 自部署截点起为 0；若有，事件带完整 `authorization_*`。
- [ ] 部署手册 §8.1–§8.4 已恢复（含 5s slow / 10s timeout / 6–8 秒样本验收步骤与发布门禁），全部既有链接有效；incident §5/§9 口径已同步。
- [ ] Adapter 配置类型已新增三个授权字段并通过 typecheck；工具探测预算进入实际 Worker env；**策略文件已恢复解析并实际消费该变量**（含 15 秒等待行为测试）；6–8 秒工具路径在默认配置下不先被 6 秒探测超时截断。
- [ ] 周期复核在 `pre_start` 检查之后、`run.started` 之后启动，有调用顺序测试。
- [ ] 421 日志含 `origin` 诊断字段且无敏感信息；能定位到具体 host/forwarded 差异。
- [ ] `run.timeout` 可直接读出阶段；tick/单自动化任务/项目任务三处 catch 分别输出 `automation.sweep_failed`/`automation.dispatch_failed`/`project_task.schedule_sweep_failed`，只附真实存在的任务/执行 ID；已创建执行记录的派发失败有受控 `reason_code` detail，通知照常送达、员工端与管理端显示可读主码；未创建记录的失败仅按对应日志与扫描恢复路径验收，不宣称已有执行通知。
- [ ] 自动化 `authorization_denied`（近 14 天 17 次）已归因，能区分“定时任务身份/角色拒绝”与“授权检查超时”；带 detail 的 `dispatch_interrupted` 通知与 UI 主码展示有测试；tick 在取任务前失败、单任务在执行记录创建前失败及项目任务扫描失败分别有缺少 `execution_id` 时仍可读、可定位的结构化日志断言，不以 B 的接线恢复代替该排查。
- [ ] 6–8 秒慢样本为受控注入（生产 8636ms `recovered` 行不存在），记录 Worker 实收探测预算与策略实际等待行为，不引用不存在的生产样本。
- [ ] 预检预算同时作用于首次 DSH 探针与执行容器叠加层探针，分别有测试证据（容器侧注明受控环境条件）。
- [ ] 所有 JSON 日志行带合法 `at`；HTTP 4xx 为 warn、5xx 为 error。
- [ ] `server/src/observability/console-timestamps.test.ts` 有明确执行入口并在本次命令中实际运行。
- [ ] 静态防回归检查在 CI 中运行（含策略读取侧与周期复核时机断言）。

## 5. 工作流 C：MCP 连接器（P0 运维 + P1 代码）

### 5.1 三项病情

以下连接器名、token 状态、端口与工具数已由 **2026-12-02 生产只读回填**核对（`evidence/05`），与 11-28 诊断报告基本一致；执行前仍须再次只读核对。

| 连接器 | 现状（2026-12-02） | 处理 |
|---|---|---|
| `WK知识库-开发知识库`（`connector-mcp-d79be18a…`） | `disabled`；健康 `offline`（2026-11-10，认证失败）；连接器凭据 secret v1（2026-10-23 验证），WeKnora 侧 key 已 v2（2026-11-11 轮换），不同源 | 轮换 Bearer 凭据 → 重新检查 → 11 个 Tool/healthy → 启用 |
| `xiekeyun_srm`（user_oauth，8780，`connector-mcp-eaa1e3cd…`） | `disabled`；`credential_ref` 为空；health 记录仍显示 healthy（0057 历史自动置 healthy 残留）；launchd `com.xiekeyun.srm-mcp.oauth` 仍 running | 不启用；改名标注“已废弃-OAuth”或删除；核对 0057 残留 |
| `xiekeyun_srm`（bearer，8770，`connector-mcp-a7476560…`） | `disabled`；端点 `http://127.0.0.1:8770/mcp`；凭据 secret v1（last_verified 2026-11-12） | 重新检查 → 启用 → 测试 Agent 验证 |
| `mold 修模闭环追踪`（`connector-mcp-cf385ee8…`） | `healthy`，`auth_type=none`（0057 历史自动置 healthy 残留），23 Tool，内网 http | 运行期守卫覆盖；评估是否允许 `none` |
| 其余 3 个（SkillHive 12 Tool、呆滞物料 3、零件投诉 6） | healthy，profile approved 且 digest 一致 | 保持；按 5.3 守卫改造 |

### 5.2 运营止血（需生产权限，先于任何“启用”）

1. **WK知识库-开发知识库**：WeKnora 管理端复制当前 token → dsh-work 管理端“轮换 Bearer 凭据” → “重新检查” → 要求 `healthy` + 11 个 Tool + `approved_digest`/`capability_digest` 一致 → 再启用 → 用只选该连接器的测试 Agent 发一条消息验证 → 再挂正式 Agent。
2. **xiekeyun_srm**：
   - 只保留 bearer 那条 `http://127.0.0.1:8770/mcp`；先“重新检查”（预期 5 个 Tool、healthy）→ 启用 → 测试 Agent 执行 `srm_status`；
   - OAuth 8780 那条**不启用**：改名 `xiekeyun_srm(已废弃-OAuth)` 或删除；
   - 确认 launchd `com.xiekeyun.srm-mcp.local` / `.oauth` 的 KeepAlive 与开机自启符合运维预期。
3. **治理项（P1，另开变更）**：WK 端点当前挂 `tenant_id=10004`（个人 workspace）且 `knowledge_base_ids=[]` 的说法来自 11-28 诊断报告，**2026-12-02 只读回填未能展开端点 URL 参数确认**（平台侧 tenant 为 `tenant-dsh-work`）；执行前需再次核对。端点 11 个 Tool 含写工具，平台只读 Tool 的开放清单需使用方确认口径后再启用写能力。
4. 验收：`connector_health_checks` 最新记录 healthy、工具数正确；具备真实调用身份的测试 Agent Run 不是 failed。记录是否仍有 120 秒 MCP setup 超时；运行期快速失败未单独实施前，不以本次管理探测通过宣称彻底消除。仅管理端显示 healthy 不算通过。

### 5.3 启用即探测

`server/src/modules/tool/postgres-mcp-connector-service.ts`：

- 从 `checkMcpConnector`（`:209-278`）抽出只做发现的 `discoverConnector(connectorId)`：调用 `runtime.inspectMcpConnection`，返回 `{status, message, latencyMs, capabilities?}`，**不写 profile**。
- `setMcpConnectorStatus`（`:399-423`）改为：
  1. 校验 `authType` 只能是 none/bearer；bearer 继续校验凭据后端/版本；同时校验 `status` 枚举（只接受 enabled/disabled，其余 422，不得静默停用）；
  2. 在事务外执行 `discoverConnector`（从 `inspectMcpConnection` 入口起算、覆盖准备/发现/错误诊断及同步收尾的端到端 30s 发现 deadline；启用接口随后写健康与审计的数据库耗时另计并监测，见 5.5）；
  3. 失败：写 `connector_health_checks` `offline`，connector 状态保持不变，审计 `connector.mcp.enable` failed，抛 503 且消息带连接器名及**脱敏后的固定失败类别**；远端原始响应、URL 查询和凭据不进入 HTTP、审计或健康记录。
  4. 探测前固定 connector 的 `status`、`endpoint`、`auth_type`、凭据引用/版本与 profile 的 server name、身份发送开关、审批状态/摘要/快照（或等效配置 revision）。成功后事务内按固定锁顺序锁 connector、profile 与凭据相关记录并逐项比对；期间停用、删除、轮换凭据、改端点/认证方式、重新检查或批准清单均返回 409“连接器配置或状态已变化，请重新检查”，不得以旧探测结果重新启用。要求当前 `approval_status='approved'`、approved snapshot 非空且发现清单与批准快照一致；不一致 → 409“能力清单已变化，请先重新检查并确认”。并发 disable 与 enable 用配置版本/CAS 判定，不由迟到的 enable 覆盖已提交的停用。
  5. 只有全部通过才写 `status='healthy'` + `latency_ms` + `last_checked_at`，插入 healthy 健康记录并审计成功。
- `disable` 保持立即生效；与事务外探测并发时优先保证已提交的停用不被自动恢复。
- **运行时的认证类型守卫只有一个主拦截点**：`resolveConnections` 在 `rows.filter(isUsable)` 之前统一调用 `assertRuntimeAuthType`，让历史 `user_oauth` 返回 422 而不是落入通用不可用 403；`isUsable` 同时增加 `authType` 守卫只作纵深防御，**不能只改 `isUsable`**（只改它会先落 403，达不到本节 422 验收）。启用接口另有 §5.3 步骤 1 的 `authType`/status 守卫；两处都要有测试。`checkMcpConnector` 复用 `discoverConnector`，保持原有“发现→待确认→批准”流程。

### 5.4 认证类型守卫与类型化错误

- `RuntimeConnectionRow`/`loadRuntimeRows`（`loadRuntimeRows` 是查询实现，`RuntimeConnectionRow` 接口在其上方）增加 `connectorName`；若运行阶段需要健康时间戳，只作为诊断展示，不用它跳过实际运行检查。
- 新增 `assertRuntimeAuthType(row)`：
  - 非 `none`/`bearer` → `invalidRequest('MCP Connector「name」的认证方式「user_oauth」已不受支持，请删除或改为 Bearer Token 后重新登记')`（422）；
  - 在 `resolveConnections` 加载行后、`isUsable` 过滤前，对选定的实际行调用；在 `resolveRuntimeConnection` 内独立调用（该方法是私有方法，约 683 行起，出现“未找到行/快照不一致”语义时保持既有行为）。连接器不存在仍沿现有不可用/不可枚举语义，不因未找到行而改成认证类型错误。
- **不**把 `compileRuntimeManifest` 的所有 `TypeError` 统一映射为 422：Manifest 由服务端构建，编译器也校验预算、记忆、项目上下文等，未知 TypeError 是内部契约故障，应保持 5xx + trace 以供排障；只在连接器 `auth_type` 等明确的输入/历史数据边界返回类型化 422，并保留 `failUndispatchedRun` 的 Run 收敛。
- **C 不新增迁移/约束**：历史 `user_oauth` 行由运营删除或改名；运行时守卫保证即使残留也不能启用/执行。给 `connectors.auth_type` 加 CHECK 会与“先禁用再更新”的清理语句冲突（NOT VALID 仍会在 UPDATE 时校验），代码守卫 + 运营清理更安全。运营核对生产残留行时须覆盖迁移 `0057_mcp_auto_activation.sql:39` 曾把 `auth_type <> 'bearer'` 行自动置 healthy 的情况；本 PR 另在启用接口校验 `credential_refs.status`（`missing`/`revoked` 时返回 422/409，不写 healthy）。
- 管理端确认文案与契约测试同步：启用会先探测，管理发现默认 30 秒截止，失败待健康/审计落库后返回 503 并保持停用；30 秒是发现预算而非包含数据库写入的 HTTP 硬 SLA；不支持的认证方式返回 422。

### 5.5 独立超时与快速失败的边界

- `DshAcpRuntimeAdapter` 新增 `mcpInspectionTimeoutMs`（env `DSH_WORK_MCP_INSPECTION_TIMEOUT_MS`，默认 30_000，范围 10_000–120_000），只用于管理端 `inspectMcpConnection`；`setupTimeoutMs` 仍管正式 Attempt 的 ACP 启动/session，不降低。**该预算是管理发现调用的端到端 deadline（不含调用方后续健康/审计写库），不是仅包住 `initialize/newSession/catalog` 的内部 `withTimeout`**：从入口起算，进程/patch 准备、目录等待、失败后的认证分类诊断及响应前同步关闭/临时目录清理都计入；每一阶段只使用剩余时间，不在 30s 超时后额外启动 10s 的 `diagnoseMcpAuthenticationFailure` ping。超时或取消要及时终止 Worker 并保证最终资源清理；若清理无法在剩余预算内完成，响应按固定 503 先返回并交给受控异步清理记录结果，不得让 Worker/临时目录无期限残留。不得用不等待也不跟踪的 `client.close()` 或 `rm()` 冒充完成清理。**实施必须覆盖三个现状缺陷（v7 按 027a5de4 重锚行号，Adapter 共 2205 行）**：①`inspectMcpConnection` 超时后仍在 catch 中先执行最多 10s 的 `diagnoseMcpAuthenticationFailure` ping（`dsh-acp-runtime-adapter.ts:570-577` 调用；`diagnoseMcpAuthenticationFailure` 在 `:2132-2159`，内部 `AbortSignal.timeout(10_000)` 在 `:2149`），诊断只能使用剩余预算；②`mkdtemp`（`:543`）与 `prepareMcpProcess`（`:547-550`）在 try（`:557`）之外，`prepareMcpProcess`/`launch`（`:552`）抛错时临时目录不会清理（`listTools` `:507-523`（`mkdtemp` `:510`、`launch` `:515`、`try` `:523`）同模式），预检阶段失败也要清理；③`close()` 的 SIGKILL 后 `await exitPromise` 无二次超时（`acp-json-rpc-client.ts:216-217`），请求路径不得无限等待，必须给退出等待兜底或转受控异步收尾。**旧稿中的 `:534`、`:561-568`、`:2430-2457` 是 027a5de4 之前的行号，必须弃用。**
- **本 PR 不在 `resolveConnections` 直接用裸 `fetch` 发送 MCP `initialize`，也不承诺所有故障 8 秒内失败。** 该方法在创建 Attempt 前仅返回快照，没有真实员工调用上下文；开启“发送员工身份”的连接器只在 `resolveRuntimeConnection(..., { manifest, callContext })` 中获得 `X-DSH-WORK-VIEWER-*` 头。提前无身份探测若收到 401/403，不代表员工凭据无效，不能以 422 拦截合法 Run；管理端探测身份也不能代替员工授权。禁止通过虚构用户/Attempt 补头。
- 独立运行期快速失败另设实现门槛：在真实 Attempt/Manifest 与当前授权可用的阶段，复用与正式启动一致的连接解析及员工调用上下文；用合规 MCP transport（或完整实现 JSON/SSE、协议版本、会话 ID、initialized/关闭与 AbortSignal 清理）作带超时的预检，并说明失败时 Run/Attempt 如何收敛、是否占用 capacity。仅网络/协议不可达可按 503 归因；401/403 须区分凭据问题与员工身份拒绝，未能区分时不误报员工 Token 错。没有这条真实链路与 P1/P2 证据前，以 `failOnStartupError: true` 和现有 setup 超时为保护，不宣称 8 秒快速失败已交付。
- 不使用管理端 `last_checked_at` 为新运行跳过检查：重新检查后的 60 秒内仍可能发生故障。若另行采用成功预检的短缓存，键至少包含连接器完整配置/审批修订、凭据版本及真实调用身份/授权修订，并明确缓存期间故障不能满足绝对快速失败保证。
- 管理端“全部检查”当前**没有**并发上限：`CapabilityManagementView.vue` 的 `refreshHealth` 用无限制 `Promise.all` 并发探测全部连接器（按钮文案“全部检查”），任一失败即整体 reject、其余结果丢弃。本 PR 要新增并发上限 3（队列/`pLimit` 等），并改为 `Promise.allSettled` 展示逐项失败/部分成功；补“N 个连接器同时检查时最多 3 个在途”的组件测试；这是**待实现项**，不是现状。

### 5.6 管理端与契约

- `apps/admin-web/src/views/CapabilityManagementView.vue` 的启用确认文案改为真实行为：启用前会探测，失败保持停用（当前文案仍是“仅能力摘要仍与当前发现记录一致时才能重新启用”）。
- 契约同步（**v5 修订**：手写 OpenAPI 文档已删除）：在 `server/src/http/route-registration.test.ts` / `api-contract.test.ts` 中覆盖 `/connectors/mcp/status` 的 409/422/503 与连接器名，其余 401/403/404/500 差异在 PR 说明记录；`admin-web` 类型同步。
- `e2e/catalog/admin-platform.md` 的 `PF-MCP-01/03` 验收描述同步：启用失败不产生 healthy。
- 不改变 `McpScopePort` 的公开方法签名；只新增内部发现方法与 Adapter 配置，不为未交付的 `resolveConnections` 预检增加 `fetchImpl` 构造参数。

### 5.7 测试与验收

- `server/src/infrastructure/postgres/mcp-connector-governance.integration.test.ts`：
  - 更新现有“enable → healthy 无需探测”断言：该用例只断言启用后返回 healthy，**没有**“探测次数未增加”的显式断言（`inspectionCount` 断言在其它用例）。改造时补“启用前探测次数 +1、失败不写 healthy”的计数断言，否则“更新断言”会是空操作；
  - 新增探测失败 → 503、状态保持 disabled、健康记录 offline、审计 failed，远端恶意响应不透传；
  - 探测期间 disable/delete/端点或认证类型变化/凭据轮换/重新检查/批准变更 → 409，已提交的停用不被迟到启用覆盖；
  - 能力清单变化 → 409；
  - 不支持的 auth_type → 422 且消息含连接器名；status 非 enabled/disabled → 422；凭据 refs 为 missing/revoked 时启用返回 422/409 且不写 healthy；
  - 启用前管理探测不可达 → 从 `inspectMcpConnection` 入口起算、覆盖准备/目录/认证诊断/同步清理的 30s 端到端发现预算内以类型化失败结束；启用接口完成健康/审计写库后返回 503，不改变停用状态；用目录等待接近 30s 后又触发 `Internal error` 认证 ping、Worker 优雅关闭及临时目录清理的可控时钟/假进程测试验证响应时延与最终资源清理；补“预检阶段 `prepareMcpProcess`/`launch` 抛错也清理临时目录”“`close()` 退出等待有兜底、请求不无限等待”的测试。运行期 8 秒预检只有在独立安全契约和真实身份路径通过 P1/P2 验收后才列为实现项。
- `apps/admin-web/src/views/CapabilityManagementView.vue` 组件测试：并发上限 3、`Promise.allSettled` 下逐项失败/部分成功展示、启用失败不显示 healthy。
- `server/src/modules/runtime/runtime-adapter.test.ts` / `execution-capabilities.test.ts`：管理发现超时独立配置、类型化错误；真实员工身份下的运行期快速失败作为后续独立验收，不用裸无身份预检替代。
- `server/src/http/api-contract.test.ts` / `router-error-experience.test.ts`：状态接口 409/422/503。
- `e2e/admin-mcp-connector.integration.spec.ts`：启用失败 UI 与状态。
- 命令：

```text
pnpm --filter @dsh-work/server test:mcp:integration
pnpm --filter @dsh-work/server test:runtime
pnpm test:unit src/http
pnpm test:unit
pnpm test:e2e:mcp-admin
pnpm typecheck
pnpm lint
```

（`027a5de4` 起不再有 `test:m5:api` / `test:review:batch02:unit`；`api-contract`/`execution-capabilities` 等由根 `test:unit src/http` / `pnpm test:unit` 按文件名覆盖。）

- [ ] 启用必须探测；发现失败保持停用且 503 带连接器名、固定脱敏失败类别；探测期间状态/配置/审批变化返回 409，不覆盖并发停用；status 非 enabled/disabled 为 422；凭据 refs 为 missing/revoked 时不得写 healthy。
- [ ] 管理端“全部检查”实现并发上限 3、`Promise.allSettled` 逐项失败展示，并有组件测试证明最多 3 个在途。
- [ ] `user_oauth` 残留不能启用/执行，报 422 带连接器名；运营核对覆盖迁移 0057 曾自动置 healthy 的历史行。
- [ ] 启用时不可达：`inspectMcpConnection` 在其入口起算的 30 秒端到端发现 deadline 内结束；管理接口随后的健康/审计写库耗时独立监测后返回 503，连接器维持停用，不把 30 秒错误地宣称为整个 HTTP 响应的硬上限。认证诊断不额外叠加 10 秒、预检阶段临时目录清理、`close()` 退出等待有兜底且最终资源可核验；正式 Run 的 MCP 失败按当前 setup 上限收敛并留证。运行期约 8 秒快速失败是单独的安全契约与 P1/P2 验收门槛，未交付前不得宣称已解决全部 120 秒 `RUN_TIMEOUT`/capacity 占用。
- [ ] WK/SRM 运营验证通过：healthy、工具数、测试 Agent Run 成功。
- [ ] 管理端/契约测试/验收目录文案与行为一致。

## 6. 工作流 D：企业知识库父子库（P1）

### 6.1 现状与结论

- **现在不能建子库。** `external_knowledge_bases` 没有 `parent_id`；WeKnora 客户端建库只发 `name`/`description`/`type`/`embedding_model_id`（平台侧没有父子表达）；员工端列表、详情和对话选择器都是扁平的。
- **可以做平台级父子库。** 父库和子库在 WeKnora 中仍是各自独立的知识库；平台维护树，检索时把父库展开成“父库 + 当前用户可见的子库”的 WeKnora 知识库 ID 列表。**WeKnora 不需要改。**
- **本计划采用的规则（现状与规则已拆分到 2.5；出处按 §9.3 默认方案采纳，v11 起不再要求确认人签署）：**
  - 子库独立授权，父库授权不自动下放到子库；
  - 添加父库到对话时，检索父库及其当前用户可见的子库；
  - 最多 3 层（根库、子库、孙库）；
  - 子库必须与父库同 connection、同 scope（部门库或同一人的个人库）；
  - 父库有子库时不能直接删除；
  - 单次对话最多 20 个知识库（含展开后的子库）。

### 6.2 数据模型（迁移 `0150`）

`server/migrations/0150_knowledge_base_hierarchy.sql`（v8 改号：原 v6–v7 的 `0149` 已被上游 12-03-01 的 `0149_usage_terminals` 占用；本迁移**不修改** `runs`/`product_events` 的任何列）：

```sql
alter table external_knowledge_connections
  add column configuration_revision bigint not null default 1
    check (configuration_revision > 0);

alter table external_knowledge_bases
  add column parent_id text,
  add column deleting_previous_status text,
  add column deleting_connection_revision bigint,
  add column deleting_connection_base_url text,
  add column deleting_connection_fingerprint text,
  add column deleting_credential_ref text,
  add column deleting_credential_version bigint,
  add constraint external_knowledge_bases_deleting_previous_status_check
    check (deleting_previous_status is null or deleting_previous_status = 'active'),
  add constraint external_knowledge_bases_deleting_snapshot_check
    check ((status = 'deleting' and deleting_previous_status is not null
      and deleting_connection_revision is not null and deleting_connection_base_url is not null
      and deleting_connection_fingerprint is not null
      and deleting_credential_ref is not null and deleting_credential_version is not null)
      or (status <> 'deleting' and deleting_previous_status is null
      and deleting_connection_revision is null and deleting_connection_base_url is null
      and deleting_connection_fingerprint is null
      and deleting_credential_ref is null and deleting_credential_version is null)),
  add constraint external_knowledge_bases_deleting_credential_version_check
    check (deleting_credential_version is null or deleting_credential_version > 0),
  add constraint external_knowledge_bases_deleting_credential_ref_fk
    foreign key (tenant_id, deleting_credential_ref)
    references credential_refs (tenant_id, id),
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

alter table external_knowledge_bases
  drop constraint external_knowledge_bases_status_check,
  add constraint external_knowledge_bases_status_check
    check (status in ('active', 'deleted', 'unavailable', 'deleting'));
-- 生产前置核实（2026-12-02 已完成，证据 evidence/01～04）：
-- 1) status CHECK 真实名称 external_knowledge_bases_status_check，定义 active/deleted/unavailable（不含 deleting）；
-- 2) (tenant_id, id) 唯一约束存在：external_knowledge_bases_tenant_id_id_key（自引用 FK 可直接依赖）；
-- 3) 连接表共 16 列，无 configuration_revision；last_rerank_outcome/last_rerank_at 已存在，勿重复新增；
-- 4) owner_check (num_nonnulls(owner_department_id, owner_user_id)=1) 保留，与父子树不冲突；
-- 5) 生产账本 192 行（only_in_release=0 / only_in_ledger=50）；升级到 12-02-01（027a5de4）后为 199 行，
--    升级到 12-03-01（1588446，含上游 0149_usage_terminals）后为 200 行，本迁移 0150 后为 201 行。
-- 6) credential_refs (tenant_id, id) 唯一约束在仓库迁移 0001 已确认（复合 FK 目标存在）；生产侧按 §9.5 E-2 只读确认。
-- 6b) 上游 0149_usage_terminals 只给 product_events.terminal / runs.client_terminal 加可空列与 CHECK；本迁移不碰这两张表，无同表列冲突。
-- 7) deleting 只从 active 进入：deleting_previous_status 仅允许 active；若竞态中需降级，先清空 deleting_* 快照再置 unavailable，
--    不得把 unavailable 当作“删除前原状态”回填。
-- 8) deleting_connection_base_url 必须可按固定快照受控读取（应用层加密后入库，普通诊断只读 deleting_connection_fingerprint）；
--    不可只存 HMAC 摘要，否则无法用固定旧端点重试。fingerprint 建议存 SHA-256 hex 并加 char_length=64 CHECK。
-- 9) PostgresEncryptedCredentialStore.readBearerToken 当前只校验 algorithm 与 key_id、不返回/校验 version；需新增按版本校验的读取，
--    否则“占位前可按 deleting_credential_version 读取”无法验证。
-- 回滚验证：迁移执行器只前向、不提供 down；验证方式为一次性库“备份→执行 0150→旧代码读取/写入回归→恢复备份”，
-- 生产回滚前必须先执行限写门禁 SQL（确认无 parent_id 非空、无 deleting 行），不得声称“自动回滚”。
-- 删除占位只记录受管凭据引用/版本，不存明文或旧密文；进入占位前必须可按该版本读取凭据。
-- credential_ref 为空、仅由 WEKNORA_API_KEY 环境变量提供 Key 的连接，不得进入 deleting：
-- 先经受控迁入加密凭据并验证旧 Key 可恢复；否则保持原状态，报告阻断。
-- 占位期间禁止任何入口轮换/吊销/清除被固定的凭据版本，并禁止连接换址。
-- 草案只展示列与约束，迁移实施前须验证 credential_refs 的复合 FK 与既有生产数据；
-- 引用/版本列不等于可解密凭据，运行时必须验证当前密文版本与主密钥可读。
```

**生产数据与升级顺序（2026-12-02 回填）**：

- 生产知识库：10 个（5 `active` / 5 `deleted` / 0 `unavailable`）；个人库 **0**；部门库 10；有效授权 17 条；会话选择 50 条；引用 4 条。连接 1 行，`base_url` 于 2026-11-26 变更且未保存旧端点（因此更需本次 `deleting_connection_base_url` 快照）。
- **部署顺序（硬前置，v8 增加 12-03-01）**：① 先升级到 `v2026.12.02-01`（`027a5de4`）：迁移器按 `renamedMigrations` 把生产账本 `0136–0141` 重命名为 `0143–0148`，并应用上游 `0136–0142`（7 个），账本 192 → 199；② 再升级到 `v2026.12.03-01`（`1588446`）：应用上游 `0149_usage_terminals`（`product_events.terminal`、`runs.client_terminal`，可空列、向后兼容、幂等），账本 199 → 200；③ 最后发布含本计划 **`0150`** 的 D1 版本，账本 200 → 201；④ 每一步部署门禁都记录 `only_in_release=0`、`checksum NULL=0`、`only_in_ledger=50`（升级后重新核对清单）；⑤ `0150` 仍需一次性库预演、备份、限写门禁与回滚口径。12-03-01 的 Release 在 2026-12-03T00:42Z 尚未产出，上线前等待 Manual release 并核对 sha256（见 2.7）。
- **纠正**：`owner_check` 只要求每行恰好一个归属，子库仍继承同一归属，`0150` **保留**该约束；回填清单中“与父子树模型直接冲突”的判断不成立。`0143_personal_knowledge_bases.sql`（原 0136）在生产已应用（账本 2026-12-01 14:06:46Z），升级时只做版本重命名、不重复执行 SQL。

- `0150` 同时给 `external_knowledge_connections` 增加 `configuration_revision bigint not null default 1 check (configuration_revision > 0)`（已列在上方 SQL 草案）：管理端与部署配置修改地址/凭据（含轮换）时，必须在同一连接行事务中单调 `+1`；启动 `ensureBootstrap` 必须在同一事务/树锁中读取当时连接与知识库状态：**存在 `deleting` 占位时不提交换址/轮换并输出结构化告警，待对账收敛后再由下次启动或管理端完成**；无占位时才更新连接并将旧实例的 `active` 库置 `unavailable`，不能像现状那样先提交换址、再单独更新知识库（v7 核实：`ensureBootstrap` 现状是 `knowledge-connection.ts:62-76` 与 `:79-84` 两条独立语句、无事务；管理端 `updateConnection`（方法 `:174-243`）已在 `postgres-knowledge-admin-service.ts:194-238` 的单事务内轮换凭据并改库，D1 是在其中加占位守卫与 revision）；即使客户端读取到旧 `updated_at`，也不能把它当修订值。`deleting_connection_revision` 固定占位时的连接修订；`deleting_connection_base_url` 仅在受控删除/对账服务读取固定旧端点，绝不出现在普通列表、HTTP 错误、健康记录或审计详情；作为可能包含内部地址的敏感配置数据**必须可受控读取**：用现有加密凭据存储/应用层加密后入库（禁止明文），普通诊断只读 `deleting_connection_fingerprint`（建议 SHA-256 hex 并加长度 CHECK）；**不能只存 HMAC 而丢掉可读取的旧端点**，否则无法用固定旧实例重试。`deleting_credential_ref`/`deleting_credential_version` 固定受管凭据引用和版本，并以复合 FK 保证引用存在（`credential_refs (tenant_id, id)` 唯一约束已在仓库迁移 `0001` 确认；生产侧随 `0150` 单独评审只读确认）；**FK 不保证密文可解密或版本未被覆盖**，每次进入占位与重试均须实际核对版本且安全读取。生产只读证据（`evidence/04`）已显示连接行 `credential_ref = credential-weknora-api-key`，即生产当前使用**受管凭据**而非 env-only；仍须核实该引用在 `credential_secrets` 的当前版本可由主密钥解密、与 `0150` 快照口径一致。不保存明文或旧密文，版本不可读则不能进入占位。**删除占位期间禁止连接换址/凭据轮换**：管理端与部署配置的地址/凭据变更在存在 `deleting` 行时分别返回 409 或跳过变更并告警，待对账收敛后再允许；这只在**可按固定引用/版本读取受管凭据**时成立：当前 `PostgresEncryptedCredentialStore.rotate()`（`postgres-encrypted-credential-store.ts:51-65`）会覆盖旧密文并 `version + 1`，无法找回旧 Key；当 `credential_ref IS NULL` 时 `knowledge-connection.ts:135-145` 的 `apiKey()` 回退到部署 `apiKey`，`ensureBootstrap:60` 仅把部署 Key 末四位作为 hint 保存，`client()` 随重启读取当前 `WEKNORA_API_KEY`，即使跳过连接行更新也可能悄悄改用新 Key（相同末四位也无法识别）。因此进入 `deleting` 前，部署 Key 连接须先经审批迁入现有加密凭据存储、以确定版本验证当前 Key 可读并通过受控健康检查；不迁入则删除返回明确阻断，不标 `deleting`、不调用对端。env-only 规则保留给其他部署配置 Key 的环境；生产当前连接已用受管凭据（`evidence/04`），须按 `0150` 单独评审再次只读确认 `credential_secrets` 的版本与可解密性。删除期间所有管理/部署/独立凭据轮换及吊销路径必须在同一锁边界拒绝对该引用版本的改变；启动时若发现部署配置漂移，不得把新 Key 配旧地址用于对账，按固定凭据读取失败处理并告警、等待人工恢复；不能保证固定旧 Key 可恢复时保持 `deleting`，不得自动重试或宣称可收敛。只有通过上述前置门禁，才可使用固定客户端重试；不承诺“换址后仍能自动重试旧实例”。凭据版本须与连接修订同步绑定。`deleting_previous_status`/revision/base_url/fingerprint/credential_ref/credential_version 只在进入 `deleting` 时同事务填入，在最终 `deleted`、恢复 `active` 或降级 `unavailable`（后者先清空快照，不是回填原状态）时同事务清空；CHECK 确保占位与快照成组存在。生产只读核实连接表及凭据版本的实际 schema，不能以缺乏持久修订与可读凭据版本的占位状态上线。

- **迁移前置核实（2026-12-02 已生产只读完成，硬前置不再待核）**：
  - `status` CHECK 真实名称 `external_knowledge_bases_status_check`、定义 `active/deleted/unavailable`（不含 `deleting`）；`(tenant_id, id)` 唯一约束 `external_knowledge_bases_tenant_id_id_key` 存在；连接表 16 列且无 `configuration_revision`；`last_rerank_*` 已存在。`0150` 可直接按名 `drop constraint external_knowledge_bases_status_check`，禁止改用 `drop constraint if exists` 掩盖（旧 CHECK 残留会导致写入 `deleting` 在运行期失败）。
  - 生产 schema 受 `docs/release/migration-ledger-deviation-2026-11-24.md` 记录的账本偏离影响（多 50 条 dev 迁移，版本 `0082_…`–`0131_…`）：迁移执行器按版本整体跳过已记录版本，生产实际表结构可能来自 dev 时期，不能只按仓库迁移推断（不要把它表述为“`if not exists` 被跳过”这一具体机制）。**账本口径已核实**：192 行、`only_in_release=0`、`only_in_ledger=50`；0082–0131 区间 100 行 = 50 个 release 版本 + 50 个 dev 版本，“50”指 `only_in_ledger`。
  - 新增迁移属于“release 迁移文件集合与已部署版本不一致”，按该偏离记录 §3 的要求在 PR 附生产只读证据（§9.5 E-2）与一次性库执行记录，由开发者自审并记录；不再另设评审会。
  - 更新部署手册（v8 修正）：**§12.2 在 12-03-01 已记录 12-02-01 的账本重命名与 0136–0148 兼容性，并新增 0149 迁移说明（正文只写编号与功能，未出现文件名 `0149_usage_terminals`）与示例版本**；D1 只需在该段**追加 `0150`**（新增父子/删除快照/连接修订列并扩 CHECK，旧代码对既有状态的**读取**向前兼容；但一旦出现 `deleting`，旧代码 `status <> 'deleted'` 的管理列表/写路径可能误处理，回滚前必须清空占位并限写；`deleting` 是删除占位而非破坏性迁移），并补迁移窗口说明（`ADD CONSTRAINT`/`DROP CONSTRAINT` 的锁级别与预计时长、备份步骤、失败回退）；§8.1–§8.4 由 B 恢复后复用其预检/回滚说明；如需新章节使用 **12.6**（12.4＝RP-S3、12.5＝A），并更新手册头部“更新时间”行（当前仍为 2026-11-27，未反映 12-03 的 0149 内容；见 2.7）。
  - 更新 `docs/design/data-model.md`：`parent_id`、删除原状态/连接修订/受控旧端点/地址摘要/受管凭据引用与版本列、连接 `configuration_revision`、`deleting` 状态与自引用关系；同时补齐当前迁移清单漂移（v8 核实：现有清单止于 **0132**，12-03-01 已含 `0133–0149`（其中 `0149_usage_terminals` 给 `product_events`/`runs` 加终端列，上游已在 data-model 表格说明），加上本计划 `0150`，**0133–0150 共 18 个版本都要登记**；迁移文件存在重复前缀 0039，按完整文件名为版本，不要按文件数推编号）。
- 同一迁移 `0150` 中将知识库 `status` CHECK 扩充为 `active/deleted/unavailable/deleting`：`deleting` 是外部删除期间的持久占位，不能让父库把它当作已删叶子，也不能允许新的子库挂入；普通管理列表、`requireBase` 与员工端可操作视图均排除 deleting，仅受控对账入口可读该状态，检索仍只取 active。现有 `status <> 'deleted'` 查询须逐个核查（已知：`postgres-knowledge-admin-service.ts:357` 管理列表、`:597` `requireBase`），`status = 'active'` 过滤（含 `postgres-knowledge-base-service.ts:358/:407` 等）也要确认不会把 deleting 当可操作对象；不得使删除占位库可恢复或可再次删除。迁移前知识库全部 `parent_id = null`，即根库；不迁移、不回填已有行。
- **`deleting` 的代码影响面（必须逐项改，不能只改 SQL）**：服务端 `KnowledgeAdminBase.status` 联合类型、前端 `apps/*/types/knowledge.ts` 的状态联合与标签渲染、管理端列表/“需要处理”/筛选（仅受控对账视图可见）、`deleteBase`（不得对 `deleting` 再次调用 WeKnora 删除）与 `restoreBase`（不得把 `deleting` 恢复为 `active`）、连接状态翻转逻辑（不得误改 `deleting`）。`deleting` 的收敛只能通过受控对账/重试入口完成。
- **删除占位期间连接及凭据守卫（实现任务）**：`postgres-knowledge-admin-service.updateConnection`、`knowledge-connection.ensureBootstrap` 及独立凭据轮换/吊销入口在检测到本租户存在 `status='deleting'` 时：管理端返回 409“请先完成删除对账”；启动不得提交新地址/凭据，保持原连接并输出结构化告警；受管凭据版本不得覆盖、吊销或失去解密能力。守卫必须与连接修订 `+1`、凭据版本检查在同一锁/事务边界判断，避免“先检查后换址/轮换”竞态。**v7 新增两项实现要求**：①`PostgresEncryptedCredentialStore.readBearerToken`（`postgres-encrypted-credential-store.ts:67-85`）当前只校验 `algorithm` 与 `key_id`、不读取也不校验 `version`，无法验证“按 `deleting_credential_version` 仍可读”；须新增按版本校验的读取（版本与快照不一致即拒绝）或先查 `credential_secrets.version` 再比较，并补“版本被轮换后占位重试被拒/告警”的测试。②新增复合 FK 是最后防线：`credential_refs` 仍有其他删除路径（MCP Connector 删除在 `postgres-mcp-connector-service.ts:326-336` 执行 `delete from credential_refs`），一旦删除的引用被 `deleting` 库固定，FK 会让该删除以数据库错误失败；须逐路径审计并把 FK 违例映射为可读的 409/422（不能落 500），同时确认知识库凭据引用（`credential-weknora-api-key`）不在这些删除路径中。尤其 `credential_ref IS NULL` 的部署 env Key 不能只凭末四位 hint 推断未轮换：先迁入受管存储并验证，再允许删除；重启发现 env 漂移时对账不得使用漂移后的 Key。补“删除中换址被拒/跳过”“各凭据入口轮换/吊销被拒”“env-only 未迁入删除被阻断”“重启及相同末四位不同 Key 不误重试”“credential_refs 删除路径 FK 违例映射”的测试。
- **存量 `unavailable` 库删除规则**：换址只把 `active` 置 `unavailable` 且不保存旧端点，因此对存量 `unavailable` 库原则上**不进入 `deleting`**、不自动调用对端：在可用的当前连接修订与受管凭据下也不能恢复旧实例位置。平台管理员先经独立受控对账确认“原实例已清理/该库已不存在”并记录确认人、证据，才在树锁内直接标 `deleted`；无法确认则保持 `unavailable` 待人工，不得为了占位而伪造旧端点或仅凭新连接 404 宣称删除。若确有可验证的旧端点及凭据版本、需走受控重试，须先另行评审旧实例快照方案。
- **迁移执行/回滚验证**：生产 `0150` 按 §9.5 E-2 取证并记录一次性库执行输出；回滚验证按上方 SQL 注释口径（备份→执行→旧代码读写回归→恢复备份），生产回滚前执行限写门禁 SQL（`parent_id is not null` 行数 = 0、`status='deleting'` 行数 = 0）；不提供 down 迁移，不宣称自动回滚。
- 自引用只允许同租户；同连接/同 scope/同归属由服务层校验（FK 不带 connection）。
- 不新增 `depth` 列；层数用递归查询/服务层计算，最多 3 层。
- **迁移向前兼容不等于业务写入可安全回滚**：旧代码不读 `parent_id`、连接 revision 与删除快照，新列可保留、已存 WeKnora 数据不因回滚直接丢失；但旧版删除、修改归属和个人转部门不检查树关系，且旧版 `status <> 'deleted'` 查询可能把 `deleting` 暴露为可操作对象。若 D 上线后已有父子关系或尚存 `deleting`，回滚旧代码前必须收敛删除占位并限制知识库创建/删除/改归属/转换等写入口（或先恢复到无父子关系并验证），不可直接声称读取/写入均安全。发布前明确可操作的限写/恢复步骤和验收证据。

### 6.3 服务端规则

**树写入的统一并发边界**：创建根库/子库、移动、员工与管理员删除、管理员修改归属及个人转部门，都可能改变树的不变量；所有入口使用同一租户级 advisory transaction lock（固定锁顺序：先树锁，再锁连接行，再按 id 锁涉及的库行；所有参与连接换址/凭据轮换的入口也遵守同一顺序），在事务内读取真实祖先/子树、状态、scope 与 owner 并复核；没有父库的新建根库同样要纳入，不可仅在子库分支检查。对远端 WeKnora 建库先固定当时连接 ID、规范化地址、单调 `configuration_revision`、凭据引用及版本（env-only 无受管版本时固定 Key 的受控指纹，不记录 Key 明文）与本次固定客户端；外部调用后在短事务中复核该快照与当前连接一致，**即使是根库也必须复核**。连接换址事务先把当时 `active` 库标为 `unavailable`，不能自动覆盖随后插入的旧实例库，故修订不一致时禁止插入 `active`，用建库时的旧客户端尝试删除旧实例新建库；补偿结果未知则登记受控孤库对账任务，不能用已切换的新客户端清理或把库 ID 当成新实例有效 ID。连接停用、受管凭据版本轮换、env-only Key 指纹变化或嵌入模型变化也按固定配置快照变化拒绝本次建库提交；不得仅因地址未变就允许提交。外部 WeKnora 调用不置于长事务内：删除先在受树锁保护的短事务中确认叶子并将本库标为 `deleting`（封锁后续挂接），同时固定本次删除所用连接地址及连接配置 revision（使用 `0150` 新增的单调 `configuration_revision`；同时固定可读的受管凭据引用/版本并由 6.2 守卫禁止覆盖或吊销，凭据仅来自部署 env 且未迁入受管存储时拒绝进入占位；不得把凭据明文写入审计/诊断）；再使用该次固定的受控客户端调用 WeKnora 删除。仅固定旧实例的删除成功或该旧实例返回**明确的对象不存在契约**（核对响应体/错误码，而非任意 404）时在树锁下收敛为 `deleted`；存量 `unavailable` 库无可信旧端点/凭据，不进入本删除占位流程，仅由平台管理员按 6.2 的人工证据路径收敛；对端其他失败时，先确认固定旧实例中该库是否仍存在并比较当前连接地址/修订：只有旧库确定仍存在且修订未变才恢复为 `active`（`deleting` 只从 `active` 进入，`deleting_previous_status` 仅允许 `active`；若在竞态中连接已换址且确认旧库仍存在，则收敛为 `unavailable` 并留证——这不是恢复原状态，须先清空全部 `deleting_*` 快照），修订已变则不得把旧实例库恢复成新连接下的 `active`；若已从固定旧实例证实删除失败且库仍存在，才收敛为 `unavailable` 并留证，超时或无法确认旧实例外部效果时不论修订是否变化都维持 `deleting` 占位等待受控对账；仅凭新端点的 404 不能证明旧实例已经删除。连接配置的管理端换址与 `ensureBootstrap` 启动换址均须纳入一致的连接修订与树锁/CAS 边界，并在存在 `deleting` 时按 6.2 的守卫拒绝/跳过，不得只把 `active` 置 `unavailable` 后漏掉占位库。进程在两步间崩溃时，必须有**可交付的对账入口**：只读诊断脚本 `scripts/ops/knowledge-deleting-reconcile.sql`（列出 `deleting` 库、父/子关系、固定连接修订/受管凭据引用与版本的数据库匹配状态（凭据是否可解密须由受控服务实际验证并只输出布尔结果）、当前连接是否相同、最后审计与建议动作；另列存量 `unavailable` 待人工核实，不泄露端点和 Key）+ 管理端受控 `POST /api/admin/v1/knowledge/bases/:id/reconcile`（仅平台管理员，审计；连接修订未变时按固定旧实例的存在性恢复或重试删除；换址后外部效果未确认时保持 `deleting`、不得对新实例盲重试，受控核实旧实例仍存在才能置为 `unavailable`，确认已删除才能置为 `deleted`；若旧实例不可访问，保留占位与人工待办，不能凭当前端点的结果猜测旧实例状态）。外部已删除但本地未收敛为 `deleted` 时不得盲目恢复为 active，不能把已标 `deleting` 但对端未删除的库当作完成。旧版代码在 `deleting` 未收敛前也不得回滚写入。创建先完成对端建库，再在树锁及连接行锁内复核固定连接快照、当前员工/管理员权限、员工部门成员关系及父库管理资格和树约束，全部满足才插入；任一复核失败用固定旧客户端补偿删除，失败或结果未知登记受控孤库对账任务。仅做“调用 WeKnora 前检查子库数”有 TOCTOU，不能保证树完整。已删除父库不允许仍有活动后代；移动/创建不得挂到正在删除或 unavailable 的父库。对管理员归属转换也要在锁内检查有无父子关系。

**创建子库**（`PostgresKnowledgeBaseService.create`，`POST /knowledge-bases` 增加 `parentId`）：

- 父库必须 `status='active'`、当前用户可见且 `requireManage(parent,'bases')` 通过；否则 403/404。
- 父库与子库必须同 `connection_id`、同 scope：
  - 部门父库：子库 `owner_department_id` 默认继承父库；显式传入必须相等；创建人必须是该部门成员；
  - 个人父库：子库 `owner_user_id = 当前用户`，不能指定部门；个人库的子库只允许**员工端本人**创建/移动，管理端不创建、移动或删除个人库树中的节点（见 6.5）。保留既有的平台管理员查看个人库及将**无父子关系**的个人库显式转部门库的入口，不把“不管理个人库树”扩展为隐藏全部个人库。
- 父库**真实深度**必须 `< 2`（根 0、子 1、孙 2），否则 422“子库最多 3 层”。层数按真实 `parent_id` 链计算，不受当前用户可见性影响；视图区分 `depth`（可见链长度，仅展示）与 `trueDepth`/`canCreateChild`（真实深度与可否建子库），前端只能用后者决定是否显示“新建子库”，避免隐藏祖先时按钮错误出现。
- 子库在 WeKnora 中仍按现有方式新建独立知识库；平台插入时写 `parent_id`。
- 子库按现有规则生成自己的默认授权（部门库授给归属部门，默认含下级；个人库无授权），**不继承父库授权**。
- 员工及管理端**建根库/建子库共用提交边界**：远端创建前先校验当前身份/权限与（有父库时）父库，并固定连接 ID、地址、`configuration_revision`、受管凭据引用/版本（env-only 连接固定当前 Key 的受控指纹并在提交前核对）、嵌入模型及用于创建的原客户端；远端完成后在持有统一树锁、连接行锁及所涉库行锁的短事务内重验这些配置快照、操作者当前有效身份及 `knowledge:bases`/管理模块写权限、员工归属部门现任成员关系、父库当前可见性与 `requireManage(parent,'bases')` 资格、父库状态/归属/深度；根库虽无父库仍须重验连接和身份/归属资格。权限撤销或换址先提交时不得继续插入/授权；如提交先取得栅栏，后续撤权按现有规则生效。不得在持锁期间执行远端调用；事务失败只用**创建时原客户端**补偿删除新建外部库，补偿失败或效果不明记受控孤库对账任务，不默默留下孤库，也不向已换址的新实例发送旧 ID。需明确授权写入口与提交复核的先后及锁顺序，测试不得只在远端调用前断言权限。
- 审计 `knowledge.base.create` 详情带父库名称。

**移动**（新增 `POST /knowledge-bases/:knowledgeBaseId/move`，body `{ parentId: string | null }`）：

- `parentId: null` = 设为顶级库；字符串 = 移到目标父库下。
- 需要 `knowledge:bases`，且 `requireManage(当前库)` 与 `requireManage(目标父库)` 都通过。
- 目标父库不能是当前库或当前库的后代；同 connection/scope/owner；移动后整棵子树深度不超过 3 层。
- 与创建、两端删除及管理员归属/转换共用 `pg_advisory_xact_lock(hashtextextended('knowledge-tree:' || tenantId, 0))` 串行化同租户树变更；按统一顺序锁连接行、再按 id 顺序 `FOR UPDATE` 涉及的库行，在锁内重验操作者当前 `knowledge:bases`/管理模块写权限、员工现任部门成员及对当前库/目标父库的 `requireManage` 资格，并重算祖先/子树深度。等待树锁期间若撤权已提交，应拒绝移动而不是沿用事务前检查；只锁当前库与目标父库两行不足以覆盖其它写入口。
- 审计 `knowledge.base.move`。

**删除**（`remove` / 管理端 `deleteBase`）：

- 在统一树锁内存在任何 `status <> 'deleted'` 的直接子库时返回 409：“该知识库下还有 N 个子库，请先删除或移出子库”；不调用 WeKnora 删除。包含 `unavailable` 子库，避免连接恢复后出现孤儿。检查与状态占位必须原子完成，不能在调用 WeKnora 前做无锁检查。
- 只允许删叶子；不级联删除。员工 `remove` 与管理端 `deleteBase` 必须走同一树写入/外部删除收敛规则。

**可见范围与列表**：

- 子库按自己的 `external_knowledge_base_grants` 可见，父库授权不下放。
- D1 可见性字段只表达树的展示/管理，不宣称检索已展开；`includedCount` 和“包含子库”检索语义属于 D2。`KnowledgeBaseView` 增加：`parentId`（仅上级可见时返回）、`parentName`、`hasHiddenParent`、`ancestors`（可见祖先）、`depth`（可见链长度，仅展示）、`trueDepth`（真实深度）、`canCreateChild`（服务端按真实深度与 `requireManage` 计算）、`visibleChildCount`（当前用户可见的直接子库数）；`includedCount`（自身 + 全部可见后代数）仅在 D2 启用检索展开时提供。
- 员工端列表只显示“根库”和“上级不可见的子库”；后者作为顶层展示并标“上级库不可见”，避免泄露隐藏父库名称。
- 详情页显示可见祖先面包屑；父库详情有“子库”页签，列出当前用户可见的子库。

### 6.4 会话选择与检索展开

> **v8 基线提醒**：D2 的 `postgres-run-repository.ts`（`createRun` 已加 `client_terminal` 写入）、`dsh-prompt-rendering.ts`（#213 已加“回答排版”段）、`runtime-adapter.test.ts`（已加排版用例）在 12-03-01 有改动；D2 的引用写入与提示词补充必须基于 `1588446` 追加，行号按符号重取（见 2.7）。

- **以下 6.4 的检索展开、归一化、20 库展开上限、截断与工具名范围均属于 D2；D1 不执行这些行为，也不展示已包含子库的承诺。** `session_knowledge_bases` 仍只保存用户选择的根/子库 ID；D2 保存前做归一化：只有**当前用户可见且实际选中**的祖先覆盖后代时才只保留祖先。归一化会丢弃对后代的显式选择；若之后失去父库权限，该选择整棵跳过，即使用户还能查看子库也须重新单独选择，不能悄悄沿原父库选择检索子库。**用户可见性**：输入区/详情必须提示“父库已不可见，已跳过其子库，请重新选择”，不能静默改变检索范围；隐藏祖先下的子库展示“上级库不可见”时不得泄露父库名称。
- 新增共享递归 helper（如 `expandKnowledgeTreeSql`）：按选中根展开自身 + 全部 `status='active'` 后代，并过滤 `visibleBaseIdsSql`；返回 `{ rootId, id, externalId, name, depth }`。
- 添加时按展开后的可见总数校验 `maxSessionKnowledgeBases = 20`；超过则 422：“选择的知识库及其可见子库共 N 个，超过单次对话 20 个上限，请改选子库”。
- 会话读取返回 `includedCount`（包含父库自身），前端 chip 的“含 N 个可见子库”取 `includedCount - 1`；不得把自身也计入子库数。
- 执行前检索与 `knowledge_search` 工具使用同一展开规则；父库自身也参与检索。**检索开始时的展开结果不是结果交付的永久授权**：WeKnora 搜索与文档元数据返回后、把任何摘录注入 Manifest/模型上下文、返回 `knowledge_search` 工具结果或写入 `run_knowledge_citations` 前，再按当前员工与 Agent 的 `knowledge:view`、连接状态、当前根库选择和每个命中子库的 `visibleBaseIdsSql`/`status`/归属逐项复核，并按同一实时的 20 个稳定排序上限剔除不在范围内的命中；全失权时按现有 skipped/不可用语义收敛，不能把预检时的旧片段/引用交给模型。工具引用写入与响应须使用同一份复核后的命中集合；**提交/交付边界待安全裁决，不得仅靠 SERIALIZABLE 宣称撤权后不交付**：执行前检索写引用（`postgres-run-repository.ts` 的 `createAttemptWithinTransaction`，由 `createAttempt` 调用）与 `knowledge_search` 写引用（`weknora-knowledge-provider.ts` 的 `appendToolCitations`）仍须在同一事务复核并写入；`SERIALIZABLE` 可防部分冲突，却允许“读取授权的 T1 → 撤权 T2”的合法串行顺序，不能保证 T2 已提交时 T1 不再向 DSH 交付旧片段。D2 开工前须选定并验证共享交付栅栏：所有会改变员工/Agent `knowledge:view`、部门成员/授权、知识库 grant/status/owner、连接状态及会话选择的写入口，与最终引用提交和摘录交给 Manifest/工具桥的入口，采用同一明确的锁顺序或单调授权修订协议；交付方在栅栏内复核并将**同一份**片段/引用交给下游，撤权提交与交付有可验证的先后关系。远端搜索不持锁；若短事务无法覆盖真正的 DSH handoff，必须先实现可证明的受控交付确认/协议或收窄保证与验收，不能以 SQL 提交冒充交付。授权变更入口未全部纳入栅栏、无法定义交付线性化点或实际 handoff 失败时，D2 不得发布“撤权后不再交付”的能力。运行中已合法交给模型的旧内容无法撤回；之后的工具检索必须再走新栅栏。
- 若选中的根库对当前用户不可见，整棵子树跳过并提示“你已无权查看”；如果只是某个子库不可见，该子库跳过，父库和其他可见子库照常检索。
- 如果选择后新增子库或授权变化导致展开超过 20 个：在**每次实际检索时**按稳定树顺序取前 20 个，并明确固定排序键（根的选择次序、同层创建时间/id）；不仅执行前检索，`knowledge_search` 每次调用也要实时复核同一 20 个范围与截断状态。即使重新排序导致某个先前已检索的子库本次不在前 20 个，也不得在工具调用中继续用旧快照绕过当前上限。
- **截断实现定案（本修订采用方案 A）**：
  - 执行前检索的截断结果写入新 Manifest **顶层字段 `knowledge_truncated`**（与现有 `knowledge_status`/`knowledge_skipped_bases` 同级；`knowledge_context` 是知识片段数组，不是承载该标记的对象），**只对之后的 Attempt 生效**；不得改写已生成的不可变 Manifest。v7 核实：`runtime-manifest.schema.json` 的**根对象** `additionalProperties: false`（`:1099`；`knowledge_context` 的 item schema 也是 `additionalProperties: false`，`:382`），必须在根 `properties` 新增该字段并更新 `runtime-manifest-schema.test.ts`；`docs/development/internal-ports.md:43` 已登记 `knowledge_*` 字段，也要同步。
  - 工具在 Attempt 期间首次发生截断时，除工具结果向模型说明外，还须在**现有同一 Run 的串行事件写入链**中记录不含库名的 `knowledge.scope.truncated` 事件（扩展 `RuntimeEventType` 与投影，合法 `attempt_id`，序号由现有 writer 分配、不得自行分配）。v7 核实：`record()` 目前仅排队并吞落库异常（`run-event-recorder.ts:64-70`），`flush()` 等待已吞错的 Promise（`:38-40`），不等于持久化成功；本方案要求工具桥得到“该事件已成功落库”的可等待确认，并保证确认发生在 `assistant.completed` 页脚生成前。**确认 API 不能只加在 recorder 内部**：事件经 `attempt-scheduler.ts:212` 的 subscribe → `events.record` 入链，工具 handler 在 `dsh-acp-runtime-adapter.ts:637-638` 经 `platform-tool-bridge.ts` 注入，需把“记录并等待确认”的句柄从调度/recorder 接到 tool handler（或由 adapter 提供受控回调），否则工具侧无法等待。事件写入失败时 fail-closed：不得把已截断结果作为正常成功工具结果交给模型；工具调用明确失败并留结构化诊断，同时由平台在既有 Run/Attempt 失败收敛链路结束该 Attempt（或在回答提交前以可靠持久化标记补记截断），不得仅返回普通工具错误后让 DSH 继续生成不带提示的成功回答，也不能伪造 `knowledge.scope.truncated` 已落库。
  - 页脚判据：优先本 Run **已确认落库**的 `knowledge.scope.truncated` 事件，其次 Manifest `knowledge_truncated`；两者都不满足则不显示截断提示，只有上述事件与工具结果一致时才可认为运行中截断提示闭环。
  - 若工具桥无法按上述顺序确认并提交，不得直接向 `run_events` 自分配序号，也不得自造第二套事件写入；降级为“Manifest 字段 + 工具结果提示”，但运行中新增子库首次导致截断且 Manifest 未标记时，不得向模型返回截断后的正常成功结果，须让工具明确失败并按既有 Run/Attempt 失败收敛链路阻止无提示回答提交；在 PR 中说明功能降级与受影响验收，不得声称方案 A 页脚已交付。
  - 接线清单：`KnowledgeResolution`、`AttemptDispatcher`、`attempt-scheduler.ts`（事件 subscribe/recorder 链路）、`dsh-acp-runtime-adapter.ts`（tool handler 注入与事件确认回调）、`platform-tool-bridge.ts`、`runtime-types.ts`（`RuntimeEventType`）、`manifest-compiler.ts`、`platform-tool-contracts.ts`、`weknora-knowledge-provider.ts`（`appendToolCitations`/`addCitationFooter`）、`postgres-run-repository.ts`（执行前引用插入）、`run-event-recorder.ts` 的可等待事件持久化确认、页脚生成路径（`run-event-recorder.ts:130-133` 调用 `addCitationFooter`；`server/src/domain/citation-footer.ts` 唯一导出的函数是 `stripCitationFooters`（其余为页脚常量），不要误改该文件）、`RuntimeEventType` 对应投影（`postgres-conversation-repository.ts` 的 `mapSteps`/`eventTitle`/`eventStepStatus`、SSE 序列化），以及 `docs/development/run-event.schema.json`（封闭 enum；v7 核实：schema 的 `event_type` enum 含 `tool.requested`/`artifact.created`（`:19`/`:25`），而 `RuntimeEventType`（`runtime-types.ts:14-26`）缺少这两个值，现有不一致需一并处理）、`runtime-manifest.schema.json`、`internal-ports.md` 与对应 schema/contract 测试。
  - 页脚提示“本次选择的知识库及其子库超过 20 个，部分知识库未检索”。不得只截断执行前检索，而让工具随后搜索全部子库。
- `knowledge_search` 的 `knowledgeBaseNames` 允许父库名或子库名：仅允许本会话已选可见根的可见展开范围内名称；父库名展开其可见子树，子库名检索该子库及其可见后代；同名库须明确拒绝歧义并仅提示当前用户可见范围内的名称或 ID，不能因名称相同扩大检索或泄露隐藏库。提示词补充“指定父库会包含其可见子库”，每次调用仍按员工/Agent 授权、当前子库授权与 20 个上限实时复核。

### 6.5 API 与契约

**员工端**

- `POST /api/workbench/v1/knowledge-bases`：请求增加可选 `parentId: string`。
- 新增 `POST /api/workbench/v1/knowledge-bases/:knowledgeBaseId/move`：`{ parentId: string | null }`。
- D1 的 `KnowledgeBase` 增加树形展示字段；D2 才增加 `includedCount` 等真实展开数量字段及其前端提示，避免 D1 把展示字段误用为检索范围。
- 错误：422 `invalid_request`（深度/scope/超过 20）；409 `state_conflict`（删除有子库/移动成环/父库状态变化）；403/404 沿用现有权限/不可见语义。

**管理端**

- `POST /api/admin/v1/knowledge/bases`：请求增加可选 `parentId`。
- 新增 `POST /api/admin/v1/knowledge/bases/:knowledgeBaseId/move`。
- `KnowledgeAdminBase` 增加 `parentId`/`parentName`/`depth`/`trueDepth`/`childCount`，状态联合类型补 `deleting`。
- `PATCH /bases/:knowledgeBaseId`（现路由参数名）保持“修改归属”语义，不混入移动。
- **管理端只维护部门库树，保留既有平台管理员个人库治理例外**：`createBase` 只能在部门父库下建部门子库；不能给个人库建子库，`parentId` 指向个人库时按不可见返回 404/403；普通模块管理员列表不返回个人库，平台管理员仍可在独立“个人库（只读/治理）”视图看到个人库及所有者，用于现有无父子关系个人库的显式转部门、必要的既有删除/恢复治理和审计。个人库的父子关系仅员工端本人创建/移动，管理端不得移动、创建或删除个人库树的节点；个人库有父子关系时管理端删除/转换均 409，提示员工本人先移出子库/解除关系。该例外须与 `feature-rules.md` §11 现有“个人库仅平台管理员可见、可转部门”保持一致；如后续决定下线转换，另走产品裁决并同时更新 API/前端/规则，不能只隐藏列表。
- `deleteBase` 有子库时 409；`updateOwner`（`convertToDepartment` 是其布尔参数，**不是独立接口**）在库有父库或子库时 409：“请先解除父子关系（移出子库或设为顶级）”；避免跨部门/个人与部门混合的树。管理端 `move` 同样只接受部门库。
- 对存量 `unavailable` 库的删除：不得用当前（新）连接调用对端删除，也不得把新端点 404 当删除证明；无可信旧端点/旧凭据时**不进入 `deleting`**，仅平台管理员在独立受控人工对账确认旧实例结果后按树锁标 `deleted`；无法确认则继续 `unavailable`（见 6.2/6.3）。
- 管理端连接变更：存在 `deleting` 占位时 `PUT /api/admin/v1/knowledge/connection` 返回 409“请先完成删除对账”，不得在删除期间换址/轮换凭据；reconcile 收敛后再允许。
- 新增受控 `POST /api/admin/v1/knowledge/bases/:id/reconcile`：仅平台管理员，审计，用于 `deleting` 占位的对账收敛；同一受控入口可处理存量 `unavailable`，但必须显式提交旧实例外部效果证据并由管理员确认后才可在树锁内置 `deleted`，不能调用当前连接猜测，不提供直接改状态的通用接口（见 6.2/6.3）。
- 管理端普通列表排除 `deleting`；平台管理员的个人库治理视图保留无树个人库的转换入口，但个人库树节点只读且不提供移动/删除。受控对账入口（平台管理员按 `status=deleting` 筛选，包括个人库占位）可只读查看固定连接修订与当前配置是否变化并触发 reconcile，不提供直接改状态/普通删除/恢复操作。

**文档**

- 契约与类型同步（**v5 修订**：手写 OpenAPI 文档已删除）：D1 在 `server/src/http/route-registration.test.ts` / `api-contract.test.ts` 覆盖知识库 `parentId`/`move`/`reconcile`、`deleting`、`trueDepth`/`canCreateChild` 及直选库语义；D2 再覆盖 `includedCount`、父库展开和截断字段；同步 `apps/workbench-web`、`apps/admin-web` 类型。不再维护 `openapi-*.json`。
- 更新 `docs/development/feature-rules.md` 第 11 节，新增“平台级父子库”规则（含“管理端只管理部门库树”、删除占位与删除中禁止换址）；同时检查 `docs/development/overview.md` §10 是否需登记平台级父子库边界与 D2 交付栅栏限制。
- 更新 `docs/design/data-model.md`（`parent_id`、`deleting` 连接/受管凭据版本快照、连接修订、自引用关系、迁移清单）与部署手册迁移段落（见 6.2）。
- 更新 `docs/development/agent-design-standard.md` 要求的相关记录：`knowledge_search` 工具契约、Manifest 字段与提示词变化属于 Agent 能力依赖/执行行为变化（AS-05/AS-06），**检索结果交付前二次授权属于 AS-07（执行边界强制当前授权）**，`run-event-recorder` 的可等待事件确认与 `knowledge.scope.truncated` 投影属于 AS-12 可观测性要求；按 `docs/development/agent-lifecycle-template.md` 记录工作定义与验收；不要只当普通业务接口改动。C 的 MCP 装配门禁（启用探测/认证守卫）按 AS-05 与 `agent-design-standard.md` §6.4 记录。
- 新增 `docs/design/knowledge-base-hierarchy-plan.md`，记录数据模型、权限、检索展开、UI 与测试；从 feature-rules 链接。

### 6.6 前端

- `apps/workbench-web/src/views/KnowledgeBasesView.vue`：
  - 只展示根库和“上级不可见”的子库；卡片显示“子库 N”，不把子库全部平铺。
  - 父库卡片显示自身文档数与 `visibleChildCount`；不把子库文档数聚合进父库，避免重复计数。
  - 员工本人发起的删除在 `deleting` 期间显示“删除处理中”（或操作成功但提示后台处理中）；外部删除失败恢复 `active` 时给出可见提示，不能静默消失/重新出现。
- 员工端输入区/详情：选中父库但父库已不可见时，除跳过整棵子树外，必须提示“父库已不可见，已跳过其子库，请重新选择”；隐藏祖先下的子库标“上级库不可见”，不得显示父库名称。
- `apps/workbench-web/src/views/KnowledgeBaseDetailView.vue`：
  - 面包屑显示可见祖先（`知识库 / 父库 / 当前库`）；`hasHiddenParent` 时只显示当前库并提示“上级库不可见”。
  - 新增“子库”页签：列出可见子库、文档数、可见部门；用服务端 `canCreateChild`（真实深度 + 管理权限）决定是否显示“新建子库”，不得用可见 `depth < 2` 判断。
  - 侧栏增加“上级知识库”链接、“子库 N”、“调整上级”（打开移动对话框）和“子库独立授权，不继承父库可见部门”的说明。
- `apps/workbench-web/src/components/knowledge/CreateKnowledgeBaseDialog.vue`：增加可选 `parent` prop；从父库详情打开时标题为“新建子库”，隐藏归属部门选择并显示继承说明；提交带 `parentId`；个人库父库下只允许本人创建。
- `apps/workbench-web/src/components/knowledge/KnowledgeBasePicker.vue`：D1 只提供树形浏览与明确的直选库选择；父库可作为独立库选择，但**不展开子库、不作“已随父库包含”归一化、不显示含子库总数/20 库展开提示，也不得出现“将同时检索其可见子库”文案**，并在选择处说明“当前仅检索所选知识库；选择子库需单独添加”。D2 与安全交付栅栏及检索展开同时上线后，才启用父库包含可见子库、祖先覆盖、展开总数/20 上限提示；不得仅发布 UI 承诺。
- `apps/workbench-web/src/components/knowledge/KnowledgeBaseChips.vue`：D1 只显示直选库，不显示“含 N 个子库”；D2 启用展开后，`includedCount > 1` 时显示“含 N 个子库”（N = `includedCount - 1`）；不可用时仍显示“已无权查看”。
- `apps/admin-web/src/views/KnowledgeAdminView.vue`：
  - 表格按树缩进，增加“上级”列和“子库 N”；行操作增加“新建子库”“调整上级”；有子库时删除按钮禁用并提示原因。
  - 新建对话框增加可选父库；父库为部门库时归属部门只读继承；个人库不显示“新建子库”，普通模块管理员列表不展示个人库；平台管理员保留独立个人库治理视图与无树个人库的转换入口，个人库树的节点只读。
  - 状态联合与标签补 `deleting`：在对账视图中只读展示，禁用删除/恢复并提示走 reconcile 入口。
  - 调整归属/转为部门库在有父子关系时禁用并提示先解除。

### 6.7 边界与失败模式

| 场景 | 期望 |
|---|---|
| 父库可见、子库无授权 | 列表只显示父库；选择父库只检索父库，不检索子库 |
| 子库可见、父库不可见 | 子库作为顶层显示，标“上级库不可见”；可正常选择/检索 |
| 父库授权给其他部门 | 其他部门看不到子库，除非子库单独授权 |
| 同时选父库和子库 | D1 保留两个直选库，各自检索；D2 保存前归一化只留父库，展开后不重复检索 |
| 父库有子库时删除 | 409，提示先删除或移出子库 |
| 移动到自己的后代下 | 409，拒绝成环 |
| 移动到不同部门/个人库下 | 422，拒绝跨 scope |
| 第 3 层下再建子库 | 422，最多 3 层 |
| 子库有隐藏祖先 | 列表作为顶层并标“上级库不可见”；`canCreateChild` 按真实深度为 false，UI 不显示“新建子库” |
| `deleting` 状态的库 | 普通列表/检索不返回；仅受控对账入口只读查看并可重试；不可删除/恢复，崩溃后由对账入口收敛，不直接改库；员工本人删除中显示“删除处理中”，失败恢复可见 |
| 存量 `unavailable` 库删除（含 `0150` 前换址遗留） | 无可信旧端点/凭据时不进入 `deleting`、不调用当前连接删除；平台管理员受控 reconcile 提交旧实例外部证据后可置 `deleted`，否则维持 `unavailable`；新端点 404 不是证明 |
| `deleting` 期间换址/轮换凭据 | 管理端 409“请先完成删除对账”；部署配置换址跳过并告警；对账收敛后才允许，保证固定客户端凭据不被覆盖 |
| 父库失权但子库仍可见 | D1 父库直选跳过，原本单独选择的子库仍可检索；D2 父库根选择整棵跳过并提示“父库已不可见，已跳过其子库，请重新选择”，不得静默收窄检索范围 |
| 个人库在管理端 | 普通模块管理员不可见；平台管理员可在个人库治理视图查看，并仅对无父子关系个人库保留既有转部门/删除/恢复入口；不可建/移个人子库，有树节点不可由管理端删除；员工端本人可建/移个人子库 |
| 外部删除对端失败 | 固定旧实例已确认库仍存在且连接修订未变时才恢复为 `active`（`deleting` 只从 `active` 进入）并记失败审计；若在守卫生效前/竞态中连接已换址且确认旧库仍存在，则降级为 `unavailable` 并留证（先清空 `deleting_*` 快照，不是恢复原状态）；结果未知时维持 `deleting` 受控对账，不恢复为新连接下的 `active`，不盲标 `deleted` |
| 选择后新增子库导致超过 20 | 每次检索实时截断前 20 个；工具结果与页脚按 6.4 方案 A 提示，事件持久化未确认不得交付“截断后正常成功”的工具结果 |
| 个人库转部门库时有父子关系 | 409，先解除父子关系 |
| 父库状态变为 unavailable | 子库也按连接不可用处理；恢复后树保留 |
| 旧代码回滚 | 新列不直接删除既有数据；`deleting` 未清空时旧版 `status <> 'deleted'` 可能误暴露可操作库，父子关系未清理时旧版写路径会破坏树；先限写、收敛占位并受控对账，才能按步骤回滚和恢复写入 |

### 6.8 测试、P0 冒烟与 E2E

- 服务端集成：
  - `server/src/infrastructure/postgres/weknora-knowledge.integration.test.ts`：员工与管理端建根库/子库时，用可控假 WeKnora 在远端建库后暂停，先提交连接换址/受管凭据轮换或权限/部门撤销，再恢复提交，断言不能把旧实例库插成新连接 `active`、不能由已撤权者插入库或默认 grant、补偿只访问创建时旧端点；若旧端点补偿失败/结果不明则存在可追踪孤库对账事实；另覆盖移动等待树锁期间撤权后拒绝提交、提交先于撤权的可判定顺序。继续覆盖创建子库、3 层上限、同 scope 校验、子库独立授权、D1 父库直选仅检索自身且子库需单独选择、D2 父库可见但子库不可见时只检索父库及父库选中时展开可见子库、移动成环拒绝、删除含 unavailable 子库拒绝、创建/移动/删/改归属/转换并发竞态、外部删除失败及崩溃占位对账、**删除占位期间管理端/部署配置换址及各入口凭据轮换/吊销、env-only 迁入门禁**（验证旧实例失败不可恢复为新实例 `active`、新端点 404 不算旧端点删除、固定客户端不会误删新端点同 ID）、20 个展开上限及执行期间新增/撤权后工具截断页脚、子库命中引用的 `knowledgeBaseName` 正确。以可控假 WeKnora 在搜索和文档元数据请求之间暂停，撤销员工或 Agent 查看权限/子库授权并恢复搜索，分别断言执行前检索与 `knowledge_search` **不**向模型返回失权摘录、**不**写新引用；在引用提交及实际摘录 handoff 前后插入撤权，分别断言撤权先提交时不写引用/不交付、交付先线性化时撤权等待或随后生效；覆盖所有授权变更入口，而非只依赖 SERIALIZABLE 失败；补“删除占位期间管理端/部署换址与凭据轮换被拒或跳过”“`0150` 前已 `unavailable` 的库不进占位、不调用对端，仅受控人工证据收敛”“固定旧实例返回非对象级 404 不得当删除证明”用例；v7 另补“凭据版本被轮换后按 `deleting_credential_version` 读取被拒/告警”“`credential_refs` 既有删除路径在 FK 引用存在时返回可读 409/422 而非 500”“旧端点加密列只经受控服务读取、列表/错误/审计不泄露、诊断只读 fingerprint”。注入 `appendEvent` 落库失败，断言截断工具不返回正常成功结果，回答不能无提示地成功，且无需手工分配事件序号。
  - `server/src/http/knowledge-api.integration.test.ts`：D1 覆盖 `POST /knowledge-bases` 带 `parentId`、`move`、删除 409、直选库保留与 `canCreateChild`/`trueDepth`；D2 才覆盖会话选择归一化与 `includedCount`。
  - `server/src/http/knowledge-admin-api.integration.test.ts`：管理端建部门子库、移动、删除限制、`updateOwner`（含 `convertToDepartment` 参数）在有父子关系时 409；普通模块管理员个人库不可见、平台管理员个人库治理视图仍可查看**无树个人库并转换**，有树个人库只读且不可建/移/删；reconcile 接口权限、连接修订分歧与审计。
  - 检索链路相关：`server/src/infrastructure/postgres/weknora-knowledge.integration.test.ts`（现有 provider 覆盖在该文件，不存在独立的 `weknora-knowledge-provider` 测试文件）、`server/src/modules/knowledge/weknora-contract.test.ts`；`knowledge_search` 父库名/子库名范围、搜索后复核与失权片段剔除、截断页脚；`server/src/modules/run/orchestration/run-event-recorder.test.ts` 增加事件持久化确认与注入落库失败测试；同步 `docs/development/run-event.schema.json`/`runtime-manifest.schema.json` 的 schema 测试与 `internal-ports.md` 记录。
  - `server/src/infrastructure/postgres/migration-runner.integration.test.ts`：`0150` 迁移执行、旧数据 `parent_id=null`/连接 revision 默认 1、`deleting` 状态必须同时有原状态、连接修订/受控旧端点/地址摘要及受管凭据引用/版本（env-only Key 不允许占位）、释放占位后快照全清空，FK 禁止跨租户父库；**并补完整升级路径用例**：旧账本 `0136–0141` 在 12-02-01 启动时重命名为 `0143–0148`、应用上游 `0136–0142`（账本 199 行），12-03-01 应用 `0149_usage_terminals`（账本 200 行，`add column if not exists` 幂等；`product_events.terminal`/`runs.client_terminal` 存在且可空），执行 `0150` 后账本 201 行、checksum 无 NULL；真实约束名与部署 schema 只读核对；同时记录“runner 无 down 迁移，回滚验证按一次性库备份/恢复 + 旧代码读写回归”的执行口径，不要写成“自动回滚测试”。
  - `deleting` 影响面：`deleteBase` 不得再次删除、`restoreBase` 不得恢复、管理列表/详情不返回可操作项；`deleting` 对账脚本与 reconcile 接口的恢复/重试路径；模拟对端删除超时且外部效果未知，确认仍保持占位而非盲恢复或标已删除；`unavailable` 存量无可信旧凭据时不进占位、仅受控人工证据确认；删除中换址/轮换被拒。
- P0 冒烟：
  - `server/src/testing/p0-smoke/memory-knowledge.ts`、`memory-knowledge-admin.ts`：D1 补齐 `parentId`/`childCount`/`canCreateChild`/`deleting` 与父库+子库 fixture，保持直选库检索；D2 再增加 `includedCount` 和展开/截断 fixture；更新 `memory-knowledge.test.ts`、`memory-knowledge-admin.test.ts`。
- 前端组件测试（**均为新增文件，v7 核实当前仍不存在**）：
  - `KnowledgeBasesView.test.ts`：根库/隐藏父库/子库计数；
  - `KnowledgeBaseDetailView.test.ts`：子库页签、`canCreateChild` 入口、移动；
  - `CreateKnowledgeBaseDialog.test.ts`：部门父库继承归属、个人库父库仅员工本人可创建；管理端新建子库不展示个人库选项，平台管理员个人库治理视图仍可查无树个人库并转换；
  - `KnowledgeBasePicker.test.ts`：D1 树与直选库提示（选择父库不暗示包含子库），D2 父库包含可见子库及 20 上限提示。
- E2E 验收目录：
  - 先裁决编号：`e2e/catalog/knowledge.md` 已悬空引用“（KB-ADM-08）”但该条不存在；新增 `KB-ADM-07` 前先确认 07/08 归属，避免继续留悬空引用。
  - `KB-10 父子库浏览与新建子库`（P0 冒烟：树形列表、详情子库页签、新建子库；D1 父库直选提示不承诺子库已检索）；
  - `KB-11 子库独立授权与父库检索子库`（P1：可丢弃 PostgreSQL + 假 WeKnora）；
  - `KB-ADM-07 管理端父子库、移动与删除限制`（P1）：普通管理角色不见个人库，平台管理员仍可查看并转换无树个人库、有树个人库只读；
  - 扩展 `KB-P2`：真实 WeKnora 建父库/子库、上传文档、添加父库提问，验证只命中子库文档并引用子库名；
  - 同步 `e2e/TEST-CATALOG.md` 与 `e2e/knowledge.spec.ts`、`e2e/knowledge-admin.spec.ts`、`e2e/knowledge-personal` 配置；运行证据按 `verification-log.md` 约定写入 PR/发布说明。KB-10/KB-ADM-07 属 D1，KB-11/KB-P2 属 D2。
- 命令（直接 `node --test` 必须带 `--env-file-if-exists=../.env`，且在 `server/` 下执行；**v5 注意**：`027a5de4` 起不再有 `test:knowledge:integration` 具名脚本，改用根 `test:integration` 或直接指定文件）：

```text
pnpm --filter @dsh-work/server test:m2:integration
cd server && node --env-file-if-exists=../.env --experimental-strip-types --test src/infrastructure/postgres/weknora-knowledge.integration.test.ts src/http/knowledge-api.integration.test.ts src/http/knowledge-admin-api.integration.test.ts
pnpm --filter @dsh-work/workbench-web test
pnpm --filter @dsh-work/admin-web test
pnpm test:e2e:knowledge-personal
pnpm typecheck
pnpm lint
```

### 6.9 验收标准

- [ ] 父库详情可新建子库，子库在 WeKnora 中是独立知识库，平台树正确；隐藏祖先场景用 `canCreateChild` 而不是可见 `depth` 判断入口。
- [ ] 最多 3 层；跨部门/个人与部门混合、成环移动被拒绝；个人库父子关系仅员工端本人可建/移，普通管理角色不可见个人库，平台管理员治理视图可只读查看。
- [ ] D1 子库独立授权、父库授权不自动下放，隐藏祖先按“上级不可见”展示；员工/管理端建根库与子库均在远端建库后的树锁事务内复核固定连接快照和当前操作者权限/部门资格，换址或撤权先提交时只经原客户端补偿、不生成错误 `active` 库；移动等待树锁后重验权限。D1 父库只检索自身，子库需直选，UI 不误称已包含。D2 须以已裁决的交付栅栏证明外部检索/元数据返回至实际片段交付之间撤权时，失权内容不进入模型、工具结果或新引用。
- [ ] D2 对话选中父库时，检索父库 + 当前可见子库；子库不可见时不检索；最多 20 个展开，超限有提示；工具与页脚截断按 6.4 方案 A 接线，并以真实事件落库确认和注入失败测试证明页脚不会无声漏报。
- [ ] 子库文档命中时引用显示子库名称；`knowledge_search` 可按父库名或子库名限定范围。
- [ ] 父库有子库时不能删除；归属变更（含 `convertToDepartment` 参数）在有父子关系时被拒绝。
- [ ] 管理端能建/移/看部门库树；平台管理员个人库治理视图仍可查看并转换无树个人库，有树个人库只读；员工端列表、详情、选择器、chip 均正确。
- [ ] `deleting` 影响面完整：列表/检索/详情/删除/恢复/前端状态类型均正确，员工删除中有可见反馈；对账脚本与 reconcile 接口可收敛崩溃占位；存量 `unavailable` 库删除不调用当前连接、需平台管理员确认；删除中换址/轮换被拒或跳过并告警。
- [ ] 迁移 `0150`：生产 CHECK 名、`(tenant_id, id)` 唯一约束、`credential_refs (tenant_id, id)` 唯一约束（仓库已确认、生产待只读确认）、连接配置修订/凭据版本入口已只读核实；受管凭据引用/版本快照 CHECK 可禁止占位缺项/释放残留，env-only 连接未迁入受管凭据时删除被阻断；`deleting_connection_base_url` 按受控加密方案可读、诊断只读 fingerprint；`PostgresEncryptedCredentialStore` 已支持按版本校验读取，`credential_refs` 既有删除路径的 FK 违例已映射为可读错误；**升级链 12-02-01（账本 199）→ 12-03-01（`0149_usage_terminals`，200）→ 0150（201）** 逐段验证通过后才执行 `0150`；迁移集合差异已单独评审；部署手册 §12.2 已追加 `0150`（含锁级别/时长/备份/回退）与 `data-model.md`（含迁移清单 0133–0150）已更新；回滚按“备份→执行→旧代码读写回归→恢复备份”验证并记录，生产回滚前限写门禁 SQL 通过，不声称自动回滚；`deleting` 未清空时不得宣称旧版读取兼容。
- [ ] 员工及管理端建根库/子库的外部调用与数据库插入之间发生换址、凭据轮换、嵌入模型变更或权限/部门撤销时，不提交旧实例的 `active` 库或未经授权的默认 grant，按旧客户端补偿并记录孤库对账；移动等待树锁后重新验权。并发创建/移动/员工与管理员删除/改归属/转换不会成环、跨范围或产生孤儿；外部删除失败/崩溃及删除期间换址/轮换/吊销凭据有固定连接修订与**可读受管凭据版本**、守卫、补偿与受控对账证据；env-only Key 未受管时拒绝进入占位，重启/相同末四位 Key 变化不会把旧库当成新连接库复活或误删。
- [ ] D2 执行前与工具检索均按当前授权及同一 20 库上限展开；对员工/Agent 岗位权限、部门成员/库 grant、库状态/归属、连接状态及会话选择分别在检索返回后和交付边界注入撤权，验证“撤权先提交→不交付旧片段/不写引用”与“交付先线性化→撤权随后提交”；仅发生/不发生 SERIALIZABLE 失败均不足以证明安全。授权或子库数在 Attempt 中变化时，截断状态仍可在工具结果与回答页脚复核，事件落库失败不回报正常成功。
- [ ] `knowledge.scope.truncated` 已同步 `RuntimeEventType`、事件投影、`run-event.schema.json`、`runtime-manifest.schema.json`（`knowledge_truncated`）、`internal-ports.md` 与对应契约测试。
- [ ] 服务端/前端/P0/P1/P2 测试与 typecheck/lint 通过；E2E 编号 07/08 归属已裁决。

## 7. 契约、配置与数据变更汇总

| 类型 | 变更 |
|---|---|
| HTTP | 新增 403 `error.code = "workspace_access_denied"` 与固定 suggestion（界面名称为“项目空间”，suggestion 写“项目空间负责人或管理员/空间详情”，不写不存在的导航；`POST /sessions` 四种空间拒绝 body 完全一致（契约测试覆盖 201/401/403/422；手写 OpenAPI 已删除）；新增知识库 `move`/`reconcile` 接口、`parentId` 字段、`includedCount`/`childCount`/`trueDepth`/`canCreateChild` 等视图字段；管理端连接变更在存在 `deleting` 时 409；存量 `unavailable` 库仅人工证据对账后删除（不进入 `deleting`）；MCP 复用现有错误码，仅消息带连接器名（管理端状态接口补齐 409/422/503，其余 401/403/404/500 差异在 PR 记录） |
| 前端 | 403 刷新兜底；D1 树形列表/子库页签/直选库选择器，D2 才出现父库包含子库/chip 展开数量；状态类型补 `deleting` 与员工删除中/恢复提示；`canCreateChild` 替代可见 `depth` 判断；父库失权跳过子库有可见提示；无路由或数据权限模型变化 |
| 数据库 | **本计划唯一新增迁移 `0150`**（上游 12-03-01 的 `0149_usage_terminals` 已占用 0149，本迁移不碰其列）：`external_knowledge_bases.parent_id` + 自引用 FK + 索引 + `deleting` CHECK/删除期间的原状态、连接 revision/受控旧端点/地址摘要及受管凭据引用/版本快照（含指向 `credential_refs (tenant_id, id)` 的复合 FK），以及 `external_knowledge_connections.configuration_revision`；无旧数据回填，不存旧密文但固化受管凭据引用/版本，env-only Key 须先受控迁入，删除期间轮换/吊销均由守卫禁止；**v8 补充**：升级链为 12-02-01（账本 199）→ 12-03-01 应用 `0149_usage_terminals`（200）→ `0150`（201）；旧端点列须用受控加密存储（普通诊断只读 fingerprint），`credential_refs` 既有删除路径须把新 FK 违例映射为可读错误，`PostgresEncryptedCredentialStore` 需新增按版本校验读取；A/B/C 无 schema 变更；0149/0150 的生产 CHECK 名/唯一约束/连接列/账本已只读核实（2026-12-02；`credential_refs` 唯一约束仓库已确认、生产待单独评审确认），仍需升级前置、单独评审、锁/备份/回退说明与一次性库执行记录 |
| 环境变量 | 激活 `DSH_WORK_AUTHORIZATION_CHECK_TIMEOUT_MS`（默认 10000；生产当前未设置，恢复前实际硬超时 5000）；新增 `DSH_WORK_DSH_PREFLIGHT_TIMEOUT_MS`（默认 30000）、`DSH_WORK_MCP_INSPECTION_TIMEOUT_MS`（默认 30000）；恢复工具策略对 `DSH_AUTHORIZATION_PROBE_TIMEOUT_MS` 的读取；`runtime.env.example` 中授权超时行是注释示例，10s 默认来自代码 |
| 日志/事件 | 新增 `at`、`origin` 诊断字段、`authorization_*`、`run.timeout`、分层 `automation.sweep_failed`/`automation.dispatch_failed`/`project_task.schedule_sweep_failed`（只关联真实存在的执行 ID）、需确认落库的 `knowledge.scope.truncated` 事件、知识库截断页脚；事件落库失败时截断工具不返回正常成功；4xx 降为 warn；同步 `run-event.schema.json`/`runtime-manifest.schema.json`/`internal-ports.md` 与事件投影 |
| 文档 | `feature-rules.md` 第 11 节（12-03-01 已更新“使用情况/终端统计”，A/D 的规则改动需在更新后版本上合并）、`data-model.md`（含迁移清单，需补 0133–0150）、部署手册（§8.1–§8.4 恢复、§12.2 迁移段落追加 `0150`、**§12.5** 空间 403、12.6 如需）、验收目录、`docs/design/knowledge-base-hierarchy-plan.md`、Agent 设计记录（AS-05/06/07）；契约以路由测试与前端类型为准（不维护 OpenAPI JSON） |
| DSH / WeKnora | 不修改 DSH 客户端、`failOnStartupError`、`reconnect` 语义；不修改 WeKnora；父子库完全由平台维护 |

## 8. 实施、发布与验证顺序

**浏览器发布门禁（v9 补充，v10 校正入口）**：每个 PR 在其隔离环境运行受影响的浏览器 spec；A 需完成 `pnpm exec playwright test --project=project-space` 的新增 P1 撤权用例，C/D 分别完成本节及 §10.2 的相关 P1/P0 套件。**每次发布前完整运行当时仓库的浏览器验收套件**：`pnpm test:e2e`（P0 冒烟）与 `pnpm test:e2e:p1`（P1 全量 = 13 个 project；CI `browser` Job 拆为 `pnpm test:e2e:p1:workbench` 与 `pnpm test:e2e:p1:admin`），以及 `package.json`/`docs/development/development.md` 另行列出的 P1 脚本（如 `test:e2e:mcp-admin`、`test:e2e:knowledge-personal`、`test:e2e:conversation-input`）；单套用 `pnpm exec playwright test --project=<套件>`。P1 逐套使用专用可丢弃 PostgreSQL 与明确测试身份，确认实际执行而非全部 skip；P0 不替代 P1，P1 不替代真实 DSH/WeKnora/生产身份的 P2。PR/发布说明按 `e2e/catalog/verification-log.md` 记录各套命令、执行环境、通过/失败/跳过及失败证据位置；缺环境或阻塞时明确未满足门禁，不把仅有静态/API 或 P0 绿灯写成浏览器全绿。P2 旅程按发布/验收流程单独留证，不将其混作 CI 自动化通过。

1. **决策与证据（v11 简化）**：v2 已按 `docs/release/2026-12-02-remediation-and-knowledge-hierarchy-plan-review.md` 的 R1–R19 修订；v3 已并入第二轮复审意见；v4 已并入第三轮复审意见；v5 已并入 2026-12-02 生产回填判读（基线、A 根因、迁移编号、OpenAPI 删除、B/C/D 事实）；v6 已并入第四轮只读审阅；v7 已并入第五轮只读审阅；**v8 已并入 2026-12-03 上游同步复核（基线前移 `1588446`、上游 `0149_usage_terminals` 占 0149、本计划迁移改 `0150`，见 2.7、10.4）**；**v9 按第七轮只读审阅补充 D1 建库提交复核、B 分层日志、A P1 与完整浏览器门禁（见 10.4）**；**v10 按第八轮只读审阅校正 A 的 P1 入口、12-03-01 的 `main.ts` 改动、B 自动化日志落点与若干行号（见 2.7、3.6–3.7、4.1、4.4、10.4）**。**D-1 采用 `1588446`，Release 未产出时默认以该 commit 构建并记录 commit；D-2 已确认（A 按归档空间/非成员重定界）**。**v11 起不设评审会签署**：§9.3 设计项按默认方案执行并在 PR 记录；只对 §9.5 的事实性未知取证，证据到位即开工（B/A/C 已具备，见 §9.5）。
2. **基线（v8 更新）**：实现基线为 `1588446`（版本 `2026.12.03-01`；12-03 合入 main，Manual release 待产出；最新已发布 Release 仍为 `v2026.12.02-01`/`027a5de4`）。本地工作区仍在 `edb4f823`（生产已部署版本），`origin/main` 已在本轮审阅 fetch 到 `1588446`（原记录 `027a5de4`）；确认生产 `active-release` 仍为 `v2026.12.01-01`（已部署；`v2026.12.02-01` 的 Release body 写明 watcher 自动部署，开工前须以生产 `release.json`/部署日志复核）。**部署前置升级验证**：12-02-01（账本 199）→ 12-03-01（`0149_usage_terminals`，账本 200）→ D1（`0150`，账本 201）。跑一次现有相关测试（含 12-03-01 新增的终端统计/`usage-overview` 用例），记录失败基线。
3. **PR-1（A）**：空间访问 403 + 前端 + 契约测试（`route-registration`/`api-contract`）+ feature-rules + 文档/诊断脚本 + 调用点审计表 + 测试；验收覆盖归档空间/非成员。**v8 rebase 点**：`conversation-routes.ts`/`router.ts`/`run-orchestration-service.ts`/`postgres-project-service.ts`/`team-workspace-discussion-api.integration.test.ts` 已被 12-03-01 改动（见 2.7），行号需重取。
4. **PR-2（B）**：恢复授权复核热修（含工具探测预算的 Adapter 注入、**`server/config/dsh/dsh-work-tool-policy.js` 读取侧**、周期复核时机、`pre_start` 兜底）+ 421 诊断 + 预检预算 + 超时/分层自动化扫描与派发失败日志（仅已有执行记录才要求真实 `execution_id`/持久 `reason_code`；含自动化 `authorization_denied` 排查）+ 恢复部署手册 §8.1–§8.4 并修正 incident 口径 + 静态/行为防回归。B 的核心文件除 `main.ts` 的 1 行终端统计接线（`:228`）外未被 12-03-01 改动，可直接基于 `1588446`（rebase 时复核该行与授权接线、`:451` 组装）。
5. **PR-3（C）**：MCP 启用探测 + auth_type/status/凭据守卫 + 入口起算的管理发现端到端 deadline/资源清理证据（含认证诊断不叠加预算、预检阶段清理、`close()` 退出兜底）+ 管理端并发上限 3/`Promise.allSettled` + 契约；员工身份下运行期快速失败另立安全契约与 P1/P2 验收，不纳入本 PR 的交付宣称。C 的核心文件未被 12-03-01 改动。
6. **PR-4（D1）**：**`0150`**（生产核实按 §9.5 E-2 + 一次性库预演/备份/回退说明；上游 `0149_usage_terminals` 已在 12-03-01 占用 0149）+ 知识库树 CRUD/可见性/移动/删除限制（建根库/子库的连接快照与当前权限提交复核、原实例补偿及孤库对账）+ `deleting` 占位与连接修订/可读受管凭据版本（env-only Key 先迁入，否则删除受阻）/删除中禁止换址轮换吊销 + 存量 `unavailable` 删除规则 + reconcile/诊断脚本 + 员工端/管理端树 UI；**暂不包含**检索展开二次授权与截断事件，D1 选择父库仅检索直选库，UI 不宣称包含子库。
7. **PR-5（D2）**：检索展开与 20 上限 + 结果交付前二次授权（所有撤权入口参与共享交付栅栏；SERIALIZABLE 不单独构成保证）+ 截断 Manifest 字段/`knowledge.scope.truncated` 事件与页脚 + 事件 schema/投影/契约测试。D1 与 D2 可分版本发布；D1 的 `0150` 先单独版本上线，D2 复用其列与状态。**v8 rebase 点**：`postgres-run-repository.ts`、`dsh-prompt-rendering.ts`（新增回答排版段）、`runtime-adapter.test.ts` 已被 12-03-01 改动，D2 提示词/引用写入需在其上追加并重取行号。
8. **发布顺序（v8）**：PR 编号不等于发布顺序；**前置**先验证 `v2026.12.02-01` 升级（账本重命名 `0136–0141`→`0143–0148` + 应用上游 `0136–0142`，账本 192→199），再验证 `v2026.12.03-01` 升级（应用 `0149_usage_terminals`，账本 199→200；2026-12-03T01:30Z 复查该 Release 仍为 404，产出前以 `1588446` 为构建候选并记录 commit），然后按 B（回归影响面最大，先恢复）→ A → C → D1（含 `0150`，账本 200→201，单独版本）→ D2 发布。C 与 D1 可在 A/B 后并行开发；D1 的 `0150` 必须在 12-03-01 升级验证之后。
9. **线上验证**：
   - 403：先与报告人确认原 403 属于哪类（2026-12-02 回填显示 `POST /sessions` 的 403 主要是 MCP/Agent/工具）。空间类用“已归档团队空间成员 + 非成员”测试账号（**不要依赖 `department_manager` 角色**，生产 0 名持有人）对团队空间 `POST /sessions` → 403 `workspace_access_denied` 且 suggestion 含“项目空间负责人”（文案口径见 3.2）；非成员加入活跃空间后 201；归档空间须先恢复活跃才可预期 201；不存在 id 同 body；个人 201；viewer 角色拒绝不变；团队历史/事件/SSE/动态/时间线读路径按 3.3 审计表的结果回归。
   - 授权复核：按 incident 文档 §5（及恢复后的部署手册 §8.1–§8.4）查 `run_attempts`/`run_events`；0 次 `AUTHORIZATION_CHECK_UNAVAILABLE`；`authorization.check.timeout_ms=10000`，受控工具路径 Worker env 实收 `DSH_AUTHORIZATION_PROBE_TIMEOUT_MS=15000` 且策略插件实际按 15 秒等待，6–8 秒样本从慢日志恢复而非工具侧先失败；周期复核在 `run.started` 后启动。
   - MCP：管理发现于端到端发现 deadline 内结束，启用接口随后写健康/审计再返回 503（不把发现预算说成 HTTP 硬上限），带名且不含远端原始响应，最终 Worker/临时目录清理可查；WK 11 Tool/SRM 5 Tool healthy；带真实员工身份的测试 Agent Run 非 failed；管理端并发上限与逐项失败展示生效。运行期 8 秒快速失败未实施前，记录是否仍有 120 秒 MCP setup 超时，不以管理探测通过宣称所有不可达场景已消除。
   - 知识库（D1）：建根库/父库/子库；在远端建库与提交之间注入连接换址、凭据轮换、权限/部门撤销，验证只用旧客户端补偿、不插入错误 `active`/默认 grant，移动等待树锁期间撤权亦须拒绝；上传子库文档；删除/移动限制；只选父库时只检索父库、子库需单独选择且 UI 如实提示；env-only Key 迁入受管凭据且可按固定版本读取后才能进入删除占位（v8：需先实现按版本校验的读取 API）；删除中换址/轮换/吊销被拒或跳过并留证；`deleting` 只能经受控对账入口收敛；`unavailable` 存量删除需人工确认；旧端点按受控加密存储且诊断只读 fingerprint；新 `credential_refs` FK 未阻断既有删除路径（违例映射可读错误）；平台管理员仍可查看/转换无树个人库。**部署前提**：12-03-01（`0149_usage_terminals`，账本 200）已部署并验证，`0150` 后账本 201。
   - 知识库（D2）：添加父库提问，回答引用子库文档；子库独立授权及检索返回后撤权不交付旧片段（共享交付栅栏及实际 handoff 边界）；20 个上限提示及截断事件落库确认。
   - 421：下一次发布窗口若出现，日志能给出 `requestOrigin` 与白名单差异；按决策规则修配置/探测来源。
   - 日志：`http.request.failed` 带 `at`；4xx 为 warn；`run.timeout` 可读阶段。
10. **回滚**：A/B/C 仅代码版本回滚；D1 的新增列不会直接删除旧数据，但旧代码的 `status <> 'deleted'` 可能把 `deleting` 当作可操作对象，已有父子关系时旧代码也不具备删除/改归属等树保护。若回滚 D1，首先停止所有知识库写入、收敛删除占位，再执行限写门禁 SQL（无 `parent_id` 非空、无 `deleting` 行）；只有经审批解除父子关系、核对 WeKnora 外部效果并验证旧版读取/写入行为后才可恢复写入口，不得无条件宣称旧版读取兼容。D2 回滚为代码回滚，事件/Manifest 字段向前兼容。MCP 连接器可立即 disable；保留日志/健康记录证据。回滚步骤与部署手册同步（§8.1–§8.4、§12.2/§12）。

## 9. 假设、边界与明确不做

### 9.1 假设

- 生产当前 `v2026.12.01-01` = `edb4f823`（已由发布产物与部署记录确认，Release 已标 prerelease/请勿部署）；最新已发布 Release 为 `v2026.12.02-01` = `027a5de4`（未部署）；实现基线为 `1588446`（版本 `2026.12.03-01`，12-03 合入 main，Release 待产出）。若生产后续部署的 commit 与 `1588446` 不同，以发布流水线记录为准重新对齐。
- 生产 schema 已在 2026-12-02 完成只读核实（约束名/唯一约束/连接列/账本/数据量，见 2.1/2.6 与 `evidence/01`～`04`；`credential_refs (tenant_id, id)` 唯一约束另在仓库迁移 `0001` 确认）；`0150` 仍需一次性库预演与 E-2 生产只读核实。`0115`、`0143`（原 0136）等迁移已应用，升级时只做版本重命名；上游 `0149_usage_terminals` 由 12-03-01 执行，本计划不再占用 0149。
- 升级链是 **12-02-01（账本 199）→ 12-03-01（`0149_usage_terminals`，账本 200）→ D1 `0150`（201）**，每一步都是独立部署前置；不能把 `0150` 与 12-03-01 升级混在同一次未验证的发布里。
- 删除占位期间禁止连接换址及凭据轮换/吊销，并固定**可读取的受管凭据引用与版本**；当前 `PostgresEncryptedCredentialStore.rotate()` 覆盖旧密文（`version + 1`），env-only Key 仅有末四位 hint，不能在占位后凭 revision 找回旧 Key。env-only 连接必须先受控迁入受管存储并验证，未迁入则禁止删除进入占位；因此不假设“换址后仍能自动重试旧实例”。**生产当前连接已使用受管凭据 `credential-weknora-api-key`（`evidence/04`）**，env-only 门禁主要面向部署配置 Key 的环境；仍需在 `0150` 单独评审时只读确认 `credential_secrets` 当前版本可解密。`0150` 之前已 `unavailable` 的库没有旧端点快照，删除只能人工对账。
- `SERIALIZABLE` 只能作为引用复核事务的一种隔离手段，**不能单独证明撤权后不交付**；D2 必须在 9.3 裁决所有撤权写入口共用的交付栅栏与实际 handoff 线性化点，若无法建立，不得发布该安全承诺。
- 生产 MCP 连接器状态已由 2026-12-02 只读回填核对（7 个连接器；WK 401/disabled、SRM 两行 disabled、`mold` `auth_type=none` healthy，见 2.4/5.1）；运营执行前仍需再次确认 token 与 WeKnora 侧轮换状态。
- 集成测试使用现有一次性 PostgreSQL harness；若本机无 `DSH_WORK_TEST_DATABASE_URL`（以及 .env），记录环境阻塞，先跑单元/静态并如实报告。直接 `node --test` 必须带 `--env-file-if-exists=../.env`。
- 421 根因尚未由现有日志证明；本次先补诊断，不猜测白名单内容。
- 知识库父子库是**平台级**：WeKnora 中仍是并列的独立知识库；如果以后要求 WeKnora 原生嵌套，需另立方案并验证其 API。
- 子库最多 3 层、单次对话最多 20 个展开知识库、子库与父库同 connection/同 scope，是本计划的产品约束；确认人与出处见 9.3。

### 9.2 明确不做

- 不新增“部门负责人→空间”自动授权，不修改 `workbench:manage` 语义，不做 `workspace_department_grants`。
- 不把角色不足、文件/成果不存在改成 `workspace_access_denied`（空间/成员门禁统一，其余保持 `permission_denied`）。
- 不修改 DSH 的 `failOnStartupError`/`reconnect`，不引入第二套 Agent/MCP 执行逻辑，不直接调用模型 API。
- 不自动重试 421 或授权复核；不盲目放宽 Origin 白名单。
- C 不新增 MCP 数据库迁移/CHECK 约束；历史 `user_oauth` 行由运营清理。
- 不做 401/403/404 的采样/去重（P2）；不新增无 Attempt 的 `run.failed` 事件。
- 不向 `run_events` 自分配序号、不为知识库截断另建第二套事件写入；不改写不可变 Manifest。
- 默认不存旧凭据密文，但 `0150` 必须固定可读的受管凭据引用/版本，env-only Key 先迁入受管存储，否则不得占位删除；仅阻止数据库连接行更新或只比较 Key 末四位不算守卫。知识授权修订表是否新增由 D2 交付栅栏裁决决定；同事务 SERIALIZABLE 不是替代栅栏。若改选旧密文快照或授权修订表方案，需补迁移、清理和受控访问规则并重新评审。
- 不做 WeKnora 原生嵌套库、库内文档文件夹、父子库跨部门移动、父库删除级联；这些需要另立设计。
- 不从本工作区执行任何生产数据库写操作或连接器启停；只交付代码、脚本与手册。

### 9.3 默认决策与证据需求（v11：默认方案直接执行，不再逐项签署）

**v11 起为单开发者/证据驱动：以下 1–14 项按本文默认方案直接执行，不再要求评审会签署；各项中的“评审是否接受/确认/裁决”均按该项给出的默认建议执行，实施时在对应 PR 说明记录取舍。只有涉及当前事实未知的项需要先按 §9.5 取证（主要是第 10 项的生产 schema/凭据可读性、第 14 项的 Release/基线状态；其余为设计选择，默认即定）。** 若实施中发现默认方案不可行，在同一 PR 记录原因与替代方案，不另行开评审。

1. **A 门禁统一机制**：确认“共享门禁统一抛 `workspaceAccessDenied`、其他路由在路由层按类型重包”的方案（3.3），以及读路径 code 随之变化是否接受；审计表（usage/content/`requireSessionAccess`/activity/timeline）是放行前置。
2. **A 治理流程**：平台管理员非成员加入空间的审批人/责任人；SQL 兜底修复的审批与执行人。
3. **B 验收样本**：部署手册 §8.1–§8.4 恢复的责任人与“6–8 秒慢授权样本”的构造方式（测试注入还是真实样本）；incident §9“受控注入为可选”的旧口径由谁更新。
4. **C 历史数据清理**：历史 `user_oauth` 连接器行由谁、在哪个时点删除/改名；WK 端点 `tenant_id=10004` 与写工具口径是否属于本计划（文档列为 P1 另开变更，需指定 owner）。
5. **C 预算关系**：管理端入口起算的 30s 端到端发现 deadline 与正式 Run 120s setup 上限的关系，以及探测期间 capacity 占用是否可接受；剩余预算不足以完成 Worker 同步清理时受控异步收尾的责任人与观测口径。
6. **D 截断定案**：方案 A（事件优先、Manifest 字段补充）要求 Run 串行 writer 对 `knowledge.scope.truncated` 提供落库成功确认且在 `assistant.completed` 页脚前完成；现有 `record()` 吞错不满足。若无法交付确认，默认降级为“Manifest + 工具结果提示”，运行期首次超限且 Manifest 未标记时工具明确失败并使当前 Attempt 按既有失败链路收敛（或先落可靠替代标记），而非静默返回截断后正常结果；评审是否接受这一降级与对应验收范围。
7. **D 个人库边界**：默认保留平台管理员查看个人库与无父子关系个人库的既有转部门/删除/恢复治理能力，同时仅员工本人可建/移个人子库；管理端不创建/移动/删除个人库树节点。评审确认是否接受这项保守兼容规则；若要彻底隐藏个人库，必须明确同步下线既有转换能力并更新规则/API/验收，不能只改列表。
8. **D 产品约束出处**：3 层/20 个/同 scope/独立授权的确认人与记录位置。
9. **运维对账**：`deleting` 对账入口（只读 SQL + 管理端 reconcile 接口）的责任人与重试窗口；删除期间换址导致旧实例不可查时，谁确认旧端点/外部效果并审批收敛。
10. **D 删除占位凭据策略与建库提交边界（v9 扩展待确认）**：D1 新建根库/子库的远端建库与数据库插入之间，默认按 §6.3 固定连接配置快照与原客户端，树锁/连接行锁内重验当前权限和部门成员资格，连接换址或撤权先提交时只向原实例补偿并对账孤库；确认全部换址/凭据更新入口及角色/部门撤权入口的锁顺序和先后语义，并给出真实并发测试。默认 `0150` 固定受管凭据引用/版本、不存旧密文；env-only Key 必须在删除前受控迁入并验证，迁入失败时删除不进入占位。全部管理/部署/独立轮换或吊销入口在占位期间受同一门禁保护，重启环境 Key 漂移不得用于旧端点对账。**并须确认**：①`PostgresEncryptedCredentialStore` 的按版本读取 API（v7 缺口：现 `readBearerToken` 不返回版本）；②`deleting_connection_base_url` 的受控加密存储方案与 fingerprint 长度 CHECK；③新增 `credential_refs` 复合 FK 对既有删除路径（MCP Connector 删除）的映射与审计。确认迁入审批人、可读版本验证、滞留 `deleting` 告警/人工兜底责任人；若生产无法保证版本可读，须改选安全的旧密文快照/不可变部署 Key 策略并重新评审。
11. **D 存量 `unavailable` 删除（修订后待确认）**：没有可信旧端点/凭据时默认不进入 `deleting`、不调用新端点；平台管理员在受控 reconcile 提交旧实例效果证据后方可置 `deleted`，不能确认则保持 `unavailable`。确认审批人、证据保存与长期滞留处理。
12. **D 撤权交付栅栏（必须重新裁决）**：逐项盘点员工/Agent 岗位权限、部门成员、库 grant/status/owner、连接状态、会话选择的撤权写入口；确定它们与引用写入、Manifest/工具结果实际交付共享的锁顺序或单调修订协议、线性化点及性能预算。`SERIALIZABLE` 可用于事务内复核，但不能替代交付栅栏；若当前 Adapter/工具桥不能确认真实 handoff，先缩窄产品保证并重新验收，不得以“SQL 已提交”宣称撤权后不交付。
13. **D 交付拆分**（修订后待确认）：PR-4（D1：`0150` + 树 CRUD/可见性/移动/删除/对账 + 树 UI，但父库仅直选自身、子库需单独选择）与 PR-5（D2：安全栅栏获批后的父库检索展开、二次授权 + 截断事件/页脚）；确认 D1 独立发布期间 UI 不提前承诺子库被检索及 D2 的放行窗口。
14. **基线/迁移改号（v8 新增待确认）**：确认实现基线前移到 `1588446`（`v2026.12.03-01`；若 Release 未产出，是否允许以该 commit 构建上线）；确认本计划迁移由 `0149` 改为 **`0150`**、部署链 12-02-01→12-03-01→D1（账本 199→200→201）；确认 `0150` 不修改上游 `0149_usage_terminals` 的 `runs`/`product_events` 列。

### 9.4 决策与证据状态（v11）

| 项 | 状态 | 说明 |
|---|---|---|
| 设计决策 1–14（§9.3） | **按默认方案采纳**（v11） | 不再逐项签署；实施时在对应 PR 说明记录取舍，默认方案不可行才在 PR 记录原因与替代方案 |
| D-1 实现基线 | 采用 `1588446`；Release 未产出时默认以该 commit 构建并记录 commit | 生产升级链仍按 12-02-01→12-03-01→D1；E-4 只影响部署时点，不影响开发 |
| D-2 A 的定界 | 已确认（归档空间/非成员） | 原始 403 工单可用 E-6 可选核对 |
| D-3～D-6 | 按 §9.3 默认方案执行 | B 用受控注入；C 运营由开发者/生产运维执行；`0150` 以 E-2 证据为准；契约以路由测试替代 OpenAPI |
| E-1～E-6 证据 | 见 §9.5 | 只有 E-1/E-4 阻塞发布、E-2 阻塞 D1、E-5 阻塞本地验证；B/A/C 开发不受阻 |
| 实施进度（2026-12-03） | B/A/C/D1/D2 已完成并提交：`167d4f66`（B）、`c2825a1c`（A）、`f72e3e0c`（C）、`c6228c21`（D1）、`0c8b9203`（D2）；D2 交付边界按“检索后/交付前复核边界”验收，未宣称已证明所有撤权交错下不交付 | 本地一次性 PG `dsh-work-test-pg` 在 `127.0.0.1:55432`；P0 全量本机按 CI 分片执行后记录；剩余为 E-1/E-2/E-4 生产证据、12-02-01→12-03-01 升级与部署验证 |

### 9.5 证据清单（v11：先取证，再改；不取证不猜）

以下为“当前事实未知”所需证据。SQL 一律只读（建议 `begin read only;` + `statement_timeout`），**不回传 Key/密文/完整连接串**；证据保存到 `evidence/` 或 PR 附件并在 PR 引用。2026-12-02 的 `evidence/01`～`08` 已覆盖大部分，标记“已有”的项可直接复用，仅在部署/操作前刷新。

| 编号 | 需要的证据 | 获取方式 | 当前状态 | 阻塞 |
|---|---|---|---|---|
| E-1 | 生产当前版本与迁移账本：`active-release`/`current`/`release.json`、部署 commit、`schema_migrations` 行数与 0143–0149 记录 | 生产部署目录只读命令 + 只读 SQL（下方 E-1） | 12-02 已有（`evidence/08`、`02`），部署前刷新 | 部署/升级前 |
| E-2 | `0150` 生产前置：约束名/定义、三表列清单、`(tenant_id,id)` 唯一约束、`credential_refs` 行、`credential_secrets` 版本与可解密性、连接行、知识库数据量 | 只读 SQL（下方 E-2）+ 管理端“测试连接”或应用侧只读脚本输出布尔/原因分类 | 12-02 部分已有（`evidence/01`～`04`）；待 12-03-01 升级后复核 + 版本可读性 | D1 |
| E-3 | C 运营状态：7 个 connector 的 status/`auth_type`/凭据版本/health/工具数、WK 与 SRM token 现状 | 管理端导出或只读 SQL；刷新 `evidence/05` | 12-02 已有，操作前刷新 | C 运营步骤（不阻塞代码） |
| E-4 | `v2026.12.03-01` Release 与 assets/sha256；或批准以 `1588446` 构建 | GitHub Actions Manual release / Release 页面 | 待产出（2026-12-03T01:30Z 仍 404） | 部署前 |
| E-5 | 本地验证环境：一次性 PostgreSQL（`DSH_WORK_TEST_DATABASE_URL`）与 `.env`；可选 `DSH_RUNTIME_HOME`/执行镜像 | 本机 Docker 或 CI | 待提供 | 集成/P1/P2 验证 |
| E-6 | 原始 403 工单：traceId/页面/空间，确认是否属 C（可选） | 向报告人确认 | 可选 | 不影响 A/B 开工 |

```sql
-- E-1（只读；表名已按 evidence/02 确认）
begin read only;
select count(*) as ledger_rows,
       count(*) filter (where version like '014%') as v014x,
       max(version) as latest
  from schema_migrations;
select version from schema_migrations where version like '014%' order by version;
commit;

-- E-2（只读；表名/约束以生产实际为准，evidence/03 已给出 2026-12-02 快照）
begin read only;
select conname, pg_get_constraintdef(oid)
  from pg_constraint
 where conrelid in ('external_knowledge_bases'::regclass,
                    'external_knowledge_connections'::regclass,
                    'credential_refs'::regclass,
                    'credential_secrets'::regclass);
select table_name, column_name, data_type, is_nullable
  from information_schema.columns
 where table_name in ('external_knowledge_bases','external_knowledge_connections',
                      'credential_refs','credential_secrets')
 order by table_name, ordinal_position;
select count(*) as bases,
       count(*) filter (where status = 'active') as active,
       count(*) filter (where status = 'unavailable') as unavailable
  from external_knowledge_bases;
select id, tenant_id, backend, status from credential_refs
 where id = 'credential-weknora-api-key';
select credential_ref_id, version, key_id, updated_at from credential_secrets
 where credential_ref_id = 'credential-weknora-api-key';
select id, base_url, credential_ref, credential_hint, embedding_model_id, status, updated_at
  from external_knowledge_connections;
commit;
```

- **可解密性（E-2 补充）**：SQL 只能读到 `version`/`key_id`，解不开密文；用管理端“测试连接”返回的成功/失败原因（不回显 Key），或在生产端以应用同一 `DSH_CREDENTIAL_MASTER_KEY` 运行只读脚本输出 `readable: true/false`。**不要在证据里贴 Key/密文**。
- **E-1 获取命令（生产部署目录，只读）**：`cat /Users/deploy/services/dsh-work/active-release`、`readlink /Users/deploy/services/dsh-work/current`、`cat /Users/deploy/services/dsh-work/releases/<版本>/release.json`、`ls /Users/deploy/services/dsh-work/releases | tail`。
- **开工判定**：B/A/C 代码证据已齐（本文已在 `1588446` 逐项核对，生产事实用 12-02 证据），可立即开工；只有跑测试需要 E-5。D1 在 E-2 齐 + 12-03-01 升级验证后开工；D2 在 D1 后开工。部署前必须齐 E-1/E-4。

## 10. 附录

### 10.1 涉及文件

| 工作流 | 主要文件 |
|---|---|
| A | `server/src/domain/authorization-errors.ts`（新增错误码/工厂）、`server/src/domain/workspace-id.ts`、`postgres-workspace-service.ts`、`postgres-conversation-repository.ts`、`postgres-authorization-service.ts`、`conversation-routes.ts`（027a5de4 读轨已改；12-03-01 又加 `clientTerminal`，需 rebase）、`ConversationStarter.vue`、`WorkspaceDetailView.vue`、`server/src/http/route-registration.test.ts`/`api-contract.test.ts`、`feature-rules.md`、`mac-mini-deployment-runbook.md`（**12.5**）、`scripts/ops/workspace-access-diagnose.sql`、**v9/v10 P1：`e2e/project-space.integration.spec.ts`、`scripts/testing/project-space-browser.ts`（沿用现有夹具；套件在统一 `playwright.config.ts` 的 `project-space` project，用 `pnpm exec playwright test --project=project-space` 运行，无独立 config/脚本）**；**v8 rebase 另含** `router.ts`、`run-orchestration-service.ts`、`postgres-project-service.ts`、`team-workspace-discussion-api.integration.test.ts` |
| B | `server/src/main.ts`、`dsh-acp-runtime-adapter.ts`（含 Worker env 探测预算、周期复核时机）、`server/config/dsh/dsh-work-tool-policy.js` 与 `.test.js`（恢复 `DSH_AUTHORIZATION_PROBE_TIMEOUT_MS` 读取侧）、`authorization-check.ts`、`http-error-log.ts`、`request-security.ts`、`automation-trigger-sweep.ts`（三处 catch）、`automation-service.ts`、`server/src/modules/automation/postgres-automation-repository.ts`（`markAdmission`/通知判断）、`AutomationsView.vue`、`AgentRoutinePanel.vue`、`mac-mini-deployment-runbook.md`（恢复 §8.1–§8.4）、`docs/release/incident-2026-11-24-authorization-timeout.md`（§5/§9 口径）、`scripts/checks/runtime-authorization-wiring.test.mjs` |
| C | `postgres-mcp-connector-service.ts`（启用探测、authType/status/凭据守卫）、`dsh-acp-runtime-adapter.ts`（端到端管理发现 deadline、诊断预算、预检清理）、`acp-json-rpc-client.ts`（退出等待兜底/受控清理）、`manifest-compiler.ts`、`attempt-dispatcher.ts`、`CapabilityManagementView.vue`（并发上限 + `Promise.allSettled`）、`server/src/http/route-registration.test.ts`/`api-contract.test.ts`、`e2e/catalog/admin-platform.md`、`e2e/admin-mcp-connector.integration.spec.ts` |
| D1 | `server/migrations/0150_knowledge_base_hierarchy.sql`（v8 改号；上游 0149 已被 `0149_usage_terminals` 占用；父子关系、连接 revision、删除旧端点及受管凭据引用/版本快照；无旧 Key 明文/密文快照；旧端点按受控加密存储＋fingerprint）、`server/src/modules/knowledge/*`（含管理端/部署配置换址守卫、删除占位与对账）、**`server/src/modules/tool/postgres-encrypted-credential-store.ts`（新增按版本校验的读取；v7 新增）**、`knowledge-routes.ts`、`knowledge-admin-routes.ts`、`apps/workbench-web/src/views/KnowledgeBasesView.vue`、`KnowledgeBaseDetailView.vue`、`apps/workbench-web/src/components/knowledge/*`、`apps/workbench-web/src/types/knowledge.ts`、`apps/admin-web/src/views/KnowledgeAdminView.vue`、`apps/admin-web/src/types/knowledge.ts`、`server/src/http/route-registration.test.ts`/`api-contract.test.ts`、`feature-rules.md`、`docs/design/data-model.md`、`docs/design/knowledge-base-hierarchy-plan.md`、**`docs/release/mac-mini-deployment-runbook.md`（§12.2 追加 `0150`、§12.6 如需）**、`scripts/ops/knowledge-deleting-reconcile.sql`、`e2e/catalog/knowledge.md`、Agent 设计记录（AS-05/07） |
| D2 | `server/src/modules/knowledge/weknora-knowledge-provider.ts`（检索展开、二次授权、`appendToolCitations`/`addCitationFooter`）、`server/src/modules/run/postgres-run-repository.ts`（执行前引用插入）、`server/src/modules/run/orchestration/{attempt-scheduler.ts,attempt-dispatcher.ts,run-event-recorder.ts}`、`dsh-acp-runtime-adapter.ts`、`platform-tool-bridge.ts`、`runtime-types.ts`、`manifest-compiler.ts`、`platform-tool-contracts.ts`、`postgres-conversation-repository.ts`（投影/SSE）、`docs/development/run-event.schema.json`、`runtime-manifest.schema.json`、`internal-ports.md`、`apps/workbench-web` chip/详情页脚、Agent 设计记录（AS-06/07/12） |

### 10.2 测试命令汇总

```text
# 说明（v5）：027a5de4 起移除 test:m5:* / test:review:* / test:observability / test:knowledge:integration 等具名脚本，
# 服务端测试按文件名归类，用根 test:unit / test:integration 加目录或文件选择；直接 node --test 在 server/ 下执行，
# 必须带 --env-file-if-exists=../.env（见 docs/development/development.md）。

# A
pnpm test:integration src/http
pnpm test:unit src/http
pnpm --filter @dsh-work/server typecheck
pnpm --filter @dsh-work/workbench-web test
pnpm --filter @dsh-work/workbench-web typecheck
pnpm exec playwright test --project=project-space  # P1：新增打开后撤权用例，不能用 P0 替代

# B
pnpm test:unit
pnpm test:unit src/http
pnpm --filter @dsh-work/server test:runtime   # 含 config/dsh/dsh-work-tool-policy.test.js
pnpm test:integration src/infrastructure/postgres/automation.integration.test.ts
pnpm --filter @dsh-work/server test:execution-container:e2e   # 需受控运行时；逐用例 skip，预算证据看 startup 集成测试
pnpm test:scripts

# C
pnpm --filter @dsh-work/server test:mcp:integration
pnpm --filter @dsh-work/server test:runtime
pnpm test:unit src/http
pnpm test:unit
pnpm test:e2e:mcp-admin

# D1
pnpm --filter @dsh-work/server test:m2:integration
cd server && node --env-file-if-exists=../.env --experimental-strip-types --test src/infrastructure/postgres/weknora-knowledge.integration.test.ts src/http/knowledge-api.integration.test.ts src/http/knowledge-admin-api.integration.test.ts
pnpm --filter @dsh-work/workbench-web test
pnpm --filter @dsh-work/admin-web test
pnpm test:e2e:knowledge-personal

# D2
cd server && node --env-file-if-exists=../.env --experimental-strip-types --test src/infrastructure/postgres/weknora-knowledge.integration.test.ts
pnpm --filter @dsh-work/server test:runtime
pnpm test:unit
pnpm test:e2e:knowledge-personal

# 通用静态与构建
pnpm typecheck
pnpm lint
pnpm build

# 发布前完整浏览器门禁（在隔离环境，逐套记录结果；P2 另按真实验收流程）
pnpm test:e2e     # P0 冒烟
pnpm test:e2e:p1  # P1 全量 = 13 个 project（CI 拆 test:e2e:p1:workbench + test:e2e:p1:admin）
# 再逐一运行实施基线 package.json / development.md 另行列出的 P1 脚本（如 test:e2e:mcp-admin、
# test:e2e:knowledge-personal、test:e2e:conversation-input）；单套用 pnpm exec playwright test --project=<套件>；
# 不能只跑上方 A/C/D 定向命令，P1 全部 skip 或环境缺失不算通过。
```

### 10.3 证据索引

| 类型 | 位置 |
|---|---|
| 线上版本/源码基线 | 生产 `edb4f823`（`v2026.12.01-01`，2026-12-01 22:06 部署；Release 已标 prerelease/“请勿部署”）；最新已发布 Release `027a5de4`（`v2026.12.02-01`，2026-12-02 05:53Z 发布、未部署）；实现基线 `1588446`（版本 `2026.12.03-01`，2026-12-03T00:13Z 合入 main；2026-12-03T01:30Z 复查 Release 仍 404、tag 最新仍 `v2026.12.02-01`）；生产部署记录/`release.json`/tar sha256 见 `evidence/08`，GitHub Release/PR 查询见 2026-12-03 记录 |
| 上游 12-03 同步（v8） | PR #21 `sync: 合并上游 #213～#220，版本 2026.12.03-01`（merge commit `1588446`，2026-12-03T00:13:04Z；11 commits、63 files、+1588/−370）；`server/package.json` releaseVersion 2026.12.03-01；新增 `server/migrations/0149_usage_terminals.sql`（`product_events.terminal`、`runs.client_terminal`，可空列＋CHECK，`add column if not exists` 幂等）与部署手册 §12.2 0149 说明；`releases/tags/v2026.12.03-01` 在 2026-12-03T00:42Z 为 404、T01:30Z 复查仍 404，tag 列表最新仍为 `v2026.12.02-01` |
| 生产回填清单 | 仓库根目录 `2026-12-02-production-diagnostics-checklist.md`（v2 已回填，自动化只读取证，2026-12-02）与根目录 `evidence/01`～`08`；`docs/release/` 下同名文件是未回填的 v1 副本，勿引用 |
| 生产回填原始证据 | `evidence/01-knowledge-bases-columns.txt`、`02-schema-migrations.txt`、`03-knowledge-constraints.txt`、`04-knowledge-connections.txt`、`05-connectors.txt`、`06-auth-check-logs.txt`、`07-403-samples.txt`、`08-deploy-records.txt` |
| 回填判读 | `docs/release/2026-12-02-production-diagnostics-findings.md`（v5 修订建议与决策单） |
| 审阅意见（v1） | `docs/release/2026-12-02-remediation-and-knowledge-hierarchy-plan-review.md` |
| 第三轮复审（v4） | 已并入本文件 10.4（不另建文件）；第二轮复审意见为仓库外评审，按 v3 修订记录追溯 |
| 403 草案 | 输入材料 `2026-12-02-workspace-access-403-fix.md`（仓库外，评审附件） |
| MCP 诊断 | 输入材料 `MCP诊断-携客云SRM与WeKnora知识库-2026-11-28.md`（仓库外，评审附件） |
| 周报 | 输入材料 `dsh-work-报错日志-2026-11-23_2026-11-29.md`（仓库外，评审附件） |
| 日志包 | 输入材料 `logs-2026-11-23_2026-11-29`（仓库外，评审附件） |
| 授权复核事件记录 | `docs/release/incident-2026-11-24-authorization-timeout.md`（§5 验收；其 §8.1–§8.4 链接随热修丢失，本计划恢复并同步 §5/§9 口径） |
| 启动探针修复 | `docs/release/incident-2026-11-24-startup-probe-retry-outage.md` |
| 迁移账本偏离 | `docs/release/migration-ledger-deviation-2026-11-24.md`（`0150` 生产核实与 §9.5 E-2 依据；`0149` 已由上游 12-03-01 占用） |
| 部署手册 | `docs/release/mac-mini-deployment-runbook.md`（§8.1–§8.4 恢复、§12.2 追加 `0150`、**§12.5**，12.6 如需；§12.4 已是 RP-S3，勿再占用） |
| 热修丢失证据 | `git grep` 逐 tag：`v2026.11.24-01`…`v2026.11.25-01` 存在接线，`v2026.11.26-01/-02` 为 0；`git tag --contains d6ea8c1e`；`git show 9e794eb8:server/config/dsh/dsh-work-tool-policy.js` 证明探测预算读取侧同源丢失；生产部署记录显示 11-25-01/11-26-01 未部署、11-26-02 无部署日志（`evidence/08`） |
| 403 关键代码 | `postgres-workspace-service.ts` 的 `resolveWorkspace`（v7 重锚：`server/src/modules/workbench/application/postgres-workspace-service.ts:107-136`，`:134` 抛出）、`conversation-routes.ts` 的 `POST /sessions`（`:132`/`:140`/`:168`）、`postgres-authorization-service.ts` 的 `resolveWorkspaceType:727-749`/`requireTeamRole:792-820`/`requireWorkspaceMembership:926-947` |
| MCP 关键代码 | `postgres-mcp-connector-service.ts`（`checkMcpConnector`/`setMcpConnectorStatus`/`resolveConnections`/`isUsable`/`assertRuntimeCredential`）、`manifest-compiler.ts` 的 `compileRuntimeManifest`、`dsh-attempt-patch.ts`、`dsh-acp-runtime-adapter.ts` 的 `inspectMcpConnection` |
| 知识库关键代码 | `0115_weknora_knowledge.sql`、`0143_personal_knowledge_bases.sql`（原 0136）、`weknora-client.ts:190-196`、`knowledge-connection.ts`（`ensureBootstrap:51-85`/`apiKey:135-145`）、`postgres-knowledge-base-service.ts`、`postgres-knowledge-admin-service.ts`（`updateConnection:174-243`（事务 `:194-238`）/`deleteBase:538-557`）、`postgres-encrypted-credential-store.ts`（`rotate:51-65`/`readBearerToken:67-85`）、`weknora-knowledge-provider.ts`（027a5de4 已改）、`platform-tool-contracts.ts`、`run-event-recorder.ts`、`attempt-scheduler.ts`、`postgres-run-repository.ts`；契约 `docs/development/run-event.schema.json`、`runtime-manifest.schema.json`、`internal-ports.md` |
| 知识库验收目录 | `e2e/catalog/knowledge.md`、`e2e/TEST-CATALOG.md`、`e2e/catalog/verification-log.md` |

### 10.4 修订记录

| 版本 | 日期 | 修订内容 |
|---|---|---|
| v1 | 2026-12-02 | 初稿：A/B/C/D 四工作流与验收计划 |
| v2 | 2026-12-02 | 按 v1 审阅意见修订：①修正 §2.3 回归窗口（自 `v2026.11.26-01` 起，`d6ea8c1e` 丢失）与本地无 12 月 tag 的基线证据；②按真实调用链重写 §3.1/§3.3，明确 `resolveWorkspace`/repository `:287`/`:294-296` 的落点、共享门禁统一 + 路由层重包机制、`requireWritableWorkspace` 归属、调用点审计；③修正 §2.2#1 的 `ConversationStarter` 挂载事实；④把 §5.5“并发上限 3”改为待实现项；⑤重建可执行测试命令表（根 `test:unit`、`--env-file-if-exists`、`test:m5:agent-members:integration`、`test:m5:revocation`、`test:execution-container:e2e`、`console-timestamps` 入口）；⑥补齐 0149 生产核实/单独评审/部署手册/data-model；⑦区分真实深度与可见 `depth`（`trueDepth`/`canCreateChild`）；⑧`updateOwner`/`convertToDepartment` 同一操作；⑨定案 `knowledge_truncated` 方案 A 与 `deleting` 对账交付物；⑩补充个人库边界、E2E 编号裁决、Agent 设计规范/生命周期记录、9.3 待决事项与本节修订记录 |
| v3 | 2026-12-02 | 按第二轮只读复审修订：①检索返回与引用提交前重核员工/Agent/子库授权并补并发撤权测试；②删除占位固化连接修订/受控旧端点/地址摘要，管理端与部署配置换址参加同一锁/CAS，外部效果不明保持 `deleting`；③截断事件必须确认落库，失败时工具不得回报“截断后正常成功”；④MCP 管理发现为入口起算的端到端发现 deadline（不含后续审计/健康写库），认证诊断/同步清理不得超预算；⑤授权工具探测预算须进入实际 Worker env 并测 6–8 秒样本；⑥保留平台管理员个人库查看与无树库转换/治理入口，个人库树由员工本人维护；⑦统一 403 suggestion 的“空间负责人”与测试断言，更新汇总、验收和发布步骤 |
| v4 | 2026-12-02 | 按第三轮只读复审修订：①B 补回工具探测预算读取侧（`server/config/dsh/dsh-work-tool-policy.js` 及测试、静态/行为检查）与周期复核时机（`pre_start` + `run.started` 后），一并恢复部署手册 §8.1–§8.4、修正 incident §5/§9 口径，并注明 11-26 是否部署需发布记录、42 tag 口径；②A 删除 `workspace-member-routes` 过期事实，新增 usage/content/`requireSessionAccess`/activity/timeline 落点审计与交付表，OpenAPI 改为新增 403 响应，补 P1 浏览器旅程；③C 补 status/凭据 refs 守卫、0057 历史行核对、诊断/预检清理/`close()` 退出兜底、`Promise.allSettled`、OpenAPI 错误码与测试；④D 定案删除占位期间禁止换址/轮换、存量 `unavailable` 删除只走受控对账、引用提交同事务 SERIALIZABLE，补全截断事件 schema/投影/注入路径与 `addCitationFooter` 归属，补迁移锁/备份/回滚验证（runner 无 down）、员工端可见性提示、data-model 迁移清单、AS-07/12；⑤PR-4 拆为 D1/D2，更新发布顺序、验收、文件清单、命令与 9.3 签署要求 |
| v5 | 2026-12-02 | 按生产回填证据与判读修订：①基线改为实现基线 `027a5de4`（`v2026.12.02-01`，已发布未部署；生产仍 `edb4f823`），记录 46 个提交、迁移重编号（`0136–0141`→`0143–0148`，上游新增 `0136–0142`）与 OpenAPI 契约文件删除；②A 根因叙事按证据重写（45 天窗口无计划文案 403、`department_manager` 0 人、`POST /sessions` 403 全部来自 MCP/Agent/工具、2 个已归档空间成员仍在、403 无审计），验收对象改为归档空间/非成员，原始工单先确认是否属 C；③B 标注潜在回归（11-24 后 0 次）、新增自动化 `authorization_denied` 17 次排查、6–8 秒样本改受控注入、生产有效硬超时为 5000；④C/D 事实按生产回填更新（7 连接器、`mold` `auth_type=none`、0057 残留、10 库/0 个人库/0 `unavailable`、约束与账本、连接 11-26 换址、WeKnora 当前 503）；⑤迁移 `0142`→`0149`，`owner_check` 保留（纠正“与树冲突”判断），部署顺序增加 027a5de4 升级前置；⑥契约任务改为 `route-registration`/`api-contract` 与前端类型；⑦记录已确认 D-1（基线）与 D-2（A 定界），其余见 9.4；v2/v4 修订记录中的迁移编号在 v5 统一为 0149 |
| v6 | 2026-12-02 | 按第四轮只读审阅修订：①A 归档空间直接打开不具备对话入口，浏览器改测打开后撤权/归档竞态，API 测固定 403；②D2 SERIALIZABLE 不足以保证撤权后交付，全部撤权入口与真实 DSH handoff 共用栅栏的机制须评审定案；③D1 删除占位新增受管凭据引用/版本，env-only Key 先迁入，存量无可信旧端点的 unavailable 不进入占位；④D1 父库仅直选自身，D2 才启用检索展开与 UI 包含提示；⑤C 的连接器其余数改 3；以上均未实施，9.3/9.4 仍待签署 |
| v7 | 2026-12-02 | 按第五轮只读审阅（基线 `027a5de4` 逐符号核对）修订：①**文档落点**：部署手册 §12.4 已被 RP-S3 占用，A 新章节改 **12.5**、D 如需 **12.6**；§12.2 已记录 027a5de4 的账本重命名与 0136–0148 兼容性，D1 只追加 0149；§8.1–§8.4 在 027a5de4 仍缺，B 恢复任务不变；②**A**：核实 `resolveWorkspaceType:727-749` 只认 active＋本人个人库/现任成员（空白/null 返回 null），前置校验成立；界面名称按 feature-rules 第 3 节为“项目空间”，suggestion 去掉不存在的「工作空间 → 成员」导航；重锚 `resolveWorkspace:107-136/:134`、`createSession:238-303/:288/:295-297`、`requireTeamRole:792-820`、`requireWorkspaceMembership:926-947`、`requireSessionAccess:243-260`（补 `:247` 本地空间拒绝）、`workspaceMemberRole:1296-1301`；`assertUsageRole:203-212` 现状把所有 403 改写为角色文案，须按类型区分；③**B**：`9e794eb8` 对应行改 `:821/:845`、策略读取侧 `:29/:68/:268-279`；补 Adapter 已拆分 `dsh-prompt-rendering.ts`、行号须按符号重定位；`authorization-check` 默认/范围、`deploy/runtime.env.example:63`、`DEFAULT_SETUP_TIMEOUT_MS` 各用途行号核实；④**C**：三个现状缺陷行号重锚（`:543`/`:547-550`/`:557`/`:570-577`/`:2132-2159`/`:2149`/`:216-217`），旧 `:2430-2457` 不可达；⑤**D**：`knowledge_truncated` 应为 Manifest **根**字段（根 `additionalProperties:false` 在 `:1099`），`knowledge_context` 是数组；`deleting` 只从 active 进入，竞态降级 `unavailable` 须先清空快照、不是恢复原状态；`deleting_connection_base_url` 须受控加密可读＋fingerprint，不能只存 HMAC；`readBearerToken` 无版本校验，需新增按版本读取；新增 `credential_refs` FK 会阻断既有 connector 删除路径，须映射可读错误；生产连接已用受管凭据（evidence/04）；data-model 清单需补 0133–0149；⑥9.3 第 10 项与 D-5 扩展为“按版本读取/端点加密/FK 删除路径”的签署前置。未实施，9.3/9.4 仍待签署 |
| v8 | 2026-12-03 | 按 GitHub 上游同步复核修订：①**新事实**：最新已发布 Release 仍为 `v2026.12.02-01`（`027a5de4`）；主线已到 `1588446`＝PR #21（上游 #213～#220，版本 2026.12.03-01，2026-12-03T00:13Z 合入），`v2026.12.03-01` 的 tag/Release 在 00:42Z 仍为 404；`v2026.12.01-01` 已被发布方标 prerelease 并注明“请勿部署”，修正 v7 所指记录矛盾。②**上游功能**：员工侧回答排版/标题样式（#213/#214）、执行中回复归属/步骤收起（#215/#216）、运营概览改版与终端统计（#217～#219：4 指标、双轴趋势、终端分布、员工使用页、页面访问/运行记录终端、Session 按员工筛选）、迁移 **`0149_usage_terminals`**（`product_events.terminal`、`runs.client_terminal`，可空列＋CHECK 幂等，上游原 0143）、部署手册 §12.2 补 0149 与 releaseVersion 2026.12.03-01。③**冲突处理**：实现基线由 `027a5de4` 前移到 `1588446`；本计划迁移由 `0149` 改为 **`0150_knowledge_base_hierarchy.sql`**（`0150` 不碰 `runs`/`product_events`）；发布顺序改为 12-01-01→12-02-01→12-03-01→D1，账本 192→199→200→201；§6.2/§6.8/§6.9/§7/§8/§9/§10.1/§10.3 同步改号。④**rebase 点**：A 的 `conversation-routes.ts`/`router.ts`/`run-orchestration-service.ts`/`postgres-project-service.ts`/`team-workspace-discussion-api.integration.test.ts`，D2 的 `postgres-run-repository.ts`/`dsh-prompt-rendering.ts`/`runtime-adapter.test.ts` 被 12-03-01 改动，需按符号重锚行号（2.7 有逐文件清单）；B/C 核心文件未改动，可直接实施（v10 修正：`main.ts` 有 1 行终端统计接线）。⑤新增 9.3 第 14 项（基线/迁移改号）与 D-1 追加确认；未实施，签署前不得开工 |
| v9 | 2026-12-03 | 按第七轮只读审阅意见修订四项：①D1 员工/管理端建根库与子库均固定 WeKnora 连接地址、修订、受管凭据版本及原客户端，在树锁/连接行锁下重验配置和当前操作者权限、部门成员及父库管理资格；换址或撤权先提交时禁止插入旧实例 `active` 库/默认 grant，只用旧客户端补偿并对账孤库；移动等待树锁后也重验权限。②B tick、自动化任务、项目任务三层 catch 分别用对应事件与真实可得的 ID，未建执行记录不伪造 `execution_id`/`reason_code`。③A 扩展现有 `project-space` P1 撤权旅程（入口命令由 v10 校正），发布前运行 P0 与当时登记的完整 P1 浏览器套件，P2 独立留证。仅修订计划，未实施、未新增签署。 |
| v10 | 2026-12-03 | 按第八轮只读审阅（本轮已 fetch `1588446` 并逐项复核）修订：①**A 的 P1 入口**改为 `pnpm exec playwright test --project=project-space`（仓库无 `playwright.project-space.config.ts`、无 `test:e2e:project-space` 脚本），发布前 P1 全量为 `pnpm test:e2e:p1`（CI 拆 `test:e2e:p1:workbench`/`test:e2e:p1:admin`）；②**12-03-01 变更范围**：`main.ts` 有 1 行终端统计接线（`:228`），修正“B 核心文件均未改动”，B rebase 需复核；部署手册 §12.2 只写“0149”迁移说明、未出现文件名 `0149_usage_terminals`，且头部“更新时间”未更新；③**B 自动化日志落点**：`markAdmission` 在 `postgres-automation-repository.ts:451`（由 `automation-service.ts` 调用）、通知判断在同文件 `:464`；tick catch 实为 `:80-82`，补 `start()` 首次 tick 的 `:73-78` catch 归属；④**行号与措辞校正**：`authorization-check.ts:46-56`、`verifyExecutionAuthorization` 当前两参/`phase` 为新增、`refreshHealth:650-667`（`:653`/`:720`）、`updateConnection:174-243`（事务 `:194-238`）、`readBearerToken` 校验 `algorithm`+`key_id` 不校验 `version`、`citation-footer.ts` 仅 `stripCitationFooters` 为导出函数、引用插入在 `createAttemptWithinTransaction`；⑤**发布状态**：2026-12-03T01:30Z 复查 `v2026.12.03-01` Release 仍 404、最新 tag 仍 `v2026.12.02-01`；本机 `origin/main` 已更新到 `1588446`；回填清单 v2 在仓库根目录（`docs/release/` 为未回填 v1 副本）；修复 v9 行脱离表格的格式问题。仅修订计划，未实施、未新增签署。 |
| v11 | 2026-12-03 | 按单开发者/证据驱动简化：①取消 §9.3 逐项评审签署与 §9.4 签署门禁，14 项设计按默认方案采纳并在 PR 记录；②新增 §9.5 证据清单（E-1 生产版本/账本、E-2 `0150` 前置、E-3 C 运营、E-4 Release、E-5 测试环境、E-6 原始工单），明确各 PR 的证据依赖与“证据到位即开工”；③D-1 基线按 `1588446` 采纳，Release 未产出时以该 commit 构建并记录；④B/A/C 证据已齐可立即开工，D1 需 E-2 与 12-03-01 升级验证，D2 需 D1 与交付栅栏结论；发布动作仍需生产/发布权限执行，但不设评审会签署。 |

**证据与开工状态（v11，随取证更新）**

| 项 | 状态 | 时间 |
|---|---|---|
| E-1 生产版本/账本 | 已有 2026-12-02 证据（`evidence/08`、`02`），部署前刷新 | 2026-12-03 |
| E-2 `0150` 前置 | 12-02 部分已有，待 12-03-01 升级后复核 + 版本可读性 | 2026-12-03 |
| E-3 C 运营状态 | 12-02 已有（`evidence/05`），运营操作前刷新 | 2026-12-03 |
| E-4 Release/构建 | 待产出（`v2026.12.03-01` 仍 404）或经批准以 `1588446` 构建 | 2026-12-03 |
| E-5 测试环境 | 待提供一次性 PostgreSQL/`.env` | 2026-12-03 |
| B/A/C 开工 | 证据已齐，可立即开工（验证需 E-5） | 2026-12-03 |
| D1 开工 | 待 E-2 与 12-03-01 升级验证 | — |
| D2 开工 | 待 D1 完成与交付栅栏结论 | — |

> v11 起不再保留“评审签署”表：设计取舍在 PR 记录，事实性未知按 §9.5 取证，发布由有生产/发布权限的人执行。
