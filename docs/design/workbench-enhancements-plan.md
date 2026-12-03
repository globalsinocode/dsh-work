# 工作台增强计划：origin/main 对齐、企业知识库个人库、Skill 广场分类、提示词增强与语音输入

本方案汇总 2026-11-28 核对本地仓库与 GitHub 差异后的处置计划，以及四项可独立交付的员工端增强方案（个人库、Skill 分类、提示词增强、语音输入）。审阅基线是 `origin/main`（`a60c53df`，2026-11-26）；实施每一批前必须重新抓取并变基到当时最新的 `origin/main`，迁移编号也在该时点分配，不把本文记录的基线 SHA 或编号当作长期预留。规则变化在实施时同步写入[功能规则](../development/feature-rules.md)，验收旅程写入[验收目录](../../e2e/TEST-CATALOG.md)对应分册；本文件只记录方案与决策。

## 1. 背景与现状核对

### 1.1 对齐前本地与远端差异

| 项 | 数值 |
| --- | --- |
| `origin/main` | `a60c53df`（2026-11-26），本地缓存引用原先停在 `a8ff1abc` |
| 当前分支 | `fix/post-deploy-502-503-2026-11-24` = `2b0684bc`，领先 5 / 落后 69 |
| 工作区 | 19 个已修改 + 7 个未跟踪 |
| 26 个变更路径与上游对比 | 15 个逐字节相同，11 个是更旧的版本，上游不存在的 0 个 |
| 本地 `main` | `8d6735ba`（2026-11-03），领先 256 / 落后 192 |

结论：**本地没有 GitHub 上没有的内容**。当前分支的 5 个提交已由 PR #10、#11 合入上游，SHA 不同只因合并时提交信息被写坏成乱码（源码文件无替换字符）。工作区那 11 个"差异"全部是旧版本，直接在旧分支提交并推送会回退上游已完成的工作（例如重新引入已删除的 AI Hub 登录配置、丢掉错误记录的 sourcemaps 处理与项目空间 E2E 用例、把会话返回交互改回旧行为）。

本机抓取远端必须先设置 TLS 后端：`git -c http.sslBackend=openssl fetch`。默认的 schannel 后端在签名时返回 `SEC_E_NO_CREDENTIALS (0x8009030e)`，与凭据助手无关。

### 1.2 现状复核结论

**结论一：Skill 广场的"分类"实际是来源标签。** 员工端 `apps/workbench-web/src/views/SkillPlazaView.vue` 已有分类标签页与卡片上的分类标签，标签集合由 `skill.category` 去重派生；但库里这个字段只有三个硬编码来源值：管理端安装写入 `已安装 Skill`（`server/src/modules/skill/admin-skill-installation-service.ts`），员工提交审核通过写入 `员工创建 Skill`（`server/src/modules/skill/skill-submission-review-service.ts`），数据库默认值 `未分类`（`server/migrations/0006_m4_skill_management.sql`）。没有业务分类清单、没有搜索、没有分类计数。

**结论二：语音输入在所有端都只是占位，但现有麦克风入口保留并在本批实现。** `packages/workbench-components/src/TaskComposer.vue` 的麦克风按钮调用 `showVoiceMessage()`，只弹出"语音输入不在当前版本范围内，可继续使用文字或文件输入"。全仓库（含旧 `main` 支线）没有 `MediaRecorder`、`getUserMedia`、`SpeechRecognition`、音频上传或 ASR 客户端。平台侧没有音频输入通道：ACP 测试替身只声明 `promptCapabilities.audio: false`，真实 DSH 链路与模型网关也不接收音频，因此不能把录音直接塞进现有 DSH Prompt；本批保留所有端现有麦克风图标，新增浏览器录音 → 平台托管 ASR → 文字回填输入框的确定性媒体处理链路，用户确认发送文字后才进入 Run/Attempt → DSH。

**结论三：提示词增强不存在。** 全仓库只有运行提示词里出现"润色、翻译"等字样，不是输入框功能。输入区已有可复用的扩展点：`TaskComposer` 的 `leading-actions` 插槽（对话中的"添加知识库"就走这里）；但 `TaskComposer` 没有 `defineExpose`，输入框内容对调用方不可读，需要补一个受控读写入口。

### 1.3 迁移编号基线

审阅基线 `a60c53df` 的迁移编号上限是 `0135`（`0135_usage_analytics_indexes.sql`）。下文用 `N1`、`N2`、`N3`、`N4` 表示个人库、Skill 分类、语音转写与提示词增强各自在**合并前从最新 `origin/main` 分配的下一个可用四位编号**。若四批采用堆叠分支，候选编号在当前基线下依次为 `0136`、`0137`、`0138`、`0139`；若独立排期或期间主干新增迁移，则在变基后重编号。旧分支功能岛同样只在实际排期时从最新主干分配编号，不预占 `0140+`。

**实际编号（2026-12-02）：** 上游主干在此期间新增了 0136～0142，四批迁移按本节规则重编号为：个人库 `0143`、Skill 分类 `0144`、语音转写 `0145`（另有 `0147` 限额、`0148` 策略证据）、提示词增强 `0146`。下文中的 `0136`～`0141` 为当时的候选编号。

## 2. 决策清单

| 编号 | 决策 |
| --- | --- |
| D1 | 新建个人库需要 `knowledge:bases`，与部门库一致 |
| D2 | 个人库仅创建者可见，不进入部门授权计算 |
| D3 | 员工侧不提供"个人库授权给部门"，要共享只能由平台管理员转换 |
| D4 | 管理端仅平台管理员可列出个人库并看到所属员工，可由平台管理员转为部门库 |
| D5 | 个人库不引入新权限码，沿用 `knowledge:view/docs/bases` 三级 |
| D6 | Skill 分类清单为服务端唯一真源，前端经接口获取，不在两个前端各复制一份 |
| D7 | Skill 分类不加数据库 `CHECK`，由服务层归一化，清单演进不必每次迁移 |
| D8 | 历史自由文本分类在当前 `skills` 投影中归一化为“其他”；已发布 `skill_versions` 不回写，读取时映射为“其他” |
| D9 | 提示词增强经既有 Run/Attempt → Runtime Adapter → DSH 链路实现，新增一个无 Session 的系统运行入口，不新增模型直连路径 |
| D10 | 提示词增强不在业务表、审计、错误记录和使用情况中额外保存原文；原文仍作为不可变 Attempt Manifest 的受控执行输入保存，沿用平台 Run/Attempt 保留策略。增强结果正文只保留在 `prompt_enhancements.enhanced_text` 最多 7 天；`run_events` 不保存增强正文；该 purpose 终结后删除 DSH `sessions/` 会话日志，不宣称 DSH 侧零留存 |
| D11 | 提示词增强每用户滚动 1 小时最多受理 20 次、同时最多 1 个 `pending/running`；配额检查、在途占位和记录创建必须在数据库事务中原子完成 |
| D12 | 保留所有现有麦克风图标并实现真实语音转文字；浏览器只录音，平台调用管理员配置的 OpenAI 兼容 ASR，转写文字由用户确认/编辑后发送，不自动发起对话 |
| D13 | 旧分支一律不整体合并进 `origin/main`，按功能岛提取 |
| D14 | 提示词增强首期只在个人空间的新对话与 AI 同事单聊/续写启用；项目空间、群聊、任务对话、纯评论和管理端不启用 |
| D15 | Skill 历史已发布版本不可回填改写；未知旧分类只在读取投影中归为“其他”，新草稿与新版本才写固定分类 |
| D16 | 四项增强独立交付；迁移编号在各批变基到最新主干后分配。需要连续编号时使用堆叠分支，不在多个同基线独立分支中长期预占编号；语音转写与提示词增强同批实施时也使用两个迁移 |
| D17 | 平台侧语音音频只存在于浏览器内存、单次平台请求与上游调用过程，不写数据库、对象存储、日志、审计正文或 Attempt；单段最多 60 秒、10 MB。上游是否留存以经批准的供应商策略/DPA 为准，平台不得宣称其零留存 |
| D18 | 语音转写是确定性的受控媒体服务，不建立第二套 Agent Loop，也不经过 DSH；ASR 不可用时明确失败，不降级到浏览器 Web Speech 或前端直连厂商 |

## 3. 第一批：对齐 origin/main

### 3.1 步骤

1. 抓取远端：`git -c http.sslBackend=openssl -c credential.helper='!gh auth git-credential' fetch origin --prune --tags`
2. 保留现场：`git stash push -u -m "pre-align-2026-11-28"`。已确认工作区没有上游没有的内容，这一步只作回滚保险，计划内不再 `pop`。
3. 基于上游建工作分支：`git switch -c docs/workbench-enhancements-plan-2026-11-28 origin/main`
4. 安装依赖：使用仓库指定的 Node 与 pnpm 执行 `pnpm install --frozen-lockfile`（`package.json` 与锁文件已随上游变化）。
5. 第三批至第五批的旧分支本批不动，保留给分支处置使用。

