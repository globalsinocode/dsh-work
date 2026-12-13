# dsh-work

> 面向企业员工的 AI Agent 工作台，基于 DeepSeek Harness（DSH），统一承载企业知识查询、受控工具、文件分析、项目协作、成果交付与运行治理。

## 快速开始

需要 Node.js 22.19+ 或 24+、Docker 26+、git 和 curl（Node 25 起另装 corepack：`npm install -g corepack`）。目前只在 macOS 上验证过。

```bash
git clone https://github.com/tonycc/dsh-work.git
cd dsh-work
./install.sh
```

`install.sh` 安装依赖、生成 `.env`、启动开发数据库、按锁定版本下载并构建 DSH（首次约 2 GB）、拉取执行镜像，然后在后台启动服务，最后打印一次性初始化链接：

1. 在浏览器打开链接（30 分钟内有效，只能用一次），确认运行环境，创建管理员。
2. 创建后即已登录，点“前往模型治理”：在“Provider 与模型”中为“DeepSeek 官方”点“密钥”录入 API Key。改用其他模型时新建 Provider，点“添加模型”，再在“模型路由”中把默认路由指向它。
3. 打开员工端发一条消息，确认整条链路可用。

| 入口 | 地址 |
| --- | --- |
| 管理端 | `http://localhost:4180/overview` |
| 员工端 | `http://localhost:4174/workbench` |
| 后端健康检查 | `http://localhost:4190/health` |

服务日志在 `logs/dev/`，停止服务：`kill -- -$(cat logs/dev/dev-all.pid)`。`./install.sh` 可重复运行，`.env` 中已有的值与已有数据不会被覆盖（DSH 升级时会更新 `DSH_RUNTIME_HOME`）。请备份 `.env`：模型、知识库和钉钉的密钥用它加密，丢失后无法恢复。

### 常见问题

- **初始化链接过期或丢失：** 重新运行 `./install.sh`，或在仓库根目录运行 `pnpm --dir server run auth:setup-code`，旧链接随即作废。
- **提示平台已完成初始化：** 已有账号后浏览器初始化永久关闭，请用管理员账号登录。忘记密码由另一位平台管理员重置，见[独立登录](docs/release/local-authentication.md)。
- **DSH 不可用或下载失败：** 访问 GitHub 慢时在 `.env` 设置 `DSH_GIT_URL` 改用镜像，已有 DSH checkout 时设置 `DSH_RUNTIME_HOME`，然后重新运行 `./install.sh`；`pnpm dev:doctor` 会列出未通过的检查项。
- **端口被占用：** 服务端口在 Shell 中设置，每次运行都要带上，例如 `DSH_WORK_SERVER_PORT=4191 ./install.sh`；管理端、员工端分别用 `DSH_WORK_ADMIN_PORT`、`DSH_WORK_WORKBENCH_PORT`，改了这两个时同时修改 `.env` 的 `DSH_WORK_ADMIN_ORIGINS`、`DSH_WORK_WORKBENCH_ORIGINS`。数据库端口在 `.env` 中把 `DSH_WORK_DATABASE_URL` 与 `DSH_WORK_TEST_DATABASE_URL` 一起改。详见[开发与测试](docs/development/development.md)。

## 项目背景

企业知识、业务数据和文件通常分散在知识库、ERP、MES 及员工本地工作环境中。员工需要在多个系统之间查询、整理和重复加工数据，通用 AI 工具又不能在缺少身份、权限、审计和数据边界的情况下直接访问企业资源。

dsh-work 为这些能力提供统一的企业级入口：员工以自然语言发起任务，平台在服务端识别身份和权限，调用经过治理的知识、业务工具与文件处理能力，并交付可追溯的回答、分析结果和文件成果。

## 产品定位

dsh-work 是面向企业员工的统一 AI Agent 工作台，同时提供独立的管理后台。员工工作台负责对话、项目空间、文件和成果体验；管理后台负责 Agent、Skill、MCP Connector、Runtime、权限、用量与审计治理。

平台负责身份、业务对象、权限、运行编排和审计事实。DSH 作为可替换的执行内核，只处理单次 Attempt 内的模型与 Tool 调用编排，不承担产品数据库、企业身份或长期业务凭据管理。

## 核心功能

- **统一对话：** 自然语言发起知识查询、业务查询与文件分析；全部 Agent 执行经 Run/Attempt → Runtime Adapter → DSH。
- **协作式员工端：** 主导航提供对话、AI 同事、群组、知识库（启用且可见时）和定时任务，Skill 广场、我的文件、历史对话与用户中心收在头像菜单；宽屏与窄屏/钉钉适配同一协作体验。
- **项目空间：** 人与 Agent 协同的项目简报、项目任务（支持跟进人、手动 Agent 任务自主完成与规划助手拆解）、共享讨论、共享文件与成果；Agent 可按版本开关管理项目任务。
- **文件与成果：** 上传和分析常见办公文件，保存来源、版本与下载权限。
- **定时任务：** 员工创建固定 Agent 版本的轻量自动任务，支持立即运行、启停与执行历史；不补跑停机遗漏、不自动重试。
- **Agent 与能力治理：** 管理端草稿 → 验证 → 发布；Skill、联网搜索、项目任务开关、MCP（`selected` / `none`）与模型路由版本化。
- **经验迭代：** Agent 经 `propose_memory` 提出经验申请，管理员审核后发布；员工端不再提供受控记忆入口。
- **身份与权限：** 独立账号密码登录，员工端在钉钉客户端内可免登；角色收敛为平台管理员、按需模块管理员与员工，Agent、Skill 与企业知识库按组织架构（部门与人员）配置可见范围。
- **审计与运营：** 运行、模型、MCP、成果与管理操作可追溯；提供用量、健康与异常追踪。

