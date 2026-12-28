# dsh-work 产品与系统架构总览

**文档状态：** 当前架构基线<br>
**更新日期：** 2026-12-13<br>
**技术形态：** 两个独立 Vue 应用 + 一个 Node.js 模块化单体 + PostgreSQL + 独立 DSH Worker 进程<br>
**身份来源：** 独立账号密码（`local`），员工端在钉钉客户端内可免登（绑定在独立账号上）；测试身份只存在于测试代码中

本文统一描述 dsh-work 的产品范围、系统边界和长期架构。接口字段、物理表和验证命令不在本文重复维护，分别以可执行契约、SQL 迁移和开发测试指南为准。

已交付功能的产品与安全规则见[功能规则](feature-rules.md)，未完成事项见第 10 节。本文保留系统职责与执行链的架构边界。

## 1. 产品定位与范围

dsh-work 是部署在企业内网的统一 AI Agent 工作台。员工通过自然语言使用经过授权的企业知识、业务数据和文件处理能力，获得带来源的回答、分析结论和可下载成果；平台管理员通过独立管理后台维护 Agent、Skill、预置 Tool/Connector、Runtime、权限、用量和审计。

MVP 聚焦三类业务场景：

1. 企业知识查询（员工在对话中添加知识库后检索），回答带来源、更新日期和按部门的可见范围过滤；
2. ERP、MES 等企业系统的只读业务查询；
3. PDF、DOCX、XLSX、CSV、TXT、Markdown 文件的基础分析与成果交付。

MVP 明确不包含：

- 员工自建 Tool、Connector、插件或 MCP；
- 任意 Shell、任意 SQL 或 DSH Web UI 直达（执行容器内的受控单次 `bash` 已实现，员工侧运行默认装配；执行容器自阶段 3 起为必需，C 档 P2 已于 2026-10-28 在 Mac mini 验收通过，见执行隔离方案）；
- 写入 ERP/MES 等高风险业务操作；
- PPT 生成、开放式 Agent 市场和跨企业多租户 SaaS；
- 为了形式上的“平台化”拆分业务微服务。

## 2. 责任边界

| 系统 | 负责 | 不负责 |
|---|---|---|
| dsh-work | 员工体验、Workspace、产品 Session、Run/Attempt、文件、成果、对象权限、运行编排、审计和运营 | 模型内部推理、企业身份主数据、企业系统业务规则 |
| DSH | 单次 Attempt 内的 Agent Loop、Skill 执行、模型/Tool 调用编排、取消和运行事件 | 产品数据库、长期身份、对象权限、业务凭据和企业系统直连 |
| 企业系统/模型/存储 | 权威业务数据、模型能力、文件与备份基础设施 | dsh-work 的交互、编排和审计语义 |

关键边界：

- DSH Runtime Session 不等于 dsh-work 产品 Session；
- PostgreSQL 是产品元数据、权限、版本关系和运行状态的事实来源，浏览器 Store、DSH Session Log 和缓存不能替代它；
- Skill 的 `SKILL.md`、参考文件和脚本保存在 `DSH_WORK_DATA_ROOT/skills` 的内容寻址文件夹中；PostgreSQL 只保存相对引用和校验索引，数据库与该数据目录必须成组备份和恢复；
- 企业身份由服务端建立，浏览器传入的用户、角色或操作人字段不能作为授权事实；
- DSH 只能通过受控适配器和平台能力调用模型、Tool 与成果存储；
- MCP 复用 Connector 控制面，Agent Version 按整个 Connector 显式选择（`selected`，默认 `none`）；新增或输入 Schema 变化的 MCP Tool 须管理员确认后才生效；实际 Tool 调用由 DSH 完成并逐调用审计，不复制为平台 Tool Version/Binding；

## 3. 架构原则

### 3.1 逻辑边界稳定，物理部署简单

员工工作台、管理后台、身份、Workspace、治理、运行、Runtime Adapter、Model 治理、MCP Connector 控制面、Artifact 和审计是清晰的逻辑边界，但不等于独立服务。MVP 和生产默认都保持一个代码库、一个 Node.js 业务部署单元和一套共享业务事实。

只有以下边界采用独立运行体：

- 员工工作台与管理后台分别构建静态资源；
- 每个 Attempt 默认启动独立 DSH ACP Worker 子进程；
- PostgreSQL、模型 Provider、企业系统和文件存储是外部依赖。

### 3.2 版本不可变、运行可追溯

已发布 Agent Version、Skill Version、Tool Version 和 Attempt Manifest 不可覆盖。每个 Run/Attempt 固定实际使用的版本、模型路由快照、权限范围、输入文件和来源快照，重试创建新 Attempt，不修改历史 Attempt。

### 3.3 只读与最小权限优先

企业 Connector 首期只读；Tool 必须进入 Allowlist 并经过角色、数据范围、工作空间和版本授权。敏感字段在进入模型或日志前过滤，密钥正文不进入业务数据库、Manifest、前端响应或审计详情。

### 3.4 产品事实与执行轨迹分离

dsh-work 保存可面向用户和治理的业务状态；DSH 保存运行时技术轨迹。ACP 负责程序化控制和已提交回答，允许进入平台的 Tool、Token、时延和状态字段必须经过显式脱敏投影。

### 3.5 Agent 执行引擎统一

所有 Agent 场景统一使用 DeepSeek Harness（DSH），包括员工对话、管理端对话安装 Skill 和其他系统助手。调用路径统一为：前端 → 对应 Audience 的 API → 平台 Run/Attempt → Runtime Adapter → DSH。各场景可以有独立的业务状态、Agent 配置和工具授权，但必须复用同一条执行链路。

- **禁止第二套 Agent 执行逻辑。** 不得在前端、业务后端或独立服务中绕过 DSH，直接调用模型 API 实现 Agent 对话、工具调用循环、多步推理、模型上下文推进或循环内重试；不得为安装助手等场景另引入并行 Agent 执行框架。
- **DSH 持有单次 Attempt 内的执行循环。** 模型交互、工具调用编排与循环上下文由 DSH 负责；平台复用现有 Runtime Adapter 处理启动、取消、超时、事件转换和进程回收。
- **平台持有业务事实和工具实现。** 身份与权限、会话和安装记录、队列调度、Attempt 重试、断线恢复、幂等及审计由平台负责。下载、解包、校验、入库和版本发布是受控业务工具；其确定性流程与事务恢复不属于另一套 Agent Loop。管理端安装工具按管理身份授权，不扩大员工 Agent 的工具权限。
- **暂不提供 Agent 委派。** 原 PF-06 `delegate_agent` 已于 2026-10-16 删除；AI 员工之间需要交接工作时再按 AI 员工交接场景重新设计。历史委派子 Task 保留记录但不能重试。
- **模型治理不承担 Agent 执行。** Model 模块只承担路由、凭据引用和计量等治理职责，不能自行发起一条绕过 DSH 的业务 Agent 路线。模型网关只做认证、转发与计量，模型请求仍由 DSH 在 Agent Loop 中发起（见 4.4）。
- **DSH 不可用时禁止绕过。** 需要 Agent 的对话和试运行明确报告不可用，不能自动降级到直接调用模型。已有安装记录和确定性平台管理操作可按自身权限继续工作；这不代表 Agent 仍可运行。
- **扩展现有链路。** 安装助手所需工具调用或资源能力不足时，应扩展现有 Run/Runtime 契约和 DSH 能力。Runtime 可替换表示通过既有端口统一迁移执行内核，不表示允许各业务场景自行选择或维护第二套引擎。Mock Runtime 仅供测试与原型使用，不是生产回退方案。

