# 管理端与平台

冒烟环境、登录与身份、管理端、内置工具与操作计划、MCP、持久化等待与审批、平台内置 Skill。证据层级与写法见[验收目录索引](../TEST-CATALOG.md)。

### E2E-ENV-01 默认冒烟环境隔离

**优先级：** P0 · **角色：** 本地开发者 / CI · **运行层级：** P0 冒烟服务、内存数据
**前置数据：** 仓库可以保留配置开发数据库和正式登录的 `.env`；无需启动 PostgreSQL 或 DSH。
**验证：** `scripts/testing/playwright-p0-config.test.mjs` 与默认 `pnpm test:e2e` 全套冒烟。

1. 直接执行 `pnpm test:e2e`，自动在独立端口启动员工端、管理端和测试专用冒烟服务（`scripts/testing/p0-smoke-server.ts`），不启动应用服务端。
2. 冒烟服务不读取数据库与身份配置，测试子进程覆盖前端 API 地址，不继承开发环境的数据源；浏览器地址与服务端口一致。
3. 如果测试端口已被占用，明确报错，不复用已有服务；可显式指定另一组端口重跑。

**验收：** 默认命令不连接或迁移开发数据库，不启动真实身份/模型链路；P1 专用配置保持独立。

### TW-E2E-02 管理端冒烟（现有基线）

**优先级：** P0
**角色：** 平台管理员（冒烟测试身份）
**前置数据：** Prototype 管理端能力与 Runtime 数据
**spec：** `e2e/mvp-smoke.spec.ts`

验证管理端从能力页切换连接器页签并进入 Runtimes 页面，作为团队空间相关管理能力变更的公共导航回归基线。

### ADMIN-E2E-03 管理端用户菜单查看系统信息

**优先级：** P0
**角色：** 平台管理员（冒烟测试身份）
**运行层级：** P0 浏览器冒烟
**前置数据：** 管理端 Prototype 会话与构建时版本元数据
**spec：** `e2e/mvp-smoke.spec.ts`

1. 打开管理端运营概览，点击右上角当前用户下拉菜单。
2. 选择“关于 dsh-work”。
3. 验证关于页面显示系统发布版本、构建 Commit 和 DSH Runtime 信息。

**验收：** 用户无需进入任何治理模块即可查看当前管理端构建身份；显示的系统版本来自构建元数据，Runtime 版本来自锁定配置。

### LOCAL-AUTH-P1 独立账号登录与管理

**优先级：** P1 · **角色：** 平台管理员、普通员工 · **运行层级：** P1 集成用户旅程<br>
**前置数据：** 专用可丢弃 PostgreSQL、独立账号认证模式、一次性初始化的合成管理员；不使用真实模型<br>
**spec：** `e2e/local-auth.integration.spec.ts`

1. 未登录访问管理端，进入账号密码登录页；错误密码显示可理解的错误，正确密码返回原入口。
2. 管理员在“员工与权限”创建员工账号并分配员工角色；页面不提供自助注册或目录同步入口。初始化管理员、新建账号、重置及修改密码统一要求 8–64 个字符：8 位和 64 位可成功，7 位和 65 位被拒绝且不改变密码或会话；表单提示与接口规则一致。已有长密码仍可登录和验证当前密码，随后可改为新规则内的密码。
3. 使用独立浏览器上下文登录员工端；普通员工不能进入管理端或创建账号。
4. 员工端与管理端首次登录完成改密后直接进入原访问页面，无需再次登录；当前门户获得新的登录会话，所有旧会话失效，旧密码不能登录。管理员重置后的首次改密遵循相同流程；密码校验失败留在改密页，不签发新会话、不跳转。外部返回地址不能跳出本站。
5. 管理员停用员工，员工现有会话立即失效；重新启用后可重新登录。最后一个有效本地管理员不能停用或撤去管理员角色。
6. 退出登录后回到登录页；窄屏表单可操作，键盘和表单标签可访问。
7. 员工端与运营平台只展示账号密码登录，无自助注册，没有其他登录方式。
8. 登录配置加载失败可重试。
9. 新建账号的“登录账号、姓名、初始密码”标注必填星号；留空不能提交且在对应字段提示。新登录账号仅接受中国大陆 11 位手机号（可带 +86）或邮箱，部门与联系邮箱可选；旧账号仍可登录。提交重复的独立账号（包括已停用账号）时，在账号字段提示“登录账号已存在”，不创建身份、不变更已有授权；邮箱大小写或等价手机号写法不能绕过查重。

**验收：** 账号、授权与会话均在 PostgreSQL 持久化；整个旅程不跳转到外部身份平台。账号开通、密码变更、停用和会话撤销保留审计且不记录密码。P1 不代替生产 HTTPS、密码交付和既有账号迁移验收。

### LOGIN-ENTRY-P1 只有账号密码登录

**优先级：** P1 · **角色：** 员工、平台管理员 · **运行层级：** 隔离 PostgreSQL 及本地浏览器<br>
**前置数据：** 两门户的合成独立账号；不访问模型或业务库<br>
**spec：** `e2e/local-auth.integration.spec.ts`、`server/src/http/review-p2-origin.test.ts`

1. 两端登录页只有账号密码表单，没有“其他登录方式”或 AI Hub 入口；访问登录页不发出任何外部身份请求，保留原访问目标。
2. 窄屏下登录按钮可见、页面无横向滚动。
3. 不在允许列表的入口返回 421，跨站请求返回 403。

**验收：** 页面、HTTP 路由与会话均有回归证据；AI Hub 登录已删除（迁移 0129），原 OIDC 入口返回 404。

### LOGIN-OPTIONS-P1 登录配置与员工授权列表

**优先级：** P1 · **角色：** 平台管理员、只读管理员 · **运行层级：** P1 集成用户旅程<br>
**前置数据：** 专用可丢弃 PostgreSQL、独立账号管理员、一名普通员工与一名只读管理员；不连接模型<br>
**spec：** `e2e/login-options.integration.spec.ts`、`server/src/modules/identity/authentication-startup.integration.test.ts`、`server/src/infrastructure/postgres/ai-hub-removal-migration.integration.test.ts`

1. 管理员登录后主导航无“登录设置”，旧模式配置 API 不再提供读写；账号管理仍可使用。
2. 两端登录配置只返回 `mode: local` 与 `localEnabled`；运行配置中残留 `AI_HUB_*` 或旧认证模式时服务照常启动，启动日志列出这些变量，账号密码登录不受影响；原 OIDC 入口返回 404。
3. 新建独立账号始终产生独立身份；姓名或资料邮箱相同也不合并，角色和个人数据各自归属。带既有用户 ID 的创建请求与旧绑定 API 被拒绝。
4. 旧登录模式记录不参与启动、不会撤销现有会话；原 prototype 模式已移除，设置后服务拒绝启动。最后一位独立管理员不能被停用或移除权限。
5. 员工列表只列出开通了登录账号的员工，展示姓名与邮箱、登录账号、组织、角色、状态和最近活跃情况，没有“来源”列；不能把员工 UUID 当成账号。搜索登录账号可找到对应员工；空邮箱和无访问记录有明确反馈。
6. 员工详情展示登录账号、最近活跃与活动会话；只读管理员可查看，不能改动凭据或授权。桌面与较窄视口保持账号信息可读和行操作可达。
7. 新建账号时，输入框失焦及提交均校验格式与账号是否存在（包括已停用账号），资料邮箱不作为登录账号；重复时在登录账号字段提示，不创建或绑定身份。查重失败保留输入并允许重试，旧输入的迟到结果不能覆盖新输入；提交时发现冲突仍保留表单并提示。
8. 迁移 0129 删除残留的 AI Hub 会话、相关表和列；库中仍有 AI Hub 用户时迁移失败并整体回滚。

**验收：** 浏览器验证登录入口、账号管理与绑定入口移除，隔离 PostgreSQL 验证启动、旧配置只警告与账号隔离；不删除旧角色和业务数据。生产部署按 P2 另行验收。

## 管理端受控工具与操作计划旅程

### ADMIN-E2E-01 内置工具随代码发布，按 Agent 开关装配并可紧急停用

**优先级：** P1
**角色：** 平台管理员
**运行层级：** 专用可丢弃 PostgreSQL、受控 Runtime（验证运行使用测试替身）
**前置数据：** 已发布 Skill `skill-document`（依赖 `read`）；一个声明 `web_search` 的已发布 Skill；默认 Runtime `runtime-local-01`
**spec：** `server/src/infrastructure/postgres/builtin-tools.integration.test.ts`、`server/src/infrastructure/postgres/agent-release-governance.integration.test.ts`、`server/src/modules/run/current-execution-authorization.test.ts`、`server/src/modules/skill/skill-package.test.ts`

1. 新建 Agent，不开启联网搜索：运行快照装配 `read`、`glob`、`grep`、`read_image`、`write`、`edit`、`str_replace_editor`、`todo_write`，不含 `web_search` 与 `bash`；运行审批模式为无需审批。
   - 本次使用的模型没有标注“图片理解”时，Manifest 去掉 `read_image` 并在 `unavailable_tools` 中说明。
   - 员工对话的 Manifest 另含 `bash`（执行隔离 2a；执行容器为必需，4.9），只有 Runtime 紧急停用能去掉；执行容器不可用时运行在创建前被拒绝。
2. 在 Agent 能力中开启“允许联网搜索”，验证运行的 Manifest 含 `web_search`；编辑时不改开关则保留原设置。
3. 选择声明 `web_search` 的 Skill 而 Agent 未开启联网搜索，保存与验证被拒绝并提示“未开启联网搜索”；Skill 依赖平台不提供或不能由 Skill 声明的工具（如 `bash`）时说明“平台不提供该工具”。
4. SKILL.md 的 `allowed-tools` 按名称匹配内置工具（`Read`、`WebSearch`、`str_replace_editor`），未知工具标为不支持。
5. 在 Runtime 配置中紧急停用 `web_search`（`bash` 同样可停用）：只接受 DSH 内置工具，平台工具（如 `python_execute`、`activate_skill`）与注册表以外的工具（如 `web_fetch`）被拒绝；新 Attempt 不再装配被停用工具，模型看不到它；执行中的 Attempt 再调用该工具时只拒绝这一次调用并告知模型“已被管理员临时停用”，运行继续并给出基于已有结果的回答；清空停用清单后恢复。

