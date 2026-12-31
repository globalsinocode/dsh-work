# 个人工作台

对话、成果、结果核验、Skill 广场与 AI 同事目录、跨轮成果延续。证据层级与写法见[验收目录索引](../TEST-CATALOG.md)。

### ART-E2E-01 HTML 成果沙箱预览

**优先级：** P0
**角色：** 员工（冒烟测试身份）
**前置数据：** `ws-supply` 团队空间包含一个 `html` 类型成果（`华东区交付风险看板.html`）及既有 xlsx/pdf 成果
**spec：** `e2e/mvp-smoke.spec.ts`

1. 进入 `/c/chats/group/ws-supply?tab=artifacts`，验证 HTML 成果卡片可见且提供「预览」入口，xlsx/pdf 卡片不提供「预览」。
2. 点击「预览」，对话框在 `sandbox="allow-scripts"` 的 iframe（opaque origin，无 `allow-same-origin`）中渲染 HTML 内容。
3. 切换「源代码」视图查看原始标记，关闭对话框。

**验收：** 预览内容与成果文件一致；iframe 不带 `allow-same-origin`，页面脚本不能访问工作台 Cookie/DOM；加载失败就地报错可重试；下载仍走鉴权附件通道。本层只证明页面与沙箱隔离，不证明 PostgreSQL 成果发布。

### I06-E2E-01 员工对话结果核验（I-06 任务结果外层）

**优先级：** P1
**角色：** 员工（受控测试身份）
**运行层级：** P1 集成用户旅程（专用可丢弃 PostgreSQL + 合成 Runtime；P0 不可达：Prototype 无会话持久化与真实结果投影）
**前置数据：** `personalWorkbenchFixture` 一次性库；合成 Runtime 对标记 prompt `P1-成果缺口` 声明 2 个成果但不登记；`P1-成果达成` 标记由启动脚本钩子在 run.completed 前登记真实成果行（含 `source_attempt_id`）
**spec：** `e2e/personal-integration/task-result.spec.ts`

1. 员工发送含 `P1-成果达成` 标记的任务：受控运行完成且成果已登记后，回答卡显示业务核验状态「目标已达成」而不是仅执行完成（单聊没有“对话详情”抽屉，2026-12 工作模式下线）。
2. `GET /api/workbench/v1/runs/{runId}/result` 返回 `task-result/v1`：`execution` 为 Run 终态、`outcome` 为 `achieved`、含 answer 与 artifact 回执。
3. 员工发送普通任务（仅回答、无可核验交付物）：执行终态仍为成功，消息流不展示「结果待核验」警示且不出现「目标已达成」；结果接口继续返回 `outcome=unverified`，`pendingItems` 含 `no_verified_deliverable`。
4. 员工发送含 `P1-成果缺口` 标记的任务：执行终态仍为成功，消息流不展示「结果待核验」警示且不出现「目标已达成」；结果接口继续返回 `outcome=unverified`、回执含 `missing`。
5. 历史中由平台直接登记的旧 Run（无 Attempt 事件与回答登记）打开后同样按证据核验展示，不由 `succeeded` 推断达成。

**验收：** 执行状态与业务结果状态仍独立建模；模型自述不构成核验依据；普通问答及外部业务结果缺少登记证据时不在消息流展示待核验警示，核验详情按需查看；结果接口与详情保持同一授权边界。

### I06-E2E-02 自动任务执行记录的业务结果（I-06）

**优先级：** P1
**角色：** 员工（自动任务 owner）
**运行层级：** P1 集成用户旅程（P0 下自动任务 API 为 503/空集合，不可达）
**前置数据：** 专用可丢弃 PostgreSQL；一条已启用自动任务与至少两条执行记录（受理中 queued、受理并完成）
**spec：** `e2e/personal-integration/task-result.spec.ts`（计划）；服务端口径由 `automation.integration.test.ts` 固化

1. 打开自动任务「执行记录」抽屉：受理/执行列与「业务结果」列分列展示。
2. 已受理但 Run 未终结的执行显示「结果生成中」；未受理记录业务结果为「—」。
3. Run 完成的执行按 `task-result/v1` outcome 显示「目标已达成／结果待核验／目标未达成」。

**验收：** 受理（admission）、执行（runStatus）、业务结果（resultOutcome）三层状态独立呈现；受理或执行成功均不直接显示为业务达成。

- 负责人经「管理成员」管理员工、调整角色并验证收权；经群信息成员区「添加 → Agent」管理 Agent 成员（P1，需多角色测试身份）。
- 上传文件、上传新版本、失败版本保留且旧版本仍可引用（P1）。
- 归档后历史读取仍可用、新对话/上传/重试被拒（P1）。
- 真实 DSH 双账号上传共享文件、引用执行、收权和归档验收（P2，2026-09 以一次性脚本 `scripts/runtime/team-workspace-e2e.ts` 执行并通过，属历史证据；该脚本按旧团队空间旅程编写且在宿主运行 DSH，已于 2026-10-28 删除，重新验收需按项目空间旅程与执行容器另行编写）。

P1/P2 的执行结果须单独记录数据库、身份、Runtime/DSH 版本和实际账号；没有这些证据时只能报告 P0 Prototype 浏览器结果。

## 个人工作闭环（B3/B4/B5/D12，2026-09-18）

### EMP-CATALOG-01 员工 Skill 广场与 AI 同事目录

**优先级：** P0

**角色：** 普通员工

**运行层级：** P0 原型浏览器冒烟（内存合成、员工安全字段）

**前置数据：** 至少一个当前员工可见的已发布 Skill，以及至少一个当前员工角色可用、执行身份有效的已发布 Agent

**操作步骤：**

1. 从头像菜单进入「Skill 广场」，分类标签由服务端分类清单驱动（含数量为 0 的分类），可按名称、说明、分类搜索；按分类查看卡片并选择一个 Skill（MODE-E2E-18）。
2. 进入单聊后确认所选 Skill 标签与推荐提问可见，且员工端不出现安装、版本发布或配置入口。
3. 从主导航进入「AI 同事」，查看可用 AI 同事并选择一位（MODE-E2E-11）。
4. 进入与该 AI 同事的单聊；发起对话时沿用既有 Run/Attempt → Runtime Adapter → DSH 链路。
5. 在窄屏下重复打开导航和两个目录页，筛选、卡片、空态与错误重试不溢出且具备可访问名称。

**可观察结果：** 主导航见 MODE-E2E-03（2026-12 工作模式下线）；目录只展示服务端按当前员工授权返回的已发布对象。卡片选择只负责预选已有 Skill/Agent，不赋予员工上传、安装、编辑、发布或调整能力依赖的权限。

**spec：** `e2e/collab-mode.spec.ts`、`e2e/personal-workbench.spec.ts`

- **P0 原型导航**，普通员工，内存合成资料：历史对话与我的文件从头像菜单进入，不显示为主导航项。个人空间不作为可管理卡片或选择器，旧个人链接继续解析到本人资源入口。对应 `e2e/personal-workbench.spec.ts`。原型不承诺持久化或真实执行。
- **P1 集成工作闭环**，有效员工 A 与 B，独立可丢弃 PostgreSQL + 受控身份、无真实模型：准备 A 的 60+ 轮旧会话、空会话、个人材料、会话附件、生成成果及一个已撤权团队。通过页面搜索并恢复旧对话；上传文件；下载并逻辑移除；对话移除后成果保留、来源标记已移除。B 和失权团队数据不得返回。对应 `e2e/personal-integration/closure.spec.ts` 与服务器 `review-b3/b4/b5` 集成套件；页面的 API 模拟测试只证明交互，不代替这些真实 PostgreSQL 测试。
- **P1 归属与竞态**：团队页面发起明确团队任务；随后全局新对话仍属个人，默认个人解析失败不得回退团队；切换用户/筛选后迟到响应不得恢复旧内容。对话/资源恢复不改变 Workspace 归属。
- **P2 真实验收**：上述闭环追加真实账号、DSH 与企业扫描及成果质量检查，单独留证，本轮未运行不得标记业务验收通过。

**本批实际执行记录：** P1 使用专用 PostgreSQL、受控 HTTP 与合成 Runtime，不使用页面 API 拦截。浏览器预演和首条 Playwright 均因容器 Chromium URL 管理策略报 `ERR_BLOCKED_BY_ADMINISTRATOR`；其他浏览器用例未运行，未宣称浏览器通过。组件/Store 和真实数据库 HTTP 回归已单独通过；详见 `docs/development/review-d12-evidence.md`。

### SHELL-HEADER-01 列表页统一固定页头

**优先级：** P1

**角色：** 普通员工

**运行层级：** P0 原型浏览器冒烟（内存合成）

**前置数据：** 无需业务数据；项目空间列表使用冒烟夹具

**操作步骤：**

1. 依次打开定时任务、项目空间、历史对话、我的文件、用户中心。
2. 在内容较长的页面向下滚动。
3. 在窄屏（固定协作模式，没有网页顶栏，底部为标签栏）下重复上述检查。

**可观察结果：** 各页顶部是同一结构的固定区域：只有页面标题（一级标题）和页面主操作，不显示副标题；区域占满内容区宽度、不进入左侧导航，高度保持紧凑，滚动时保持在顶部；窄屏下吸在屏幕顶部。Skill 广场、AI 同事目录与协作模式的列表/详情布局不在本条范围内。