### 3.2 验收

- `git status --porcelain` 除本计划文档（如尚未随批次一提交）外无输出；本计划文档提交后应为空。
- `git rev-list --left-right --count HEAD...origin/main` 为 `0 0`。
- `git log -1` 指向 `a60c53df`。
- `pnpm typecheck` 通过。

### 3.3 失败处理

`pnpm install` 失败先确认 registry 与代理配置；本机 TLS 通道已知不稳定，不得把旧 `node_modules` 当作安装成功，也不得跳过类型检查后宣称对齐完成。

## 4. 第二批：企业知识库个人库（迁移 `N1`；当前候选 `0136`）

当前模型里知识库必须归属一个部门（`external_knowledge_bases.owner_department_id` 非空，且有到 `org_departments` 的外键），员工只能在自己所属的部门下建库，没有部门的员工既看不到任何知识库也不能新建。本批引入"归属可以是部门或员工本人"的二选一模型。

### 4.1 数据模型

变基最新主干并分配编号后新增 `server/migrations/<N1>_personal_knowledge_bases.sql`（当前候选 `0136`）：

- `owner_department_id` 去掉 `not null`。
- 新增 `owner_user_id text`。
- 互斥约束：`check (num_nonnulls(owner_department_id, owner_user_id) = 1)`。
- 复合外键 `(tenant_id, owner_user_id) references users(tenant_id, id)`；`users` 已有 `unique (tenant_id, id)`，无需改表。
- 部分索引 `(tenant_id, owner_user_id) where owner_user_id is not null`。

存量行都有部门，不需要回填。迁移注释只引用[功能规则](../development/feature-rules.md)第 11 节，不引用已在上游删除的设计文档，避免文档链接校验失败。同步更新[数据模型](data-model.md)的 `external_knowledge_bases` 行：归属为部门或员工二选一，个人库不进入部门授权计算。

### 4.2 员工端服务

- `server/src/modules/knowledge/knowledge-access.ts`：`visibleBaseIdsSql` 改为"部门授权命中的知识库"与"`owner_user_id = 当前员工`的知识库"的并集。原规则（所属部门上的授权、上级部门勾选包含下级）不变，个人库只是新增一条本人所有权来源。
- `server/src/modules/knowledge/knowledge-base-service.ts`：`KnowledgeBaseView` 增加 `scope: 'department' | 'personal'`、`ownerUserId`、`ownerName`，`ownerDepartmentId` 与 `ownerDepartmentName` 允许为空；`create` 的 `ownerDepartmentId` 改为可选。
- `server/src/modules/knowledge/postgres-knowledge-base-service.ts`：
  - `visibleBases` 的部门改为 `left join`，同时取 `owner_user_id` 与员工显示名。
  - `ownedByMe` 改为"是归属部门的成员"或"是所有者本人"。
  - `create`：传了部门走现有校验并写入部门授权；没传部门则写 `owner_user_id`，不写任何部门授权。两条路径都先要求 `knowledge:bases`。
  - `addGrant`：对个人库直接拒绝，提示"个人库只能自己使用；如需共享请联系平台管理员转为部门库"。
  - `view` 按 `scope` 输出归属展示；`canManageDocuments`、`canManageBase` 仍由"本人可管理"与权限级别共同决定。
- `server/src/http/workbench/knowledge-routes.ts`：`ownerDepartmentId` 由必填改为可选，省略即个人库。
- 检索链路不需要改代码：`server/src/modules/knowledge/weknora-knowledge-provider.ts` 已用 `visibleBaseIdsSql` 判断可见性，个人库自动只对本人生效。

### 4.3 管理端

- `server/src/modules/knowledge/postgres-knowledge-admin-service.ts`：`listBases(actorId)` 改 `left join` 部门与用户，返回 `scope`、`ownerUserId`、`ownerName`；个人库的 `ownerDepartmentId` / `ownerDepartmentName` / `ownerDepartmentActive` 输出 null。个人库只对平台管理员返回，知识模块只读管理员不返回个人库；过滤必须在服务端按 actor 完成，不能只靠前端隐藏。`createBase`、`updateOwner`、`addGrant`、`revokeGrant`、`deleteBase`、`restoreBase` 等返回列表的写方法也传同一 actorId，避免写操作响应里带出个人库。
- 管理端 `addGrant`、`revokeGrant` 及任何授权写入口必须在服务端读取 scope；个人库统一拒绝并返回类型化 409/422，不能依赖前端隐藏按钮。个人库共享的唯一入口是下述转换事务。
- `updateOwner` 增加显式转换意图：PATCH 请求新增可选 `convertToDepartment: true`。只有该字段为 true 且当前 `scope = 'personal'` 时才进入个人转部门事务；当前为 personal 但未带该字段时返回 422 `CONVERT_CONFIRMATION_REQUIRED`，不得按普通改归属处理。该分支须额外通过平台管理员专属校验，只有 `knowledge:write` 的模块管理员不能转换。并发或重复转换（当前 scope 已是 department 且带该字段）返回类型化 409 `KNOWLEDGE_BASE_NOT_PERSONAL`；普通部门库修改归属不传该字段，仍沿用模块写权限并写 `knowledge.base.owner` 审计。事务先锁知识库行并确认当前 `scope = 'personal'`，把该库可能存在的全部异常/遗留 active grants 置为 invalid，再改 `owner_department_id`、清空 `owner_user_id`，最后以 `insert ... on conflict ... do update` 只建立或接管目标部门授权，固定 `granted_via = 'admin'`、`include_descendants = true`，写审计 `knowledge.base.convert`。请求体不接受 `ownerUserId` 或 `scope: personal`，出现即 422，因此部门转个人被拒绝。
- 管理端路由 `PATCH /api/admin/v1/knowledge/bases/:knowledgeBaseId` 路径不变；请求 Schema 增加可选 `convertToDepartment`，响应 Schema 增加 scope/nullable 字段；`GET /bases` 传当前 actor 以便服务端过滤个人库，不新增端点。
- `apps/admin-web/src/types/knowledge.ts` 与 `apps/admin-web/src/views/KnowledgeAdminView.vue`：个人库标"个人库"并显示所属员工；`attentionOf`、`counts.noGrant`、`counts.ownerDeleted` 和行内徽标必须按 `scope === 'personal'` 排除个人库，个人库不进入"需要处理"；个人库隐藏授权操作；新增"转为部门库"动作，确认框提示原创建者可能失去访问，提交时带 `convertToDepartment: true`。

### 4.4 员工端前端

- `apps/workbench-web/src/types/knowledge.ts` 同步字段。
- `apps/workbench-web/src/components/knowledge/CreateKnowledgeBaseDialog.vue`：归属下拉首项为"仅自己可见（个人库）"，默认仍为本人主部门；选个人库时隐藏部门选择与"包含下级"，并把提示改为"仅自己可见"。
- `apps/workbench-web/src/views/KnowledgeBasesView.vue`：个人库卡片标"个人库"，搜索同时匹配名称与所有者；个人库的"可见部门数"改为"仅自己可见"。
- `apps/workbench-web/src/views/KnowledgeBaseDetailView.vue`：归属显示"我的个人库"，隐藏"管理可见部门"入口，`KnowledgeGrantDialog` 不对个人库打开。

### 4.5 API 契约与 P0 冒烟替身

- 同步修改 `docs/development/openapi-workbench.json` 与 `docs/development/openapi-admin.json`：`ownerDepartmentId`、`ownerDepartmentName` 允许为空；新增 `scope: department | personal`、`ownerUserId`、`ownerName`；员工创建请求允许省略 `ownerDepartmentId`，但不能同时提交个人所有者字段；管理端更新请求新增 `convertToDepartment` 并写明个人转部门语义；管理端列表接口写明个人库仅平台管理员可见。
- 增加请求/响应契约测试，分别断言部门库与个人库两个形状，以及省略 `ownerDepartmentId` 的创建请求；另断言 `convertToDepartment` 缺失时不能转换、为 true 时转换、当前已是部门库时返回 409，以及 `ownerUserId`/`scope: personal` 被拒绝。`openapi-coverage.test.ts` 只覆盖 method/path，不能替代字段 Schema 测试。
- `server/src/testing/p0-smoke/memory-knowledge.ts` 增加测试身份的个人库夹具并支持不带部门创建；`server/src/testing/p0-smoke/memory-knowledge-admin.ts` 增加个人库列表（仅平台管理员）、服务端拒绝个人库授权与转换逻辑。两个替身的行为必须与 PostgreSQL 实现一致，否则 P0 冒烟会给出与真实链路相反的证据。