**验收：** 管理员不能新增、同步或逐个授权内置工具；工具集由平台代码决定，Agent 只决定是否允许联网搜索；工作空间授权只包含 Agent 与 Skill；停用清单是运维止损开关，不是授权：派发时不装配，执行中只拒绝被停用工具的调用，不让运行整体失败。

### ADMIN-E2E-05 Runtime 详情只读展示内置工具，MCP 管理入口独立

**优先级：** P0
**角色：** 平台管理员
**运行层级：** Prototype 浏览器与管理端组件测试；接口契约测试补充边界
**前置数据：** 一个 DSH Runtime、至少一个 MCP Connector
**spec：** `e2e/mvp-smoke.spec.ts`、`apps/admin-web/src/views/RuntimeManagementView.test.ts`、`apps/admin-web/src/views/CapabilityManagementView.test.ts`、`server/src/http/api-contract.test.ts`

1. 管理端导航中不再出现“DSH 工具管理”与“工具权限”；旧地址 `/tools`、`/permissions` 跳转到 Runtimes。
2. 进入“Agent 治理 → MCP 连接器”，列表只包含外部 MCP Connector。
3. 进入“安全与运维 → Runtimes”，打开当前 Runtime 详情，“内置工具”区域列出全部内置工具的名称、来源（DSH/平台）、装配方式与停用状态，并显示服务启动时与 DSH 工具目录的核对结果，以及执行容器状态：已启用时说明装配 `bash`，未开启或启动检查未通过时说明不装配 `bash`（不可用的原因只在服务日志）。
4. 在“配置 Runtime”中选择要紧急停用的 DSH 工具，保存前确认影响；平台工具不出现在可选项中。

**验收：** 内置工具只读展示，唯一可操作的是 Runtime 级紧急停用；`/api/admin/v1/tools` 等工具治理接口不存在；MCP 页面与接口只返回外部 MCP Connector。

### ADMIN-E2E-02 管理操作在并发和重启后确定性收敛

**优先级：** P1
**角色：** 平台管理员
**运行层级：** 专用可丢弃 PostgreSQL、受控测试身份与 Mock ACP Worker
**前置数据：** 一个可更新 Agent、一个 Runtime、已成功完成的专用助手 Run
**spec：** `server/src/infrastructure/postgres/admin-skill-installation.integration.test.ts`

1. 生成 Agent 或 Runtime 精确操作计划，在确认前由另一写入改变目标版本。
2. 确认旧计划，观察领域服务在目标行锁内再次校验版本。
3. 将计划模拟为服务退出时的 `executing`：分别保留执行前状态，以及先落地目标写入。
4. 启动恢复并重新读取对话与计划。

**验收：** 旧计划不覆盖新状态；执行前状态收敛为 `failed` 且不自动重试；目标已达到计划后状态时收敛为 `executed`；两种结果都形成持久化对话消息和审计事件。

## 模型用量

### ADMIN-E2E-06 模型用量按时间范围、维度与下钻查看

**优先级：** P0
**角色：** 平台管理员
**运行层级：** P0 浏览器冒烟（确定性内存数据）与管理端组件测试；查询口径由 PostgreSQL 集成测试补充（`model-usage-analytics.integration.test.ts`）
**前置数据：** 近 30 天的执行，含员工对话、定时任务、主动任务与系统运行；含联网搜索；21 天前的数据为估算（模型网关上线前）
**spec：** `e2e/model-usage.spec.ts`、`apps/admin-web/src/views/ModelUsageView.test.ts`

1. 进入“运行治理 → 模型用量”，默认近 7 天：概况显示 Token 合计（输入、输出）、缓存命中率、模型请求（失败率，含重试）、执行次数；趋势按天、按模型堆叠。
2. 切到“近 30 天”：出现估算提示（写明估算占比），统计表中含估算数据的行带“含估算”标记；切到“今天”趋势按小时。
3. 打开“按来源”，定时任务、主动任务与系统运行都计入。
4. 在“按员工”点某位员工：切到“执行明细”，筛选栏出现可清除的“员工：姓名”条件，概况与趋势按该员工重算。
5. 打开一条执行的详情：显示实际模型、路由、输入/缓存读取/输出/缓存写入（厂商未返回显示“未返回”）、请求次数与计量来源（网关计量或估算）。

**验收：** 页面不提供导出；估算数据可识别；联网搜索作为独立模型统计；清除下钻条件后恢复全部数据。

## 批次 4 管理操作（C6/C7）

- C6 / P1 / 有写权限管理员：隔离 PostgreSQL、合成 DSH 工具结果中有一个现存草稿；在管理助手描述改标题，看到精确差异与“一次确认”标识，确认前草稿不变，确认一次后只改草稿文案；已有 AGENTS 工作规程与 `none`/`selected` MCP 范围不因文案更新变成默认 `all`，试图在一次确认请求中更改这些字段须拒绝；权限/发布/Runtime 任务仍显示委派确认和最终计划确认。只读管理员不出现确认按钮。对应 `e2e/admin-review.spec.ts`（浏览器可运行环境预演后固化；真实 DSH 属 P2）。

### C7 链接导入待浏览器预演

- C7 / P1 / 有写权限管理员：进入新增 Skill 的链接入口，提供受支持 HTTPS 地址，解析后查看来源/摘要/依赖/阻断原因，确认保存草稿。DSH 不可用时仍能存可解析草稿，界面显示不可发布而不声称测试通过。对应 `e2e/admin-review.spec.ts`（受控下载、不访问真实企业资源；真实外网与 DSH 验收另行记录）。

前置数据：隔离一次性 PostgreSQL、合成管理员及受控公共下载制品；按“来源 → 固定摘要 → 显式保存草稿 → 试运行未通过或 DSH 不可用时发布拒绝”验收。禁止连接真实企业库。当前 Chromium 首次导航被 ERR_BLOCKED_BY_ADMINISTRATOR 拒绝，未通过浏览器 Verify，不创建伪通过 spec；上述文件名为待实现旅程目标。现阶段 HTTP/组件测试已进入 CI，不能代替该旅程。

## PF-03 MCP Connector 治理

### PF-MCP-01 Connector 登记生效、能力变更确认与按 Agent 选择

**优先级：** P0（治理边界）

**角色：** 平台管理员

**运行层级：** P1 集成用户旅程

**前置数据：** 隔离一次性 PostgreSQL、受控管理员、可改变 Tool 清单的合成 MCP 发现 Runtime、一个已发布 Agent；不得连接开发业务库或生产服务

**spec：** `e2e/admin-mcp-connector.integration.spec.ts`、`e2e/agent-capabilities.integration.spec.ts`、`server/src/infrastructure/postgres/mcp-connector-governance.integration.test.ts`、`server/src/infrastructure/postgres/mcp-auto-activation-upgrade.integration.test.ts`、`server/src/http/api-contract.test.ts`、`apps/admin-web/src/views/CapabilityManagementView.test.ts`

1. 在“MCP 连接器”页面填写名称与 Streamable HTTP 地址，登记“上游权限说明”（说明凭据和上游服务的访问边界，不执行数据过滤）；受保护端点选择“无认证”时，“测试连接”显示该服务要求 Bearer Token，不将上游 401/403 折叠为通用 `Internal error`。填写 Bearer Token 后，“添加 MCP”保持禁用，直到执行不落库的“测试连接”并成功发现 Tool；修改名称、地址、认证方式或 Token 会使测试结果失效。添加接口再次通过 DSH 复核，复核失败不写入 Connector 或凭据；成功后平台生成 Connector 标识与 MCP 命名空间，Token 加密入库且不回显，登记时发现的 Tool 清单立即生效。
2. 列表保持与 Skill 管理一致的工具栏、表格和分页结构，不增加统计卡片；列按“名称、Endpoint、认证方式、工具数量、状态、更新时间、添加时间、添加人员、操作”排列。“工具数量”显示生效 Tool 数，有待确认项时附“N 待确认”标记，并可打开 Tool 名称、描述和输入 Schema 清单；操作列直接提供查看、检查，其余凭据轮换、停用或启用、删除收进“更多”；页面不出现 Agent 权限入口。
3. 登记成功后连接器不会自动进入任何 Agent；只有在 Agent 能力配置中选定该连接器的版本，其新 Attempt 才解析到它。确认数据库没有 Agent→Connector Grant 表，也没有在平台 Tool 列表生成 MCP Tool。详情显示“适用 Agent：在 Agent 能力配置中选择”。
4. 合成发现 Runtime 新增一个 Tool 后重新检查；提示“N 个 Tool 生效，M 个新增或变更的 Tool 待确认”，新 Tool 不生效，已固定的 Attempt 不受影响。在工具清单中“确认生效”并二次确认后，新 Tool 进入生效清单，已固定原清单的 Attempt 停止，新 Attempt 使用新清单。远端删除的 Tool 在检查后立即下线；只改描述自动生效；输入 Schema 变化的 Tool 在确认前暂停。确认时清单已再次变化则返回冲突并要求刷新。
5. 从列表轮换 Bearer Token，确认旧值不回显；新 Token 检查成功后自动恢复生效，检查失败时保持异常且不进入任何 Agent 的新 Attempt。人工停用状态不会被检查自动解除。
6. 人工停用 Connector 后再次执行检查，状态保持“已停用”；清单可以同步，但选定该连接器的 Agent 的新运行和在途调用均被拒绝。只有显式启用操作才能恢复。
7. 从列表删除 Connector 并二次确认；列表立即移除该项，选定该连接器的 Agent 后续运行被拒绝，独占 Bearer 凭据销毁；Connector 行、能力快照、健康检查和调用审计继续保留用于追溯。
8. 从旧版“等待审核/需要重新审核”状态升级时，分别构造“当前 Bearer 凭据晚于最近检查”和“当前凭据已有后续检查”两种记录；前者保持 `degraded`，后者才允许恢复。对已经被旧迁移错误恢复的记录，纠正迁移应重新要求检查且不得伪造健康检查证据。
9. 租户登记超过 20 个健康 MCP Connector 不受限制；单个 Agent Version 选择超过 20 个时拒绝。
10. 对已停用的 Connector 执行“启用”：平台先探测连接器。只有探测通过，且探测期间配置、凭据、审批状态与能力清单都没有变化时，才恢复“已生效”并写入健康记录；探测失败时保持“已停用”，留下离线健康检查与失败审计，失败提示包含连接器名和固定的失败类别，不包含远端原始响应、地址查询参数或凭据。探测期间发生停用、删除、端点或认证方式变更、凭据轮换、重新检查或批准清单变化时返回冲突并要求先重新检查，迟到的启用不能覆盖已提交的停用。员工个人授权的连接器（个人 Token、员工 OAuth）没有能力清单，启用时不探测；启用接口只接受“启用/停用”，其他状态值被拒绝。