**spec：** `e2e/page-header.spec.ts`（五个页面逐一检查一级标题、无副标题、宽度、高度与滚动吸顶，并覆盖窄屏页头吸顶）。我的成果路由当前重定向到我的文件，页面组件同样改用统一页头。

## EX-02 跨轮成果延续

### EX-TOOL-01 工具调用结果在执行步骤中可见

**优先级：** P1 · **角色：** 员工 · **运行层级：** 一次性 PostgreSQL、Mock ACP Worker、平台工具桥<br>
**前置数据：** 一次 Run 中有成功、失败和未返回结果的工具调用<br>
**spec：** `server/src/modules/runtime/tool-call-summary.test.ts`、`server/src/modules/runtime/platform-tool-bridge.test.ts`、`server/src/modules/runtime/runtime-adapter.test.ts`、`server/src/infrastructure/postgres/m3-orchestration.integration.test.ts`、`apps/workbench-web/src/stores/tasks.test.ts`、`apps/workbench-web/src/views/ConversationView.test.ts`

1. Attempt 成功结束时，每次工具调用按顺序产生一条 `tool.completed` 事件，均在 `run.completed` 之前；`run.completed` 带工具调用总数和失败数。
2. Attempt 失败时，已发生的工具调用仍在 `run.failed` 之前登记。
3. 平台工具失败显示与错误码对应的固定原因（如“调用参数不符合工具要求”“已达到本次执行的工具调用次数上限”）；未知错误码和内置工具失败显示“工具返回失败”；无结果记录显示“未收到调用结果”。
4. 事件不含工具参数和输出内容。
5. 工作台执行步骤逐条显示工具名与结果，失败步骤为失败状态；结果核验显示“工具调用 N（失败 M，原因见执行步骤）”。
6. **实时（2026-10-17）：** DSH 在执行中发出 ACP `tool_call`/`tool_call_update` 时，平台随即产生 `tool.started`（“正在调用”）与带 `live: true` 的 `tool.completed`，同一 `call_id` 在执行步骤中只占一行并原地更新；“正在处理”卡片逐步列出调用（见 EX-PROGRESS-01）。结束时按会话日志补齐未实时完成的调用，已实时完成的不重复；`run.completed` 的总数与失败数不变。本轮结束仍无结果的“正在调用”显示为“未收到调用结果”。

**验收：** 上述测试通过；P2 另需在目标环境用真实 DSH 让 Agent 读取一个不存在的文件，确认执行步骤出现失败的工具调用、任务本身仍可完成，并留证 Run/Attempt 与 DSH 版本。实时部分另需确认：执行过程中（而非结束后）出现“正在调用 read”，随后原地变为失败，最终每个调用只有一行。

**本地 P2（2026-10-16）：** 已通过。真实 `read` 失败 1 次，步骤和失败计数可见，`tool.completed` 早于 `run.completed`，Run 为 `succeeded`。服务基线、Run/Attempt、DSH 精确版本与截图见验收记录（Git 历史：提交 `9521be2` 的 `docs/development/runtime-execution-local-p2-2026-10-16.json`）；未覆盖目标部署环境及 ACP 实时通知。

### EX-PROGRESS-01 执行中逐步显示正在进行的步骤，结束后收起为一行

**优先级：** P1 · **角色：** 员工 · **运行层级：** 组件与 Store 单测、一次性 PostgreSQL（步骤时间）、P0 冒烟（确定性执行中 Run）<br>
**前置数据：** 一次执行中的 Run，已完成若干工具调用、另有一个正在调用的工具；一次已结束的 Run<br>
**spec：** `apps/workbench-web/src/utils/run-progress-steps.test.ts`、`apps/workbench-web/src/components/conversation/conversation-components.test.ts`、`apps/workbench-web/src/stores/tasks.test.ts`、`server/src/infrastructure/postgres/m3-orchestration.integration.test.ts`、`e2e/mvp-smoke.spec.ts`

1. 执行中，“正在处理”卡片中已结束的步骤默认收起为一行“已完成 N 个步骤（调用工具 M 次）”（M 只数已结束的调用，正在调用的工具显示在下方），有失败时注明“K 个失败”，触屏上点击区域至少 32px 高；读屏把两份列表分别读作“已完成的步骤”“当前步骤”；点击展开后按顺序列出这些步骤（工具以易懂名称显示，如“读取文件”“运行 Python”，未知工具显示“调用 工具名”）及各自耗时，失败的调用标为失败，未收到结果的标为“未收到结果”；长任务的步骤不会占满手机屏幕。
2. 当前步骤始终显示在收起行下方，带进行中标记和每秒走动的计时：正在调用工具时显示“正在读取文件 · N 秒”；没有工具在运行时显示模型在思考——首个工具前为“正在理解问题”，之后为“正在思考下一步”。卡片标题旁显示本次已用时间；只有一个步骤且从本轮开头开始时，该步骤的计时就是总用时，不重复显示（重新执行后的唯一步骤仍显示总用时）。
3. 不再出现“已 N 秒没有新的输出……”的提示；计时不靠读屏逐秒播报，只在步骤变化时播报。
4. 排队时显示“正在排队等待执行”；工具权限自动确认期间显示“正在确认工具权限”；进入持久化审批等待时仍显示原有审批说明，审批后新 Attempt 继续执行，等待时间单列为“等待审批”，不计入思考。平台内部事件（进入队列、Worker 开始执行等）不在卡片中列出，仍可在执行详情中看到。
5. 本次执行已收到的回答文字（含模型对进展的说明）显示在“正在处理”卡片的步骤下方，等待审批时显示在审批说明上方，都不单独成为一条带身份行和复制、分享按钮的回复；重试前已保存的回答照常显示，不并进卡片；卡片与本轮回复都显示本轮 AI 同事的名称，不会出现 dsh-work 等其他名称，看起来不像两位同事在回答。
6. 结束后卡片消失，在该轮回答上方显示“已完成 N 个步骤（调用工具 M 次）· 用时 …”，点击展开同一份步骤列表；刷新页面后仍可展开，耗时来自服务端事件时间。

**验收：** 上述测试通过。P2 另需在真实 DSH 下执行一次会调用工具的任务，确认执行过程中（而非结束后）步骤逐条出现、计时持续走动、结束后可展开，留证 Run/Attempt 与 DSH 版本。已知限制：DSH 在一次模型调用结束后才发送事件，模型生成期间只有计时在走，没有文字。

### EX-ARTIFACT-01 引用上一轮成果并产生新版本

**优先级：** P1 · **角色：** 员工（成果发起人）、同空间外的另一员工 · **运行层级：** 一次性 PostgreSQL、受控 Runtime、Manifest 编译器与前端组件<br>
**前置数据：** 个人或团队会话中一次成功 Run 已登记的 Markdown、文本、CSV 或 HTML 成果<br>
**spec：** `server/src/infrastructure/postgres/m3-orchestration.integration.test.ts`、`server/src/modules/runtime/runtime-adapter.test.ts`、`server/src/modules/runtime/runtime-manifest-schema.test.ts`、`apps/workbench-web/src/views/ConversationView.test.ts`

1. 成果发布时保存原文文本作为解析结果；回答下方的成果卡片对可引用成果显示“继续修改”，点击后成果以“名称 · V版本”标签出现在输入框上方，可移除；不可引用（非 UTF-8、空文件或超长）的成果不显示该入口。
2. 发送下一条消息时，成果按既有附件权限重新校验后只读挂载；Manifest 的挂载项带 `artifact_revision`，Runtime 说明提示“修改时写回同名文件，登记为下一版”。
3. 本轮挂载了同会话成果且输出同名文件时，登记为该成果的下一版本；未引用或同名指向多个成果时作为新成果。旧版本保持可下载。
4. 另一员工不能把他人成果挂进自己的会话；团队会话中未 @Agent 的讨论消息不能携带引用成果。

**验收：** 两轮后同一成果有 V1、V2，两版下载内容分别为原文与修改后内容；附带的新文件是独立成果；跨用户引用被拒绝。P2 另需在目标环境用真实 DSH 完成“第一轮生成 Markdown/CSV、第二轮修改指定部分”，下载两版核对差异，并留证 Run/Attempt 与 DSH 版本。

**本地 P2（2026-10-16）：** 已通过两轮 Markdown 修改。V1 按 `artifact_revision` 只读挂载，输入权限为 `0400`；同名成果登记 V2，仅改指定行，附录为独立 V1。V2 完成后重新下载 V1 与原文一致。服务基线、Run/Attempt、成果 ID、SHA-256 与截图见验收记录（Git 历史：提交 `9521be2` 的 `docs/development/runtime-execution-local-p2-2026-10-16.json`）；跨用户拒绝仍以既有 P1 证据为准，本次未复跑。

### EX-ARTIFACT-02 多轮对话中各轮成果留在各自的回复下

**优先级：** P1 · **角色：** 员工 · **运行层级：** 一次性 PostgreSQL、合成 Runtime（不调用模型）、真实 HTTP 接口与浏览器<br>
**前置数据：** `personalWorkbenchFixture` 一次性库；合成 Runtime 对含 `P1-成果达成` 的 prompt 登记一个文本成果，正文含该轮 prompt<br>
**spec：** `e2e/personal-integration/thread-artifacts.spec.ts`、`apps/workbench-web/src/components/conversation/conversation-components.test.ts`