## 产品边界

- 企业系统接入以受控 Tool / MCP 为默认方式，不允许 DSH 直接连接 ERP/MES 数据库；
- 员工不能直接访问 DSH、任意 Shell、任意 SQL 或长期业务凭据；
- Tool、Connector 和模型能力由平台统一治理，不由员工绕过平台自行安装；
- 产品 Session、Run、文件、成果和权限事实由 dsh-work 持有，不依赖 DSH 内部对象；
- 逻辑模块用于划分职责和依赖，不默认拆分为业务微服务；
- **禁止第二套 Agent 执行引擎：** DSH 不可用时明确报告，不得降级为直接调用模型 API。

## 设计原则

- 一个入口：员工通过统一工作台使用企业 AI 能力；
- 服务端可信：身份、权限和操作人均由服务端建立，不能由浏览器声明；
- 版本不可变：已发布能力和运行快照可追溯，重试不会覆盖历史 Attempt；
- 最小权限：能力按 Allowlist 与数据范围收敛，敏感操作可审计；
- Runtime 可替换：业务对象只依赖稳定的 Runtime Adapter 和标准 Run Event；
- 默认可审计：运行和治理操作保留结构化、脱敏的审计事实。

## 架构概览

```mermaid
flowchart TB
  User[企业员工 / 管理员] --> WB[员工工作台]
  User --> Admin[管理后台]
  WB --> API[Workbench API]
  Admin --> AdminAPI[Admin API]
  Local[独立账号密码] --> API
  Local --> AdminAPI
  DingTalk[钉钉容器内免登（可选）] --> API

  subgraph App[dsh-work Node.js 模块化单体]
    API --> Authz[本地角色 / 权限 / 数据范围]
    AdminAPI --> Authz
    Authz --> Domain[Workspace / Session / Run / 治理模块]
    Domain --> Adapter[Runtime Adapter]
    Domain --> Gateways[Model / Connector / Artifact 模块]
  end

  Domain --> PG[(PostgreSQL)]
  Adapter --> Worker[独立 DSH Worker]
  Worker --> Gateways
  Gateways --> Enterprise[模型、企业系统与文件存储]
```

两个 Vue 应用独立构建并使用两个 API Audience；服务端长期保持模块化单体。每个 Attempt 默认使用独立 DSH Worker 子进程。完整设计见 [产品与系统架构总览](docs/development/overview.md)。

## 仓库结构

```text
apps/
├── workbench-web          # 员工工作台（Vue 3）
└── admin-web              # 管理后台（Vue 3 + Element Plus）
packages/                  # ui-core：Design Token、基础样式、共享无状态组件与请求封装
server/                    # Node.js / TypeScript 模块化单体
├── migrations/            # PostgreSQL 显式迁移
└── src/modules/           # 领域、应用与适配器模块
docs/                      # index、development、release、design
scripts/                   # 校验、Runtime 探针、CI 与发布部署
e2e/                       # Playwright 冒烟与验收目录
```

## 开发

`./install.sh` 内部运行 `pnpm dev:setup`，也可单独运行：没有 `.env` 时从模板生成（随机密钥、本机开发 PostgreSQL），已有值不改；启动开发数据库、为新库执行迁移、在终端里初始化第一位管理员（`--no-admin` 时跳过）、核对或安装 DSH、拉取执行镜像。`pnpm dev:doctor` 只做同样的检查，不改任何东西。

也可分别启动：

```bash
pnpm dev:server
pnpm dev:workbench
pnpm dev:admin
```

常用验证：`pnpm test:e2e`（P0 冒烟）、`pnpm ci:static`、以及 [开发与测试](docs/development/development.md) 中的分层命令。浏览器旅程索引见 [e2e/TEST-CATALOG.md](e2e/TEST-CATALOG.md)。

## 文档

| 用途 | 入口 |
| --- | --- |
| 文档导航与维护规则 | [docs/index/README.md](docs/index/README.md) |
| 架构与未完成事项 | [架构总览](docs/development/overview.md) |
| 产品与安全规则 | [功能规则](docs/development/feature-rules.md) |
| 本地开发与测试 | [开发与测试](docs/development/development.md) |
| 数据模型 / 内部契约 | [数据模型](docs/design/data-model.md)、[内部端口](docs/development/internal-ports.md) |
| 身份与部署 | [独立登录](docs/release/local-authentication.md)、[Mac mini 部署](docs/release/mac-mini-deployment-runbook.md)、[DSH Runtime](docs/release/dsh-runtime-delivery.md) |
| 平台 P2 验收 | [PF-07 手册](docs/development/pf07-platform-acceptance.md) |

日常协作约束见根目录 [AGENTS.md](AGENTS.md)。接口、配置及部署操作统一在 `docs/` 维护；过期方案与一次性验收记录不进工作树，从 Git 历史查阅。