**验收：** MCP 复用现有 Connector 管理。管理员无需填写内部标识、命名空间或所属系统；Bearer Token 只在新增或轮换时输入，查询与详情不回显。连通测试不持久化 Connector 或 Token，测试成功后才能添加，添加时仍由服务端重新测试，不能只依赖页面状态。登记时的清单即生效；之后新增或输入 Schema 变化的 Tool 须管理员确认，远端删除的 Tool 立即下线；运行时策略逐 Tool 核对生效清单与当前加载的输入 Schema。Agent Version 按整个 Connector 选择，不提供逐 Tool 权限管理。健康检查和凭据轮换不能覆盖人工停用；只有被选定、健康且生效清单非空的 Connector 才会进入 Agent Attempt。启用必须先探测，探测失败或探测期间配置/审批变化时保持停用且不产生“已生效”健康状态；员工个人授权的连接器启用不探测。停用和删除会移除运行可用性，删除同时销毁独占密钥但保留治理证据。P1 浏览器证明真实 PostgreSQL 管理状态和页面边界；加密密文、运行时解密、DSH 调用与逐调用审计由 Runtime/服务集成测试覆盖，真实外部服务证据留 PF-MCP-P2。

### PF-MCP-02 MCP 调用结果未知时的显示与对账

**优先级：** P0（外部写入安全） · **角色：** 普通员工、平台管理员、只读管理员 · **运行层级：** 单元、隔离 PostgreSQL 集成与 P0 浏览器冒烟（接口替身）；真实 DSH 另留证<br>
**前置数据：** 一次写入已生效但响应未返回的 MCP 调用（取消、Run 超时或单次调用超时）<br>
**spec：** `server/src/modules/runtime/runtime-adapter.test.ts`、`server/src/infrastructure/postgres/mcp-connector-governance.integration.test.ts`、`apps/admin-web/src/views/McpReconciliationView.test.ts`、`e2e/mvp-smoke.spec.ts`

1. 运行被中断或没有等到响应时，员工端步骤显示“工具结果未返回”，审计记为未知；未派发的调用和工具明确返回的错误仍是失败。
2. 结果未知时通用重试被拒绝，并提示先核对权威回执。
3. 平台管理员在管理端“调用对账”页看到所有连接器（含已删除连接器）上待核对的调用，可见连接器、工具、参数摘要、发起人、执行身份、Run/Attempt 和发生时间。
4. 管理员在外部系统核实后，选择“已生效”或“未生效”并填写 1～1000 字依据；页面说明该操作不会查询外部系统，也不会自动重试。依据为空、只有空格或超长时不能提交。
5. 登记后记录进入“已登记”，显示结论、操作人、时间和依据，原始“结果未知”仍可见。登记“未生效”后解除重试拦截；登记“已生效”后继续拦截，防止重复写入，员工端也不再显示重试入口，并说明需发起新任务。
6. 其他管理员已登记时（冲突），页面说明谁在何时登记了什么，本次填写的依据不被提交且可复制。记录不存在、加载失败和提交失败都有明确提示，加载失败不显示成“没有待办”。
7. 只读管理员可以查看对账记录，不能登记；登记权限与平台管理员口径（F-04，含 `admin:write`）一致。

**验收：** 结果未知不会显示成确定失败，也不能被直接重试；对账留下操作人、时间和依据。真实 DSH 行为按 PF-MCP-P2 留证。

### PF-MCP-03 （已移除）MCP 连接器“发送员工身份”（EA-S1）

2026-12-10 由 MCP 员工个人授权方案 UA9 取消，开关、调用上下文请求头与 `mcp_attempt_call_contexts` 已删除（UA-S0，迁移 0176）；调用审计中的 `call_context` 只保留历史记录。

### UA-ADMIN-OAUTH-P0 管理员登记员工 OAuth 的连接器

**优先级：** P0 · **角色：** 连接器管理员 · **运行层级：** P0 浏览器冒烟（内存数据）；隔离 PostgreSQL 集成（假授权服务器）<br>
**前置数据：** 一个回调地址已过时的员工 OAuth 连接器<br>
**spec：** `e2e/mvp-smoke.spec.ts`、`server/src/infrastructure/postgres/mcp-oauth.integration.test.ts`、`apps/admin-web/src/views/CapabilityManagementView.test.ts`

1. 认证方式选“员工 OAuth”后先“检查授权方式”；没有授权信息时说明原因、不能登记，改了地址须重新检查。
2. 支持自动注册的不填客户端；不支持的，以及登记时拒绝自动注册的，给出回调地址并要求填写 Client ID 与 Client Secret。请求的权限默认全选，至少保留一项。
3. 列表显示“员工 OAuth”，没有“检查”；详情显示客户端、请求的权限、回调地址与已授权人数，没有获取 Token 的方法。
4. 手工填写的可更换 Client Secret；自动注册的可重新注册，确认时说明已有授权全部作废；平台地址改变后提示并更新回调地址。

**验收：** 检查时不注册客户端；登记被拒不留下连接器；重新注册成功后才作废原授权；更换密钥与手工更新回调地址不影响已有授权；接口不返回密钥。P0 通过不代表真实提供方通过。

### UA-ADMIN-EDIT-P0 管理员编辑连接器的名称与说明

**优先级：** P0 · **角色：** 连接器管理员 · **运行层级：** P0 浏览器冒烟（内存数据）；隔离 PostgreSQL 集成<br>
**前置数据：** 一个 Bearer Token 的 MCP Connector<br>
**spec：** `e2e/mvp-smoke.spec.ts`、`server/src/infrastructure/postgres/mcp-connector-governance.integration.test.ts`、`server/src/infrastructure/postgres/mcp-oauth.integration.test.ts`、`apps/admin-web/src/views/CapabilityManagementView.test.ts`

1. 连接器列表“更多”首项为“编辑”，编辑框可改名称与上游权限说明，服务地址与认证方式只读。
2. 名称或说明为空时“保存”不可用；保存后列表与详情显示新内容。

**验收：** 四种认证方式改名称与说明后，服务名、凭据、员工授权、能力清单、健康与启停状态都不变，已固定的运行不受影响；接口不接受地址与认证方式；没有连接器修改权限被拒；有改动才写审计 `connector.mcp.update`。

### UA-OAUTH-HTTP-P1 内网 OAuth 允许 HTTP 的部署开关

**优先级：** P1 · **角色：** 连接器管理员、普通员工 · **运行层级：** 隔离 PostgreSQL 集成（假授权服务器，主机名注入为内网）；单元<br>
**前置数据：** 只提供 HTTP、位于内网的员工 OAuth 服务<br>
**spec：** `server/src/infrastructure/postgres/mcp-oauth.integration.test.ts`、`server/src/modules/tool/mcp-oauth-protocol.test.ts`、`apps/admin-web/src/views/CapabilityManagementView.test.ts`

1. 开关开启：检查授权方式、登记、员工授权、换取与断开撤销都走通；列表认证方式旁标注“HTTP 授权”。
2. 开关关闭：检查与登记返回 `MCP_OAUTH_HTTP_BLOCKED` 并说明开关，不留下连接器；已登记的重新注册同样报错且不向提供方注册；员工发起授权不跳转、结果为连不上；刷新按连不上跳过、不标需要重新授权；列表标注变为红色，详情说明原因。

**验收：** 解析到公网或保留地址的 HTTP 请求在开关开启时仍被拒绝；授权页只接受内网 IP 或与登记地址同主机的 HTTP；被开关拦下的可选撤销地址报错而不是当作没有。本机 Ferry 实测见方案第 8 节。

### UA-EMP-P0 员工授权自己的个人 Token 与回答下方入口

**优先级：** P0 · **角色：** 普通员工 · **运行层级：** P0 浏览器冒烟（内存授权、会话详情用接口替身）；隔离 PostgreSQL 集成<br>
**前置数据：** 一个员工个人 Token 的 Connector，有员工能用的 Agent 选用它<br>
**spec：** `e2e/personal-workbench.spec.ts`、`server/src/infrastructure/postgres/mcp-user-authorization.integration.test.ts`、`apps/workbench-web/src/components/McpConnectionsSection.test.ts`、`apps/workbench-web/src/components/conversation/conversation-components.test.ts`

1. “用户中心 › 已连接的应用”列出应用、哪些 AI 同事使用与授权状态；授权窗口显示管理员填写的获取方法与授权后哪些 AI 同事能以本人身份操作。
2. 被服务拒绝的 Token 不保存，窗口内说明原因；通过后状态变为“已授权”，可更换 Token 或断开，断开前确认。
3. 回答下方逐个列出本次没有使用的应用：未授权或需要重新授权的就地弹出授权窗口，授权后改为“下次提问时使用”（定时任务为“下次执行时使用”）；连不上的只说明、不给入口。