1. 员工在个人空间同一对话中先后发送两条会生成成果的任务；两轮完成后重新打开该对话（刷新页面）。
2. 每轮的成果卡显示在该轮助手回复下方，较早一轮的成果仍可见，不因后续追问而消失。
3. 「继续修改」只出现在当前（最新一轮）的成果上；较早一轮的成果可下载、可预览，不能直接引用续写。
4. 点击 Markdown 与文本成果在右栏预览该版本的完整正文（见 EX-ARTIFACT-08）；读取失败时在右栏提示，可重试。
5. 协作模式与 AI 同事的单聊使用同一消息列表，行为一致；团队/项目空间对话不在本条范围内。

**验收：** 刷新后两轮成果分别位于对应回复下，正文与各自一轮的输入对应；「继续修改」仅一处；读取失败可在右栏提示并重试成功。P2 另需在目标环境用真实 DSH 两轮各生成一份 Markdown，刷新后核对两份正文。

### EX-STATE-01 对话中停止、失败的轮次留有记录，加载失败与对话不存在分开提示

**优先级：** P1 · **角色：** 员工 · **运行层级：** 一次性 PostgreSQL、合成 Runtime（不调用模型）、真实 HTTP 接口与浏览器；加载失败另由组件单测覆盖<br>
**前置数据：** `personalWorkbenchFixture` 一次性库；合成 Runtime 对含 `P1-保持运行` 的 prompt 保持运行直到停止，对含 `P1-执行失败` 的 prompt 确定性失败<br>
**spec：** `e2e/personal-integration/conversation-states.spec.ts`、`apps/workbench-web/src/components/conversation/conversation-components.test.ts`、`apps/workbench-web/src/views/ConversationView.test.ts`、`server/src/infrastructure/postgres/personal-conversation-states.integration.test.ts`

1. 员工在个人对话中发起一轮，执行中显示该 AI 同事的真实名称（与完成后回复的名称一致），不显示为其他同事。
2. 停止这一轮后再发起新一轮：较早一轮的问题下仍标出“已停止（停止人），没有生成回复”；失败且没有回复的较早一轮标出“这一轮没有完成”。本轮的停止与失败仍由本轮的说明卡片给出，不重复。
3. 本轮失败或结论在状态变化之后才到达时，页面跟随到底部，说明卡片不被输入框遮挡；员工正在往上翻看历史时不打断。
4. 打开对话时服务暂时不可用或网络中断：显示“暂时无法加载对话”和“重试”，不说对话不存在或无权访问；服务端答复不存在、无权访问或链接无效时仍显示“未找到对话”。对话列表同样读取失败时（服务整体不可用）也按“暂时无法加载”处理，重试会重新加载列表。正在查看的对话在后台刷新遇到暂时不可用时保留当前内容。
5. 回复的身份行统一显示发送时间：个人对话不再标“由某人发起”（团队对话保留）；本轮目标已达成时名称旁显示“目标已达成”标记（见 EX-STYLE-01），用时见回答上方的步骤摘要。回复底部只在有用量时显示 Token，不重复同事名称。
6. 员工停止本轮后只留一行“本轮执行已由某人停止”，不再另用“目标未达成”的警示卡片重复说明；停止时若有写入外部系统的操作效果未知，另行提醒先核对再重新发送。失败说明先给通俗的原因与下一步（不出现 Worker、Attempt 等内部用语），运行编号与错误码收进默认收起的“技术详情”；停止确认框说明“停止后这一轮不会继续执行，已有对话和结果会保留”。
7. 成果的预览、下载与继续修改在同一张卡片内，键盘切换时各按钮的焦点框完整可见，正在预览的卡片有选中样式。
8. 执行中后端重启，代理对运行事件流返回 502：恢复后自动重连，不刷新页面也能看到回答或失败说明，不停在执行中。

**验收：** 刷新后历史轮次的停止、失败说明仍在；执行中名称与回复一致；失败说明完整可见；加载失败可重试成功。

### EX-STYLE-01 对话消息样式：个人对话气泡、回复排版、表格复制与下载、对话列宽度

**优先级：** P1 · **角色：** 员工 · **运行层级：** 组件单测（表格工具栏、气泡与身份行、名称取值）；一次性 PostgreSQL 与合成 Runtime 的浏览器用例（工作模式个人对话）；P0 冒烟（协作模式群聊不使用紧凑样式）。协作模式 AI 同事单聊与个人对话共用同一消息组件，由组件单测覆盖；悬停、键盘聚焦与触屏时显示时间和操作、打开成果预览时的列宽属样式行为，由浏览器预演确认，不在自动化用例中断言<br>
**前置数据：** `personalWorkbenchFixture` 一次性库；P0 冒烟服务的群聊与团队对话<br>
**spec：** `e2e/personal-integration/conversation-states.spec.ts`、`e2e/collab-mode.spec.ts`（MODE-E2E-09）、`apps/workbench-web/src/components/conversation/conversation-components.test.ts`、`apps/workbench-web/src/utils/run-agent-name.test.ts`、`apps/admin-web/src/components/AssistantMessageContent.test.ts`

1. 员工与 AI 同事的一对一对话（工作模式个人对话、协作模式 AI 同事单聊）：员工自己的消息为右侧浅色气泡，不显示头像与名字，发送时间在悬停、键盘聚焦或触屏设备上显示；消息仍有可访问名称。
2. 多人参与的对话（群聊、团队/项目空间对话、任务对话）：每条消息都显示发送人的头像与名字，自己的消息在右侧；AI 回复保留“由某人发起”。
3. AI 回复不再套卡片边框：头像、名称与时间一行，目标已达成时名称旁显示“目标已达成”标记；复制等操作在悬停或键盘聚焦时出现，最新一条回复常显，触屏设备常显。
4. 回答中的表格带工具栏：显示行列数，“复制表格”按制表符复制（粘贴到表格软件按列分开，去掉 Markdown 标记），“下载 CSV”带 UTF-8 BOM、按需加引号，以 = + - @ 开头的单元格加前导单引号按文本处理，文件按回答中第几个表格命名；复制失败时明确提示，不静默，复制后焦点回到按钮。
5. 对话列随对话区变宽：左右至少留 40px，最宽 1040px（任务详情内嵌的任务对话保持 760px）；表格最宽到对话区，按实际列宽计算，不造成页面横向滚动；更宽时在框内横向滚动；打开右侧成果预览时对话列随之缩窄。
6. 执行中的步骤列表与 EX-PROGRESS-01 一致（个人对话仍逐条列出步骤）。
7. 对话内容字号：回答正文与员工气泡 15px，名字 14px，时间与“由某人发起” 12px 且对比度不低于 4.5:1；回答中的文字段落、列表与小标题最宽约 760px（约 50 字一行），段落间距 12px、列表项间距 8px；小标题（## / ###）18px、大标题（#）20px，加粗并离上一节 24px、离本节内容 6px，列表中加粗的要点标签用标题色，与正文层级在电脑与手机宽度下都能一眼分开；表格保持 14px，表格、代码块与成果卡片仍可占满对话列。

**验收：** 一对一与多人对话的身份显示各自正确；表格复制、下载内容正确；1440、约 1120 与手机宽度下无横向溢出。

### EX-ATTACH-01 对话中上传的文件显示在发送它的消息下，后续各轮仍可就该文件问答

**优先级：** P1 · **角色：** 员工 · **运行层级：** 一次性 PostgreSQL、合成 Runtime（不调用模型）、真实 HTTP 接口与浏览器<br>
**前置数据：** `personalWorkbenchFixture` 一次性库；两份合成 CSV 文件<br>
**spec：** `e2e/personal-integration/message-attachments.spec.ts`、`apps/workbench-web/src/components/conversation/conversation-components.test.ts`、`server/src/infrastructure/postgres/m4-file-analysis.integration.test.ts`（含审批恢复后的新 Attempt）、`server/src/http/workspace-timeline-api.integration.test.ts`（群组时间线）

1. 员工在新对话中点「＋」→「上传本地文件」（单聊的「＋」是菜单，另有「从我的文件选择」；群组的「＋」直接上传本地文件）选择一个文件并发送。
2. 对话列表中该条消息下方列出所附文件名；文件随消息进入本轮输入（上传附件与引用的文件、成果都按本轮实际输入列出）。
3. 在同一对话中再附一个文件追问；本轮只以新附的文件作为输入，不混入上一轮的文件；两轮消息各自列出自己的文件，较早一轮的文件不因追问消失。
4. 刷新页面后两轮的文件仍在各自的消息下。协作模式的单聊与群组对话使用同一消息组件，行为一致。
5. 再追问一轮且不附文件：本轮沿用上一轮的附件作为输入（功能规则“附件跨轮延续”），回复可就该文件作答；这条消息下不列文件。

**验收：** 每条消息下只列该轮发送的文件，刷新后不变；附了文件的消息只以本轮文件作为输入；不附文件的追问沿用上一轮的附件。沿用的附件已移除时本轮不带文件照常执行，也不改用更早轮次的附件（服务端集成测试）。P2 另需在目标环境用真实 DSH：先在一段已有多份附件的对话中上传新文档并要求“总结一下这个文档”，确认只总结该文档；再不附文件追问其中的具体内容，确认回答基于该文档；刷新后核对文件标签。

### EX-ARTIFACT-03 运行命令生成的 Office 等成果登记；不合规文件跳过并提示（执行隔离 2b-2）