### 4.6 规则与验收

- [功能规则](../development/feature-rules.md)第 11 节新增个人库条目：本人所有、仅本人可见、创建需 `knowledge:bases`、员工不可授权、没有部门的员工也可以拥有个人库、管理端仅平台管理员可查看个人库并转为部门库、转换写审计、检索仍要求查看级别。
- [企业知识库分册](../../e2e/catalog/knowledge.md)更新 `KB-P0-01`、`KB-01`、`KB-02`、`KB-03`、`KB-ADM-02`，新增 `KB-09 个人库生命周期`（创建 → 仅本人可见 → 他人不可见 → 管理员转为部门库 → 部门可见）。

### 4.7 测试

- `server/src/http/knowledge-api.integration.test.ts`：不带部门创建个人库；本人可见、其他员工返回不存在；没有部门的员工只能建个人库；员工对个人库授权被拒绝；个人库不受"至少保留一个可见部门"约束。
- `server/src/http/knowledge-admin-api.integration.test.ts`：个人库只对平台管理员出现在列表，且不进入"需要处理"/不标"无可见部门"/"归属部门已删除"；知识模块只读管理员列表不含个人库；直接调用管理 API 为个人库增删授权被拒绝；只有知识模块写权限的管理员不能转换，平台管理员可以转换；不带 `convertToDepartment` 的 PATCH 不能把个人库转成部门库，重复转换返回 409，并发双转换只有一个成功；转换后清理异常遗留授权，只保留目标部门管理员授权、清空 `owner_user_id` 并写 `knowledge.base.convert`；覆盖目标部门已有员工授权、已有管理员授权与其他异常 active grant。
- `server/src/infrastructure/postgres/weknora-knowledge.integration.test.ts`：个人库只在创建者自己的个人会话被检索，他人会话不可见。
- P0：`e2e/knowledge.spec.ts`、`e2e/knowledge-admin.spec.ts` 按新增旅程补内存替身断言。
- P1：新增知识库专用浏览器 fixture/config（可丢弃 PostgreSQL、两名员工、平台管理员、WeKnora 测试 HTTP 服务），覆盖创建者新建个人库 → 另一员工列表与深链均不可见 → 管理员不能直接授权 → 管理员转为部门库 → 目标部门员工可见。该旅程不得由 P0 替身代替。

### 4.8 边界

- 创建者失去 `knowledge:bases`：不能再新建，但仍有 `docs` 及以上级别时可以管理自己已有的个人库；低于 `view` 时个人库也不可见（沿用列表接口的查看级别门槛）。
- 个人库被转为部门库后，原创建者若不在该部门会失去访问。这是预期行为，由管理端确认框明示，并在审计里记录。
- 会话已添加的个人库被转换后，`available` 按新授权实时计算，不迁移 `session_knowledge_bases`。
- 员工账号目前是软删除，`owner_user_id` 外键不设级联；若将来硬删用户，须先转换或删除其个人库。这一条按现状记录，不在本批实现。
- 团队空间一期不检索企业知识库的既有约束不变。

## 5. 第三批：Skill 广场固定分类（迁移 `N2`；当前候选 `0137`）

### 5.1 分类真源

新增 `server/src/modules/skill/skill-categories.ts` 作为唯一真源：导出分类清单常量、默认分类，以及把任意输入归一化到清单的函数（非法值与空值都归"其他"）。初版清单（评审可调整）：

`MES 生产`、`PLM 研发`、`品质管理`、`文档办公`、`AI 方法`、`研发技术`、`通用协作`

> 2026-12-03：初版清单（原为办公与文档 / 数据与分析 / 写作与内容 / 研发与技术 / 业务与客户 /
> 沟通与协作 / 其他）已按业务场景替换，默认分类随之改为“通用协作”，见 PR #22。

新增只读接口，让前端不再各自维护常量：

- `GET /api/workbench/v1/skill-categories`
- `GET /api/admin/v1/skill-categories`

两条路由必须同步写进 `docs/development/openapi-workbench.json` 与 `docs/development/openapi-admin.json`。`server/src/http/openapi-coverage.test.ts` 会逐条比对已注册路由与接口文档，漏写会让 `pnpm test:unit` 失败。同时在 `server/src/domain/admin-permissions.ts` 的 `ROUTE_SEGMENT_RULES` 注册 `'skill-categories': { kind: 'module', module: 'skill' }`；该测试还会校验每条管理路由都有权限归属，漏注册会让任务失败。

### 5.2 写入点与安装/审核契约

- `server/src/modules/skill/skill-package.ts`：`SkillPackage`、`SkillPackageArtifact` 与 `createSkillPackage` 增加规范化后的 `category`。`SKILL.md` 的 `category` 允许缺省，缺省或非法值归“其他”；员工提交因此可以缺省，但进入审核/安装计划后必须已有一个规范值。解析侧必须在 `parseSkillFiles` 展开原始元数据之后用规范化值覆盖，不能依赖 `...metadata` 的字段顺序；`createSkillPackage` 必须把 `category` 写进生成的 SKILL.md，保证重新解析稳定。
- 分类进入管理端安装的通道固定为平台参数：ZIP 直装用 `POST /skill-installations?category=<URL 编码分类>`（原始字节请求体不变）；链接直装在 JSON 增加 `category`；管理助手安装把分类放入 Manifest 的 `installation_category`，并写入提案记录与提案摘要（`source` JSON 或新增列），confirm 按摘要锁定值创建专用 Run，不接收分类。管理助手安装的分类由管理端在发起安装会话时选择，未选择时拒绝发起，不交给模型生成或覆盖。`installation_category` 与 `installation_source` 一样只允许平台写入；同步修改 `server/src/modules/runtime/runtime-types.ts`、`docs/development/runtime-manifest.schema.json`、`admin-run-entry` 与管理助手提案/确认。ZIP 中每个包可声明自己的分类；根包缺省时采用管理员选择，依赖包缺省时归“其他”，不得把根包分类隐式复制给全部依赖。
- `server/src/modules/skill/admin-skill-installation-service.ts`：安装计划保存每个包的分类，分类进入结构化安装计划与 `planSha256`，confirm 只消费摘要锁定的分类，不能在确认时另传未锁定值；`skills` 与对应 `skill_versions` 写入同一分类，不再写死“已安装 Skill”。相关 prepare/confirm DTO、OpenAPI、安装记录和篡改/并发测试同步修改。
- `server/src/modules/skill/skill-submission-review-service.ts`：删除 `SUBMISSION_CATEGORY` 常量；提交物化时使用包内规范分类。管理员审核面板可在启动严格试运行**之前**调整分类；分类进入锁定版本、配置指纹与审核计划。任何分类变化创建或更新草稿后，清除/失效该版本已有试运行证据并要求重跑，不能在 publish 事务中静默改写已验证版本。approve 请求携带锁定的 submission version/category 摘要并在事务中复核，分类变化写审计。
- `server/src/modules/skill/skill-test-evidence.ts`：`runtimeSkillFingerprint` 增加分类；任何分类变化必须使该版本的严格试运行证据失效并要求重跑，不能只改数据库分类列。
- 读取侧：在 Skill 模块提供同一套 SQL 分类映射表达式/查询帮助器，员工广场、管理端 Skill/版本列表、安装与审核投影、搜索、筛选和分类计数都必须复用；历史未知值统一投影为“其他”，不能只改员工列表的一条 SELECT，也不回写不可变版本。

### 5.3 迁移与历史数据

变基最新主干并分配编号后新增 `server/migrations/<N2>_skill_category_taxonomy.sql`（当前候选 `0137`）：只把可变的 `skills.category` 历史未知值更新为“其他”，**不更新已发布 `skill_versions`**，避免触发 `skill_versions_immutable` 并破坏历史配置指纹。新草稿和新版本由服务层只写规范分类；历史版本在读取、筛选与计数时映射为“其他”。不加数据库 `CHECK`（见 D7），理由写进迁移注释。升级路径测试须先迁移到 `N2` 之前、插入多种历史自由文本，再单独应用 `N2` 并直接查库与读取投影，不能只在全新数据库上断言。

### 5.4 员工端

`apps/workbench-web/src/views/SkillPlazaView.vue`：

- 分类标签改为清单驱动，`全部` 加全部分类；每个标签显示该分类的 Skill 数量，数量为 0 的分类也显示，避免分类"时有时无"。
- 新增搜索框，按名称、说明、分类过滤，与分类筛选叠加生效。
- 空结果按"该分类暂无 Skill"提示，与"加载失败"分开。
- `apps/workbench-web/src/stores/content.ts` 增加分类清单缓存与刷新方法。

### 5.5 管理端