**验收：** Token 不回显、不进审计；无效与连不上都不保存，更换失败时原 Token 保留；其他员工看不到本人的跳过与授权。P0 通过不代表真实服务与 DSH 通过。

### UA-EMP-OAUTH-P0 员工 OAuth 在新标签页授权

**优先级：** P0 · **角色：** 普通员工 · **运行层级：** P0 浏览器冒烟（内存授权、假的提供方授权页）；隔离 PostgreSQL 集成（假授权服务器）<br>
**前置数据：** 一个员工 OAuth 的 Connector，有员工能用的 Agent 选用它<br>
**spec：** `e2e/personal-workbench.spec.ts`、`server/src/infrastructure/postgres/mcp-oauth.integration.test.ts`、`apps/workbench-web/src/components/McpConnectionsSection.test.ts`、`apps/workbench-web/src/views/McpAuthorizationView.test.ts`

1. 授权窗口点“前往 X 授权”在新标签页打开提供方的授权页，原页面停在原处。
2. 拒绝后原页面说明原因并可重试，不保存；同意后原页面自动变为“已授权”，只给“断开”。
3. 新标签页只显示结果，地址栏不留授权码；登录的是另一个账号时不保存并说明。
4. 钉钉与 Android App 内只显示状态与“请在电脑上授权”，仍可断开。

**验收：** `state` 只能用一次、10 分钟内有效、只接受发起的员工；没有保存的令牌在提供方撤销；接口与页面都不返回令牌。P0 通过不代表真实提供方与登录通过。

### PF-MCP-P2 真实 MCP 与 DSH 发布前验收

**优先级：** P0（发布门禁）

**角色：** 连接器管理员、Agent 管理员、真实员工

**运行层级：** P2 真实验收

**前置数据：** 目标 DSH Lock/Adapter、目标环境的真实登录身份、批准的 Streamable HTTP MCP 服务和受管凭据

**spec：** 受控发布环境验收记录（不纳入普通 CI）

1. 留存服务身份和发现清单摘要，使用至少两个不同 Agent 的真实员工任务分别触发一次成功 MCP Tool 调用，并核对业务只读结果和审计。
2. 分别演练错误凭据、MCP 超时/取消、服务新增 Tool、Connector 停用和删除。创建 Run 前被拒绝时（如错误凭据），核对没有新建 Run 与工具调用，并留存 traceId；已经开始的运行核对 Run/Attempt 终态及后续调用是否停止。
3. 检查 DSH Worker Patch 和环境边界，确认密钥正文未进入 PostgreSQL、Manifest、前端响应、Patch 文件或普通日志。

**验收：** 真实 DSH 为所有 Agent 只加载健康且能力快照已同步的 Connector；调用、失败、停用和删除均可追溯。P1 合成 Runtime、一次性 PostgreSQL和管理页面绿灯不能替代本层证据。

## PF-04 持久化等待与动作审批

### PF-WAIT-01 动作绑定审批与新 Attempt 恢复

**优先级：** P0（执行安全边界）

**角色：** 普通员工、平台管理员

**运行层级：** P1 服务集成与管理端组件旅程

**前置数据：** 隔离一次性 PostgreSQL、受控员工与平台管理员、合成 ACP Worker；一个要求逐次审批的工具动作；不得连接开发业务库或真实外部写系统

**spec：** `server/src/infrastructure/postgres/pf04-persistent-wait.integration.test.ts`、`server/src/modules/runtime/runtime-adapter.test.ts`、`apps/admin-web/src/views/ApprovalManagementView.test.ts`、`e2e/mvp-smoke.spec.ts`（P0 页面交互）

1. Agent 请求受控动作后，平台从可信策略日志取得并校验参数；审批固定动作、参数摘要、资源、执行身份、数据版本和有效期。审批在内部准备阶段不可查看或处理，只有来源 Attempt、Run 与审批记录原子进入 `waiting` 后才对管理员可见，Worker 随后保持释放。
2. 重启服务，确认等待 Run 不被活动 Attempt 恢复逻辑判失败，也不在审批前重新排队。
3. 管理员在“动作审批”查看绑定事实并批准；平台重新检查当前输入、身份、Agent/工具/MCP 绑定、批准有效期和检查点内容，从检查点创建一个新 Attempt。恢复 Manifest 明确引用来源 Attempt、审批、检查点摘要、精确待执行参数、此前工具结果、输出工作文件和未提交部分回答。
4. 重放相同决定，确认返回同一恢复 Attempt；提交相反决定返回冲突。恢复 Attempt 第一次请求完全相同动作可使用批准，第二次调用或参数、资源、数据版本变化必须重新申请；`output/库存报告.md` 等安全 Unicode 工作文件可恢复，路径遍历被拒绝。
5. 分别拒绝、到期、员工取消和系统撤权，确认审批和检查点进入终态、写入员工端可见终态事件、Run 结束且不创建恢复 Attempt；批准后排队超过有效期也不得消费动作。
6. 在审批准备阶段终止来源 Attempt 并发起重试，确认旧审批和检查点被取消、不会阻塞新审批；令旧审批随后到期，确认它不能结束当前重试 Attempt。
7. 并发提交批准和拒绝，确认只有先提交的决定生效；相反决定返回冲突，页面不得提示未生效的决定成功。
8. 对 `approval_mode=never` 的工具先生成超过持久化检查点上限但仍在 Run 输出预算内的部分回答，再请求权限，确认调用直接按策略继续且不创建检查点。
9. 在来源 Attempt 留下 PF-01 `unknown` 外部操作，批准时必须阻断；先查询权威系统并收敛操作回执后才允许重新决定。
10. 连续发送恢复 Attempt 的排队、输出与开始事件，确认只发起一次权威刷新并按事件顺序应用；再发送迟到的来源 Attempt 完成事件，确认不能修改当前 Run 或恢复 Attempt。

**验收：** 一次批准最多授权一个未过期且完全相符的动作调用并最多创建一个恢复 Attempt；新 Attempt 恢复输出工作文件并使用已校验上下文，员工端合并一次 current Attempt 刷新后按序接收事件；等待不占 Worker；准备中的审批不可提前处理，来源终止后无遗留活动检查点，旧审批不能影响当前重试；并发相反决定明确冲突；无需审批不捕获检查点；重启、重复决定、并发刷新和迟到事件不重复业务动作或回退界面；效果未知不会自动重发。当前 DSH 使用“平台检查点 + 新 Attempt 重建上下文”，不声称恢复原 ACP Session。

### PF-WAIT-P2 真实 DSH 与撤权验收

> 不属于 PF-07（2026-11-23 移出）：真实 Agent 审批固定为 `never`，暂不可执行。出现需要人工审批的业务动作时重新设计并进入门禁，原因见[能力矩阵](../../docs/development/agent-platform-capabilities.v2.json)的 `removed`。

**优先级：** P0（持久化等待重新设计并进入门禁时，按新设计修订本条后执行）

**角色：** 真实员工、平台管理员、安全管理员

**运行层级：** P2 真实验收

**前置数据：** 目标 DSH Lock/Adapter、真实账号、批准的测试写动作与可查询权威回执、目标环境重启权限

**spec：** 受控发布环境验收记录（不纳入普通 CI）

1. 使用真实 DSH 触发动作审批，证明等待期间 Worker 已释放，批准后新 Attempt 只执行批准快照。
2. 在等待期间分别撤销员工、空间、Agent、工具和 MCP 权限；批准时确认无法恢复，授权服务故障与已确认撤权分别记录。
3. 在审批前后重启服务并重放决定/事件；对真实外部动作制造超时未知，核对权威状态后再继续。

**验收：** 留存身份、Run/Attempt、检查点、审批、外部回执、重启和撤权证据。一次性 PostgreSQL、合成 ACP Worker和组件测试通过不能替代本层。

## 平台内置 Skill