**优先级：** P1 · **角色：** 员工 · **运行层级：** 一次性 PostgreSQL 与成果发布服务、校验模块单元测试、员工端组件测试；真实 DSH 生成 Office 文件属 P2<br>
**前置数据：** 一次成功 Run 的 `output/` 中同时有合规的 xlsx/docx/pptx/pdf/png/jpg、文本类成果，以及不合规的文件（不支持的格式、子目录、隐藏文件、超过 20 MB、扩展名与文件头不符、含宏或脚本等活动内容）<br>
**spec：** `server/src/modules/workbench/application/artifact-file-policy.test.ts`、`server/src/infrastructure/postgres/m3-orchestration.integration.test.ts`、`server/src/domain/task-result.test.ts`、`server/src/modules/runtime/runtime-adapter.test.ts`、`apps/workbench-web/src/components/conversation/conversation-components.test.ts`

1. 合规文件登记为成果，回答照常提交；二进制成果卡片提供下载，“继续修改”见 EX-ARTIFACT-04，“查看正文”与图片预览见 EX-ARTIFACT-07。
2. 不合规文件不登记、不落盘，其余成果不受影响；该轮回答下方列出未登记的文件及原因（如“格式不支持”“含宏或脚本等活动内容”“超过 20 MB”），结果核验标为未完全达成。
3. Office 文件允许普通超链接；含宏、ActiveX、嵌入的 OLE 对象、外部数据连接、打开时取远程内容的外部关系，或 PDF 脚本、启动动作、嵌入文件时不登记；无法完整检查的文件按不合规处理。
4. 单个成果不超过 20 MB、每轮合计不超过 50 MB、最多 20 个；超出部分按文件名顺序跳过并说明。
5. `output/` 本身被替换为链接、工作空间或授权复核失败时，整轮仍按失败处理，不登记任何成果。

**验收：** 上述测试通过；同一输出重复发布结果一致。P2 另需在目标环境用真实 DSH 经 `bash` 生成 xlsx/docx 并转换为 PDF，下载核对内容，并制造一个不合规文件确认回答仍保留并列出原因。

### EX-ARTIFACT-04 运行命令时挂载原始文件，二进制成果可跨轮修改（执行隔离 2b-4）

**优先级：** P1 · **角色：** 员工 · **运行层级：** 一次性 PostgreSQL、Manifest 编译器、Runtime Adapter（受控 Worker）；真实 Docker + DSH 端到端为 opt-in；真实模型修改 Office 文件属 P2<br>
**前置数据：** 执行容器可用（为必需，执行隔离 4.9）；个人或团队会话中有一个已上传的 xlsx 附件，以及一次成功 Run 登记的 xlsx 成果<br>
**spec：** `server/src/modules/runtime/runtime-manifest-schema.test.ts`、`server/src/modules/runtime/runtime-adapter.test.ts`、`server/src/infrastructure/postgres/m3-orchestration.integration.test.ts`、`server/src/modules/runtime/execution-container.e2e.test.ts`

1. 本轮装配了 `bash` 时，所选附件除解析文本（`input/*.txt`）外，另以只读方式挂载原始文件（`input/original/`）；二进制成果没有解析文本，只挂原始文件。运行说明分别列出两类路径。
2. 二进制成果卡片提供“继续修改”；引用后模型把修改后的完整文件写入 `output/<原名>`，平台登记为该成果的下一版本，旧版本仍可下载。原样复制、内容未变的文件不产生新版本。
3. 未装配 `bash`（被 Runtime 紧急停用；执行容器不可用时整个运行被拒绝）时，有解析文本的二进制成果只挂解析文本，运行说明告知只能参考、不能修改；没有解析文本的二进制成果不能作为本轮输入，提交前提示原因，不创建 Attempt（见 EX-ARTIFACT-06）；文本类附件照常只挂解析文本。
4. 原始文件在 Attempt 开始时按 Run 绑定读取，校验摘要与大小，不一致即失败；不属于本 Run 的文件不能被读取。

**验收：** 上述测试通过。P2 另需在目标环境用真实 DSH 修改一个 xlsx 成果的指定单元格，下载 V1、V2 核对差异，并留证 Run/Attempt 与 DSH 版本。

### EX-ARTIFACT-05 执行镜像的 Office 工具链：启动检查与运行说明（执行隔离 2b-1）

**优先级：** P1 · **角色：** 平台管理员、员工 · **运行层级：** 工具链检查与 Runtime 说明单元测试、Runtime Adapter（受控 Worker）；真实 Docker + DSH 端到端与服务启动检查为 opt-in（`DSH_WORK_EXECUTION_E2E_IMAGE` 指向执行镜像工作流产出的镜像）；真实模型生成 Office 文件属 P2<br>
**前置数据：** 一个摘要锁定的执行镜像（含 LibreOffice、poppler、pandoc 与 Python 包）；只含 `rg` 的旧镜像以其工具链检查的实际输出作为单元测试数据<br>
**spec：** `server/src/modules/runtime/execution-toolchain.test.ts`、`server/src/modules/runtime/runtime-adapter.test.ts`、`server/src/modules/runtime/execution-container.e2e.test.ts`、`server/src/infrastructure/postgres/execution-container-startup.integration.test.ts`

1. 服务启动时在与执行容器相同的隔离条件下检查镜像：缺少 `bash`、`rg`、LibreOffice 或 `pdftoppm` 任一项，或未配置镜像时，执行容器显示不可用，所有 Agent 运行在创建前被拒绝，DSH 不在宿主执行；服务日志说明原因。旧开关 `DSH_WORK_EXECUTION_CONTAINER` 即使设为 `off` 也只被提示忽略（执行隔离 4.9）。
2. 检查通过时，服务日志列出检查到的程序与版本；员工运行装配 `bash` 时，运行说明列出这些程序的用途与版本（含 pandas 等 Python 包），并说明镜像内置中文字体；未检查到的可选程序不出现在说明中。
3. 在执行容器内，模型用 Python 生成含中文的 xlsx，经 LibreOffice 转为 PDF 写入 `output/`，PDF 中文使用简体字形；再把 PDF 页面转为图片。

**验收：** 上述测试通过；旧镜像的检查输出被判为缺少 `soffice`、`pdftoppm`（单元测试，未以旧镜像实际启动服务）。P2 另需在目标环境用真实 DSH 生成含中文的 xlsx/docx 并转为 PDF，下载核对字形与内容。

### EX-ARTIFACT-06 Office/PDF 成果在隔离容器中解析，可作为后续对话的文本参考（执行隔离 2b-3）

**优先级：** P1 · **角色：** 员工 · **运行层级：** 解析端口单元测试（容器以测试替身代替）、一次性 PostgreSQL 与成果发布服务（解析器测试替身）、Runtime Adapter；真实 Docker 解析用例为 opt-in（`DSH_WORK_EXECUTION_E2E_IMAGE`）；真实模型基于解析文本作答属 P2<br>
**前置数据：** 执行容器可用；一次运行在 `output/` 写出 xlsx、docx、pptx、pdf 与一个 Markdown 文件，其中 PDF 无法读取<br>
**spec：** `server/src/modules/workbench/application/container-artifact-text-extractor.test.ts`、`server/src/infrastructure/postgres/m3-orchestration.integration.test.ts`、`server/src/modules/runtime/runtime-adapter.test.ts`、`server/src/modules/runtime/execution-container.e2e.test.ts`

1. 成果登记时，本轮的 Office/PDF 成果在一个与外界隔离的一次性容器中解析出文本，服务本身不打开这些文件；Markdown 等文本成果照旧以原文作为解析文本。
2. 解析失败的文件（如无法读取的 PDF）照常登记为成果，只是不能作为文本参考，下次不再重试；解析容器本身无法运行时成果照常登记，服务重启后在后台补齐解析。
3. 引用 Office 成果时同时提供解析文本与原始文件，对话中的成果始终可“继续修改”；`bash` 被 Runtime 紧急停用时，有解析文本的 Office 成果只作为参考资料，运行说明告知只能参考、不能修改。
4. 解析文本中，表格按工作表列出（没有计算结果的公式显示公式本身），演示文稿按页列出文字、表格与备注；容器写出的链接文件或非 UTF-8 内容不被采信。

**验收：** 上述测试通过；真实 Docker 用例用执行镜像生成的真实 Office 文件核对解析文本。P2 另需在目标环境用真实 DSH 生成 xlsx 后，在下一轮只引用它请模型复述其中数字，核对与表格一致。

### EX-ARTIFACT-07 Office/PDF 成果查看解析文本、图片成果直接预览（执行隔离 2b-5）

**优先级：** P1 · **角色：** 员工 · **运行层级：** 一次性 PostgreSQL、合成 Runtime（不调用模型）与测试用解析器替身（不启动容器）、真实 HTTP 接口与浏览器；组件与接口测试<br>
**前置数据：** `personalWorkbenchFixture` 一次性库；合成 Runtime 对含 `P1-办公成果` 的 prompt 经真实成果发布流程登记 xlsx（两个工作表）、docx、pptx、无法解析的 pdf 与 png，解析文本由测试替身给出<br>
**spec：** `e2e/personal-integration/artifact-preview.spec.ts`、`apps/workbench-web/src/components/conversation/conversation-components.test.ts`、`apps/workbench-web/src/components/ArtifactContentDialog.test.ts`、`apps/workbench-web/src/utils/artifact-preview.test.ts`、`server/src/infrastructure/postgres/m3-orchestration.integration.test.ts`