- `apps/admin-web/src/components/SkillInstallationPanel.vue`：新增"分类"必选下拉，选项来自 `/skill-categories`；ZIP 直装随请求带根包分类，链接直装写入 JSON，管理助手安装走 Manifest 参数。
- `apps/admin-web/src/components/SkillSubmissionReviewPanel.vue`：展示提交分类，允许发布前修改，变更写审计并使该版本严格试运行证据失效。

### 5.6 规则与验收

[功能规则](../development/feature-rules.md)第 5 节补充分类规则（清单由平台维护；管理端 ZIP/链接直装与管理助手安装都必须为根包指定分类，助手路径由平台参数固定、不交给模型生成；员工提交可缺省并归“其他”；非法值归“其他”；分类变更使严格试运行证据失效；员工端分类来自清单；历史已发布版本不回写）。[个人工作台分册](../../e2e/catalog/workbench.md)更新 `EMP-CATALOG-01`；[Skill 创建专家分册](../../e2e/catalog/skill-creator.md)更新 `SKC-01`、`SKC-02`。

### 5.7 测试

分类归一化单测；安装 prepare → plan digest → confirm 的分类传递、ZIP 查询参数/链接 JSON/助手 Manifest 三条入口、依赖包策略和篡改拒绝测试；审核分类变化使旧试运行证据失效的服务层测试；`runtimeSkillFingerprint` 包含分类的测试；`server/src/infrastructure/postgres/m4-skill-management.integration.test.ts` 注入未知 `skills.category` 与已发布 `skill_versions.category`，断言员工 API、管理 API、安装/审核投影、筛选和计数都只返回“其他”，同时数据库中的已发布版本原值不变；另用迁移升级测试覆盖 `N2`；前端组件测试覆盖分类筛选与搜索；扩展 `e2e/personal-workbench.spec.ts`（其中已有 `/skills` 与 Skill 广场导航用例）。新增管理路由后 `openapi-coverage.test.ts` 与 `admin-permissions.test.ts` 必须通过；P0 在 `server/src/testing/p0-smoke/workbench-routes.ts`、`admin-routes.ts` 与内存数据补 `skill-categories`，并在 `e2e/mvp-smoke.spec.ts` 的安装页断言分类下拉可用，避免 P0 管理端请求未注册路由。

## 6. 第四批：对话输入区（迁移 `N3`/`N4`；当前候选 `0138`/`0139`）

### 6.1 保留麦克风并实现语音转文字

`packages/workbench-components/src/TaskComposer.vue` 保留现有麦克风按钮、位置和可访问名称，桌面与窄屏使用同一能力，不再设计“宽屏隐藏”。首次点击通过 `navigator.mediaDevices.getUserMedia({ audio: true })` 请求麦克风权限，并用 `MediaRecorder` 在浏览器内存录音；按钮切换为红色停止态并显示计时，再次点击停止，达到 60 秒自动停止。转写期间显示加载态并禁止重复录音，但不锁住用户继续编辑或发送已有草稿。

浏览器按能力探测选择实际支持的编码，首期允许 WebM/Opus、Ogg/Opus、MP4/AAC；没有 `getUserMedia`、`MediaRecorder` 或允许编码时保留按钮并提示当前浏览器不支持，不使用 `SpeechRecognition` / `webkitSpeechRecognition`，也不把音频直接发送第三方。录音为零字节、超过 10 MB、权限拒绝、无输入设备、页面隐藏/卸载或用户取消时立即停止 track 并释放 Blob，不上传或不再应用迟到结果。每次开始录音生成 `operationId` 并固定 composer generation；发送、清空、切换会话、切换路由或组件卸载都会递增 generation、abort 本地录音/上传/上游请求并使该 operation 永久失效，迟到结果直接丢弃，不能挂到下一条草稿。

成功转写不自动发送：正常情况下把文字插入“开始录音时的选择区/光标位置”，前后按需补一个空格；若录音期间草稿或光标选择变化但 generation 未失效，则展示待插入文字和“插入到当前光标”确认，不覆盖用户的新编辑。若期间已发送或清空，结果不再展示为可插入当前 composer。所有失败均保留原草稿。

### 6.2 平台托管 ASR 边界与管理配置

新增领域端口 `SpeechTranscriptionPort`，首版实现 OpenAI 兼容 `POST /audio/transcriptions`，服务端以 multipart 上传音频并固定管理员配置的 `model`，只读取规范化后的 `text`。这是一项确定性媒体处理服务，不建立 Agent Loop、不创建 Run/Attempt，也不绕过 DSH 去执行 Agent；用户把转写文字作为普通消息发送后，才进入现有 Run/Attempt → Runtime Adapter → DSH 链路。

管理端在“模型”模块新增“语音转写”配置区与 API，沿用 `admin:model:read/write`：配置显示名称、固定 HTTPS `baseUrl`、模型名、启用状态和 API Key；API Key 复用 `credential_refs` / `credential_secrets` 的 AES-256-GCM 加密存储，响应只返回来源与末四位。保存与连通性测试只允许平台/模型写管理员，浏览器从不拿到 endpoint 或密钥。服务端禁止请求体覆盖 URL、模型或鉴权。

ASR 使用独立的部署 host allowlist。保存、连通检查和每次转写都解析全部 A/AAAA，拒绝 loopback、private、link-local、reserved、组播与云 metadata 地址；任一混合解析结果不安全即整体拒绝。首版禁止重定向；实际连接固定到已校验地址，同时保持原 hostname 的 TLS SNI/Host 并校验证书，避免 DNS rebinding。部署代理若无法保证等价目标校验则不允许启用 ASR。测试覆盖 IPv4/IPv6、整数/映射地址、混合解析、DNS 变更和重绑定。

启用前必须记录并由平台管理员确认 ASR 供应商/自建服务的数据地域、音频与转写保留期限、是否用于训练、子处理方和 DPA/企业批准编号；只有供应商提供可验证的 zero-retention 配置时管理页才能显示“上游不留存”，否则披露实际策略。平台只承诺自身不持久化，不能替上游承诺零留存。

配置表随迁移 `N3` 一并新增，例如 `speech_transcription_settings`：每租户至多一条，保存 `base_url`、`model`、`credential_ref_id`、`status`、经批准的 host、数据地域/保留/训练用途披露、批准引用、最近检查结果/时间与更新人，不保存密钥正文。该表同步写进[数据模型](data-model.md)。未配置、停用、策略未确认或最近检查失败时员工端麦克风仍保留，点击后在录音前明确提示“语音转写尚未配置/暂不可用”，不采集音频。

### 6.3 语音上传、校验、限流与数据边界

新增：

- `GET /api/workbench/v1/speech-transcription/status`：只返回 `{ enabled, maxSeconds: 60, maxBytes: 10485760, supportedFormats }`，不返回上游配置；
- `POST /api/workbench/v1/speech-transcriptions`：已登录员工以二进制请求体上传单段音频，`Content-Type` 仅作提示，服务端流式计数并在 10 MB 处中止；成功返回 `{ text }`，不创建持久记录；
- 管理端配置、读取与检查接口同步写入 `docs/development/openapi-admin.json`，员工两条接口写入 `openapi-workbench.json`，字段 Schema 与错误码另有契约测试。

服务端使用小型、受限的音频容器探测实现或已审核库校验 magic bytes、容器与 codec，不只信任 MIME/扩展名；实现前选库须锁定版本并经过依赖与恶意输入审查，禁止为探测启动任意 Shell。无法确认格式、声明与实际不符、空录音、超过限制统一在调用 ASR 前拒绝。60 秒以浏览器自动停止为体验控制，服务端还必须核验时长：优先使用能可靠读出时长的容器（Ogg/Opus 的 granule position、MP4 的 mvhd）；Chrome `MediaRecorder` 常见的 WebM 没有 Duration 元数据，首版必须二选一——受控扫描 Cluster 时间戳，或浏览器重封装后再上传；两者都不可用时按 `SPEECH_DURATION_UNVERIFIABLE` 稳定拒绝，不能仅凭客户端计时放行。该选择与 WebM 编码必须在 P2 设备矩阵验证，不能默认所有浏览器都有可读时长。

限流在平台入口完成。身份认证后、读取请求体之前，先原子取得“每员工同时 1 个上传/转写”的活动槽；有 `Content-Length` 时缺失合理媒体类型或超过 10 MB 立即拒绝，未知/分块长度仍用流式硬上限。另设每员工每分钟最多 6 次、来源 IP 每分钟 30 次的上传尝试桶，所有尝试（含格式错误、慢速上传和超限）计次数；滚动 24 小时累计有效音频最多 30 分钟，只有完成容器校验后才计分钟，已调用上游则按核验时长结算。活动槽在请求结束、客户端断开或 45 秒上游超时后释放，并有租约/心跳及进程重启过期兜底。来源 IP 使用平台现有 `clientAddress` 口径（仅当直连地址为回环时采用 `X-Real-IP`）；共享 NAT/反向代理部署下按 IP 的桶可能误伤，部署评估时应保留按员工桶为主，并记录共享出口的取舍。测试覆盖慢速上传、并发恶意容器、分块超限、失败洪泛与断开释放。