规则见[功能规则 5.5](../../docs/development/feature-rules.md#55-平台内置-skill)。

### BSK-01 管理端查看内置 Skill、设置覆盖场景与紧急停用

**优先级：** P0
**角色：** 平台管理员
**运行层级：** P0 冒烟服务与管理端组件测试；接口契约测试补充边界
**前置数据：** 代码中的内置 Skill；一个已发布的已安装 Skill；默认 Runtime
**spec：** `e2e/mvp-smoke.spec.ts`、`apps/admin-web/src/views/CapabilityManagementView.test.ts`、`apps/admin-web/src/views/RuntimeManagementView.test.ts`、`server/src/http/api-contract.test.ts`

1. 进入“Skill 管理”，看到“平台内置”区域列出文件分析、HTML 页面、Office 文档、应用开发四个内置 Skill，各自显示版本与场景；打开详情只能查看说明与正文，没有编辑、发布、回滚、停用或删除入口。
2. 打开一个已安装 Skill 的详情，在“覆盖内置场景”中勾选“HTML 页面”并保存；再次打开时准确回显，审计日志出现对应记录。
3. 进入“安全与运维 → Runtimes”，Runtime 详情列出内置 Skill 及版本；在“配置 Runtime”中选择紧急停用“HTML 页面”内置 Skill，保存后详情显示已停用；清空后恢复。

**验收：** 内置 Skill 只读展示；唯一可改的是已安装 Skill 的覆盖场景与 Runtime 级紧急停用；覆盖场景只接受固定场景，内置 Skill 不能设置覆盖。

### BSK-02 员工侧运行装配内置 Skill，按覆盖与停用让位

**优先级：** P1
**角色：** 员工、平台管理员
**运行层级：** 专用可丢弃 PostgreSQL、受控测试身份与 Mock ACP Worker
**前置数据：** 未固定任何 Skill 的已发布 Agent；一个已发布并标记覆盖 `html-page` 的 Skill；一个团队空间（只授权该 Agent，不授权额外 Skill）
**spec：** `server/src/infrastructure/postgres/builtin-skills.integration.test.ts`、`server/src/infrastructure/postgres/admin-skill-installation.integration.test.ts`、`server/src/modules/skill/builtin-skills.test.ts`、`server/src/modules/run/current-execution-authorization.test.ts`、`server/src/modules/runtime/runtime-adapter.test.ts`

1. 员工在个人空间与该 Agent 对话：Manifest 含三个共用的内置 Skill（内联正文、`id@version`），装配 `activate_skill`；目录中内置 Skill 排在最后。
2. 在团队空间与该 Agent 对话并让运行排队后再执行：派发授权与执行前复核都不因内置 Skill 报“工作空间未授权 Skill”。
3. 为 Agent 固定标记覆盖 `html-page` 的 Skill 并发布，再对话：Manifest 中没有 HTML 页面内置 Skill，并记录被覆盖的内置 Skill 与覆盖者；另两个内置 Skill 仍在。员工从 Skill 广场选择该 Skill 时同样生效。
4. 管理员在 Runtime 中紧急停用“文件分析”内置 Skill：新运行不再装配，Manifest 记录停用；执行中的运行再激活它时只拒绝这一次并告知模型，运行继续。
5. 管理助手、Skill 安装与试运行、会话摘要、项目档案员运行的 Manifest 中没有内置 Skill。
6. 以“（平台内置）”结尾的名称上传或经链接安装 Skill，被拒绝并说明原因。

**验收：** 内置 Skill 不需要 Skill 授权或空间授权，不进入依赖闭包；覆盖与停用确定性生效并可从 Manifest 追溯；系统与管理运行不受影响。

### BSK-P2 真实 DSH 下内置 Skill 提升产出

**优先级：** P2
**角色：** 员工
**运行层级：** 真实 DSH Run/Attempt、Runtime Adapter 与执行容器
**前置数据：** 未固定任何 Skill 的 Agent；一份含表格数据的 PDF 或 xlsx 附件
**spec：** 手工执行，按第 5.2 节留证

1. 上传附件要求分析并“生成一份 HTML 报告”：模型激活文件分析与 HTML 页面内置 Skill，成果为单个可离线预览的 HTML，结论标注出处、数值经计算。
2. 要求“整理成 Word 文档”：模型激活 Office 文档内置 Skill，成果 docx 可打开、通过成果登记。
3. 在 Runtime 中紧急停用 `bash` 后重复第 1 步：回答为 Markdown 并说明无法生成 HTML，运行不失败。

另需观察：模型调用 `activate_skill` 是否一次成功（目录行形如“文件分析（平台内置）（dsh-work-file-analysis@1.1.0）”；`id@版本`、整行和不带“（平台内置）”的名称都能匹配，见[功能规则 5.3](../../docs/development/feature-rules.md)）。

另需观察：“文件分析”是否在读取附件、计算之前就被激活（1.1.0 起按触发场景描述，HTML 页面与 Office 文档也要求先激活它），场景 1、2 都要看，并记录多次运行中的激活比例。

**验收：** 留存 Run/Attempt、激活记录、成果与版本；与不装配内置 Skill 的同题产出对比的人工结论写入发布说明。P0/P1 绿灯不能替代本层。

### SKILL-DRAFT-01 放弃未通过的安装草稿并上传修正包

**优先级：** P1
**角色：** 平台管理员
**运行层级：** 专用可丢弃 PostgreSQL 与 Mock ACP Worker；管理端组件测试
**前置数据：** 一个经 ZIP 安装、尚未发布的 Skill 草稿；同名的修正包
**spec：** `server/src/infrastructure/postgres/admin-skill-installation.integration.test.ts`、`server/src/infrastructure/postgres/m4-skill-management.integration.test.ts`、`server/src/infrastructure/postgres/review-p2-skill-errors.integration.test.ts`、`apps/admin-web/src/stores/content.test.ts`

1. 草稿严格试运行未通过后上传修正包：安装被拒绝，提示在 Skill 详情的“版本历史”中放弃该草稿。
2. 在“版本历史”的草稿行点“放弃草稿”并确认：从未发布过的 Skill 从列表移除；已发布过的 Skill 回到当前已发布版本。
3. 再次上传修正包：同一 Skill 生成新的草稿版本（版本号递增），可以试运行并发布。
4. 经链接安装带依赖的 Skill：放弃入口 Skill 的草稿时，同一安装带入的依赖草稿一并停用，管理端列表随之更新；直接放弃依赖草稿被拒绝并提示放弃入口 Skill（即使该依赖以前单独作为入口安装过）。
5. 另一次安装复用了同一份依赖草稿时，放弃被拒绝并列出复用它的 Skill；先放弃那个 Skill 的草稿后可以放弃。
6. 来自员工提交的草稿被拒绝放弃，仍在“待审核”中处理。
7. 已删除的文本接口留下的旧草稿（前置数据另构造：版本不带安装来源）：试运行、查询试运行进度与发布都被拒绝（`skill_legacy_draft_unsupported`），提示在“版本历史”中放弃后重新安装，不产生试运行记录；放弃后该 Skill 已发布的旧版本照常被引用、回滚、停用与启用，重新安装的新版本可以试运行并发布。

**验收：** 被放弃的版本标为停用、安装记录取消、审计记录 `skill.draft.discard`；试运行证据与已发布版本不受影响；与停用版本内容相同的包重新安装时生成新草稿，不复用停用版本。

### SKILL-UPGRADE-01 安装同名包生成已有 Skill 的下一版本

**优先级：** P1
**角色：** 平台管理员
**运行层级：** 专用可丢弃 PostgreSQL 与 Mock ACP Worker
**前置数据：** 一个经 ZIP 安装并已发布的 Skill；预置的“文档处理”Skill（不经安装进入，迁移 0130 补写安装名称）；迁移到 0129 的库中构造的旧 Skill（同名多行、名称已被占用、员工提交审核中）
**spec：** `server/src/infrastructure/postgres/admin-skill-installation.integration.test.ts`、`server/src/infrastructure/postgres/skill-installation-key-backfill-migration.integration.test.ts`

1. 上传与已发布 Skill 同名、内容不同的包：同一 Skill 生成下一版本草稿，已发布版本仍是当前版本；上传内容相同的包提示无需重复安装，Skill 列表不出现同名重复项。
2. 发布 0.2.0 后回滚到 0.1.0，再上传新包：生成 0.3.0，不与已有版本号冲突。
3. 上传与预置“文档处理”同名的包：生成它的 1.1.0 草稿，不新建同名 Skill；当前版本仍为 1.0.0。
4. 迁移 0130：旧 Skill 补写安装名称，同名多行只补未停用、最早创建的一行；名称已被占用的和员工提交审核中的 Skill 不补。

**验收：** 修改 Skill 只能经重新安装；安装命中已有 Skill 时只追加草稿版本，不改动已发布版本与 Agent 固定引用。

### SKILL-DEP-01 脚本依赖按执行镜像核对，换镜像后复查已发布 Skill

**优先级：** P1
**角色：** 平台管理员、员工
**运行层级：** 专用可丢弃 PostgreSQL 与 Mock ACP Worker；包解析与计划单元测试；真实镜像探针另由本机开发环境核对
**前置数据：** 一个 import 了 pandas 但没有 `requirements.txt` 的脚本型 Skill 包；一个 import 了镜像中没有的模块的包
**spec：** `server/src/modules/skill/skill-package.test.ts`、`server/src/modules/skill/skill-test-evidence.test.ts`、`server/src/modules/runtime/execution-toolchain.test.ts`、`server/src/modules/runtime/runtime-adapter.test.ts`、`server/src/infrastructure/postgres/admin-skill-installation.integration.test.ts`、`apps/admin-web/src/views/CapabilityManagementView.test.ts`

1. 上传只 import pandas、未声明依赖的包：安装计划兼容，依赖中列出 pandas 并标“由 import 识别”；标准库与包内模块不列出。
2. 上传 import 了镜像中没有的模块的包：计划不兼容，说明哪个文件 import 了哪个模块、需声明并加入镜像；同一模块只在 `try` 中 import 时只给警告；写在函数内或 `__main__` 下仍按必需核对；`references/` 下的示例脚本不参与核对；`requirements.txt` 已声明的包不因其 import 重复报告。
3. 发布后换成不含 pandas 的执行镜像并重启：服务日志列出该 Skill；管理端 Skill 列表标“依赖缺失”，详情说明缺哪些依赖；员工在会话中直接选用该 Skill 时在运行前被拒绝并提示联系管理员；固定引用它的 AI 同事照常对话，本次不装配该 Skill 并在回答中说明暂不可用；验证与发布该 AI 同事被拒绝，保存不受影响。
4. 换镜像后，待发布的脚本型 Skill 版本此前的试运行证据不能用于发布，须重新试运行；不含 Python 的 Skill 不受影响。

**验收：** 依赖只读源码识别，不执行包内代码；已发布版本只在依赖缺失时受影响；镜像换回后提示消失、员工可正常使用。

### SKILL-PY-P2 脚本型 Skill 读取员工上传的原始表格

**优先级：** P2
**角色：** 平台管理员、员工
**运行层级：** 真实 DSH Run/Attempt、Runtime Adapter 与执行容器
**前置数据：** 样例 Skill 包 `scripts/acceptance/fixtures/xlsx-region-summary/`（含 `scripts/summarize.py` 与 `requirements.txt`）；一份含“区域”“金额”列的 xlsx
**spec：** 手工执行；平台部分另由 `server/src/modules/runtime/execution-container.e2e.test.ts`（`python_execute` 读原始 xlsx）覆盖

1. 管理员经 ZIP 安装样例包：安装计划兼容，`python_execute` 与 `openpyxl` 已满足。
2. 严格试运行：模型无附件时不带参数运行脚本自检，Python 入口执行成功，说明自检结果不是业务结果；管理员确认后发布。
3. 员工在 Skill 广场选择该 Skill，上传 xlsx 并要求按区域汇总：`python_execute` 以 `input/original/` 下原始文件的绝对路径运行脚本，汇总数值与表格一致，汇总 xlsx 与 md 登记为成果并可预览、下载。

**验收：** 留存 Run/Attempt、Python 执行记录与成果；数值人工核对。P0/P1 与真实 Docker 用例不能替代本层。

### DLP-ADM-01 数据防护：查看命中、维护保密词表与白名单、检测试用（DLP-S3）

**优先级：** P0 · **角色：** 平台管理员 · **运行层级：** P0 冒烟（确定性内存数据）<br>
**前置数据：** 示例命中记录、保密词表与白名单<br>
**spec：** `e2e/data-protection.spec.ts`

1. 从“安全与运维”进入“数据防护”：看到时间范围内的外部厂商请求、有遮盖的请求、被拦截的消息和各类别次数。
2. 命中明细按类别、处理方式和员工筛选；展开一条能看到运行或入口信息，任何位置都不显示命中的原文。
3. “识别规则”说明密钥在员工本条消息中拦截，个人信息和保密词表只遮盖。
4. 在“保密词表”添加词条，重复添加时提示已存在；删除后消失；导入 CSV 时重复项跳过并提示数量。
5. 在“白名单”添加和删除值。
6. 在“检测试用”输入含保密词和密钥的文本：显示外部厂商收到的内容、各类别次数，并说明员工发送时会被拦截。

### DLP-ADM-02 没有词表权限的管理员看不到词表（DLP-S3）

**优先级：** P1 · **角色：** 只有管理读写权限、没有“数据防护词表”权限的管理员 · **运行层级：** 服务端路由测试 + 组件测试<br>
**前置数据：** 已有保密词表<br>
**spec：** `server/src/http/admin/data-protection-routes.test.ts`、`apps/admin-web/src/views/DataProtectionView.test.ts`

1. 命中记录、识别规则和检测试用可用。
2. 保密词表和白名单显示没有查看权限，接口返回 403，响应中没有词条内容。

## 错误记录（OBS-S1）


### OBS-E2E-01 管理员在“错误记录”查看归并后的问题与详情

> EL-S1 起第 1～3 步由 [EL-E2E-01](#el-e2e-01-管理员逐条查看错误同一次失败只出现一次) 取代；EL-S2 起第 4 步（运行问题）由 [EL-E2E-04](#el-e2e-04-管理员逐条查看运行问题与可能原因) 取代。

**优先级：** P0 · **角色：** 有“运营”查看权限的管理员 · **运行层级：** P0 冒烟（确定性内存数据）<br>
**前置数据：** 员工端渲染错误、服务端 5xx（带运行编号）、白屏加载失败、未登录的钉钉免登失败、管理端接口失败各一组，另有一组“提示”类（员工看到的失败提示）<br>
**spec：** `e2e/error-records.spec.ts`

1. 从“安全与运维”进入“错误记录”：列表按问题归并，显示来源与类型、次数、影响人数、首次与最近发生时间、最近版本；默认不显示“提示”类。
2. 按来源筛选为“服务端”，只剩服务端问题；勾选“显示提示类”后出现员工看到的失败提示。
3. 点一行，详情从右侧打开：显示最近样本（时间、员工或“未登录”、页面或路由、客户端、版本、链路编号、运行编号）与堆栈；有运行编号的样本给出“在 Session 列表查看”。关闭后回到列表，列表宽度不受影响。
4. 切到“运行问题”：按原因汇总失败、超时、取消与“成功但没有回答”的运行，并列出工具调用失败或被拒绝的次数。

**验收：** 页面任何位置不出现请求体、对话正文或查询参数；没有“运营”查看权限的管理员导航中看不到该入口，接口返回 403。

### OBS-E2E-02 按员工报来的链路编号查到前后端记录与关联运行

> EL-S1 起由 [EL-E2E-02](#el-e2e-02-按链路编号或运行编号搜索并在-session-列表定位运行) 取代（编号查询区块并入搜索框，查询接口保留）。

**优先级：** P0 · **角色：** 有“运营”查看权限的管理员 · **运行层级：** P0 冒烟；关联口径由 PostgreSQL 集成测试补充（`error-records.integration.test.ts`）<br>
**前置数据：** 同一链路编号下一条服务端失败与一条浏览器上报，服务端样本带运行编号<br>
**spec：** `e2e/error-records.spec.ts`

1. 在“编号查询”输入链路编号并查询：分别列出服务端失败、浏览器上报与关联运行（含失败原因）。
2. 输入运行编号：列出该运行的失败信息与带此运行编号的样本。
3. 输入不存在的编号：提示没有找到记录。

**验收：** 接口链路编号只通过样本中的运行编号关联到运行，不做其他推断。

### OBS-E2E-03 员工端异常与失败提示被上报

**优先级：** P1 · **角色：** 员工；平台运维管理员 · **运行层级：** 前端单元测试（上报器）+ PostgreSQL 集成测试（接口入库、限流、脱敏）<br>
**前置数据：** 测试员工身份；未登录请求<br>
**spec：** `apps/workbench-web/src/utils/error-reporting.test.ts`（上报器在 `packages/ui-core/src/error-reporting.ts`）、`server/src/modules/observability/error-records.test.ts`、`server/src/http/client-error-routes.test.ts`、`server/src/infrastructure/postgres/error-records.integration.test.ts`；浏览器发出上报由 `e2e/error-records.spec.ts` 冒烟

1. 员工端出现组件渲染错误、未处理的 Promise 拒绝、接口 5xx 与失败提示：每类在同一页面加载内只上报一次并计数，失败提示不带提示原文。
2. 未登录页面（登录、钉钉免登）出错也能上报，不记员工身份。
3. 上报内容中的密钥、手机号与网址参数被遮盖；堆栈只保留函数名、文件名与行列号。
4. 来自其他网站、内容类型不符或字段多余的上报被拒绝；超过限额的上报被丢弃且不影响页面。
5. 服务端 5xx 与浏览器上报以相同链路编号出现在同一次查询中。

## 错误记录定位优化（EL-S1）

EL-S1 起，“错误”标签改为逐条展示：OBS-E2E-01 的第 1～3 步由 EL-E2E-01 取代，OBS-E2E-02 由 EL-E2E-02 取代；EL-S2 起“运行问题”标签也逐条展示，OBS-E2E-01 第 4 步由 EL-E2E-04 取代。

### EL-E2E-01 管理员逐条查看错误，同一次失败只出现一次

**优先级：** P0 · **角色：** 有“运营”查看权限的管理员 · **运行层级：** P0 冒烟（确定性内存数据）；合并、分页与筛选口径由 PostgreSQL 集成测试补充（`error-records.integration.test.ts`）<br>
**前置数据：** 员工端接口网络失败（页面在后台）、员工端与服务端链路编号相同的一次 503（带运行编号）、服务端未预期异常（带堆栈）、管理端接口失败、设备离线一条、只有失败提示的一条<br>
**spec：** `e2e/error-records.spec.ts`

1. 进入“错误记录”：“错误”标签按时间倒序逐条列出失败，每条显示时间、员工与终端、发生了什么（接口名与结果、接口模板、页面与版本）、来源；不显示次数、影响人数等汇总列。
2. 员工端与服务端链路编号相同的那次失败只出现一条，同时标“员工端”“服务端”；页面在后台时标“页面在后台”。
3. 默认不显示“设备离线”与只有失败提示的记录，筛选区说明各隐藏了几条；打开对应开关后出现。按来源筛选“服务端”时，合并的那条仍在。
4. 点一条，右侧打开详情：时间、员工与终端、接口、结果与耗时、页面、版本、链路编号、运行编号；合并的那条列出“同一次失败的两端”；服务端未预期异常显示堆栈（相对路径）。
5. 详情底部显示“同类记录 N 条”，点“在列表中只看同类”后列表只剩同类，可清除。
6. 有运行编号的记录可“打开运行”，进入 Session 列表并定位到该运行。

**验收：** 页面任何位置不出现请求体、对话正文、查询参数或接口原始路径中的编号；没有“运营”查看权限的管理员看不到入口，接口返回 403。

### EL-E2E-02 按链路编号或运行编号搜索，并在 Session 列表定位运行

**优先级：** P0 · **角色：** 有“运营”查看权限的管理员 · **运行层级：** P0 冒烟；Session 定位口径由 PostgreSQL 集成测试补充<br>
**前置数据：** 同 EL-E2E-01；一个带会话的运行<br>
**spec：** `e2e/error-records.spec.ts`

1. 在搜索框输入员工报来的链路编号：列表只剩这次失败。
2. 输入运行编号：列表只剩带此运行编号的记录，并给出“在 Session 列表中打开该运行”。
3. 打开 Session 列表的定位地址：提示“已按运行编号定位”，只列出该运行所在的会话并打开详情；定位时忽略列表原有的员工、状态与搜索筛选；可清除定位或返回错误记录。不存在的运行编号提示“未找到该运行”。
4. 在 Session 详情点“查看该运行的错误记录（N 条）”：错误记录按近 90 天、含设备离线与只有失败提示的记录列出，条数与按钮一致。
5. 在“运行问题”标签搜索链路编号或运行编号：留在“运行问题”，只列出该运行；员工姓名与接口开头只在“错误”标签生效，“运行问题”中输入其他内容时提示只能按编号查找。

### EL-E2E-03 浏览器上报带接口模板与失败类型

**优先级：** P1 · **角色：** 员工 · **运行层级：** 前端单元测试（上报器）+ 服务端单元与 PostgreSQL 集成测试；浏览器发出上报由 `e2e/error-records.spec.ts` 冒烟<br>
**前置数据：** 测试员工身份<br>
**spec：** `apps/workbench-web/src/utils/error-reporting.test.ts`、`server/src/modules/observability/error-records.test.ts`、`server/src/http/client-error-routes.test.ts`、`server/src/infrastructure/postgres/error-records.integration.test.ts`

1. 接口网络失败、超时、设备离线与 5xx 的上报带请求方法与路径、失败类型、耗时、是否在后台与发生时间；页面关闭之后的中断不上报，主动取消不上报。实时进度流放弃重连的上报同样带接口。
2. 服务端把路径换成已登记的接口模板保存，原始路径不入库；匹配不到时记为“未登记接口”。
3. 浏览器记录的发生时间被裁剪到收到前 10 分钟以内。
4. 服务端未预期异常保存相对路径的堆栈，同类判断不含行列号。
5. 员工看到的失败提示带引发它的原错误：接口业务失败带错误码、接口模板与链路编号；网络失败带失败类型与接口模板；脚本异常只带错误类型名（如 `TypeError`）。同类按“页面 + 动作 + 错误码或原因类型”判断。

### EL-E2E-04 管理员逐条查看运行问题与可能原因

**优先级：** P0 · **角色：** 有“运营”查看权限的管理员 · **运行层级：** P0 冒烟（确定性内存数据）；四类互斥、入口、卡在哪里、分页与同类口径由 PostgreSQL 集成测试补充（`error-records.integration.test.ts`）；DSH 失败信息的写入由受控 DSH（`runtime-adapter.test.ts` 的模拟 Worker）与 PostgreSQL 集成测试补充<br>
**前置数据：** 员工运行若干：超时（执行阶段，最后工具进行中）、运行时执行失败（DSH 诊断命中“文件无权限”规则）、员工取消、成功但没有回答（最后工具被拒绝）、模型调用失败，入口覆盖个人对话、项目空间与定时任务<br>
**spec：** `e2e/error-records.spec.ts`

1. 切到“运行问题”：页头说明所选时间范围内共多少次员工运行，其中失败、超时、取消、没有回答各几次；四类互斥。
2. 有问题的运行逐条列出，按时间倒序：时间；员工 · AI 同事 · 入口；结果与原因（中文说明与错误码）；耗时 · 卡在哪里（超时阶段、取消方、最后一次工具调用及其结果）；“打开运行”进入 Session 列表并定位。不再显示汇总卡片、原因表与工具表。
3. 按原因筛选（失败 / 超时 / 取消 / 没有回答），只剩该类。
4. 点一条，右侧打开运行详情：时间、员工、AI 同事、入口、耗时、卡在哪里、运行编号；“可能原因与处理”给出原因与建议；执行与运行时类错误另显示当前系统健康摘要（DSH、执行镜像、磁盘余量），注明“当前状态，不代表发生时”，并可打开“系统健康”。
5. 详情底部显示“同类记录 N 条”（同一错误码，跟随时间范围），点“在列表中只看同类”后列表只剩该错误码，可清除。
6. “错误”标签的详情同样给出“可能原因与处理”；未登记的错误码显示原码与“暂无说明”。
7. 先在“错误”标签对另一条记录“只看同类”、在“运行问题”按“超时”筛选，再从超时运行的详情点“查看该运行的错误记录（N 条）”：切到“错误”标签，列出的条数与 N 一致，之前的“只看同类”与原因筛选都不再生效。
8. （EL-S3）运行时执行失败且 DSH 诊断输出命中规则的运行：列表“结果与原因”附规则说明（如“文件无权限”）；详情的“DSH 失败信息”列出 JSON-RPC 错误码、DSH 错误分类、退出码与信号、命中的规则及其说明与提取值（只有文件名或端口，没有路径、主机名与诊断原文）；“同类记录”按同一规则计数，“只看同类”后只剩命中该规则的运行。没有 DSH 失败信息的运行（如服务重启）不显示这一区块。
9. （2026-12-04 失败分层）“可能原因与处理”标出分类（平台原因、模型或工具原因、权限审批或人为操作）；只有平台会自动重试的错误码（服务重启中断、服务关闭中断）显示“自动重试”说明。
10. （2026-12-04 上下文回执）已有 Attempt 的运行在详情中显示“上下文回执”：系统提示、本次消息、对话历史、附件、企业知识、记忆与经验、Skill 等来源逐行列出类型、名称、大小、短摘要与投递方式；按需激活的 Skill 标出本次是否激活；员工消息、附件与私人记忆不显示名称，回执中没有任何正文。

**验收：** 只列员工运行（个人对话、项目空间、定时任务、主动任务），不含发布试运行与管理端助手；已停用员工的运行仍列出（运营概览只统计在职员工，两边总数可能不同）；页面不出现对话正文、工具参数或诊断原文；没有“运营”查看权限的管理员接口返回 403。

## 使用情况（OBS-S2）


### OBS-E2E-04 管理员在“运营概览”查看一段时间的使用情况

> **已被取代（UO-S2）：** 页面改版后，运营概览以 UO-E2E-02、按人明细与员工详情以 UO-E2E-03 为准；下列步骤记录 OBS-S2 原版页面，`e2e/usage-overview.spec.ts` 不再覆盖其中的 Token 指标、失败原因列表与概览页内的员工明细。

**优先级：** P0 · **角色：** 有“运营”查看权限的管理员 · **运行层级：** P0 冒烟（确定性内存数据）；统计口径由 PostgreSQL 集成测试补充（`usage-analytics.integration.test.ts`）<br>
**前置数据：** 近 90 天内多名员工的对话、运行（含失败）、模型用量与页面访问；两个部门；至少一名有账号但期间内没有任何活动的员工<br>
**spec：** `e2e/usage-overview.spec.ts`

1. 进入“概览 › 运营概览”：默认近 30 天，显示活跃员工（含覆盖率）、日均活跃、新建对话、运行数与成功率、Token 消耗，以及每日活跃员工与运行数趋势。
2. 切换到近 7 天与近 90 天，指标与趋势按周期重算；按部门筛选后指标只统计该部门员工。
3. 看到 AI 同事使用排行、页面访问排行、入口分布（个人对话、项目空间、定时任务、主动任务，及钉钉内访问人数）、运行失败原因与部门覆盖率；“在错误记录中查看运行问题”跳到错误记录页。
4. “按人明细”列出期间内活跃的员工：最近活跃、活跃天数、对话、运行（成功率）、Token、常用 AI 同事、常访问页面；可按姓名搜索。点员工姓名，详情从右侧打开，显示每日运行与功能分布，不显示对话标题与内容。
5. “期间内未使用”列出有账号但期间内没有会话、运行或页面访问的员工，显示账号创建时间与最近一次活跃（从未使用时注明）。

**验收：** 页面任何位置不出现对话标题、消息正文或附件名称；没有“运营”查看权限的管理员看不到该页面，接口返回 403。

### OBS-E2E-05 员工与管理员的页面访问被记录

**优先级：** P1 · **角色：** 员工；管理员 · **运行层级：** 前端单元测试（上报器）+ 服务端路由测试 + PostgreSQL 集成测试<br>
**前置数据：** 已登录的测试身份；未登录请求<br>
**spec：** `apps/workbench-web/src/utils/error-reporting.test.ts`、`server/src/http/client-error-routes.test.ts`、`server/src/infrastructure/postgres/usage-analytics.integration.test.ts`

1. 已登录时切换页面，记录页面路由名、所在端（员工端或管理端）与是否在钉钉内打开；同一员工同一页面 30 分钟内只记一次。
2. 未登录的页面访问不记录；来自其他网站或结构不符的请求被拒绝。
3. 不记录网址、查询参数与页面内容。

## 运营概览改版与终端统计（UO-S1、UO-S2）

UO-S2 起，OBS-E2E-04 中的按人明细与员工详情由 UO-E2E-03 取代，运营概览的指标与卡片以 UO-E2E-02 为准。

### UO-E2E-01 员工使用的终端随页面访问与运行被记录并统计

**优先级：** P1 · **角色：** 员工（电脑浏览器、钉钉电脑端、钉钉手机端、手机浏览器、安卓 App 各一种请求来源）；有“运营”查看权限的管理员 · **运行层级：** 服务端单元测试（终端分类）+ PostgreSQL 集成测试<br>
**前置数据：** 专用测试库；同一员工在两种终端访问同一页面；员工在不同终端发起的对话与项目任务立即执行；定时任务、按计划自动执行的项目任务各一次运行；一条没有终端信息的历史页面访问与历史运行<br>
**spec：** `server/src/domain/usage-analytics.test.ts`、`server/src/infrastructure/postgres/usage-analytics.integration.test.ts`

1. 员工在电脑与手机上 30 分钟内先后打开同一页面，两次访问各记一次，终端分别为对应的类别。
2. 员工从不同终端发起的运行记下各自终端；重新运行本人的运行时沿用原终端，重新运行他人的运行时记本次请求的终端。
3. 定时任务、主动任务、按计划自动执行的项目任务、会话总结与管理助手的运行记为“无终端”，不计入任何终端，计入“不来自终端的运行”次数。
4. 运营概览的终端分布按人数与运行次数统计，一人多端时各端都计入；没有终端信息的历史记录计为电脑浏览器；“钉钉内人数”与终端分布的钉钉两类一致。
5. 员工详情返回各终端的运行次数与每日失败次数。
6. 按员工筛选 Session 列表只返回该员工创建或发起运行的会话。

**验收：** 数据库中不保存完整 User-Agent，只保存终端类别；没有“运营”查看权限的管理员调用统计与 Session 列表接口返回 403。

### UO-E2E-02 管理员在精简后的“运营概览”看到总览与终端分布

**优先级：** P0 · **角色：** 有“运营”查看权限的管理员 · **运行层级：** P0 冒烟（确定性内存数据，含终端）<br>
**前置数据：** 同 OBS-E2E-04，另有各终端的使用人数与运行次数<br>
**spec：** `e2e/usage-overview.spec.ts`

1. 进入“概览 › 运营概览”：显示活跃员工（含覆盖率）、日均活跃（含钉钉内人数）、新建对话、运行成功率四个指标，不再显示 Token 与运行失败原因列表。
2. 每日趋势在一张图中显示活跃员工与运行数两条线，左右各有刻度，横轴为完整日期；鼠标移到图上出现竖线，并显示当天日期、活跃人数与运行次数。
3. 看到 AI 同事使用排行、部门覆盖（低于 50% 标出）、终端分布（人数、运行次数、占比，并说明不来自终端的运行次数）；“更多统计”展开后显示页面访问排行。
4. 点“运行成功率”跳到“错误记录 › 运行问题”，统计周期与运营概览一致。

### UO-E2E-03 管理员在“员工使用”页查看按人明细与员工详情

**优先级：** P0 · **角色：** 有“运营”查看权限的管理员 · **运行层级：** P0 冒烟<br>
**前置数据：** 同 UO-E2E-02<br>
**spec：** `e2e/usage-overview.spec.ts`

1. 从“运行治理 › 员工使用”进入；可切换统计周期与部门，在“期间活跃”与“期间内未使用”之间切换，按姓名搜索。
2. 期间活跃列表显示员工、部门、最近活跃、活跃天数、对话、运行（成功率）、常用 AI 同事。
3. 点员工姓名，详情从右侧打开：Token、常访问页面、终端使用比例、每日运行与其中失败；不显示对话标题与内容。
4. 点“前往 Session 列表”，Session 列表已按该员工筛选，可清除筛选。

**验收：** 没有“运营”查看权限的管理员看不到“员工使用”菜单，直接打开地址显示无权访问。

### UO-E2E-04 真实终端的使用被计入对应类别

**优先级：** P2 · **角色：** 员工；管理员 · **运行层级：** 真实验收（需用户在场）<br>
**前置数据：** 已部署 UO-S1 的环境；钉钉手机与电脑客户端；安装了安卓 App 的手机<br>
**spec：** 无（按发布验收流程留证）

1. 分别在钉钉手机端、钉钉电脑端、安卓 App 中打开员工端并发一条消息。
2. 管理员在运营概览的终端分布与该员工的详情中，看到三种终端各计入一次运行与一名员工。

## 平台配置（RP-S1～RP-S3）

RP-S1 时页面名为“运行参数”。

### RP-E2E-01 平台管理员在“平台配置”修改参数并在总览中看到新值

**优先级：** P0 · **角色：** 平台管理员 · **运行层级：** P0 冒烟（确定性内存数据）；读写、乐观锁与审计由 PostgreSQL 集成测试补充（`platform-settings.integration.test.ts`）<br>
**前置数据：** 运维参数均为默认值；一个 Runtime 的单次执行超时短于一个已发布 Agent 的运行超时；钉钉应用已配置<br>
**spec：** `e2e/platform-config.spec.ts`

1. 进入“安全与运维 › 平台配置”，默认在“配置”：按“磁盘与工作区”“并发与运行”“数据保留”“Runtime”“登录与钉钉”分组列出参数，每项显示当前值、默认值、范围与生效时机；安全类参数标“只有平台管理员能保存”。
2. 修改“每次运行最多读取网页次数”，该行标为已修改，底部显示未保存的修改数；输入超出范围的值时提示范围且不能保存。
3. 缩短“站内通知保留天数”，保存时确认框逐项列出旧值与新值，并对缩短保留期给出影响说明；勾选已了解后才能确认。
4. 修改 Runtime 容量与钉钉接口超时，与上一步一起保存成功。
5. 确认后提示已保存；切到“总览”，修改过的参数显示新值、来源为“页面配置”。
6. 总览顶部“超时链路”标出员工对话被 Runtime 单次执行超时截断；表格可按来源筛选、按名称搜索。
7. 已修改的运维参数显示“恢复默认”（Runtime 的两项没有统一默认值，不提供）。
8. 打开旧地址“运行参数”时跳到“平台配置”。

**验收：** 页面不出现任何密钥或环境变量中的敏感值；保存后刷新页面值保持。

### RP-E2E-02 平台配置管理员不能保存安全类参数，只读管理员只能查看

**优先级：** P0 · **角色：** 平台配置管理员（持有“修改平台配置”，非平台管理员）；只读管理员（查看全部模块） · **运行层级：** P0 冒烟；接口拒绝由服务端路由测试与 PostgreSQL 集成测试补充<br>
**前置数据：** 同 RP-E2E-01<br>
**spec：** `e2e/platform-config.spec.ts`

1. 平台配置管理员进入“平台配置”：可以修改并保存运维参数与 Runtime 容量；钉钉会话有效期、待绑定凭证有效期、每日代绑上限不可编辑，并说明只有平台管理员能保存；直接调用保存接口修改这些项返回 403。
2. 只读管理员进入“平台配置”：看到“修改需要平台配置修改权限”的说明，输入与保存不可用；直接调用保存接口返回 403。

### RP-E2E-04 原页面不再显示或修改集中后的参数

**优先级：** P0 · **角色：** 平台管理员 · **运行层级：** P0 冒烟（Runtimes 页）；钉钉集成页由前端组件测试与 P1 钉钉旅程覆盖（冒烟服务没有钉钉应用配置）；接口拒绝由服务端测试补充<br>
**前置数据：** 一个 Runtime；钉钉应用已配置<br>
**spec：** `e2e/platform-config.spec.ts`、`apps/admin-web/src/components/dingtalk/DingTalkSettingsDialog.test.ts`、`e2e/dingtalk.integration.spec.ts`、`server/src/infrastructure/postgres/platform-settings.integration.test.ts`

1. Runtimes 页仍显示“活动 / 容量”负载与最大并发概况（RP17）；配置弹窗没有容量与单次执行超时，详情不显示单次执行超时；修改调度状态仍可保存。
2. 钉钉集成页的应用配置与编辑对话框不再出现钉钉会话有效期、待绑定凭证有效期、每日代绑上限与接口超时；保存凭据后这四项保持原值。
3. 直接调用 Runtime 配置接口带上容量或超时、或调用钉钉应用配置接口带上这四项，返回请求无效。

### RP-E2E-05 登录会话有效期、知识库与模型超时在平台配置中修改（RP-S3）

**优先级：** P0 · **角色：** 平台管理员；平台配置管理员 · **运行层级：** P0 冒烟（页面与权限）；读取时机由服务端单元与 PostgreSQL 集成测试补充<br>
**前置数据：** 登录会话有效期未在页面保存过（沿用环境变量）；知识库与模型超时为默认值<br>
**spec：** `e2e/platform-config.spec.ts`、`server/src/infrastructure/postgres/platform-settings.integration.test.ts`

1. “登录与钉钉”组出现“登录会话有效期”，来源为“环境变量”，标注“只有平台管理员能保存”；平台配置管理员不可编辑。
2. 新组“外部服务”列出知识库整轮检索超时（3～20 秒）、知识库上传与下载超时（30～300 秒）、模型首个响应超时（30～300 秒），平台配置管理员可以修改并保存。
3. 保存后总览中这些参数来源为“页面配置”；“知识库检索”与“模型请求”超时链路按新值显示；知识检索、补充检索与取文档共享保存的期限，不按请求数相乘。
4. 总览超时链路包含“发布试运行”；“自动任务与主动任务”列出预算超过 Runtime 超时的任务数。

**验收：** 登录会话有效期只影响之后签发的会话；知识库与模型超时下一次请求即按新值；环境变量只在页面从未保存过时作为初始值。

### RP-E2E-06 Agent 能力页显示实际生效的运行超时（RP7）

**优先级：** P1 · **角色：** 有 Agent 修改权限的管理员 · **运行层级：** 前端组件测试 + 路由单元测试<br>
**前置数据：** 一个 Runtime 的单次执行超时短于 Agent 的运行超时<br>
**spec：** `apps/admin-web/src/components/agent-editor/AgentCapabilityStep.test.ts`、`server/src/domain/admin-permissions.test.ts`

1. Agent 配置页 › 能力 › 高级配置中运行超时大于接受调度的 Runtime 中最短的单次执行超时时，旁边提示“实际 N 秒（Runtime“X”上限）”；不大于时不提示。
2. 只有 Agent 权限的管理员也能读到 Runtime 的单次执行超时（只读选择器，不含其他平台配置）。

### RP-E2E-03 修改后的参数在运行中生效

**优先级：** P1 · **角色：** 平台管理员；员工 · **运行层级：** PostgreSQL 集成测试 + 单元测试（受控 Runtime 的真实取页验证随 P2 另行执行）<br>
**前置数据：** 专用可丢弃 PostgreSQL；运维参数表为空<br>
**spec：** `server/src/infrastructure/postgres/platform-settings.integration.test.ts`（保存、平台管理员复核、通知/页面访问/错误记录保留）、`server/src/modules/observability/postgres-data-retention-service.integration.test.ts`（高频大表保留期清理）、`server/src/modules/runtime/runtime-adapter.test.ts`（读取网页上限在受理时固定并写入系统提示）、`server/src/modules/runtime/web-fetch-check.test.ts`、`server/src/modules/runtime/workspace-usage.test.ts`（磁盘阈值）、`server/src/modules/run/run-orchestration-options.test.ts`（自动任务并发每次调度读取）；失败工作区保留天数只经代码传入清扫函数，清扫规则本身由 `workspace-usage.test.ts` 覆盖

1. 读取网页上限改为 1：之后新建的运行在第二次读取时被拒，拒绝原因与系统提示都写“1 次”；改值前已开始的运行仍按原上限。
2. 通知保留天数缩短后，员工通知列表与未读数立即只统计新保留期内的通知；清理任务按新天数删除。
3. 错误记录、页面访问、已结束登录会话、模型请求明细、数据防护记录与运行期复权审计保留天数，失败工作区保留天数、磁盘最低剩余空间与比例、自动任务并发按保存值生效；未保存时按默认值。