1. 对话回复下，点击表格、文档、演示稿成果在右栏（EX-ARTIFACT-08）显示解析文本，顶部说明不含版式等内容；表格按工作表以表格显示并可切换工作表，演示稿按页列出文字与备注。
2. 解析失败的成果（如无法读取的 PDF）在成果卡旁说明原因并提示下载，右栏同样说明；尚未解析的说明正文暂未生成。
3. 图片成果在回复下直接显示缩略图，点击在右栏显示原图，可下载、可关闭；图片只经鉴权下载取得，不拼接直链。
4. “我的文件”中，解析成功的表格、文档、演示稿与图片类生成成果提供“预览”：对话框中显示解析文本（表格依次列出全部工作表）或图片；解析失败的不提供（列表标注“解析失败”，原文件仍可下载）。项目空间的成果卡同样提供“预览”，解析失败的卡片显示“无法预览”与原因；HTML 成果仍在隔离沙箱中渲染。
5. 解析文本的读取权限与下载相同；读取失败时在原处提示，可重试。

**验收：** 上述测试通过；浏览器中逐项点开核对显示与可访问名称。P2 另需在目标环境用真实 DSH 生成 xlsx/docx/pptx 与图片，核对查看正文与预览的内容与原文件一致。

### EX-ARTIFACT-08 点击成果在右栏预览

**优先级：** P1 · **角色：** 员工（与 AI 同事单聊） · **运行层级：** 一次性 PostgreSQL、合成 Runtime（不调用模型）与测试用解析器替身、真实 HTTP 接口与浏览器；组件测试<br>
**前置数据：** `personalWorkbenchFixture` 一次性库；合成 Runtime 对含 `P1-办公成果` 的 prompt 登记 xlsx（两个工作表）、docx、pptx、无法解析的 pdf 与 png；对含 `P1-成果达成` 的 prompt 登记文本成果<br>
**spec：** `e2e/personal-integration/artifact-preview.spec.ts`、`e2e/personal-integration/thread-artifacts.spec.ts`、`apps/workbench-web/src/components/conversation/conversation-components.test.ts`、`apps/workbench-web/src/components/conversation/ArtifactPreviewPanel.test.ts`、`apps/workbench-web/src/components/ArtifactPreviewBody.test.ts`

1. 回复下的成果卡整体是“预览”入口，卡旁另有下载按钮与（可引用时）“继续修改”；不再就地展开正文，图片缩略图点击也不再弹窗，二者都在右栏打开。
2. 宽屏（≥1280px）右栏与对话并排，对话区相应变窄，输入框不被遮挡；右栏顶部显示“成果预览”、文件名与版本、下载和“关闭成果预览”。正在预览的成果卡标为选中。
3. 点击另一个成果时右栏替换为该成果（版本不同视为不同成果），先显示加载中；晚到的旧内容不得出现在新成果名下。
4. 按类型显示：Markdown/文本为正文；表格、文档、演示稿与 PDF 为解析文本（同 EX-ARTIFACT-07）；HTML 在隔离沙箱中渲染（右栏不提供源代码视图）；图片为原图。解析失败或尚未解析的说明原因并提供下载；空文件说明没有可显示的内容；读取失败提示并可重试。
5. 窄屏（721–1279px）以及项目空间内嵌的对话中，右栏改为覆盖在对话上的抽屉；手机宽度（≤720px，协作模式 ≤820px）全屏。抽屉可点遮罩、关闭按钮或按 Esc 收起。
6. 切换到别的 AI 同事时右栏关闭。
8. 右栏与抽屉提供“全屏查看”：展开后预览盖住整个窗口，按钮变为“退出全屏”；Esc 先退出全屏、再按才关闭预览；关闭后再打开恢复为原来的右栏或抽屉。全屏时焦点留在预览内（Tab 在预览的首尾之间循环，不落到被遮住的对话上），正文最宽 1200px 并居中。手机宽度本已全屏，不提供该按钮。

**验收：** 上述测试通过；浏览器中在宽屏、窄屏与手机宽度下逐项核对布局、可访问名称与加载/失败/无正文状态。下载仍走鉴权通道，HTML 沙箱不带 `allow-same-origin`，Office/PDF 只显示解析文本。P2 另需在目标环境用真实 DSH 生成各类成果后逐个预览核对。

### EX-SHELL-01 运行命令的工作区容量上限与回收（执行隔离 4.7）

**优先级：** P1 · **角色：** 员工、平台管理员 · **运行层级：** 计量与回收单元测试、执行容器单元测试（测试替身）、Runtime Adapter（受控 Worker）；真实 Docker 用例（计量按比例放大，避免真实写满 2 GB）；真实 DSH 与目标环境属 P2<br>
**前置数据：** 执行容器可用；一个装配了 `bash` 的员工运行<br>
**spec：** `server/src/modules/runtime/workspace-usage.test.ts`、`server/src/modules/runtime/execution-container.test.ts`、`server/src/modules/runtime/runtime-adapter.test.ts`

1. 运行说明告知工作区合计不超过 2 GB；命令持续写文件使工作区超过上限时，该命令被终止，模型收到“工作区已用 X，超过上限 2 GB”的说明，本轮可继续；随后删除文件的命令照常执行。
2. 命令结束后工作区仍超过 4 GB 时本轮失败，原因为工作区超限，而不是“执行容器无法恢复静止”。
3. 服务器数据卷剩余空间不足（低于“平台配置”中设定的磁盘最低剩余空间或比例，默认 10 GB 或 10%）时，命令不运行并说明原因，已在运行的命令终止；管理端 Runtime 页面与健康状态显示告警。
4. 本轮结束后工作区被删除，已登记的成果仍可下载与预览；失败的本轮保留工作区 3 天；服务重启后历史工作区按同一规则清扫，仍在运行的本轮不受影响。

**验收：** 上述测试通过；真实 Docker 用例中写文件的命令在上限附近被终止、删除命令不被终止。P2 另需在目标环境用真实 DSH 让模型生成大文件，核对终止说明与回收结果，并观察剩余空间告警。

### EX-SHELL-02 Skill Python 脚本在执行容器内运行，结果登记为成果（执行隔离 1b②）

**优先级：** P1 · **角色：** 员工、平台管理员 · **运行层级：** Python 执行单元测试（执行容器以测试替身代替）、Skill 安装计划单元测试、Runtime Adapter（受控 Worker）；真实 Docker 用例为 opt-in；真实 DSH 运行带脚本的 Skill 属 P2<br>
**前置数据：** 执行容器可用，执行镜像含 `python3`；一个已发布、含 `.py` 入口的 Skill 被员工运行激活<br>
**spec：** `server/src/modules/runtime/execution-container-python.test.ts`、`server/src/modules/runtime/python-sandbox.test.ts`、`server/src/modules/skill/skill-package.test.ts`、`server/src/modules/runtime/runtime-adapter.test.ts`、`server/src/modules/runtime/execution-container.e2e.test.ts`

1. 模型调用 `python_execute` 时，脚本在本轮的执行容器内运行，工作目录是该 Skill 的目录；脚本经 `DSH_INPUT_DIR`、`DSH_OUTPUT_DIR`、`DSH_SKILL_DIR` 找到输入、输出与 Skill 目录；运行说明给出工作区路径，模型传入绝对路径的文件参数。
2. 脚本写入输出目录的文件在调用结果中列出，本轮结束时按成果规则登记，可下载、预览与继续修改；不合规的文件跳过并说明。
3. 脚本只能运行 Skill 登记的入口，不能提交源码或命令；超时、工作区超限时调用被终止并说明。
4. 安装 Skill 时，写死 `/skill`、`/input`、`/output` 的脚本在安装计划中提示需复核；Skill 声明的 Python 依赖按执行镜像实际已安装的包判断能否发布。
5. 没有每次调用一个容器的模式（执行隔离 4.9）：执行容器不可用时整个运行被拒绝；镜像不含 `python3` 时 Python 能力不可用。成果解析使用的一次性沙箱不传任何环境变量。

**验收：** 上述测试通过；真实 Docker 用例中脚本经环境变量读写并写出成果。P2 另需在目标环境用真实 DSH 运行一个带 Python 脚本的 Skill，核对结果与成果登记。

### EX-CONTEXT-01 长对话保留首条约束并使用对话摘要

**优先级：** P1 · **角色：** 员工 · **运行层级：** 一次性 PostgreSQL、受控 Runtime、Manifest 编译器<br>
**前置数据：** 一个个人会话，较早消息合计超过 64000 字符，首条消息写明目标与约束<br>
**spec：** `server/src/domain/conversation-context.test.ts`、`server/src/infrastructure/postgres/m3-orchestration.integration.test.ts`、`server/src/modules/runtime/runtime-manifest-schema.test.ts`、`server/src/modules/runtime/runtime-adapter.test.ts`

1. 摘要尚未生成时，新一轮的历史保留首条消息原文与最新消息，合计不超过 64000 字符，中间较早的消息被裁掉，员工端没有任何提示。
2. 该轮结束后后台生成一次摘要：`session-summary` 运行没有 Session、不带工具，首条消息不进入摘要输入，摘要回答不写入会话消息。
3. 下一轮的 Manifest 带首条消息原文、摘要和摘要之后的最近消息；已被摘要覆盖的消息不再以原文带入。
4. 摘要失败、DSH 不可用或会话被移除时，下一轮退回步骤 1 的裁剪，任务正常执行。