限流事实只保存用户、来源地址的不可逆限流键、时间、时长、状态和稳定错误码，不保存音频、转写文字、文件名、厂商响应正文或可反推内容的摘要。上传尝试与分钟账本只保留到对应 24 小时窗口结束再加 24 小时恢复缓冲，活动槽租约过期后仅保留必要安全计数；独立 purge job 使用时间索引、每批 5,000 行，在启动和每日运行，失败下次重试。法务/安全另有获批保留要求时只能保存上述最小投影并记录依据，不能扩展为音频或正文留存。集成测试证明清理不破坏当前 24 小时额度与重启恢复。

平台侧音频只存在于浏览器 Blob、平台当前请求 Buffer/stream 和 ASR HTTP 请求过程；不写临时文件、对象存储、数据库、日志、错误记录、审计详情、Task、Run 或 Attempt。ASR 响应流设置压缩前后硬字节上限，首版仅接受受限大小的 `application/json`，结构必须为单一字符串 `text`；规范化 Unicode、拒绝危险控制字符并限制转写文字最多 20,000 字符，超限立即中止并映射稳定错误。日志只记录稳定动作、耗时、字节数、时长和错误类别。请求完成、客户端断开、超时或取消时中止上游请求并释放引用。转写文字只返回当前请求且不单独持久化，只有在用户点击发送后才按普通消息规则保存并接受既有数据防护。测试覆盖 chunked/压缩炸弹、超大 JSON、超长 text、控制字符和正文不落日志。

ASR 超时固定 45 秒，不自动切换服务或无限重试；连接失败、401/403、429、5xx、空文本和响应格式错误映射为稳定安全错误，不把上游正文返回前端。是否对同一上游请求做一次网络级重试须以明确幂等保证为前提；首版默认不重试，用户可重新录制。

### 6.4 能力范围与提示词增强系统运行身份

按 D9，新增 `server/src/modules/run/orchestration/prompt-enhancement-entry.ts`，但不能只复制入口文件。首期仅由个人空间的三个输入入口调用：`ConversationStarter`（新对话）、`RunComposer`（个人 AI 同事单聊/续写）和 `SessionResumeView`（`canContinue` 的个人会话续写；不可续写时只读、无输入框）。项目空间、群聊、任务对话、纯评论和管理端不显示入口。共享 `TaskComposer` 增加显式 `promptEnhancementEnabled`，调用方默认关闭；三个入口按当前 Workspace 类型与会话类型显式传 true，团队/群组/项目一律 false。

请求不接受 `workspaceId`、员工身份或对象名称。服务端从当前登录身份解析其活动默认个人 Workspace，并固定：

- Task/Run：`sessionId = null`、`taskSourceType = 'system'`、`taskSourceRef = 'prompt-enhancement:<enhancementId>'`、稳定 correlation/idempotency key 与受控 HMAC 请求摘要（见 6.6）；
- 身份：`requestedBy` 与披露用户为当前员工；`sourceType = system` 使 Task 发起主体由现有数据库触发器固定为平台 system Principal，首个 Attempt 再把执行主体固定为同一 platform system Principal；
- Manifest：`workspace_id = ''`、`session_id = null`、`agent_version_id = null`，实际 Task 仍归属上一步解析出的个人 Workspace；GET 与取消按租户、用户和 Workspace 当前读取权复核。

`agentId`、`skillId` 只作可选语境：服务端按当前员工可见且已发布的对象解析并固定精确版本 ID 与规范化显示名，不信任客户端名称；不可见、停用、未发布与不存在对外统一为不可用，不泄露名称。排队后对象收权或停用时，执行前复核失败并终结为业务失败，不用旧快照恢复权限。模型只收到名称，不传说明、Soul、Skill 正文、知识库内容、会话历史或文件。

### 6.5 Runtime Manifest、调度与授权闭环

新增 `purpose: 'prompt-enhancement'` 时同步修改：

- `server/src/modules/runtime/runtime-types.ts` 与 `docs/development/runtime-manifest.schema.json`：新增 `enhancement_target`，至少固定 enhancement ID、个人 Workspace ID、可选 Agent/Skill 精确版本 ID；该字段只允许且必须用于该 purpose。
- `server/src/modules/runtime/manifest-compiler.ts`：对该 purpose 使用字段 allowlist。除通用运行、身份、模型路由、预算、时间字段和 `enhancement_target` 外，强制 `session_id = null`、Manifest `workspace_id = ''`、`agent_version_id = null`，并要求 `skills`、`tools`、`mcp_connections`、`data_scopes`、`knowledge_context`、`input.file_mounts` 为空；`input.original_mounts`、`conversation_history/summary`、`memory_context`、`project_context`、`builtin_skill_exclusions`、`unavailable_skills/tools`、`knowledge_status/knowledge_*`、`test_scenario`、`resume` 等上下文或能力字段必须不存在。Schema 与 compiler 为每类禁止字段提供负例测试。
- `server/src/modules/run/current-execution-authorization.ts`：在 `assertCurrentExecutionAuthorization` 的通用 `workspace_id` / `agent_version_id` 检查之前增加该 purpose 分支，经 `PromptEnhancementPort.assertCurrent` 复核 enhancement 仍为当前 Run 的活动记录、员工与默认个人 Workspace 仍有效、可选 Agent/Skill 仍对员工可用；确认后直接返回，不进入普通 Agent 能力、数据范围与文件复核。该分支不能只依赖 gate 的通用路径：gate 最后仍会调用这个函数，必须在两处都放行该 purpose。
- `server/src/modules/run/orchestration/execution-authorization-gate.ts`：`assertRunAuthorizationInState` 在比较 `task.workspaceId !== manifest.workspace_id` 之前处理该 purpose（Manifest workspace 为空、Task 归属个人 Workspace）；`recheckExecutionAuthorization` 和 `failRunBeforeStart` 都分派到 `PromptEnhancementPort.onRunTerminal`，不能再走“先问档案、再问摘要”的布尔链。授权服务不可用时失败即关闭。
- `server/src/domain/background-lanes.ts`、Run repository 与 scheduler：给 `prompt-enhancement` 独立后台车道（全局并发上限按 Runtime 容量取 `min(2, capacity - 1)`），并计入后台合计，为交互执行保留一路 Worker。同步给 `attempt-scheduler.ts` 的 `backgroundCapacityMessage` 增加该 purpose 的失败文案；车道容量为 0 时按 `BACKGROUND_CAPACITY_EXHAUSTED` 收敛并交给 `PromptEnhancementPort` 终结业务记录。
- `RunEventRecorder` 与依赖端口：新增 `PromptEnhancementPort`，提供 `assertCurrent` 供授权复核、`onRunTerminal` 供终态收敛；按 `manifest.purpose` 明确分派系统终结器，`RunEventRecorder` 与 `failRunBeforeStart` 共用同一分派器，不继续依赖“先问档案、再问摘要”的布尔探测链。成功、失败、取消与启动前失败都幂等收敛业务记录并释放用户在途槽位。

Manifest 执行策略：`skills` 与 `tools` 为空，`network_policy: 'deny'`，`write_policy: 'deny'`，`approval_mode: 'never'`，限额 `timeout_seconds: 60`、`max_output_bytes: 131072`、`max_tool_calls: 0`。`agent_configuration` 只能由 prompt-enhancement 入口使用平台固定、带版本的专用系统提示词常量生成，`skill_instructions` 必须为空；不得接受调用方 system prompt，也不得复用普通 Agent 的 Soul/AGENTS。compiler 按 purpose 校验该固定 prompt 版本或其受控摘要，拒绝任意 Agent 配置。系统提示词要求保持原语言与原意图、不编造原文没有的事实、补足目标/背景/约束/交付格式、只输出改写后的提问；原文已经清晰时只做最小改动。

DSH `run.completed` 且非空输出只表示执行成功；业务终结器还要裁剪首尾空白并校验输出非空、未超过 20000 字符（与 draft 上限一致）。空文本或不合规输出记业务 `failed`，不把 Run succeeded 显示成增强成功。取消记 `cancelled`，不能改写为普通失败。

### 6.6 提示词增强数据防护与持久化边界

员工草稿在创建 `prompt_enhancements`、Task、Run 之前显式调用既有 `DataProtectionInputPreflight.check`；新增 `entry = 'prompt-enhancement'` 并同步 TypeScript 联合类型、数据库约束、管理端数据防护来源展示与测试。默认路由为外部厂商时命中密钥即返回 `DATA_POLICY_BLOCKED`，不创建任何 enhancement/Task/Run；规则或词表不可用时失败即关闭。Manifest 编译器不承担这项检查，模型网关遮盖也不能替代入口阻断。