新增 Agent 功能评审必须追踪到实际 DSH 调用和工具结果回传路径，并检查 Run/Attempt、权限、取消、重试和审计接线。设计稿、安装入库或 Mock 测试通过不能替代真实 DSH 执行验证。本约束同时由仓库根目录 [AGENTS.md](../../AGENTS.md) 提供开发入口。

### 3.6 工具分类与管理边界

运行时统一通过 DSH 发起工具调用。工具分两类管理：

- **内置工具**（DSH 原生工具与 dsh-work 平台工具）随代码发布，[注册表](../../server/src/modules/runtime/builtin-tools.ts)是唯一来源，不是可管理的数据，没有目录同步、逐工具授权或绑定修订。每个 Agent 运行默认获得工作区文件与任务进度工具（`read`、`glob`、`grep`、`read_image`、`write`、`edit`、`str_replace_editor`、`todo_write`），由执行策略限制在当前 Run 工作区和 output 目录；其中 `read_image` 只在本次使用的模型标注“图片理解”时装配（见[功能规则](feature-rules.md)“读取图片”）；联网搜索 `web_search`、项目任务管理（`project_tasks_*`）、推荐 AI 同事（`list_colleague_agents`、`recommend_agents`）、向员工提问（`ask_user`）、先出计划（`propose_plan`）与创建 Skill（`list_available_skills`、`skill_draft_save`）由 Agent 版本开关决定——项目任务仅在团队空间由人发起的运行中装配（定时执行只装配读工具），推荐、提问、计划与创建 Skill 仅在个人对话中由员工发起的交互运行中装配；激活 Skill、Python 执行和经验申请按运行内容装配；管理工具按 Run purpose 注入。`bash` 由平台为员工侧 Agent 运行（对话、定时任务、发布试运行）装配，在每 Attempt 的断网执行容器中前台单次执行；系统与管理运行不装配，Skill 不能声明，Runtime 紧急停用后不出现在模型可见工具中。执行容器为必需（执行隔离 4.9），启动检查未通过时所有 Agent 运行在创建前被拒绝。注册表以外的工具（如后台任务 `job_*`、Agent 协作与 Runtime 控制工具）一律不放行；委派子任务 `delegate_task`（2026-12-06）按 Agent 版本开关装配，由 dsh-work 工具策略在 DSH 侧注册，一次只运行一个、只派一层的子 Agent，DSH 自带的 `subagent` 等工具仍不放行；`web_fetch` 于 2026-11-25 进入注册表，按 Agent 版本开关“读取网页”装配，每次调用前由服务端复核来源与网址（[功能规则第 1 节](feature-rules.md#1-跨功能约束)）。管理员只能在 Runtime 配置中紧急停用 DSH 工具：新运行不再装配，执行中的运行再调用该工具时只拒绝这一次调用并告知模型，运行本身不中断。模型只看到本次运行放行的工具。管理端在 `安全与运维 → Runtimes` 只读展示内置工具、启动时与 DSH 工具目录的核对结果，以及执行容器状态（决定是否装配 `bash`）。
- **MCP 外部工具**以 Connector 为管理单元，由 Agent Version 显式选择；登记时发现的清单即生效，之后新增或输入 Schema 变化的 Tool 须管理员确认，入口为 `MCP 连接器`。

该分类不改变执行职责：DSH 仍持有单次 Attempt 的 Agent Loop；Platform Tool Bridge 只提供确定性处理器；MCP Connector 不进入内置工具注册表，内置工具也不能借 Connector 配置扩大用途。

## 4. 逻辑架构

```mermaid
flowchart TB
  subgraph Client[体验层]
    WB[员工工作台<br/>Vue 3]
    Admin[管理后台<br/>Vue 3 + Element Plus]
  end

  subgraph Access[接入与身份]
    WAPI[Workbench API / SSE]
    AAPI[Admin API]
    Local[独立账号密码<br/>默认启用]
    DingTalk[钉钉容器内免登<br/>配置钉钉应用后启用]
  end

  subgraph App[dsh-work 模块化单体]
    Workspace[Workspace / Task / Session / File / Artifact]
    Authorization[本地角色 / 权限 / 数据范围]
    Governance[Agent / Skill / Tool / Model / MCP Connector 治理]
    Orchestration[Run / Attempt / Scheduler / Audit]
    Runtime[Runtime Adapter / Run Event]
    Bridge[Platform Tool Bridge]
  end

  subgraph Execution[执行面]
    DSH[每 Attempt 独立 DSH ACP Worker]
    Sandbox[Python Skill 沙箱容器]
  end

  subgraph Dependencies[基础设施与外部依赖]
    PG[(PostgreSQL)]
    Storage[本地数据目录<br/>文件 / Skill / Attempt]
    Models[模型<br/>平台默认路由或 Agent 指定，经模型网关转发]
    MCP[MCP 服务<br/>企业知识 / 业务系统]
  end

  WB --> WAPI
  Admin --> AAPI
  Local --> WAPI
  Local --> AAPI
  Local --> WAPI
  Local --> AAPI
  DingTalk --> WAPI
  WAPI --> Authorization
  AAPI --> Authorization
  WAPI --> Workspace
  WAPI --> Orchestration
  AAPI --> Governance
  AAPI --> Orchestration
  Workspace --> PG
  Workspace --> Storage
  Authorization --> PG
  Governance --> PG
  Orchestration --> PG
  Orchestration --> Runtime
  Runtime --> DSH
  DSH --> Models
  DSH -->|平台解密的凭据| MCP
  DSH -.->|平台内置工具| Bridge
  Bridge --> Sandbox
```

DSH 经平台模型网关调用模型（见 4.4）并直连 MCP 服务，平台不设连接器网关。平台控制的是 DSH 能用什么：工具白名单、工作区路径、执行中的授权复核和逐调用审计。平台内置工具与 Python 沙箱经 Platform Tool Bridge（Unix Socket）回到服务端执行。

### 4.1 体验层

- `apps/workbench-web`：员工端固定协作模式（A 工作模式与界面模式偏好已于 2026-12 下线，迁移 0174），主导航提供对话、AI 同事、群组、知识库（企业知识库启用且员工可见时）和定时任务，Skill 广场、我的文件、历史对话与用户中心从头像菜单进入（窄屏底部四标签）；原 A 模式地址保留为跳转。默认个人 Workspace 隐藏在后台，旧链接与数据归属保留，见[功能规则第 2 节](feature-rules.md#2-个人工作区与内容)；
- `apps/admin-web`：运营、Agent、Skill/Tool、Runtime、Session、权限、模型用量、审计和健康；
- 两个应用拥有独立路由、Pinia、API 客户端、DTO 和构建产物；
- `packages/ui-core` 只共享 Design Token、无业务状态组件与请求封装，不共享认证状态或业务 Store；只有一端使用的组件放回该应用。

### 4.2 接入与应用层

- `/api/workbench/v1` 与 `/api/admin/v1` 是两个独立 Audience；
- `/auth/workbench/*` 与 `/auth/admin/*` 分别完成登录、回调和退出；
- 服务端在 API 边界建立身份，随后由应用服务执行对象级和数据范围授权；
- `/api/workbench/v1/task-executions` 为 API/event 提供无产品 Session 的 Task 入口，仍复用同一 Run/Attempt 与 DSH 执行链路，并可在受理时固定 Task 累计预算；
- Run 编排、Agent/Skill/Tool 治理、知识、文件、模型、运营和身份模块都位于同一 Node.js 模块化单体。

### 4.3 Runtime 与执行层

- Runtime Adapter 只依赖固定的 ACP JSON-RPC stdio 协议；
- Runtime Manifest 使用规范化 JSON 与 SHA-256 固定运行输入；
- Runtime Manifest 同时固定 Task 预算范围、累计上限和本 Attempt 预占；PostgreSQL 在 Attempt 创建事务中完成并发预算检查，终态结算或释放预占；
- 一个 Attempt 默认对应一个隔离目录和一个 DSH Worker 进程；
- Adapter 负责启动、取消、超时、回收、事件转换和错误分类；
- 调度容量、排空/停用、重启恢复和 SSE 游标由 dsh-work 持久化控制。

### 4.4 平台能力层

- Model 模块保存 Provider、模型和路由策略；厂商密钥以 `postgres-encrypted` 加密保存。**默认路由决定新运行的模型，Agent 单独指定了模型的除外（`agents.provider_model_id`，见[功能规则](feature-rules.md)“Agent 指定模型”）（MR-S2；P1 受控 DSH 通过，P2 已于 2026-11-23 删除，真实厂商以 2026-11-08 本机验收为准）**：Dispatcher 把启用的默认路由或 Agent 指定的模型写成 Manifest 的 `model_route` 快照（不含密钥）；Runtime Adapter 为正式执行签发 Attempt 短期令牌，每 Attempt patch 把 pi-ai 路由与联网搜索指向平台模型网关（`model-gateway` 模块，本机独立端口），网关校验令牌与请求模型后用平台密钥转发并记录用量与结果（`model_gateway_requests`）；DSH 不持有厂商密钥。Attempt 失败按网关记录细分为路由、凭据、额度、限流、上游五类错误码；缺少快照的升级前 Attempt 以 `MODEL_ROUTE_UNAVAILABLE` 失败，不回退到 Profile 默认模型。Manifest 声明了模型能力要求的运行仍被拒绝（`MODEL_CAPABILITY_UNAVAILABLE`）。见模型路由方案与数据防护方案 DLP-S1；
- Connector/Tool 模块保存版本、Schema、风险、角色、数据范围和健康状态；
- Artifact/Content 模块保存文件与成果元数据、不可覆盖版本、权限和存储键；
- 审计与运营投影不保存提示词、回答正文、文件内容或密钥正文。

## 5. MVP 物理部署

```mermaid
flowchart LR
  Browser[企业浏览器] --> Proxy[Reverse Proxy / HTTPS]
  Proxy --> StaticA[员工端静态资源]
  Proxy --> StaticB[管理端静态资源]
  Proxy --> Node[dsh-work Node.js 进程]
  Node --> PG[(PostgreSQL 17)]
  Node --> Files[受控文件目录或企业存储]
  Node --> Worker1[DSH Worker A]
  Node --> WorkerN[DSH Worker N]
  Worker1 --> Approved[批准的模型与只读 Tool]
  WorkerN --> Approved
```

目标 MVP 以公司内网 Mac mini 为单节点部署基线：Reverse Proxy 终止 HTTPS，两个前端作为独立静态资源发布，Node.js 模块化单体连接 PostgreSQL，并按活动 Attempt 启动 DSH Worker。每个目标环境都需验证硬件、存储、备份、监控和网络；部署模板不能证明线上状态。

本地开发与生产使用同一条链路：PostgreSQL、独立账号登录和固定版本 DSH ACP，没有免数据库的内存模式。确定性的 P0 浏览器冒烟由测试专用服务提供内存数据与测试身份（`server/src/testing/`），应用入口不引用这些代码。

## 6. 核心运行流程

1. 用户通过对应 Portal 使用独立账号密码登录；员工端在钉钉客户端内可凭已绑定的钉钉账号免登；
2. 服务端校验请求来源、账号状态与限流，建立只保存摘要的服务端 Session，浏览器只持有不透明 HttpOnly Cookie；
3. 员工选择个人或团队 Workspace，并创建或继续产品 Session；API/event 也可在 Workspace 中直接受理无 Session Task。需要时从员工端 Skill 广场选择一个已发布 Skill；个人空间未显式指定 Agent 时，服务端优先使用平台默认 Agent，并跳过无法满足所选 Skill 工具依赖的候选；
4. 服务端在创建 Session 前校验应用权限、Workspace 成员关系、Agent 可见性、有效数据范围及 Agent/Skill 工具闭包；`activate_skill`、`python_execute` 由 Attempt Manifest 内建授权，其余工具必须由 Agent 显式授权；
5. 幂等创建 Task、Run 和不可变 Attempt，固定 Task、Agent/Skill/Tool/Model、文件、知识来源与权限快照；
6. PostgreSQL 调度在 Runtime 容量内原子认领 Attempt；
7. Runtime Adapter 写入 Manifest 和隔离输入，启动独立 DSH ACP Worker；
8. DSH 执行 Agent Loop，并通过 Allowlist 使用批准的模型与只读 Tool；
9. 标准 Run Event 先持久化，再通过 SSE 推送；断线后使用 `Last-Event-ID` 续传；
10. 回答、Token、Tool、错误、审计和明确发布的 Artifact 形成可追溯事实；
11. 取消、超时、崩溃或重启都收敛到确定性 Attempt 终态，重试创建新 Attempt。

## 7. 核心领域对象与不变量

| 对象 | 含义 | 关键不变量 |
|---|---|---|
| Workspace | 个人或团队工作上下文 | Session、文件、成果必须归属一个 Workspace；团队资源受成员关系约束 |
| Product Session | 用户可继续的业务对话 | 不等于 DSH Runtime Session；锁定 Agent Version，可选锁定一个已发布 Skill Version |
| Task | 一次来自会话、自动任务、主动任务、API、事件或系统的业务任务 | 稳定关联键幂等受理；可选关联 Session；拥有 Run、外部操作和最终结果归属 |
| Run | 一次用户任务 | 幂等创建；拥有一个或多个按序 Attempt |
| Attempt | 一次不可变执行尝试 | 固定 Manifest、模型路由快照、权限、文件与来源快照；终态不可回退 |
| Run Event | 面向产品的标准运行事件 | 先落库后发送；稳定 ID 与全 Run 顺序；不暴露隐藏推理 |
| Agent/Skill/Tool Version | 已发布治理版本 | 发布后不可修改或删除；运行引用精确版本 |
| File/Artifact Version | 输入与交付成果 | 存储键不使用用户文件名；版本不可覆盖；Artifact 明确归属 Session 或 Task，下载再次鉴权 |
| External Operation | 一次可能产生外部效果的受控动作 | Task 内操作键唯一；参数摘要固定；确认未生效的操作可由重试的新 Attempt 重新受理，旧记录保留；受理、完成、失败和效果未知分开记录 |
| Audit/Operational Event | 安全与运营事实 | 结构化、可追踪、脱敏；不保存业务正文和凭据 |

详细逻辑关系见 [数据模型](../design/data-model.md)，物理约束见 `server/migrations/`。

## 8. 代码与模块映射

| 架构边界 | 代码位置 |
|---|---|
| 员工体验 | `apps/workbench-web` |
| 管理体验 | `apps/admin-web` |
| 共享视觉基础与 HTTP 基础 | `packages/ui-core`（Design Token、基础样式、通用组件、请求封装） |
| Workbench/Admin/Auth API | `server/src/http` |
| 独立账号、钉钉免登与会话 | `server/src/modules/identity` |
| Run 与状态机 | `server/src/modules/run` |
| Runtime Adapter | `server/src/modules/runtime` |
| Agent/Skill/Tool/Model 治理 | `server/src/modules/agent`、`skill`、`tool`、`model` |
| 权限与数据范围 | `server/src/modules/authorization` |
| 文件、成果、对话和工作空间 | `server/src/modules/workbench` |
| PostgreSQL 与迁移 | `server/src/infrastructure/postgres`、`server/migrations` |

`scripts/check-architecture.mjs` 检查前端边界（应用可以依赖共享包，两个前端不能互相依赖，前端不能引用服务端领域类型），并经 `scripts/checks/server-dependencies.mjs` 检查服务端分层：`domain` 只依赖自身，业务模块与基础设施不得依赖 HTTP 层或 `main.ts`，生产代码不得引用 `server/src/testing`，模块之间不得形成循环依赖（基线已清零，新增循环会使 `pnpm lint` 失败）。`main.ts` 中 Runtime Adapter 回调的服务（MCP、编排、项目任务工具等）经 `LateBindings` 延迟登记，开始监听前核对全部已登记。跨模块协作优先依赖消费方定义的端口，例如审计写入 `AuditTrail`、发起 Run 的 `AdminRunLauncher` / `ReleaseTrialRunner`、存储 `ObjectStorage`。Run 编排按职责拆在 `server/src/modules/run/orchestration/`：调度器、事件记录、预算、执行授权闸门、Attempt 派发与各场景入口（管理助手、发布验证、自动任务/主动任务、会话摘要；后台车道上限见 `server/src/domain/background-lanes.ts`），`RunOrchestrationService` 保留员工入口并作为对外门面。 `pnpm verify` 另外检查应用入口 `main.ts` 不引用 `server/src/testing` 中的测试身份和冒烟数据。

## 9. 身份、安全与数据边界

- 正式认证只有独立账号密码，员工端在钉钉客户端内可凭已绑定的钉钉账号免登，不提供管理端登录模式设置。独立密码以加盐 scrypt 保存；密码会话与钉钉会话共用本地授权机制，按来源分别撤销，生产要求 HTTPS 和 Secure Cookie；
- Workbench 与 Admin 分别校验 Audience；每次 API 请求从 PostgreSQL 解析当前本地角色、权限、数据范围和授权版本；管理端按模块校验查看与修改权限，路由入口对照表默认拒绝、服务层只认本地授予，非平台管理员授出的权限不能超过本人（[功能规则第 13 节](feature-rules.md#13-管理端模块权限amp-s1amp-s2)）；
- 首位平台管理员只能一次性初始化：浏览器凭服务器终端打印的一次性初始化码（`auth:setup-code`，发布包为 `setup-code.js`），或受控命令 `auth:bootstrap`（发布包为 `local-bootstrap.js`）；平台已有任一本地账号后两条入口都关闭，之后所有授权在 dsh-work 管理端维护；
- API 不信任浏览器提交的 `actor`、用户 ID、角色或数据范围；
- Workspace、Agent、Skill、Tool、Connector、文件和 Artifact 都在服务端执行对象级授权；
- DSH 子进程使用环境白名单，应用数据库变量和敏感覆盖项不传入；DSH 会话遥测由平台强制关闭，不允许覆盖（见 [Runtime 交付 3.1 节](../release/dsh-runtime-delivery.md#31-会话遥测强制关闭)）；
- 模型 Provider 凭据保存外部引用；MCP Bearer Token 由平台使用环境主密钥加密后保存 PostgreSQL 密文，明文只在服务端运行边界解析，不进入 Manifest、Patch、API 响应或日志；
- 文件执行扩展名、MIME、大小、签名、路径和工作空间校验，正式环境仍需企业级恶意文件扫描；
- Tool/Connector 默认只读、固定 Schema、超时、字段过滤并记录脱敏审计；
- HTTP 状态码只来自类型化错误（`server/src/domain/request-errors.ts`、`AuthorizationDeniedError` 等），不按错误消息文字推断；未类型化的错误一律返回 500 和链路编号，授权拒绝只按类型识别；
- L2 数据、模型出口、日志保留、备份和销毁参数必须在试点前完成企业评审。

## 10. 当前边界与独立开发

- Agent、Skill、文件、知识、运行、审计和本地授权属于 dsh-work，可独立开发和发布。
- Skill 已有版本、严格试运行、发布和 Agent 固定引用能力；管理端已将手工创建/编辑表单替换为独立「新增 Skill」页签，该页签仅提供 ZIP 上传，链接、明确自然语言和命令格式安装迁入独立「管理助手」页面。管理助手通过 `admin-assistant` DSH Run 处理普通问答和意图提案，管理员第一次确认后才调度 `admin-skill-install`、`admin-agent-manage` 或 `admin-platform-operations` 专用 Run。Agent 与 Runtime 专用助手只生成绑定摘要的精确操作计划，第二次确认且目标状态未变化时才复用既有领域服务写入。Skill 安装继续生成结构化包计划并以一个事务保存根 Skill、同源依赖和依赖图；严格试运行要求所有 Skill 留下真实激活证据，管理员随后发布。资源随版本存储，新的 Attempt 先获得渐进式目录，再通过 `activate_skill` 获取锁定正文和只读资源路径。规则见[功能规则](feature-rules.md#4-管理助手)。
- 管理端 Agent 创建与管理用同一个配置页：基本信息、人格与规程、能力、谁能用、发布五个分区（从未发布时为带序号的步骤，已发布时为标签并标出改动），其后是主动任务、经验、版本和运行记录；内容自动保存，能力开启即批准，最后的“发布”：验证时冻结待发布版本，示例问题、主动任务与自定义问题在后台并行运行，逐项判定通过后发布，回滚只移动版本指针（[功能规则](feature-rules.md#9-agent-验证与发布)）；自动任务已有本人身份、固定 Agent Version、独立 Session 的实现及回归用例。代码和用例存在不代表目标环境真实 DSH 或完整 E2E 验收通过，未完成事项见本节末尾。员工自助贡献、按对象负责人审核、新工具完整准入和受控经验积累仍属后续范围；当前 Agent/Tool 上传配置由管理员负责，不建设外部开发者生态。未来经验提炼仅生成候选，经确认后发布，不自动修改 Prompt、Skill、脚本、工具或权限，也不共享私人数据与凭据。
- 已有 Skill 的 Python 脚本执行遵守[功能规则第 6 节](feature-rules.md#6-skill-python-执行)：DSH 调用平台 `python_execute`，在本 Attempt 的执行容器内运行（摘要锁定镜像、无网络、只读根文件系统、非 root 用户、资源受限；1b② 起不再每次调用另起临时容器）；取消或超时由执行容器的进程组终止结束。容器统一经服务内执行器模块启动；执行器与业务服务同进程、同账号，是代码边界而非账号隔离。未配置合规镜像时安装计划标记不兼容，不存在宿主机 Python 或直接模型调用回退。
- Runtime 以单机执行为基线；多节点租约、失联回收和跨节点调度需要另行实现，不能只增加实例就认定已经支持。
- AI Hub 登录、员工目录同步与初始管理员认领已删除（迁移 0129）；接入企业身份平台需另行设计。首位管理员由受控命令和持久化一次性账本初始化。
- 企业只读 Connector、真实知识源、恶意文件扫描、数据出口、目标容量和备份恢复，均需针对部署环境提供证据。合成数据、历史测试与发布成功不能代替业务验收。

### 未完成与未验收事项

代码和测试存在不等于真实链路已验收。项目当前只做功能开发与本机验证，不跟踪 Mac mini、生产等目标环境的部署验收。2026-12-25 验收人决定关闭全部待验收项，不再跟踪：下文与各方案中标为“结项，未实际验收”的内容没有验收证据，不得当作已通过；验收目录中的 P2 用例保留，相关功能改动或出问题时按需执行。各功能的现状如下，未标为结项的开放项仍按对应文档跟踪：

- **平台基线 P2（PF-07）：** 平台能力门禁已在受控参考环境（本机）通过，只代表本机。2026-11-09 在本机专用一次性库（`115888e`，真实 DSH，本地账号）P0、P1 通过，门禁内 P2 的 19 个场景均经验收人确认，证据记录已标记 `verified`；`115888e` 之后的 MCP 中断审计修复已在 `46951ba` 对应代码上重跑 `mcp-connector` 的 5 个场景并经确认，管理端调用对账上线后又在 `66c3f69` 重跑这 5 个场景并经确认（对账页按文字记录确认，只读管理员与并发冲突未测），其余场景未重跑；`real-oidc-task` 随 AI Hub 登录删除而移出矩阵。持久化等待的 4 个场景及依赖它的记忆撤回场景（共 5 个）因真实 Agent 审批固定为 `never` 于 2026-11-09 移出门禁，2026-11-23 决定持久化等待不再属于 PF-07（写入授权由外部应用负责，当前没有需要人工审批的业务动作）：这些场景未通过，PF-04 代码只作回归、不得开放给 Agent 发布，出现需要人工审批的业务动作时重新设计并作为新能力进入门禁。**2026-12-25 结项，未实际验收：** `115888e` 之后合入的改动（含 EA-S1 的 MCP 调用上下文（已由 UA-S0 删除）、执行镜像不可用时创建前拒绝、`python_execute` 重试语义）此后于 2026-12-08 在 `52b68bc` 全量重跑，19 个 P2 场景的结果未经验收人逐项确认，不标记 `verified`。该轮查出的平台写操作重试拦截缺口已于 2026-12-25 修复。详见 [PF-07 验收手册](pf07-platform-acceptance.md)。
- **外部业务应用接入与 MCP 员工个人授权：** 2026-11-17 确定分工：业务规则、业务状态与主动发现由外部业务应用承担并经 MCP 提供，dsh-work 的 Agent 作为员工与外部系统之间的中介（查询、解释、比较方案、起草，以及经外部应用授权的写入），平台不保存外部业务事实；Agent 只做协调、不作为业务记录方，项目任务仍只在成员明确要求时新建。dsh-work 不区分工具读写、不设写入准入，真实 Agent 的审批固定为 `never`；写入以所用凭据的权限为准，需要按员工判断写入的应用改用员工个人授权；共享凭据下带写工具的 MCP 服务只用只读凭据登记，或暂不接入。外部应用不经 dsh-work 推送消息，需要提醒员工的场景由个人空间的定时任务或主动任务中的 Agent 按计划经 MCP 查询（受现有规则限制：最短每天一次、成功不通知、每次唤醒模型）。曾实现的“发送员工身份”（EA-S1，明文调用上下文请求头，原外部业务应用接入方案已取消并归档）提供方无法验证，2026-12-10 由 [MCP 员工个人授权方案](../design/mcp-user-authorization-plan.md) UA9 取消，UA-S0 已删除（迁移 0176，[功能规则第 14 节](feature-rules.md#14-外部业务应用接入)）。**员工个人授权已实现：** 个人 Token（UA-S1，迁移 0177）与 OAuth（UA-S2，迁移 0180）均已合入（含等 MCP 服务连上再发出问题与断开撤销文案对齐）；P2 已于 2026-12-12 在本机用真实 DSH 与 GitHub（不支持自动注册）走通授权、调用、刷新与断开，**2026-12-25 结项，未实际验收：** 支持自动注册（RFC 7591）的公网 OAuth 提供方。数据敏感的场景（如应收、薪资）须在对应提供方个人授权验收后接入。
- **执行容器出站白名单（EG-S1、EG-S2 已实现）：** 2026-12-09 确定执行容器保持默认断网，平台管理员维护全平台“出站白名单”，执行容器只能经平台出站代理访问清单中的企业内部服务（EG1～EG7 已确认）；首个场景是从工作区上传代码包到 Ferry。EG-S1（迁移 0175）已实现白名单接口、启动时的内部网络隔离检查、出站代理容器、每 Attempt 内部网络与令牌、连接记录导入、运行说明与执行镜像 `curl`，P1 Docker 用例在本机 Docker Desktop 通过。EG-S2 已实现“安全与运维 › 出站白名单”页、Session 列表与错误记录运行详情的出站连接区块与上下文回执中的出站白名单，P0 冒烟环境已核对。2026-12-25 结项，未实际验收：Linux Docker、P1 受控 DSH 中 `curl -T` 上传（含发布验证拒绝）与 P2 本机 Ferry 完整流程留证。见[执行容器出站白名单方案](../design/execution-egress-allowlist-plan.md)。
- **读取网页（精简版，已实现）：** 2026-11-25 按读取网页方案开放 DSH 的 `web_fetch`：Agent 版本开关“读取网页”，每次调用前服务端复核来源（员工消息与本 Attempt 搜索结果条目的网址）、网址数据防护、次数与 IP 字面量；`$DSH_HOME/.env` 有代理时不装配。单元、PostgreSQL 集成、P0 冒烟与 P1 受控 DSH 通过；P1 中 DSH 拒绝非公网地址，未证明网页被真正取回。2026-12-25 结项，未实际验收：P2（真实取页、内网链接提示、追问再次打开）；需要时须在能直连公网且不使用假 IP 代理的主机上进行。不与 MCP 或平台写工具互斥，网页注入借写工具改动外部系统的风险已接受。
- **Agent 配置与发布：** 规则见[功能规则](feature-rules.md)第 8、9 节；验证中的 MCP 与记忆写入隔离已于 2026-12-25 在本机真实 DSH 验收，需审批工具待首个准入时补测。
- **Runtime 执行：** 见 [Runtime 优化方案](../design/runtime-execution-optimization-plan.md)。
- **执行隔离与受控 Shell：** 阶段 1a（容器统一经执行器模块启动）、1b 的 subprocess 部分、1c（“静止”保证：命令后清扫、清理期间工具等待、无法恢复时 Attempt 失败、`output/` 本身检查、工具独占性准入）与 2a（C 档单次 `bash`：执行容器内运行、平台装配、单文件大小上限、安全回归）已实现：`glob`/`grep`/`bash` 在每 Attempt 的执行容器内运行。DSH Worker 的文件工具仍是应用层边界。2b-2 已实现：`output/` 另收 xlsx、docx、pptx、pdf、png、jpg，不合规文件跳过并在回答下方说明，不再令整轮失败（功能规则第 1 节“成果登记”）。2b-4 已实现：装配 `bash` 时附件与引用成果另挂原始文件，二进制成果可跨轮修改为下一版（功能规则第 1 节“原始文件输入”）。2b-1 已实现：执行镜像由仓库内 Dockerfile 经 CI 构建并推送 GHCR（附来源证明），启动检查要求镜像含 `bash`、`rg`、LibreOffice 与 `pdftoppm`，检查到的工具链写入 Runtime 说明。2b-3 已实现：PDF、DOCX、XLSX、PPTX 成果的解析文本在一次性容器中生成，不在服务进程内解析。2b-5 已实现：Office/PDF 成果可在对话中“查看正文”（解析文本）、图片成果直接显示缩略图，“我的文件”与项目空间成果卡可预览。4.7 已实现：每个 Attempt 工作区上限 2 GiB（平台计量，超出终止命令），数据卷剩余空间不足时不运行命令，Attempt 结束删除工作区（失败的保留 3 天）。1b② 已实现：`python_execute` 在本 Attempt 的执行容器内运行（路径经环境变量给出，输出登记为成果）。C 档 P2 已于 2026-10-28 在 Mac mini（v2026.10.28-01）验收通过。阶段 3 已实现：执行容器为必需，删除开关、宿主执行回退与每次调用一个容器的 Python 路径，执行容器不可用时所有 Agent 运行在创建前明确失败。见执行隔离方案。
- **项目空间：** S0～S6、2026-12 改进与收尾（默认手动、当前进展、群组布局与任务对话 @Agent、群助手〔迁移 0172 预置时叫规划助手，0194 改名〕、项目档案与档案员下线〔迁移 0174〕、空间身份精简〔迁移 0173〕、工作模式 A 下线、文件与成果合并）、群组系统消息优化（SM-S1、SM-S2）及项目任务优化（TK-S1～TK-S3，迁移 0178、0179）均已合入；服务端/组件/P0 与 P1、本地真实 DSH 证据见验收目录与发布/PR 留证。P1 浏览器旅程（`pnpm exec playwright test --project=project-space`）覆盖 PS-E2E-03、04、07、08、10、11、12 与协作模式 MODE-E2E-09、10、13、16、17、22、23、24、26 的 P1 部分（原 PS-E2E-00、05、06 与 TW-E2E-10、11 已随数据范围、项目档案及工作模式 A 下线而移除/退役）。真实 DSH（P2）验收已于 2026-12-25 在本机执行（PS-S6-P2、PS-E2E-10～12 的 P2、三账户协作与权限，结果见验收目录）。**2026-12-25 结项，未实际验收：** 定时执行长时间运行，以及钉钉真机查看任务列表与详情。测试覆盖缺口：PS-E2E-04 的任务线程输入框与简报编辑入口只读态只有组件单测，没有浏览器旅程。现行规则见[功能规则第 3 节](feature-rules.md#3-团队工作空间)，决策背景见[项目空间方案](../design/project-space-plan.md)。
- **平台内置 Skill：** 文件分析、HTML 页面、Office 文档三个共用的内置 Skill（另有应用开发专家专用的“应用开发”，见下文）已达到代码级（P0 管理端冒烟与 P1 装配、覆盖、停用、团队空间复核）。2026-11-22 在本机（真实 DSH `0.1.2-rc.1`、执行容器，未固定 Skill 的 AI 同事，合成销售表）执行 `BSK-P2`：生成 HTML 报告、整理成 Word、停用 `bash` 后改交 Markdown 三个场景均通过，并做了有无内置 Skill 的同题对比。结论（验收人确认）：内置 Skill 不影响计算正确性（两组汇总数值均与标准答案一致），主要提升交付规范——HTML 标注数据来源与口径、数字格式干净、带图表与打印样式，Word 使用标题样式。首次激活常因照抄目录中的 `id@版本` 失败，已放宽名称匹配（#145）；模型从未激活“文件分析”，已把它的目录描述改为按触发场景写、并让 HTML 页面与 Office 文档要求先激活它（三个内置 Skill 升至 1.1.0），本机真实 DSH 复验一次两者均一次激活成功。2026-11-22 验收人决定按单次复验结项：激活稳定性不再单独统计，之后随 `BSK-P2` 的观察点复查；本项无未完成事项。规则见[功能规则 5.5](feature-rules.md#55-平台内置-skill)。
- **Skill 创建专家：** 可创建 Skill 开关、草稿保存与员工提交、管理员审核与发布、经 dsh-work 助手推荐进入与 Skill 广场“创建 Skill”入口已达到代码级（`SKC-01`～`SKC-04`，P0/P1）；2026-11-02 已在本机开发环境由平台管理员经管理端创建、验证（真实 Run/Attempt，8 个案例人工判定通过）并发布该专家，并在真实 DSH 上走通 `SKC-P2` 五个场景（助手推荐、纯指令与带脚本两例从需求到发布、相符时引导、越权拒绝；工作区可新建 `drafts/`），审核结论显示在草稿卡片并发站内通知。带脚本的 Skill 在严格试运行中不提供业务输入，脚本须在无输入时以内置样例自检并以退出码 0 结束；试运行证据只证明脚本能跑通，业务正确性由管理员审核判断。服务启动时预置未发布的专家草稿（`SKC-05`），各环境仍由平台管理员选角色、真实验证后发布；2026-11-09 在 Mac mini 内网部署 v2026.11.09-01（115888e）由人工逐项验收通过（专家发布、带脚本 Skill 创建到审核发布、对话使用与成果生成）。规则见[功能规则 5.6](feature-rules.md#56-员工经-skill-创建专家新建-skill)。
- **应用开发专家（Ferry）：** 默认预置未发布草稿，开发与发布方法为其专用的平台内置 Skill（`APD-01`，单元与 PostgreSQL 集成测试）；配套的“个人应用目录”（员工端 `/apps` 快捷书签、常驻导航入口与空态展示、外链打开、预填修改、移除条目、单聊收尾自动刷新与仅预置专家装配的自动收录链路）已达到代码级（`APD-02`、`APD-03`，前端单测、服务端集成与 P0 冒烟）。2026-12-13 在本机用管理端手工创建的同类 Agent（DeepSeek V4 Pro、本机 Ferry、员工 OAuth）走通制作并发布、带表结构变更的再次发布、网页确认下线（该次走通未按出站白名单第 10 节留证，不计入执行容器出站白名单的正式 P2 验收）；预置定义由此整理成 SOUL.md、AGENTS.md 与 Skill 并补充了规则，未再用真实 DSH 运行。2026-12-25 结项，未实际验收：第二名员工、发布失败后重试、部署环境的 https 回调，以及真实 DSH + Ferry 发布后自动登记到个人应用目录并可在“应用”页打开与再次修改更新（`APD-P2`）。规则见[功能规则 5.7](feature-rules.md#57-应用开发专家ferry)。
- **组织架构：** 第一期 ORG-S1（本地维护的部门树、成员与主部门、新建账号选择部门）已达到代码级（`ORG-P0-01`、`ORG-01`～`ORG-04`，P0/P1）；RO-S4 起不再按部门授予角色，部门负责人改为部门属性，迁移 0159 输出收敛报告（`ORG-P0-02`、`ORG-05`～`ORG-07`）；钉钉通讯录同步为后续阶段。规则见[功能规则第 10 节](feature-rules.md#10-组织架构org-s1ro-s4)。
- **角色与组织架构权限模型收敛（RO-S1～RO-S7 已全部合并）：** RO-S1～RO-S7 及清理安全审计员角色（迁移 0157～0163）已全部合入：数据范围已删除（RO1），角色收敛为平台管理员与员工（按需新增模块管理员，RO4、RO7），Agent/Skill/知识库统一按部门与人员设置可见范围（RO5），Agent 能力改为管理员直接批准（RO6，2026-12-08 改为开启即批准），知识库维护人取代权限码（RO8），部门负责人改为组织属性（RO9），受控记忆按 Agent 可见范围检索（RO-S5c）。现行规则已全部并入[功能规则](feature-rules.md)第 3、5、8、10、11、13 节，原收敛方案已归档删除；RO-S3 能力授权变更后的回归已于 2026-12-25 在本机真实 DSH 验收（见[功能规则第 8 节](feature-rules.md#8-agent-可见范围与能力授权)）。
- **企业知识库（WeKnora）：** WK-S1 后端检索链路、WK-S2 员工端“知识库”页与对话中添加知识库、WK-S3 管理端“企业知识库”（连接配置与加密 API Key、全部知识库与跨部门授权）已达到代码级（基于 WeKnora v0.9.0 测试替身的 P0、P1 用例），原有本地知识库已删除。WK-S4 已于 2026-11-02 在本机 WeKnora v0.9.0（在线嵌入模型、未配置重排序）完成真实环境验收：契约测试与最低相关度校准（0.5）、员工端建库上传与对话引用（经 DSH 链路）、撤销授权后不可见与不检索、删除、WeKnora 停机降级；受控生产环境的重排序配置、并发压测与门槛复核在切换前按发布流程执行。知识库优化的 O1～O3、O5（重排序结果记录与提示）、O6～O12 已达到代码级（P0、P1 替身用例）：查了没结果与添加了知识库却未检索时都提示、查询词先本次提问再带上一条、更换地址后原有知识库标为原连接已更换并可恢复、摘要模型与重排序降级标记、授权撤销与管理员授权归属修正。KO10 已于 2026-11-11 在本机完成：重排序生效，用最小能力 Key（`retrieve`、`ingest`、`manage_kbs`）跑通契约测试，启用重排序后门槛复核保持 0.5；受控生产环境的复核按发布流程执行。KO9 给 Agent 的只读检索工具已实施（KS-S1）并在本机真实 DSH 验收（KS-S2）；2026-11-12 用 5 份长制度文档对比，装配工具后要点得分由 39/51 升至 50/51，在已装配工具的前提下放宽每篇段数（O4/KO8）没有增量收益，决定不实施（篇数上限未检验，出现跨多篇问题后再评估）。对比中发现的问题已处理：追问轮重复页脚已修复（历史发给模型前去掉页脚）；检索超时由 5 秒放宽为 10 秒；WeKnora v0.9.0 关键词检索失败（混合检索只剩向量检索）是上游回归，记录并跟踪上游修复（Tencent/WeKnora#4899）。2026-11-22 补上 O8 的“校验嵌入模型”按钮（临时建库解析一份小文本后删除），本机真实 WeKnora 验证：有效模型约 4 秒确认可用，填模型名称时返回解析失败，未留下临时库。2026-11-23 在本机平台实际对话（添加“知识库1111”，真实 DSH，回答带引用）后，管理端健康状态的“最近重排序”显示“正常”，时间与本次检索一致。不同嵌入模型的知识库同时检索不再实跑，由验收人决定删除该待办（WeKnora 按各知识库自己的嵌入模型检索，嵌入模型与连接配置不一致的知识库只标“需重建”、不排除）。已知风险：检索结果未经重排序时（未配置或未启用重排序模型，或重排序降级），各库得分来自各自的嵌入模型、不能直接比较，平台却把各库结果合并后统一按 0.5 过滤，这个门槛只按当前嵌入模型校准，“需重建”知识库的结果可能被多滤或少滤；正常重排序时分数统一由重排序模型给出，不受影响。本机范围内无未完成事项。规则见[功能规则 11](feature-rules.md#11-企业知识库weknorawk-s1-起)。
- **钉钉接入（DT-S1）：** 账号绑定（钉钉内登录即绑定、管理员代绑、解绑与锁定、改绑、每日离职检查）、`dingtalk` 会话来源（按 `binding_id` 校验、按来源撤销）、管理端“钉钉集成”页（含在页面配置钉钉应用，AppSecret 加密入库，DT30）、员工端钉钉内登录页与用户中心 › 钉钉、钉钉容器内固定协作模式已达到代码级（验收目录 `DT-ID-01`、`DT-ADM-01`～`03`、`DT-EMP-01`、`02`、`DT-EMP-P0`，钉钉开放平台为测试替身或假 HTTP 服务）。2026-12-25 结项，未实际验收：真实钉钉企业内部应用、公网入口与安全基线、真实错误码（含离职员工）、iOS/Android 钉钉内的免登与容器适配（返回键、软键盘、上传下载、安全区）（`DT-P2`）。钉钉工作通知与群组提醒（DT-S2）尚未实现。规则见[功能规则第 12 节](feature-rules.md#12-钉钉账号绑定dt-s1)，设计见[钉钉接入方案](../design/dingtalk-integration-plan.md)，部署见 [Mac mini 部署手册第 14 节](../release/mac-mini-deployment-runbook.md)。
- **模型路由、模型网关与数据防护：** 方案已评审（2026-11-06）。MR-S1 与 MR-S2 + DLP-S1（路由快照随 Manifest 固定、统一每 Attempt patch、Attempt 令牌、模型网关校验转发与计量、联网搜索经网关、模型错误细分）已达到代码级（单元、PostgreSQL 集成、Worker 替身用例，以及本机受控 DSH + 假上游的 P1 主要场景）；外部厂商已于 2026-11-08 在本机真实验收（阿里百炼 qwen3.8-flash、DeepSeek v4-pro：遮盖、回答与工具参数还原、思考内容往返、联网搜索遮盖、密钥拦截、文件/历史/工具结果中的密钥只遮盖、审计与用量），2026-11-23 由验收人决定以此次验收结项数据防护 P2、不再按 PF-07 留证（未留存 Run/Attempt 等证据，未观察缓存命中变化、厂商改写占位符的比例与上下文压缩后的漏报，见数据防护方案第 9 节）；2026-11-09 在 Mac mini 内网部署 v2026.11.09-01（115888e）由人工逐项验收通过（对话、遮盖、密钥拦截、保密词表、用量、定时任务保存拦截，未按 PF-07 手册留证，不计入 P2）；多账号收权等 PF-07 场景不在该次范围。2026-11-23 补齐 MR-S2 其余的 P1 受控 DSH 用例：工具目录探测与 MCP 连接检查不经默认 Provider 发出模型请求、停用默认路由后进行中 Attempt 的后续请求仍按固定路由放行并完成、更换默认路由后重试使用新路由；连接失败、非 `default` 路由标识、模型未声明、令牌越权不再补受控 DSH 用例（前两项与令牌校验由网关单元测试或 PostgreSQL 集成测试覆盖，模型未声明不做负向测试、由 patch 单元测试证明平台总会声明路由模型）；模型路由 P2（切换两家真实厂商并按 PF-07 留证）由验收人决定删除，真实厂商以 2026-11-08 本机验收为准，切换路由后用量随之切换与各家缓存 token 只有假上游证据；“PF-04 恢复沿用快照”随持久化等待不开放而不再列入。内部部署模型的真实验收待办已于 2026-11-23 由验收人决定删除：内部部署原样转发只由网关单元测试覆盖、未经受控 DSH，接入内部部署模型时再按数据防护方案第 9 节补测。2026-11-25 起 DeepSeek 官方路由补齐与 DSH 自带 DeepSeek 适配器一致的推理与容量默认值（思考档位 `high`、输出上限 256,000、上下文 1,000,000，不可配置），此前经 pi-ai 接入后请求未开启思考也未带档位、输出上限只有 32,768 且以 `max_completion_tokens` 发出（模型路由方案 4.3）。上线前须在管理端为默认路由的 Provider 录入厂商密钥并配置 `DSH_CREDENTIAL_MASTER_KEY`，否则运行以 `MODEL_CREDENTIAL_INVALID` 失败。管理端添加模型时，可用已录入的密钥从厂商 `{base_url}/models` 拉取模型 id 供下拉选择（只作输入建议，密钥不出后端；厂商不支持时手动填写）。运行结束时按网关记录写入用量（实际模型、请求次数、缓存读写，对话与联网搜索各一行，预算结算用同一组数字）已达到代码级（MR-S3），2026-11-23 补齐 P1 受控 DSH 用例（`pnpm --filter @dsh-work/server test:model-usage:e2e`：一次 503 重试加联网搜索时，用量记录两行、“模型用量”执行明细与预算结算均等于网关记录之和；厂商 401 失败时记一次失败请求、零 token，预算结算一致）；管理端“模型用量”页统计全部运行（含定时任务、主动任务与系统运行），按今天/近 7 天/近 30 天（平台时区）查看概况与按模型堆叠的趋势，可按模型、Agent、员工、部门、来源统计并下钻到执行明细，估算数据（网关上线前）单独标出，不提供导出；外部厂商的请求由网关按内置规则与保密词表遮盖、回复还原、思考内容原样透传并逐请求写审计（DLP-S2 网关部分，外部厂商已于 2026-11-08 本机真实验收、2026-11-09 Mac mini 人工验收（不计入 P2）；无 `DSH_CREDENTIAL_MASTER_KEY` 时失败即关闭）；员工消息含密钥时在创建 Run 前拦截（对话入口、定时任务与主动任务），消息标记“未发送给模型”并排除出历史；管理端“数据防护”页可查看命中明细（只有类别和次数，不含原值）、维护保密词表与白名单（需要 `data-protection:terms` 权限）并检测试用（DLP-S3，P0/P1 代码级；保密词表已包含在 2026-11-09 Mac mini 人工验收中）。见模型路由方案第 9 节与发往模型的数据防护方案。
- **错误记录（OBS-S1 已实现，本机验证）：** 2026-11-26 按错误记录与使用情况方案实现浏览器与服务端的错误入库、管理端“错误记录”页与编号查询（[功能规则第 1 节](feature-rules.md#1-跨功能约束)）；单元、PostgreSQL 集成与 P0 冒烟通过。源码映射还原只在发布包中生效（开发构建不生成映射）。第一期不做告警、日志集中存放与性能监控；回答内容错误、页面慢与服务整体宕机不在覆盖范围（方案第 7 节）。2026-11-26 OBS-S2 实现：“运营概览”改为使用情况页（按人明细、期间内未使用员工、部门覆盖），页面访问入库；单元、PostgreSQL 集成与 P0 冒烟通过。2026-12-03 EL-S1 按错误记录定位优化方案实现：“错误”标签逐条展示并按链路编号合并两端、接口模板与失败类型、服务端堆栈相对路径、Session 按运行编号定位；单元、PostgreSQL 集成与 P0 冒烟通过。2026-12-03 EL-S2 实现：“运行问题”标签逐条展示员工运行（与运营概览共用口径但含停用员工，按开始时间滚动窗口）的失败、超时、取消与成功但没有回答，带耗时、卡在哪里、运行详情与同类筛选；失败提示带原错误（错误码与链路编号、网络失败类型或脚本错误名）；错误码说明与执行类错误的当前系统健康摘要；单元、PostgreSQL 集成与 P0 冒烟通过，5 万条运行下 90 天首页约 0.65 秒，未加索引。2026-12-03 EL-S3 实现：Runtime Adapter 在 Attempt 失败收尾后（进程已退出、诊断输出已读完）把 JSON-RPC 错误码、DSH 错误分类、退出码与信号及诊断输出命中的白名单规则（`modules/runtime/dsh-diagnostic-rules.ts`）交给错误记录（迁移 0151），诊断原文不保存、不作为 Run Event；只是平台侧记录，不改 DSH、不改 Run/Attempt 状态流转、不新增执行逻辑，写入失败只写 stderr；“运行问题”列表与详情显示命中的规则，同类按规则；单元（含模拟 Worker）、PostgreSQL 集成与 P0 冒烟通过，2026-12-25 结项，未实际验收：真实 DSH 下的诊断规则命中。
- **运营概览改版与终端统计（UO-S1、UO-S2 已实现）：** 2026-12-03 原型确认，方案见运营概览改版与终端统计方案。UO-S1：页面访问与员工发起的运行记录终端（迁移 0149），使用情况接口增加终端分布、不来自终端的运行次数、员工每日失败数与终端，Session 列表接口可按员工筛选；单元与 PostgreSQL 集成测试通过。UO-S2：运营概览精简（四个指标、双轴趋势图、终端分布、更多统计），按人明细移到“运行治理 › 员工使用”，员工详情显示终端比例与每日失败，接口删除 `failures`；P0 浏览器冒烟通过。2026-12-25 结项，未实际验收：P2（钉钉真机与安卓 App 计入对应终端）。
- **平台配置（RP-S1、RP-S2 已合入，RP-S3 已实现，本机验证）：** 2026-11-27 RP-S2 把“运行参数”改为“安全与运维 › 平台配置”，新增“平台配置”模块权限，Runtime 容量与超时、钉钉四项迁入（安全类只限平台管理员），Runtimes 页与钉钉集成页移除这些参数；单元、PostgreSQL 集成与 P0 冒烟通过；P1 受控 Runtime 未运行，2026-12-25 结项。RP-S3 已实现：登录会话有效期（环境变量只作页面从未保存时的初始值，只限平台管理员）、知识库检索与上传下载超时、模型首个响应超时（全局）迁入并每次使用时读取，超时链路补“发布试运行”与自动任务截断数，Agent 能力页提示实际生效的运行超时；单元、PostgreSQL 集成与 P0 冒烟通过；P1 受控 Runtime 未运行，2026-12-25 结项。以下为 RP-S1 记录：2026-11-26 按运行参数配置方案实现运维参数的页面配置（磁盘最低剩余空间与比例、失败工作区保留、读取网页上限、自动任务并发、通知/错误记录/页面访问保留天数，只有平台管理员能保存）与只读参数总览、超时链路；单元、PostgreSQL 集成与 P0 冒烟通过；P1 受控 Runtime 未运行，2026-12-25 结项。
- **已交付功能的遗留项：** 团队空间、管理助手、Skill 安装、Python 执行和自动任务的未完成部分列在[功能规则](feature-rules.md)各节末尾。

开发模式、自动化和上线前验证入口见 [开发与测试](development.md)；身份协议与生命周期见 [独立登录](../release/local-authentication.md)。

## 11. 生产演进原则

生产化按证据扩展，不预设微服务拆分：

1. 先完成企业 Connector/知识源、目标主机、存储、备份、监控和 UAT；
2. 容量不足时先测量瓶颈；增加 Node.js 实例或多主机 Worker 前实现并验证租约、抢占、事件归属和失联恢复；
3. 上传文件、解析文本、成果与 Skill 文件经 `ObjectStorage` 端口（`server/src/domain/object-storage.ts`）读写，当前实现为本地目录 `LocalObjectStorage`；文件规模增长时新增 NAS/对象存储实现即可，不改变业务对象；Attempt 工作目录属于 Runtime 主机本地，不经此端口；
4. 企业知识由外部 WeKnora 负责解析、分段、向量化与检索（[功能规则第 11 节](feature-rules.md#11-企业知识库weknorawk-s1-起)，WK-S1 起，原有本地知识库已由迁移 0115 删除）；平台按部门授权计算员工可见的知识库，只在员工于个人对话中添加知识库后检索，结果写入引用快照，WeKnora 的问答与 Agent 不使用；
5. Agent、Skill、Tool、Model、发布与汇总治理，以及 Workspace、产品 Session、Run/Attempt、审批实例、文件、成果和高频运行状态都由 dsh-work 持有；
6. 只有独立扩缩容、故障域、团队所有权和数据边界同时成立时，才评审拆分部署单元。

## 12. 相关文档

- [文档导航](../index/README.md)
- [功能规则](feature-rules.md)
- [开发与测试](development.md)
- [数据模型](../design/data-model.md)
- [内部端口与契约](internal-ports.md)
- [DSH Runtime](../release/dsh-runtime-delivery.md)
- [Mac mini 部署手册](../release/mac-mini-deployment-runbook.md)