**验收：** 上述测试通过；P2 另需用真实 DSH 跑一段超过 48000 字符的会话，确认摘要生成，并在第 20 轮之后首条消息与中间轮次给出的约束仍被遵守，留证 Run/Attempt、摘要内容与 DSH 版本。

**本地 P2（2026-10-16）：** 已通过。基于 `8d63f23`，真实 DSH `0.1.2-rc.1` / `76fda729799fe9b3848dbe2c211d4b231032b81e` 完成 22 轮、72,108 字符合成会话。原文达到 49,152 字符后后台生成摘要，最终保存两次增量摘要（872/899 字符，覆盖 14/27 条消息）；摘要 Run 无 Session、工具、文件或聊天消息。后续 Manifest 保留首条原文且历史与摘要合计不超过 64000 字符；第 21 轮的中间配置仅在摘要中，第 21、22 轮均正确遵守首条与中间约束。完整 Run/Attempt、摘要原文、哈希和截图见验收记录（Git 历史：提交 `e05baa4` 的 `docs/development/runtime-context-baseline-local-p2-2026-10-16.json`）。本次没有注入摘要失败或复跑团队、多账号权限与生产环境。

## 推荐 AI 同事

规则见[功能规则 2.4](../../docs/development/feature-rules.md#24-推荐-ai-同事)。

### REC-01 推荐卡片“去聊天”进入该 AI 同事的新对话，问题预填不发送

**优先级：** P1 · **角色：** 员工 · **运行层级：** 一次性 PostgreSQL、合成 Runtime（不调用模型）、真实 HTTP 接口与浏览器<br>
**前置数据：** `personalWorkbenchFixture` 一次性库，另有一位员工可用、一位员工不可用（可见角色不含该员工）的已发布 AI 同事；合成 Runtime 对含 `P1-推荐同事` 的 prompt 经推荐服务登记推荐<br>
**spec：** `e2e/personal-integration/agent-recommendation.spec.ts`、`apps/workbench-web/src/components/conversation/conversation-components.test.ts`

1. 员工在个人空间与 dsh-work 助手对话，发送含推荐标记的问题；回复下方出现“推荐的 AI 同事”卡片，显示同事名称、说明、推荐理由与“去聊天”。员工不可用的同事不出现。
2. 点“去聊天”：进入该 AI 同事的新对话，输入框已预填刚才的问题、尚未发送，并提示原对话记录与附件不会带入。地址栏不含问题文本；刷新后输入框不再预填。
3. 回到原对话（最近对话），卡片仍在原回复下；刷新后仍在。
4. 管理员停用该同事后，员工再点“去聊天”：卡片提示“该 AI 同事暂不可用”，不跳转。
5. 协作模式（B）的单聊使用同一卡片，“去聊天”进入 B 的与该同事单聊页，同样预填。

**验收：** 卡片只列员工可用的同事；跳转按当前模式直达、预填一次且不发送；不可用时提示不跳转。P0 冒烟不覆盖本条（冒烟服务不执行对话）。

### REC-02 推荐工具只在个人对话中装配，按员工本人可见范围记录

**优先级：** P1 · **角色：** 员工、平台管理员 · **运行层级：** 专用可丢弃 PostgreSQL、受控测试身份<br>
**前置数据：** 开启与未开启“可推荐其他 AI 同事”的 Agent 各一；员工可用与不可用的 AI 同事各一；一个团队空间<br>
**spec：** `server/src/infrastructure/postgres/agent-recommendation.integration.test.ts`、`server/src/modules/runtime/builtin-tools.test.ts`、`server/src/modules/runtime/runtime-adapter.test.ts`

1. 开启开关的 Agent 在个人空间员工对话中：Manifest 装配 `list_colleague_agents` 与 `recommend_agents`；未开启、团队空间、定时任务、发布试运行与管理运行不装配。
2. `list_colleague_agents` 只返回发起员工本人可用的同事，不含本 Agent；可见性按员工当前角色计算，不受当前 Agent 授权限制。
3. `recommend_agents` 拒绝员工不可用、重复或指向本 Agent 的推荐，以及超过 3 项或理由超长的输入；同一 Attempt 再次调用替换上一组。
4. 会话详情只返回各 Run 当前 Attempt 的推荐；重试后旧 Attempt 的推荐不再出现。读取时同事已停用的标为不可用。
5. 管理端修改该开关形成新草稿，原验证结果不能发布新草稿。

**验收：** 装配范围、可见性与输入校验按上述执行；推荐记录可追溯到 Run 与 Attempt。

### REC-P2 真实 DSH 下的推荐

**优先级：** P2 · **角色：** 员工 · **运行层级：** 真实 DSH Run/Attempt、Runtime Adapter<br>
**前置数据：** 至少三位说明清晰、职责不同的已发布 AI 同事<br>
**spec：** 手工执行并留证

1. 问 dsh-work 助手“分析本月订单交付风险该找哪个 AI 同事”：助手调用目录与推荐工具，推荐相关同事并写清理由；点“去聊天”后预填的是写给该同事的具体问题，而不是“该找谁”。
2. 问一个明显属于某专门同事的问题（如产品不良原因分析）：助手优先推荐该同事，只用一两句话说明原因，不自己展开解答；推荐理由不声称同事说明之外的能力；同一对话追问时不重复推荐同一位。
3. 问通用问题（如润色一段文字）：不推荐，回复中也不提及“属于通用问题”之类的判断。

**验收：** 留存 Run/Attempt 与推荐记录；记录推荐是否相关、是否过度推荐的人工结论。P1 绿灯不能替代本层。

**2026-12-25 结论：** 本机真实 DSH（deepseek-v4-pro）共 15 组问题：专门问题推荐相关，通用问题不推荐，追问不重复推荐。发现一处缺陷：想把固定做法做成 Skill 时助手自己动手、未推荐 Skill 创建专家；已修复，3 组复测均推荐。“去聊天”的跳转与预填以 REC-01 为准，未在真实环境点击。

## 向员工提问

规则见[功能规则 2.5](../../docs/development/feature-rules.md#25-向员工提问)。

### ASK-01 提问卡片作答后作为下一条消息发出

**优先级：** P1 · **角色：** 员工 · **运行层级：** 组件测试（不调用模型）<br>
**前置数据：** 会话详情中某个 Run 带一组提问（单选、多选、自由填写各一）<br>
**spec：** `apps/workbench-web/src/components/conversation/conversation-components.test.ts`

1. 卡片挂在该 Run 最后一条回复下；未作答时“发送回答”不可用。
2. 单选再次点选其他选项时取消前一个；多选可选多个；每个问题都可补充说明。
3. 点“发送回答”：作答按“问题标题：选项、补充说明”逐行整理，作为本对话的下一条消息发出（A 的对话详情与 B 的单聊走各自既有发送入口）。
4. 当前轮次已不是这一轮，或本人不能继续对话时，卡片只读，没有输入框与发送按钮。

**验收：** 作答文本与界面状态如上；浏览器端到端旅程待补。

### ASK-02 提问工具只在个人对话中装配，只给被提问的员工看

**优先级：** P1 · **角色：** 员工 · **运行层级：** 专用可丢弃 PostgreSQL、受控 Runtime<br>
**前置数据：** 开启与未开启“可向员工提问”的 Agent 各一<br>
**spec：** `server/src/infrastructure/postgres/agent-user-question.integration.test.ts`、`server/src/modules/agent/agent-user-question-service.test.ts`、`server/src/modules/runtime/builtin-tools.test.ts`、`server/src/modules/runtime/runtime-adapter.test.ts`

1. 开启开关的 Agent 在个人空间员工对话中装配 `ask_user`；未开启的不装配；带 purpose 的运行调用时拒绝。
2. `ask_user` 拒绝 0 个或超过 3 个问题、重复 id、空问题、选项少于 2 个或重复；Attempt 已取消时不写入；同一 Attempt 再次调用替换上一组。
3. 会话详情只给被提问的员工返回各 Run 当前 Attempt 的提问。
4. 系统提示含“向员工提问”说明，要求提问后结束本轮；未装配时不含。

**验收：** 装配范围、输入校验与可见范围按上述执行。

### ASK-P2 真实 DSH 下的提问

**优先级：** P2 · **角色：** 员工 · **运行层级：** 真实 DSH Run/Attempt、Runtime Adapter<br>
**前置数据：** 开启“可向员工提问”的 AI 同事<br>
**spec：** 手工执行并留证

1. 发一个缺少关键信息的要求（如“帮我统计销售额”）：Agent 提问并结束本轮，回复只说明需要确认什么；卡片选项合理。
2. 作答后：新一轮基于回答继续处理，不重复提问。
3. 信息完整或简单的问题：直接回答，不提问。

**验收：** 留存 Run/Attempt 与提问记录；记录提问是否必要、是否过度提问的人工结论。

## 先出计划

规则见[功能规则 2.6](../../docs/development/feature-rules.md#26-先出计划)。

### PLAN-01 计划卡片确认或修改后作为下一条消息发出

**优先级：** P1 · **角色：** 员工 · **运行层级：** 组件测试（不调用模型）<br>
**前置数据：** 会话详情中某个 Run 带一份计划<br>
**spec：** `apps/workbench-web/src/components/conversation/conversation-components.test.ts`

1. 卡片挂在该 Run 最后一条回复下，显示概述与编号步骤（含说明）。
2. 点“按此计划执行”发出“按这个计划执行。”；没有修改意见时“调整计划”不可用，填写后发出“请按以下意见调整计划：…”。
3. 当前轮次已不是这一轮，或本人不能继续对话时，卡片只读，没有按钮与输入框。

**验收：** 发出文本与界面状态如上；浏览器端到端旅程待补。

### PLAN-02 计划工具只在个人对话中装配，只给员工本人看

**优先级：** P1 · **角色：** 员工 · **运行层级：** 专用可丢弃 PostgreSQL、受控 Runtime<br>
**前置数据：** 开启与未开启“复杂任务先出计划”的 Agent 各一<br>
**spec：** `server/src/infrastructure/postgres/agent-plan.integration.test.ts`、`server/src/modules/agent/agent-plan-service.test.ts`、`server/src/modules/runtime/builtin-tools.test.ts`、`server/src/modules/runtime/runtime-adapter.test.ts`

1. 开启开关的 Agent 在个人空间员工对话中装配 `propose_plan`；未开启的不装配；带 purpose 的运行调用时拒绝。
2. `propose_plan` 拒绝空概述、少于 2 个或多于 10 个步骤、超长标题或说明；Attempt 已取消时不写入；同一 Attempt 再次调用替换上一份。
3. 会话详情只给员工本人返回各 Run 当前 Attempt 的计划。
4. 系统提示含“先出计划”说明，要求提出后结束本轮、确认后直接执行；未装配时不含。

**验收：** 装配范围、输入校验与可见范围按上述执行。

### PLAN-P2 真实 DSH 下的计划

**优先级：** P2 · **角色：** 员工 · **运行层级：** 真实 DSH Run/Attempt、Runtime Adapter<br>
**前置数据：** 开启“复杂任务先出计划”的 AI 同事<br>
**spec：** 手工执行并留证

1. 发一个多步骤任务（如“整理这三份报表并写一份月度分析”）：Agent 提出计划并结束本轮，步骤合理。
2. 点“按此计划执行”：新一轮按计划执行，不重复提出计划；提修改意见时给出调整后的计划。
3. 简单问题：直接回答，不出计划。

**验收：** 留存 Run/Attempt 与计划记录；记录计划是否必要、步骤是否合理的人工结论。

## 委派子任务

规则见[功能规则 2.7](../../docs/development/feature-rules.md#27-委派子任务子-agent)。

### SUB-01 委派工具独占调度、只派一层，子 Agent 不能做交互类操作

**优先级：** P1 · **角色：** 员工 · **运行层级：** 单元测试（DSH 上下文替身，不调用模型）<br>
**前置数据：** 开启与未开启“可派子 Agent 处理子任务”的 Agent 各一<br>
**spec：** `server/config/dsh/dsh-work-tool-policy.test.js`、`server/src/modules/runtime/builtin-tools.test.ts`、`server/src/modules/runtime/runtime-adapter.test.ts`

1. 开启开关的 Agent 装配 `delegate_task`，未开启的不装配；Runtime 停用后不装配；Skill 不能声明。
2. DSH 侧总是注册 `delegate_task`（目录核对可见），调度为独占。
3. 调用时经 `spawn` 前台启动一个子 Agent：`maxDepth` 为 1，隐藏委派、提问、计划等已注册的交互类工具，系统提示追加子任务说明；结束后总是释放子 Agent。
4. 子 Agent 未正常完成时工具失败并附部分结果；子 Agent 服务不可用或参数为空时拒绝。
5. 系统提示含“委派子任务”说明；未装配时不含。

**验收：** 装配范围与委派参数按上述执行。

### SUB-P2 真实 DSH 下的委派

**优先级：** P2 · **角色：** 员工 · **运行层级：** 真实 DSH Run/Attempt、执行容器、Runtime Adapter<br>
**前置数据：** 开启“可派子 Agent 处理子任务”的 AI 同事，三份较长的附件<br>
**spec：** 手工执行并留证

1. 服务启动检查通过（`delegate_task` 在 DSH 工具目录中且为独占调度），执行容器可用。
2. 请求“分别总结这三份文件，再对比”：Agent 依次委派、等待结果后汇总；子 Agent 的工具调用受同一放行清单与工作区约束，模型用量计入本次运行。
3. 简单问题不委派；子 Agent 不提问、不再委派。
4. 取消运行时子 Agent 随之停止。

**验收：** 留存 Run/Attempt、DSH 会话与用量记录；记录委派是否必要、汇总质量的人工结论。

## 发往模型的数据防护

### DLP-01 消息含密钥时不发送给模型（DLP-S2）

**优先级：** P1 · **角色：** 员工 · **运行层级：** PostgreSQL、受控 Runtime<br>
**前置数据：** 默认路由的 Provider 为外部厂商；员工已有一个个人对话<br>
**spec：** `server/src/infrastructure/postgres/m3-orchestration.integration.test.ts`（服务端）、`ConversationMessageItem.notSent.test.ts`（组件）、`e2e/personal-integration/data-protection.spec.ts`（浏览器，第 1、3 步）；第 4 步团队会话待补浏览器用例

1. 在已有个人对话中发送一条含 API Key 的消息：没有产生新的执行；这条消息留在对话里，带“未发送给模型”标记和说明“这条消息包含 密钥，按公司数据防护策略未发送给模型。请删除后重新发送。”，不显示具体的值或位置。
2. 再发一条普通消息：执行正常，模型收到的上下文里没有被拦截的那条消息。
3. 在新对话的第一条消息里含 API Key：提示同样的说明，正文仍在输入框，不留下空对话。
4. 在团队或项目空间的对话中 @AI 同事并附 API Key：提示同样的说明，正文仍在输入框，其他成员看不到这条消息。
5. 把默认路由改为内部部署后发送同样的消息：正常执行。

**验收：** 拦截审计只有入口与次数，没有原值、原值哈希或上下文。

### DLP-02 定时任务和主动任务的提示词含密钥（DLP-S2）

**优先级：** P1 · **角色：** 员工 · **运行层级：** PostgreSQL、受控 Runtime<br>
**前置数据：** 默认路由的 Provider 为外部厂商<br>
**spec：** `e2e/automation.integration.spec.ts`（第 1 步）、`server/src/infrastructure/postgres/agent-routines.integration.test.ts`（主动任务）

1. 保存提示词含 API Key 的定时任务：保存失败，提示同样的说明。
2. 词表或规则变化后，已保存的任务在触发时命中：本次跳过并显示“任务输入包含密钥，未发送给模型”，没有产生执行。

### DLP-P2 真实外部厂商

**优先级：** P2 · **角色：** 员工、平台管理员 · **运行层级：** 真实 DSH Run/Attempt、Runtime Adapter<br>
**前置数据：** 真实外部厂商（内部部署模型 2026-11-23 起不再列入，接入时再补测）<br>
**spec：** 手工执行并留证

1. 核对上游请求、员工端回答与工具调用结果、审计记录与用量（数据防护方案第 9 节）。

**验收：** P0、P1 绿灯不能代替本项。当前状态见数据防护方案第 9 节末尾。


## 语音输入

方案见 [语音输入方案](../../docs/design/voice-input-plan.md)。P0 只覆盖前端旅程：浏览器里换掉麦克风（静音振荡器）并模拟语音 WebSocket；服务端握手、鉴权与会话由 `server/src/http/workbench/speech-ws.test.ts` 覆盖，真实百炼与真机见 SPEECH-P2。

### SPEECH-E2E-01 桌面点按说话、实时文字、空输入框回填后编辑发送

**优先级：** P0
**角色：** 员工（冒烟测试身份）
**运行层级：** P0 浏览器冒烟（内存语音设置、浏览器内模拟麦克风与语音 WebSocket）
**前置数据：** 冒烟语音设置开启（内存）；模拟语音流在 `start` 后 600ms 就绪并给出中间结果，收到 `stop` 时下发终稿
**spec：** `e2e/speech-input.spec.ts`

1. 打开 dsh-work 助手单聊，发送按钮左侧出现麦克风；点按开始，浮层显示时长 `/ 01:00` 与实时文字。
2. 再点结束，终稿回填到输入框。修改文字时没有创建会话。点发送后只创建一次会话，标题为修改后的文字。

**验收：** 就绪前浏览器不发音频；`start` 带 `["zh","en"]`；结束只发 `stop`；不显示服务商或模型名。

### SPEECH-E2E-02 有草稿只追加不发送、Esc 取消

**优先级：** P0
**角色：** 员工（冒烟测试身份）
**运行层级：** P0 浏览器冒烟（内存语音设置、浏览器内模拟麦克风与语音 WebSocket）
**前置数据：** 同 SPEECH-E2E-01
**spec：** `e2e/speech-input.spec.ts`

1. 输入框已有草稿时点按说话并结束：文字以空格追加到草稿后，提示“已追加到输入框”，不发送。
2. 再次开始后按 `Esc`：浮层关闭，语音流收到 `cancel`，草稿不变。

**验收：** 开始时有草稿不自动发送；取消不交出文字。

### SPEECH-E2E-03 窄屏按住说话、松手回填、记住语音模式

**优先级：** P0
**角色：** 员工（冒烟测试身份，375×760）
**运行层级：** P0 浏览器冒烟（内存语音设置、浏览器内模拟麦克风与语音 WebSocket）
**前置数据：** 同 SPEECH-E2E-01
**spec：** `e2e/speech-input.spec.ts`

1. 胶囊切到语音模式，按住“按住说话”：按钮变为“正在说话”，浮层显示实时文字。
2. 松手后展开文字框，终稿可编辑。修改后点发送才创建会话，刷新页面仍是语音模式。

**验收：** 按住满 500ms 才建连（只建一次连接）；松手走正常收尾。

### SPEECH-E2E-04 窄屏短按不建连、上滑取消

**优先级：** P0
**角色：** 员工（冒烟测试身份，375×760）
**运行层级：** P0 浏览器冒烟（内存语音设置、浏览器内模拟麦克风与语音 WebSocket）
**前置数据：** 同 SPEECH-E2E-01
**spec：** `e2e/speech-input.spec.ts`

1. 短按后松手：提示“说话时间太短”，没有语音连接。
2. 按住后上滑超过 56px：按钮变为“松开取消”，松手后语音流收到 `cancel`，不发送。

**验收：** 不足 500ms 不建连、不记用量；上滑取消不交出文字。

### SPEECH-E2E-05 管理端开关联动员工端入口

**优先级：** P0
**角色：** 平台管理员与员工（冒烟测试身份）
**运行层级：** P0 浏览器冒烟（内存语音设置、浏览器内模拟麦克风与语音 WebSocket）
**前置数据：** 冒烟语音设置开启（内存，用例前重置）
**spec：** `e2e/speech-input.spec.ts`

1. 管理端「模型治理 › 语音识别」关闭“启用员工端语音输入”并保存；员工端刷新后没有语音入口。
2. 重新开启并保存；员工端刷新后语音入口恢复。

**验收：** 员工端是否显示入口只取决于语音能力接口；本层不证明 Key 校验、权限与真实上游（见 PR 1、PR 2 的集成测试）。

### SPEECH-P2 真实百炼与真机

**优先级：** P2
**角色：** 员工（真实账号）
**运行层级：** P2（真实百炼 API Key、真麦克风与真人说话）
**前置数据：** 管理端已保存可用的百炼 Key；HTTPS 部署或本机
**spec：** 待建

1. 桌面 Chrome / Edge / Safari / Firefox：点按说话、长句与中英混排、尾字定稿、60 秒上限、断网。
2. iOS 与 Android 钉钉：按住说话、上滑取消、短按、切后台；首次授权；音频图是否运行（iOS）。
3. 管理端开关即时生效；用量与错误记录入库。

**验收：** 真实识别、回填与手动发送符合功能规则第 15 节；本条结果写在 PR 或发布说明，不写进本条目。

## 提示词预测

### EX-PREDICT-01 补全、追问与取消

**优先级** P0 · **角色** 员工 · **运行层级** Chromium 内存冒烟、组件测试和 P1 一次性 PostgreSQL 与合成 Runtime<br>
**前置数据** 可发言的 AI 同事单聊、另一会话、包含 AI 回复的讨论<br>
**spec** `e2e/collab-mode.spec.ts`、`e2e/conversation-input/conversation-input.spec.ts`、`TaskComposer.test.ts`、`promptPrediction.test.ts`

1. 聚焦空白新会话，保持无候选。已完成 AI 回复时只提交当前 Run 编号，等待模型候选期间不阻塞输入。空框把第一条追问显示为浅色占位文字，输入区不增加提示条。仅空格或手动清空后不立即重新提示。
2. 输入“请总结”，停顿 150 ms 后仅当本轮候选匹配时显示可追加部分。候选紧跟光标，颜色与占位文字一致。点击不写入，只有按 Tab 才追加一次，光标留在末尾，可继续编辑或撤销。窄屏无横向溢出。
3. 按 Esc 后，空框恢复原占位文字，已有草稿的原文和光标不变，同一草稿不反复提示。继续输入、移动光标、选区、失焦、切换会话或清空时，旧候选立即失效。新一轮和相同消息编号的内容变化会更新预测，迟到结果不得覆盖新内容。
4. 有候选时 Enter 只发送原文一次，Shift+Enter 换行。无候选时 Tab 保留焦点导航。输入法组字、@ 选择、录音、增强、运行及停止流程不被截获。发送失败保留草稿和附件。
5. 反复编辑只在本地匹配，不重复启动预测，不上传草稿。模型不可用或没有合适候选时不回退到固定模板。没有历史的新会话保留原有本地写作补全。
6. P1 在单聊中发送问题，通过真实预测 HTTP 接口和合成 Runtime 确认输入包含本轮问答，候选可采纳，其他用户不能读取私人会话候选。合成结果不用于评估真实模型预测质量。

## 提示词增强

### EX-ENHANCE-01 提示词增强成功、并发编辑、待应用与撤销

**优先级：** P0（假服务）/ P1（真实 HTTP） · **角色：** 员工 · **运行层级：** P0 冒烟服务；P1 浏览器 + 一次性 PostgreSQL + 合成 Runtime（不是真实 DSH/模型）<br>
**前置数据：** 个人空间新对话/AI 同事单聊/续写；P1 夹具配置固定模型路由与合成终态<br>
**spec：** `e2e/personal-workbench.spec.ts`（P0 替身）；`e2e/conversation-input/conversation-input.spec.ts`（P1；命令：`pnpm test:e2e:conversation-input`）

1. 点击“增强提问”，输入区显示进行中并可取消；不锁住编辑和发送。
2. 成功返回且文本未变时自动替换；文本已变时显示“增强结果已生成，应用到输入框”确认，不覆盖新草稿。
3. 应用后提供一次撤销；继续编辑后撤销入口失效。
4. 可写群聊和项目任务对话也提供增强入口。验证请求只有编号与正文，增强不触发发送、提醒或任务执行。验证附件、任务成果引用与提及保留，撤销后手动发送仍按原规则执行。见 `e2e/project-space.integration.spec.ts` 的 PS-E2E-03、MODE-E2E-16、MODE-E2E-17。归档和只读权限不变。
5. 宽屏输入框右侧操作固定为“麦克风（存在时）→增强提问→发送/停止”，增强按钮始终是发送或停止按钮的直接左邻；运行态只替换最后一个按钮，不改变顺序。窄屏胶囊展开时不显示麦克风，增强按钮仍紧邻发送/停止；收起态隐藏右侧操作，运行中自动保持展开以保留停止入口。撤销增强留在结果/左侧区域，不插入增强与发送之间。

**验收：** 增强内容只进入输入框；按钮具备有效可访问名称，宽屏、窄屏展开、窄屏收起与运行/停止状态的操作顺序稳定；`TaskComposer` 默认关闭，只有获准的可写对话入口传 true；服务端仍按当前用户与 Workspace 复核。

### EX-ENHANCE-02 失败、取消、限流与跨用户不可读

**优先级：** P1 · **角色：** 员工 · **运行层级：** P1 浏览器 + 一次性 PostgreSQL + 合成 Runtime（不是真实 DSH/模型）<br>
**前置数据：** 数据防护拒绝、每小时配额耗尽、进行中增强、取消、合成 Run 失败、另一名测试员工与延迟终态<br>
**spec：** `e2e/conversation-input/conversation-input.spec.ts`、`server/src/infrastructure/postgres/prompt-enhancement-service.integration.test.ts`（浏览器命令：`pnpm test:e2e:conversation-input`）

1. 数据防护拒绝、429、失败和取消都不修改当前输入；60 秒超时由服务端收敛，重新打开仍可查询终态。
2. 同一 requestId 幂等；不同草稿返回 409；跨用户读取/取消返回 404。
3. 业务记录最多保留 7 天，`run_events` 不保存增强正文；OBS-S2 不计该 system Run。

**验收：** P1 自动化覆盖失败、取消、限流、跨用户 404 与浏览器迟到结果不落入新草稿；取消、崩溃恢复与队列超时须收敛为稳定终态。该套件的假 ASR 与合成 Runtime 只证明平台契约，不能称为真实语音识别或真实 DSH；真实 DSH 另列 P2。

### EX-ENHANCE-P2 真实 DSH 的增强成功与故障恢复

**优先级：** P2 · **角色：** 员工、发布验收人员 · **运行层级：** 隔离验收 PostgreSQL + 真实 DSH Lock/Adapter + 真实模型<br>
**前置数据：** 无其他任务运行的受控验收环境；可停止应用、终止本次 Worker 并读取 Enhancement/Run/Attempt 记录<br>
**spec：** 待建（人工、发布前 opt-in）<br>
**入口：** 人工、发布前 opt-in；步骤与证据字段见 `docs/development/development.md` 的“提示词增强真实 DSH P2”。当前没有安全的自动故障注入命令，不得用 P1 合成 Runtime 代替

1. 从个人对话执行一次提示词增强，核对实际经过 Run/Attempt → Runtime Adapter → DSH，结果仅回填输入框；记录 Enhancement、Run、Attempt 与 DSH 精确版本。
2. 另一次请求保持在 `pending`，停止服务超过 90 秒后重启；等待启动收敛，核对业务记录稳定失败、槽位释放，随后新请求只产生一个逻辑在途。
3. 在 `running` 阶段终止本次 Worker或重启服务；等待 Run/Attempt 重启恢复与最长 30 秒周期收敛，核对业务记录稳定失败、槽位释放；迟到成功事件不能覆盖终态。
4. 故障场景后再次执行增强并成功，确认旧记录、旧槽和新 Run/Attempt 不混用。

**验收：** 必须留存隔离数据库、身份、应用版本、DSH Lock、Enhancement/Run/Attempt、故障时间线与槽位查询证据。正常成功用例、P1 绿灯或手工改库不能证明崩溃恢复；本条未实际执行时只能报告“入口已登记，P2 未验收”。