D10 的准确边界是：

- `prompt_enhancements`、审计、错误记录、产品使用情况不保存 draft 正文；
- draft 会作为 DSH 必需输入保存在不可变 `run_attempts.manifest.input.message`，沿用平台 Run/Attempt 的访问与保留策略；本批不另建一次性加密载荷协议，也不宣称原文从未落库；
- 不保存裸 `draft_sha256`。为识别同一 `requestId` 的不同请求体，`prompt_enhancements.request_digest` 保存以部署密钥计算、覆盖 `requestId` 与草稿的 HMAC-SHA256；该值不可由草稿单独复现，密钥轮换不回溯旧记录。接口幂等仍以客户端随机 `requestId` 和 `(tenant_id, user_id, request_id)` 唯一约束为主键；
- `enhanced_text` 可能与原文近似，只保留在 `prompt_enhancements.enhanced_text` 最多 7 天；该 purpose 的 `assistant.completed` 由 `RunEventRecorder` 先在本进程内存中保留输出并交给 `PromptEnhancementPort.onRunTerminal`，写入 `run_events` 时把 `display_message` 置为空值或固定占位。因此 `run_events` 不构成本批 7 天外的正文留存；进程在终结前退出时按失败收敛并要求重试，不从事件正文恢复结果。失败只保存稳定 `failure_code` 与安全用户文案，不保存 DSH 原始错误或异常堆栈。DSH 可能在 Attempt 目录 `sessions/` 写入会话日志，而 `attempt-workspace-retention` 默认保留该目录；该 purpose 必须在终态收敛后删除本 Attempt 的 `sessions/`（保留 `manifest.json` 与 `attempt-end.json`），并在测试中确认目录不含增强正文。若 Runtime 无法删除或裁剪该日志，D10 只能按平台业务表边界表述，不能宣称全文 7 天。

### 6.7 提示词增强表、状态机、限流与恢复

变基最新主干并分配编号后新增两个迁移：`<N3>_speech_transcription.sql`（当前候选 `0138`）包含第 6.2/6.3 节的 ASR 配置、上传尝试/分钟账本与活动槽事实；`<N4>_prompt_enhancements.sql`（当前候选 `0139`）只包含本节提示词增强表与配额账本。两个迁移可同批 PR，但分别提交、分别回滚，不共用迁移号。`prompt_enhancements` 表字段：`id`、`tenant_id`、`user_id`、`workspace_id`、`request_id`、`request_digest`（64 位小写十六进制 HMAC）、`run_id`（绑定后唯一）、可选 `agent_version_id` / `skill_version_id` 与当时显示名、`draft_chars`、`status`、`enhanced_text`、`enhanced_chars`、`failure_code`、`created_at`、`started_at`、`finished_at`。状态为 `pending | running | succeeded | failed | cancelled`；`succeeded` 才有结果，三个终态不可回退。该表、`request_digest` 约束与状态约束同步写进[数据模型](data-model.md)；ASR 的上传尝试、分钟账本与活动槽表名也必须在数据模型列出。

配额语义：

- 滚动 1 小时按首次成功插入该用户 `requestId` 的 POST 计数；同一 `requestId` 的顺序或并发幂等重放只计一次，429 和参数/数据防护拒绝不计数；计数事实与增强记录/配额账本在同一事务创建，并至少保留到滚动窗口结束；
- `pending`、`running` 都算在途；取消请求发出后、业务记录尚未 CAS 到 `cancelled` 前仍占槽，不能先释放再等待 Runtime；
- 同一事务锁定用户配额键，检查最近一小时受理数、预占唯一活动槽位并创建记录。用活动槽位表或数据库可强制的等价约束，不能使用无锁 `count + insert`；
- 只有业务记录 CAS 到 `failed`、`cancelled` 或 `succeeded` 后才释放槽位；创建 Run/Attempt 失败也必须先完成该终态收敛。服务重启扫描并收敛 `pending` 无 Run、Run 已终态但业务记录未终结等不一致状态；
- 记录创建 → 系统 Run 创建 → `run_id` 绑定 → dispatcher submit 置于与摘要入口等价的 `failUndispatchedRun` 保护范围。任一步失败以 CAS 写 `failed`，重复终态、迟到旧 Attempt 或事件重放不得覆盖当前终态；
- 取消与排队：`POST /cancel` 在 `run_id` 为空时直接把 `pending` CAS 为 `cancelled`，并在创建 Run 前复核状态，已取消记录不得再创建 Run；已绑定 Run 的取消走既有 Run cancellation。创建后 90 秒仍未进入 `running` 的记录由扫描任务 CAS 为 `failed`（稳定错误码 `ENHANCEMENT_QUEUE_TIMEOUT`）并释放槽位，避免后台车道排队无限占用用户在途槽位。

清理不能只写“参照错误记录”：新增独立 purge service，在服务启动时执行并每 24 小时运行，互斥、防重入、每批最多 5,000 行，使用 `finished_at/created_at` 索引；终态满 7 天删除整条增强业务记录，活动记录不删。清理失败只记录脱敏错误并在下次重试。关联 Run/Attempt、模型用量与 DLP 阻断记录沿用各自平台保留策略，不随增强业务记录删除；因此 Attempt 中的原始输入不受这项 7 天清理影响。该 purpose 的 DSH `sessions/` 在终态收敛时删除，不等 7 天清理。

### 6.8 提示词增强 HTTP 接口与对象授权

- `POST /api/workbench/v1/prompt-enhancements`：请求 `{ requestId, draft, agentId?, skillId? }`；`draft` 为 1～20000 字符，入口按当前默认路由与 Runtime 能力核对上下文预算，无法保证容纳时返回 422 `PROMPT_TOO_LONG`，不把超长输入交给 DSH 截断。首次受理返回 `202 { id, status: 'pending' }`；同一用户同一 `requestId` 且 `request_digest` 一致时幂等返回原记录，不一致返回 409。增强结果上限同为 20000 字符，Manifest `max_output_bytes` 按 128 KiB 配置。
- `GET /api/workbench/v1/prompt-enhancements/:id`：只按 `(tenant_id, user_id, workspace_id, id)` 查询；他人记录与不存在统一 404。返回 `pending | running | succeeded | failed | cancelled` 及终态允许的安全字段。
- `POST /api/workbench/v1/prompt-enhancements/:id/cancel`：仅本人可取消活动记录；`run_id` 为空时直接 CAS `pending → cancelled` 并阻止后续创建 Run，已绑定 Run 时调用既有 Run cancellation；重复取消幂等，已成功/失败返回当前终态，前端不能直接把记录改为失败。

三条路由和全部请求/响应/错误 Schema 同步写进 `docs/development/openapi-workbench.json`。OBS-S2 员工使用情况不计该 system Run；管理端模型用量仍按现有“全部运行”口径以 `system` 来源计入，并归属实际 `requestedBy` 员工，测试固定该口径。

### 6.9 输入区前端交互与竞态处理

- `TaskComposer` 增加 `defineExpose({ getPrompt, setPrompt })` 与默认关闭的 `promptEnhancementEnabled`；只有获准个人入口传 true（见 6.4）。“增强提问”（`MagicStick`，带可访问名称与提示）放在现有麦克风左侧或 `leading-actions` 的稳定位置，不替换、不隐藏、不挪走麦克风。麦克风在所有现有输入区保留；是否允许录音由平台语音状态、浏览器能力和当前组件模式决定，禁用时仍显示可解释原因。
- 发起时保存原始文本快照与本地 revision，进行中禁用重复增强并提供“取消增强”，但不锁住编辑和发送。
- 成功返回时，只有当前文本仍等于发起快照、同一 composer 仍挂载且未发送/清空时才自动替换；否则显示“增强结果已生成，应用到输入框”确认，不覆盖新草稿。切换路由、发送、清空或组件卸载后忽略旧响应。
- 自动替换或用户确认应用后提供一次“撤销”；只有当前文本仍等于该增强结果时才可撤销，用户继续编辑后撤销入口失效。
- 429、数据防护拒绝、失败、取消和客户端停止等待都不修改当前输入。60 秒是服务端 Runtime 硬超时，不由浏览器计时器直接写失败；网络轮询超时只停止本页等待，重新打开仍可查询服务端终态。

### 6.10 规则与验收

[功能规则](../development/feature-rules.md)新增两条输入区规则：

- **语音转写：** 所有现有麦克风入口保留；平台托管 OpenAI 兼容 ASR，浏览器和服务端都不持久化音频，转写文字不自动发送；60 秒/10 MB、格式校验、原子限流、失败不改草稿、ASR 不可用不降级；员工发送后才进入普通消息与 DSH 链路。
- **提示词增强：** 仅个人 AI 对话入口；经无 Session 系统 Run/Attempt → Runtime Adapter → DSH；不新增模型直连；原文会进入不可变 Attempt Manifest，但不额外写业务表；有滚动次数与原子在途限制；对象按本人和当前可见性校验；失败/取消/迟到响应不改变用户输入；增强结果最多保留 7 天。

[个人工作台分册](../../e2e/catalog/workbench.md)新增 `VOICE-INPUT-01`（录音、停止、转写与插入）、`VOICE-INPUT-02`（权限拒绝、超限、ASR 失败与草稿不变）、`VOICE-INPUT-03`（录音中编辑、路由卸载与迟到结果隔离）、`EX-ENHANCE-01`（成功、并发编辑、待应用、撤销）与 `EX-ENHANCE-02`（失败、取消、限流、跨用户不可读）；管理端分册新增 ASR 配置、密钥遮蔽、连通性检查和停用旅程。

### 6.11 测试

- 语音前端单元：MediaRecorder 状态机、支持格式选择、60 秒自动停止、二次点击停止、track/Blob/AbortController 清理、录音期间编辑、开始选择区插入、revision 变化后的待确认插入、录音中发送、转写中发送/清空、随后输入新草稿、切换会话、权限拒绝/卸载/失败不改草稿、转写期间禁止重复录音；用 operationId + composer generation 断言所有失效操作的迟到结果被丢弃，并使用可控假媒体 API，不依赖测试机真实麦克风。
- 语音服务单元/安全：OpenAI 兼容 multipart 生成、响应解析、45 秒中止、稳定错误映射、host allowlist、A/AAAA/IP/SNI 固定、禁止重定向与 DNS 重绑定、magic bytes/容器/codec/时长校验（含 WebM 无 Duration 时的 Cluster 扫描/重封装/稳定拒绝）、10 MB 流式上限、空音频和恶意容器、响应压缩前后上限、chunked/压缩炸弹、超长 text/控制字符；验证日志与错误对象不含字节、转写正文、密钥或上游正文。
- 语音 PostgreSQL/HTTP 集成：模型管理员配置、供应商保留/地域/训练用途批准与密钥遮蔽、只读/无权限拒绝、停用与连通性检查；员工身份、读取 body 前取得单在途槽、用户/IP 尝试桶、24 小时 30 分钟原子计量、慢速/恶意/超限上传、断开/超时释放槽位、进程恢复和账本过期清理；假 OpenAI 兼容 ASR 校验 endpoint/model/auth/multipart；数据库、对象存储、审计、错误记录、Run/Attempt 中不存在音频与转写正文。
- 提示词增强单元/契约：提示词构造；Runtime purpose/target Schema 正负例；compiler 的无 Session/无能力不变量；数据防护 entry；安全失败投影；空输出；终态 CAS；`TaskComposer` 默认关闭。
- 提示词增强 PostgreSQL 集成：从 POST 到 Task/Run/Attempt 到终态 GET 的闭环；本人/他人 404；Agent/Skill 不可见；不同 requestId 的双并发 POST 只有一个活动请求；同一 requestId 的顺序与并发重放只受理并计数一次；同一 requestId 不同草稿按 `request_digest` 返回 409；滚动窗口；Run 创建失败在终态后释放槽位；`run_id` 为空时取消直接落 `cancelled` 且不再创建 Run；排队 90 秒未开跑按 `ENHANCEMENT_QUEUE_TIMEOUT` 收敛并释放槽位；cancel 与新 POST 并发时旧请求未收敛前仍拒绝新请求；重启恢复；取消与迟到完成事件；7 天批量清理；OBS-S2 不计入、模型用量按 system 计入。另直接断言 draft 不出现在 `prompt_enhancements`、审计、错误和使用情况中，同时确认其按真实契约存在于 Attempt Manifest；断言 `run_events` 不含增强正文，且该 purpose 终结后 Attempt 的 `sessions/` 不残留增强正文；覆盖 `workspace_id=''`/`agent_version_id=null` 只在该 purpose 被接受、其他 purpose 仍被拒绝，以及 `failRunBeforeStart` 能终结业务记录。
- P0 浏览器：假 MediaRecorder + 假 ASR 覆盖麦克风状态、成功插入、并发编辑待确认、失败不改草稿；提示词增强替身覆盖成功、撤销和失败。只证明确定性 UI 冒烟。
- P1 浏览器：HTTPS 测试页面、可丢弃 PostgreSQL、合成 Runtime 与 OpenAI 兼容假 ASR，覆盖真实 getUserMedia 权限模拟、音频上传、ASR 配置/停用、持久限流，以及提示词增强真实 HTTP/状态/取消/跨用户读取。合成媒体和 Runtime 不证明真实设备、ASR 或 DSH。
- P2/发布前受控验证：语音分别在目标桌面 Chrome/Edge、Android 钉钉容器、iOS 钉钉容器与实际 ASR 服务验收权限、录制、WebM/Ogg/MP4 编码、WebM 无时长元数据时的服务端判定、中文转写、取消、60 秒和弱网；提示词增强用真实 DSH 覆盖成功改写、空/异常输出、取消与 60 秒超时。记录设备/OS/容器版本、ASR endpoint 类型/模型、Run/Attempt/Runtime/模型和验收人；未执行项明确写“未验收”，不得由 P0/P1 替代。
- 命令见第 9 节。

## 7. 第五批：分支合并到 origin/main 的可行性

以 `origin/main`（`a60c53df`）为基准逐支核对。

| 分支 | 与 origin/main 的关系 | 判定 | 处置 |
| --- | --- | --- | --- |
| `release/v2026.11.16-01` | 已是 `origin/main` 的祖先 | 已合并 | 删除本地分支 |
| `hotfix/auth-check-timeout-2026-11-24` | 领先 5 / 落后 69，PR #10 已合并 | 内容已在上游 | 删除；不要再推送，避免重复提交与信息覆盖 |
| `fix/post-deploy-502-503-2026-11-24` | 领先 5 / 落后 69，PR #11 已合并 | 内容已在上游 | 删除 |
| `plan/2026-11-24-auth-check-timeout-hotfix` | 领先 2，仅一篇 `docs/superpowers/plans/` 文档 | 不可合并 | 归档后删除（该目录上游已删除） |
| `docs/r1-a1-o6-and-plans-2026-11-23` | 领先 10；71 个改动文件中 64 个上游不存在 | 硬阻塞 | 只提取 `scripts/migrations/`，见下 |
| `fix/ci-migration-compat-2026-11-23` | 领先 8；67 个改动文件中 60 个上游不存在 | 硬阻塞 | 同上 |
| `fix/manifest-template-flags-2026-11-23` | 领先 12；71 个改动文件中 64 个上游不存在 | 硬阻塞 | 同上 |
| `integration/2026-11-19-r` | 领先 4；60 个改动文件中 59 个上游不存在 | 硬阻塞 | 同上 |
| `main` | 领先 256 / 落后 192；分支新增代码文件 240 个 | 不可整体合并 | 只提取功能岛 |
| `dev` | 领先 224 / 落后 192；新增代码文件 223 个 | 不可整体合并 | 只提取功能岛 |
| `fix/runtime-collapse` | 领先 209 / 落后 192；新增代码文件 212 个 | 不可整体合并 | 归档后删除 |
| `merge/three-way-20261026` | 领先 135 / 落后 245；新增代码文件 131 个 | 无独立功能岛 | 归档后删除 |
| 远端 `dev`、`fix/agent-list-published-version`、`fix/runtime-failure-diagnostics`、`fork/2026-11-13` | 均与 `origin/main` 分叉，领先 202～248 | 同陈旧谱系 | 逐支按同法处置 |

### 7.1 R1 组的阻塞原因

`integration/2026-11-19-r` 与三个派生分支在同一目录内有 14 个重复的迁移编号：`0039`、`0082`～`0088`、`0106`、`0108`～`0111`、`0117`。例如分支的 `0082_business_directory_all_providers.sql` 与上游的 `0082_session_summaries.sql` 同号不同文件，而 `origin/main` 的 `0075`～`0099` 早已占用这些编号。同时，这套分支引入的 `scripts/migrations/`（迁移清单、摘要、校验工具及其夹具）在上游完全不存在。

可行路径只有一条：**把 `scripts/migrations/` 目录连同测试单独提 PR**，"重复编号去重或重编号"作为独立前置决策，迁移 SQL 本身不得原样合入。这也是上游已有 `docs/release/migration-ledger-deviation-2026-11-24.md` 记录的同一问题。

### 7.2 可提取的功能岛

陈旧谱系里有三块确实没有上游化的功能，需要按功能岛提取（cherry-pick 后人工裁剪、迁移重新编号、重新验证），不合并分支本体：

| 功能岛 | 相关提交 | 备注 |
| --- | --- | --- |
| PWA 安装与统一品牌图标 | `5da92dbb`、`73c25ace`、`7751accc`、`ac8042f7`、`9fcdc6f8` | 上游没有 PWA 相关文件 |
| Web Push 通知与手机端 Run 审批 | `cdcb61a2`、`56a0e03a` | 迁移 `0111_web_push` 需重编号，上游 `0111` 已被通知事件占用 |
| 移动端同事私聊 | `19bc669e` | 迁移 `0117_direct_conversations` 需重编号，上游 `0117` 已被钉钉绑定占用 |

多 Origin 与移动端 443 入口（`31312b47`、`73ae74aa`）**不再需要**：上游已通过 PR #17 以不同实现重新落地。

### 7.3 执行步骤

1. 为每个待处置分支建 `archive/<原名>-2026-11-28` 引用，保留 30 天后清理；本计划不删除任何远端分支。
2. 已合并的三支确认祖先关系后删除本地分支。
3. R1 组只抽 `scripts/migrations/` 提 PR，迁移去重另开决策。
4. 功能岛每岛一个分支，都在实际排期时基于最新 `origin/main`，如需迁移则从当时下一个可用编号分配；不预占 `0140+`。
5. 运行结果写入 PR 或发布说明，不写进验收目录（约定见[验证记录](../../e2e/catalog/verification-log.md)）。

### 7.4 待决策

1. 是否保留 R1 的 `scripts/migrations/` 迁移清单工具。
2. PWA、Web Push、同事私聊三个功能岛是否排期。

本计划只给可行性结论与提取方式，两者都不默认实施。

## 8. 迁移编号与批次顺序

| 批次 | 迁移逻辑名 | 当前基线候选 | 内容 |
| --- | --- | --- | --- |
| 第一批 | — | — | 对齐 `origin/main`，无迁移 |
| 第二批 | `<N1>_personal_knowledge_bases.sql` | `0136` | 知识库归属二选一 |
| 第三批 | `<N2>_skill_category_taxonomy.sql` | `0137` | 当前 Skill 分类投影与新写入规则，不回写已发布版本 |
| 第四批 | `<N3>_speech_transcription.sql` / `<N4>_prompt_enhancements.sql` | `0138` / `0139` | 语音转写配置、限流/活动槽与用量事实；提示词增强业务记录、状态与配额约束（两个迁移，可同批 PR 分别提交） |
| 功能岛（如需） | 合并时分配 | 不预留 | PWA、Web Push、同事私聊 |

四项增强是独立交付物。默认顺序为个人库 → Skill 分类 → 语音输入 → 提示词增强；若连续开发，使用堆叠分支，后一批基于前一批已合并或待合并提交。若独立排期，每批开始和提 PR 前都重新抓取并变基最新 `origin/main`，再把 `N1/N2/N3/N4` 替换为当时下一个可用编号；其他 PR 占号时必须重编号。每个 PR 单独在全新数据库和从上一主干版本升级的数据库上跑完整迁移，不以单分支 CI 绿灯推断合并后迁移安全。

## 9. 验收与命令

| 层面 | 命令 | 证据边界 |
| --- | --- | --- |
| 完整静态与单元门禁 | `pnpm ci:check` | 包含 verify、脚本测试、PF07 静态矩阵、凭据扫描、类型、lint、build、服务端和双前端单测 |
| 服务端 PostgreSQL 集成 | PowerShell：`$env:DSH_WORK_TEST_DATABASE_URL='…'; pnpm test:integration` | 使用专用可丢弃测试库，覆盖真实 SQL、迁移、并发和对象授权 |
| 本功能定向前端 | `pnpm test:m5:frontend` | 组件、Store、API 客户端交互；不能证明 PostgreSQL 或 DSH |
| P0 浏览器冒烟 | `pnpm test:e2e` | 内存数据与测试身份，只证明页面和核心交互未断 |
| 个人库 P1 浏览器 | 实施时新增并登记 `pnpm test:e2e:knowledge-personal` | 本批工程门禁：可丢弃 PostgreSQL + 多身份 + WeKnora 测试服务；若发布范围要求真实 WeKnora，再按知识库既有流程补 P2 |
| Skill 分类 P1 | PostgreSQL 集成 + `pnpm exec playwright test --project=personal` / `--project=skill-review` 的相关旅程 | 本批工程门禁：真实分类落库、安装/审核和员工筛选；若发布范围要求真实 Skill 安装/发布，再按既有流程补 P2 |
| 对话输入区 P1 浏览器 | 实施时新增并登记 `pnpm test:e2e:conversation-input` | HTTPS 页面 + 可丢弃 PostgreSQL + 合成 Runtime + OpenAI 兼容假 ASR；不证明真实设备、ASR 或 DSH |
| 语音输入 P2 | 发布前按设备矩阵人工/自动证据，随实施脚本登记到[开发与测试](../development/development.md) | 目标桌面浏览器、Android/iOS 钉钉容器、真实 ASR 的权限、编码、中文转写、弱网与取消 |
| 提示词增强 P2 | 发布前受控真实 DSH 命令与人工证据，随实施脚本登记到[开发与测试](../development/development.md) | 本批发布门禁：真实 Adapter/DSH/模型、取消与超时；未运行不得宣称通过 |

实施期约束：

- 新增数据表时 `docs/design/data-model.md` 必须列出表名；新增或修改接口时同步 `docs/development/openapi-*.json` 的路径和字段 Schema。`openapi-coverage.test.ts` 只证明路径注册一致，不能替代字段契约测试。
- 新增 `SpeechTranscriptionPort`、`PromptEnhancementPort` 与 ASR 配置端口时同步 `docs/development/internal-ports.md`；本方案在 `docs/index/README.md` 的 design 列表登记；`prompt_enhancements` 与 ASR 上传尝试、分钟账本、活动槽表全部列进[数据模型](data-model.md)（`checkDataModelCoversTables` 会校验表名）。
- 新增 P1 Playwright 配置和脚本时同步 `package.json`、CI browser job 与[开发与测试](../development/development.md)，并在验收目录条目中写清层级、身份、数据与 spec。
- 最终以 CI 四个 Job（static、unit、integration、browser）全绿为工程完成条件；`pnpm ci:check` 不包含 PostgreSQL 集成与浏览器套件，必须分别运行。
- 每批 PR 单独记录未运行与环境阻塞。个人库和 Skill 分类以各自 P0、PostgreSQL 集成及表中列出的 P1 为工程门禁；只有发布范围实际涉及真实 WeKnora、真实 Skill 安装/发布或真实 DSH 时才列对应 P2。P0、合成 Runtime、其他批次或历史验收不能替代适用的 P2。

## 10. 假设、未决与不做的事

**假设**

- 每批实施前从最新 `origin/main` 开始；连续开发用堆叠分支，独立开发则在合并前重新分配迁移编号。
- Skill 分类清单是初版，评审可增删；清单、默认值与归一化逻辑只落服务端一处，前端经接口读取。
- 个人库不引入新权限码；员工侧不提供"个人库转部门库"，管理 API 也不能绕过转换事务直接授权个人库；管理端个人库仅平台管理员可见。
- 语音转写首版接入 OpenAI 兼容 `/audio/transcriptions`；目标部署须由管理员提供合规的 ASR endpoint、模型与凭据，并确认音频数据是否允许离开企业网络。
- 提示词增强只改写输入框文本，不触发对话执行，也不改变已选的 AI 同事、Skill 与知识库；只把当前可见对象的名称作为系统运行语境。
- 提示词增强的原始草稿按现有 Run/Attempt 契约进入不可变 Manifest；本批不改变平台通用运行事实的保留策略。
- 归档引用保留 30 天，本计划不自动删除远端分支。

**未决**

- R1 迁移清单工具是否保留（第 7.4 节）。
- 三个功能岛是否排期（第 7.4 节）。

**不做的事**

- 不做连续流式听写、说话人分离、会议录音、后台录音、语音指令自动发送或音频文件长期保存；本期只做单段 60 秒内的按键录音转文字。
- 不使用浏览器 Web Speech API，不允许前端直连 ASR，也不把音频塞入当前 `audio: false` 的 DSH Prompt（按 D17、D18）。
- 不在项目空间、群聊、任务对话或纯评论中开放提示词增强（按 D14）；这些入口仍可使用独立的语音转文字，因为转写只编辑本地草稿，不自动触发 Agent。
- 不为提示词增强新建一次性加密输入或删除通用 Run/Attempt 历史；D10 按真实持久化边界表述。
- 不回写已发布 Skill Version 的历史分类（按 D15）。
- 不恢复上游已删除的 `docs/` 内容。
- 不整体合并任何旧分支（按 D13）。
- 不引入第二套模型调用或 Agent 执行路径（按 D9）。
