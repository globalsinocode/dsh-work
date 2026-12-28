# 开发与测试

## 本地启动

使用兼容项目的 Node.js（22.19+ 或 24+）和根目录 `package.json` 中 `packageManager` 指定的 pnpm：

```bash
pnpm install --frozen-lockfile
```

### 浏览器冒烟（P0）

默认浏览器冒烟由测试专用服务 [`scripts/testing/p0-smoke-server.ts`](../../scripts/testing/p0-smoke-server.ts) 提供接口：内存假数据和测试身份位于 `server/src/testing/`，应用入口 `server/src/main.ts` 不引用它们（`pnpm verify` 的安全检查会拦截）。冒烟使用独立端口（员工端 4274、管理端 4280、后端 4290），不读取 `.env` 的数据库与身份配置，不需要先启动数据库：

```bash
pnpm test:e2e
```

测试不复用已有服务；测试端口占用时会报错。需要换端口可同时指定 `DSH_WORK_WORKBENCH_PORT`、`DSH_WORK_ADMIN_PORT`、`DSH_WORK_SERVER_PORT`，测试会自动同步页面及 API 地址。冒烟服务只监听 `127.0.0.1`，不属于发布产物。

### 开发环境

服务端没有免数据库的内存模式：启动时必须配置 `DSH_WORK_DATABASE_URL`，所有请求都需要登录。旧的 `DSH_WORK_AUTH_MODE=prototype` 已移除，设置后服务会拒绝启动并提示删除。

根目录的 `./install.sh` 检查 Node、Docker、git，启用指定版本的 pnpm，安装依赖后运行 `pnpm dev:setup`，再在后台运行 `pnpm dev:all`，就绪后运行 `auth:setup-code` 打印浏览器初始化链接（平台已初始化时只打印地址）（后端端口按 Shell、`.env` 的 `DSH_WORK_SERVER_PORT` 取值，端口上已有别的服务时不再启动；日志与进程号在 `logs/dev/`，停止用 `kill -- -$(cat logs/dev/dev-all.pid)`）。

`pnpm dev:setup` 自动完成下面的第 1～4 步；`pnpm dev:doctor` 只检查不修改，可在服务异常时先跑一遍。脚本行为：

- 检查 Node、pnpm、Docker 版本与磁盘余量（低于 max(10 GiB, 10%) 时 Agent 的命令会被拒绝）。
- 没有 `.env` 时从模板生成：随机的 `DSH_WORK_SESSION_SECRET`、`DSH_CREDENTIAL_MASTER_KEY`，数据库指向 `scripts/dev/compose.yaml` 管理的本机 PostgreSQL（默认 `127.0.0.1:15439`，标记为 `DSH_WORK_DEV_POSTGRES=compose`），`DSH_WORK_TEST_DATABASE_URL` 指向同一实例的 `postgres` 维护库；DSH 目标取 Runtime Lock 的正式版本（不启用开发兼容模式），与 [Runtime 指南](../release/dsh-runtime-delivery.md) 安装的版本一致。已有 `.env` 只补缺失的 Session Secret 与凭据主密钥。
- 只为空数据库执行迁移；已有数据的库只报告待执行的迁移数，由服务启动时执行，执行前自行备份。
- 还没有管理员时，在交互终端里调用 `auth:bootstrap`；非交互环境只提示命令；`--no-admin` 时只提示。`--no-next` 成功时不打印启动命令与访问地址（`install.sh` 以 `--no-admin --no-next` 调用，自己启动服务并打印）。
- 按服务端的规则找 DSH（`DSH_RUNTIME_COMMAND`，否则 `DSH_RUNTIME_HOME` / `DSH_REPOSITORY`，否则 `../deepseek-harness`），核对版本与提交是否符合 Runtime Lock。没找到、未显式配置，或配置指向 `.dsh/` 下的旧版本时，下载锁定提交到 `.dsh/<version>/`，`pnpm install --frozen-lockfile`、`pnpm run build`、核验后把绝对路径写入 `.env` 的 `DSH_RUNTIME_HOME`；显式配置的其他 checkout 版本不符时只报错，不覆盖。GitHub 不通时在 `.env` 设置 `DSH_GIT_URL` 改用镜像。`.dsh/` 不在平台数据根 `.runtime/` 下，不随业务数据备份。升级后旧版本保留在 `.dsh/` 下以便回退，脚本会列出，确认不再回退后手动删除。
- 执行镜像不在本机时按摘要拉取。

开发库的 compose 项目名按代码目录生成（`dsh-work-dev-<目录摘要>`），同一台电脑上的多个 checkout 各有自己的容器和数据卷，但默认端口相同：第二个 checkout 运行时会提示端口被占用，在它的 `.env` 中给 `DSH_WORK_DATABASE_URL` 换一个端口即可。改用自己的数据库时删除 `DSH_WORK_DEV_POSTGRES`。拉取固定摘要的 PostgreSQL 镜像太慢时，可在 `.env` 设置 `DSH_WORK_DEV_POSTGRES_IMAGE` 改用本机已有的 PostgreSQL 17 镜像。开发数据卷只在首次创建时设置密码，删除 `.env` 重新生成后会认证失败，脚本会提示恢复原地址或删除本目录的数据卷。`DSH_RUNTIME_HOME` 写相对路径时与服务端一样相对 `server/` 目录解析，建议写绝对路径。

手动配置步骤：

1. 准备独立的开发 PostgreSQL 数据库。
2. 若没有 `.env`，从 [配置模板](../../.env.example) 创建；已有配置只修改所需字段。设置实际 `DSH_WORK_DATABASE_URL`。
3. 按 [Runtime 指南](../release/dsh-runtime-delivery.md) 配置独立 DSH checkout、精确版本与模型凭据；模板里的开发电脑路径需替换。
4. 不设置 `DSH_WORK_AUTH_MODE`。按 [独立登录指南](../release/local-authentication.md) 初始化首个管理员账号。
5. 执行 `pnpm dev:all`，默认入口为员工端 `http://localhost:4174/workbench`、管理端 `http://localhost:4180/overview`、后端 `http://localhost:4190/health`。服务启动会自动运行 SQL 迁移并预检 DSH/Python；执行能力故障隔离见 [内部契约](internal-ports.md#执行能力故障隔离c9)；也可单独执行 `pnpm --filter @dsh-work/server db:migrate`。

使用 Bearer 认证的 MCP Connector 前，开发和生产都必须配置 `DSH_CREDENTIAL_MASTER_KEY`。执行 `openssl rand -base64 32` 生成 32 字节 Base64 密钥，并设置 `DSH_CREDENTIAL_MASTER_KEY_ID`（默认 `v1`）。密钥不进入 PostgreSQL 或 Git；数据库只保存 AES-256-GCM 密文、随机 nonce、认证标签和密钥版本。备份或恢复数据库时必须同时通过独立安全渠道备份或恢复对应主密钥，否则已有 Token 无法解密。

个人应用目录默认接受所有合法 `http:` / `https:` 地址（含本地 `.localhost` 与企业内网 HTTP 地址），无需额外环境开关；仅严格拒绝危险协议（如 `javascript:`、`data:`、`file:`、`ftp:`）、带账号密码（含空 `@`）、空主机名、空白/控制字符与超长地址或片段，服务端永不向应用地址发起网络请求（零 SSRF）。

本地完整模式与生产部署使用两套环境文件，且允许 DSH Runtime 目标不同：

- 本地开发使用仓库根目录 `.env`，默认对应 [`.env.example`](../../.env.example) 中的开发兼容 Runtime，可显式设置 `DSH_RUNTIME_COMPATIBILITY=legacy-0.1.1-rc.2`。
- 生产部署使用 `runtime.env`，从 [`deploy/runtime.env.example`](../../deploy/runtime.env.example) 复制，必须匹配生产主 Lock 的正式 Runtime，且 `DSH_RUNTIME_COMPATIBILITY` 必须保持未设置。

不要把生产 `runtime.env` 直接复制到本地，也不要把本地 `.env` 当作生产模板。两者的 DSH 路径、版本锁、认证入口和端口约束都不同。

冒烟测试身份不能证明生产权限正确。

## 自动化验证

统一质量入口是 `pnpm ci:check`（= `pnpm ci:static` + `pnpm ci:unit`），具体脚本以 [package.json](../../package.json)、[服务端脚本](../../server/package.json) 和 [CI 工作流](../../.github/workflows/ci.yml) 为准。CI 拆成四个并行 Job：`static`（部署配置、静态检查、类型、lint、构建）、`unit`（服务端与双前端单测）、`integration`（全部 PostgreSQL 集成套件，按文件分两台机器）、`browser`（P0 冒烟与 P1 浏览器旅程各分两台机器）。

服务端测试按文件名自动归类，不再需要逐个登记：`*.integration.test.ts` 属于集成测试，其余 `*.test.ts`（含 `server/config` 下的 `*.test.js`）属于单元测试。新增测试文件放对位置、用对后缀即可进入 CI；使用测试数据库的文件必须以 `.integration.test.ts` 结尾，`pnpm verify` 会检查。

服务启动读取的 `server/config` 文件（DSH 配置、执行脚本、内置 Skill、Agent 预置等，测试文件除外）必须随发布包交付：`pnpm verify` 检查 `scripts/release/build-release.sh` 已复制每个文件，打包收尾再由 `scripts/release/verify-release-bundle.mjs` 核验发布包，缺失即失败。新增配置目录时同步打包脚本。

接口不另外维护手写 OpenAPI 文档（只有本仓库两个前端调用，2026-11-28 删除），以路由代码与前端类型为准。单元测试 `server/src/http/route-registration.test.ts` 检查：`main.ts` 只经 `register*Routes` 注册接口（`/health*` 探针除外），所有接口都在 `/api/{admin,workbench}/v1` 或 `/auth` 下，每个管理端接口都登记了权限归属（未登记默认拒绝）。

| 改动范围 | 主要验证命令 |
| --- | --- |
| 完整本地质量门禁 | `pnpm ci:check` |
| 服务端单元测试（全部、按目录或文件） | `pnpm test:unit`、`pnpm test:unit src/modules/run`、`pnpm test:unit src/http/sse-reconnect.test.ts` |
| 服务端集成测试（全部、按目录或文件） | `pnpm test:integration`、`pnpm test:integration src/http`、`pnpm test:integration src/infrastructure/postgres/m5-capacity.integration.test.ts` |
| 文档、契约与架构 | `pnpm verify`、`pnpm check:architecture` |
| 类型、UI 与代码规范 | `pnpm typecheck`（含 `scripts/` 下的 TypeScript 脚本，见 `server/tsconfig.scripts.json`）、`pnpm lint` |
| 前端组件、Store 和 API 体验 | `pnpm test:m5:frontend`、`pnpm test:unit src/http` |
| Runtime 与模型治理 | `pnpm test:m1`、`pnpm test:unit src/modules/run src/modules/model` |
| 身份 | `pnpm test:unit src/modules/identity`、`pnpm test:integration src/modules/identity`；独立账号浏览器旅程运行 `pnpm exec playwright test --project=local-auth`，登录入口与员工授权列表运行 `pnpm exec playwright test --project=login-options` |
| 权限与安全 | `pnpm test:unit src/security config/dsh`、`pnpm test:integration src/infrastructure/postgres/m5-security-regression.integration.test.ts` |
| 故障与恢复 | `pnpm test:unit src/http/sse-reconnect.test.ts`、`pnpm test:integration src/infrastructure/postgres/m5-runtime-faults.integration.test.ts` |
| 容量 | `pnpm test:integration src/infrastructure/postgres/m5-capacity.integration.test.ts` |
| 执行容器（真实 Docker 与真实 DSH，opt-in，不进 CI） | `DSH_WORK_EXECUTION_E2E_IMAGE=<执行镜像引用> pnpm --filter @dsh-work/server test:execution-container:e2e`；需要 `DSH_RUNTIME_HOME`、本机 Docker 与 `DSH_WORK_TEST_DATABASE_URL`，镜像用[执行镜像工作流](../../.github/workflows/execution-image.yml)产出的引用（先按摘要拉取）。其中成果解析用例（2b-3）只需要镜像与 Docker。DSH 要求 Node 22.19+ 或 24+，更低版本会在建会话时报 `no adapter registered for provider` |
| 钉钉接入（DT-S1） | 钉钉开放平台测试替身覆盖的单元与集成测试随 `pnpm test:unit src/modules/identity`、`pnpm test:integration src/modules/identity` 运行（`dingtalk.test.ts`、`dingtalk-auth.integration.test.ts`、`dingtalk-admin.integration.test.ts`）。浏览器旅程 `pnpm exec playwright test --project=dingtalk`（P1，需要 `DSH_WORK_TEST_DATABASE_URL`）：夹具 `scripts/testing/dingtalk-browser.ts` 启动真实应用、可丢弃数据库与假钉钉 HTTP 服务，生产实现经 `DSH_WORK_DINGTALK_API_BASE_URL` 访问；钉钉容器用钉钉 User-Agent 与页面注入的 `window.dd` 模拟。本地手动预演可单独运行该夹具（`node --env-file-if-exists=.env --experimental-strip-types scripts/testing/dingtalk-browser.ts`，端口 4691/4681/4675 与 `playwright.config.ts` 中的 `dingtalk` 套件一致，账号见夹具）。这些都不能代替真实钉钉验收（验收目录 `DT-P2`）。本地接真实钉钉应用：在 `.env` 配置 `DSH_CREDENTIAL_MASTER_KEY` 后，在管理端“钉钉集成 › 应用配置”填写（`DSH_WORK_DINGTALK_*` 只作初始配置，见 `.env.example`）；钉钉客户端只能打开公网受信证书的地址 |
| 模型网关与路由生效（P1，受控 DSH） | opt-in，不进 CI：`pnpm --filter @dsh-work/server test:model-gateway:e2e`。需要 `.env` 的 `DSH_RUNTIME_HOME` 指向锁定版本的 DSH；真实 DSH 经平台模型网关调用本地记录请求的假上游（不连接真实厂商），覆盖路由生效、共享 settings.yaml 隔离、401/400/402 不重试、429 与 5xx 重试后分类、联网搜索经网关，以及工具目录探测与 MCP 连接检查不发出模型请求（探测用的默认 Provider 指向假上游，并以不经网关的正式执行作对照；只拦这一个 Provider）。升级 DSH 或修改每 Attempt patch、网关转发时必须跑 |
| 模型用量计量（MR-S3，P1，受控 DSH） | opt-in，不进 CI：`pnpm --filter @dsh-work/server test:model-usage:e2e`。需要 `.env` 的 `DSH_RUNTIME_HOME`、`DSH_WORK_EXECUTION_IMAGE`（已按摘要拉取）与回环地址的 `DSH_WORK_TEST_DATABASE_URL`；一次性库中经员工对话启动 Run，真实 DSH 经模型网关调用返回缓存用量的假上游，一次 503 重试加联网搜索时核对用量记录、“模型用量”执行明细与预算结算都等于网关记录之和，实际模型取厂商成功返回的请求；厂商 401 失败时核对一次失败请求、零 token 与预算结算；另核对 DeepSeek 官方路由的对话请求开启思考、`reasoning_effort` 为 `high`、输出上限以 `max_tokens` 发送 256,000（与 DSH 自带 DeepSeek 适配器一致）；另覆盖 MR-S2 的路由时机：停用默认路由后进行中 Attempt 的联网搜索与下一轮对话仍按固定路由放行并完成（之后新建的运行被拒绝），更换默认路由后重试的新 Attempt 使用新路由。执行容器启动检查会清扫遗留的 `dsh-exec-*` 容器，不要在本机服务有运行中的任务时执行。修改网关计量、用量写入、预算结算、路由解析时机或升级 DSH 时必须跑 |
| 读取网页（P1，受控 DSH） | opt-in，不进 CI：`pnpm --filter @dsh-work/server test:web-fetch:e2e`。需要 `.env` 的 `DSH_RUNTIME_HOME`、`DSH_WORK_EXECUTION_IMAGE`（已按摘要拉取）与回环地址的 `DSH_WORK_TEST_DATABASE_URL`；一次性库中开启联网搜索与读取网页的 AI 同事经员工对话运行，真实 DSH 经模型网关调用按脚本先搜索、再读取网址的假上游，核对搜索结果条目与员工消息中的网址交给 DSH 取页、只在搜索文字中的网址与含个人信息的网址被平台拒绝（原因不回显网址）。DSH 拒绝非公网地址，放行后的真实取页不在本层验证（读取网页方案第 7 节第 5 项）。执行容器启动检查会清扫遗留的 `dsh-exec-*` 容器，不要在本机服务有运行中的任务时执行。修改读取网页复核、搜索结果网址收集、工具策略或升级 DSH 时必须跑 |
| 企业知识库（WeKnora） | 测试替身覆盖的单元与集成测试随 `pnpm test:unit`、`pnpm test:integration` 运行。真实 WeKnora 契约测试（opt-in，不进 CI，升级 WeKnora、更换嵌入模型或启用重排序前必须跑）：在 `.env` 配置 `WEKNORA_CONTRACT_URL`、`WEKNORA_CONTRACT_API_KEY`（能力 `retrieve`、`ingest`、`manage_kbs`）、`WEKNORA_CONTRACT_EMBEDDING_MODEL_ID` 后执行 `cd server && node --env-file-if-exists=../.env --experimental-strip-types --test src/modules/knowledge/weknora-contract.test.ts`，含最低相关度校准用例，并断言平台新建的知识库没有摘要模型、检索响应带重排序结果。Key 须按上述三项能力单独创建，不要用全权限或带 `manage_models` 等多余能力的 Key，否则测不出能力不足。启用重排序后复核最低相关度前，先确认管理端健康状态的“最近重排序”不是降级。本机代理若把外部域名解析到 198.18.0.0/15 等虚拟 IP，WeKnora 的 SSRF 检查会拦截在线嵌入模型、文档解析失败，须把模型主机加入 WeKnora 的 `SSRF_WHITELIST` |
| MCP 员工个人授权（UA-S1，P1，受控 DSH） | opt-in，不进 CI：`pnpm --filter @dsh-work/server test:ua:e2e`。需要 `.env` 的 `DSH_RUNTIME_HOME`、`DSH_WORK_EXECUTION_IMAGE`（已按摘要拉取）与回环地址的 `DSH_WORK_TEST_DATABASE_URL`；一次性库中经员工对话、定时任务、主动任务与发布验证启动运行，真实 DSH 连接按员工 Token 返回各自数据的假 MCP 服务，核对两名员工各用自己的 Token、个人授权的服务全部工具可见而共享凭据的服务未确认的工具不可见、未授权与对方撤销时跳过并记录、检查通过后启动时被拒不让 Attempt 失败、响应较慢的服务在首个模型请求中就有工具、一直连不上时个人授权的跳过而共享凭据的使运行失败、项目空间与主动任务不加载、发布验证返回 `trial_only`。执行容器启动检查会清扫遗留的 `dsh-exec-*` 容器，不要在本机服务有运行中的任务时执行。修改个人授权解析、认证探测、工具策略、MCP 启动等待、每 Attempt patch 或升级 DSH 时必须跑 |
| 浏览器冒烟 | `pnpm exec playwright install chromium`、`pnpm test:e2e` |
| Agent 验证与发布（冻结、后台并行验证、判定、发布、回滚、重启收敛与车道容量；隔离 PostgreSQL） | `pnpm test:integration src/infrastructure/postgres/agent-release-governance.integration.test.ts` |
| Agent 独立执行身份 P1 浏览器集成 | `pnpm exec playwright test --project=agent-principal`（专用可丢弃 PostgreSQL 与受控服务，不并入 P0 冒烟） |
| 个人库 P1 浏览器 | `pnpm test:e2e:knowledge-personal`（一次性 PostgreSQL、两名员工与平台管理员、WeKnora 测试替身；不连接真实 DSH） |
| 对话输入 P1 浏览器 | `pnpm test:e2e:conversation-input`（一次性 PostgreSQL、合成 Runtime、真实提示词增强 HTTP/系统 Run 与真实语音状态/上传路由 + 假 ASR；不连接真实 DSH） |
| 提示词增强真实 DSH P2 | **人工、发布前、仅受控验收环境 opt-in；当前没有自动故障注入命令。** 启动真实应用（隔离验收 PostgreSQL、真实 DSH Lock/Adapter 与模型），从个人对话执行一次增强并记录 Enhancement/Run/Attempt/DSH 版本；再分别在 `pending` 排队期停止服务超过 90 秒，以及在 `running` 时终止 Worker 或重启服务。恢复后等待启动/30 秒周期收敛，核对业务记录为稳定 `failed`（队列超时、Attempt 已失败或 Run 已终止）、槽位已释放且迟到事件不能改写终态，再执行一个新增强确认只产生一个逻辑在途。该人工演练会中断真实进程，只能在无其他任务的隔离环境执行；P1 合成 Runtime、服务集成测试和正常真实 DSH 成功用例均不能替代本故障验收。证据入口见验收目录 `EX-ENHANCE-P2`。 |
| Agent 定义与默认工具、MCP 范围 | `pnpm test:unit src/modules/agent src/modules/tool`、`pnpm test:integration src/infrastructure/postgres/agent-release-governance.integration.test.ts`、`pnpm test:mcp:integration`、`pnpm exec playwright test --project=agent-capabilities`（后者使用专用可丢弃 PostgreSQL 与合成 MCP） |

`pnpm verify` 运行全部静态检查，`pnpm verify --help` 列出分组，也可用 `pnpm verify contracts runtime` 选择范围。

历史 `verify:m*` 命令已替换为这个入口；函数名、页面文案等重复字符串校验由对应行为测试覆盖。里程碑与评审批次的具名测试命令（`test:m4:*`、`test:m5:*`、`test:review:*` 等）已于 2026-11-29 删除，针对性运行改用 `pnpm test:unit <目录或文件>`、`pnpm test:integration <目录或文件>`；只保留 PF-07 能力矩阵引用的 `test:m1`、`test:m2:integration`、`test:m3:integration`、`test:mcp:integration`、`test:pf05:integration`、`test:e2e:mcp-admin`。CI 统一使用按文件名归类的 `test:unit` 与 `test:integration`，不再逐个登记。静态检查不代表行为测试成功；`pnpm test:scripts` 验证检查器的拒绝场景和探针流程，不连接数据库或真实模型。

### scripts 目录约定

| 位置 | 职责 |
| --- | --- |
| `verify.mjs`、`checks/` | 统一静态校验入口及分组规则 |
| `check-architecture.mjs`、`check-secrets.mjs` | 架构边界、凭据扫描，作为独立 lint / CI 检查 |
| `runtime/` | 统一 ACP 探针与模拟测试；使用 `pnpm probe --help` 查看六种模式 |
| `ci/` | 部署检查入口和发布安全、Watcher 回归测试 |
| `release/` | 构建发布包与生成 Manifest |
| `deploy/` | 预检、发布、回滚、备份恢复、证书、网络端点和 launchd 管理 |

按功能维护脚本，不再随里程碑新增 `verify-mN` 文件。发布与部署命令仍由 [部署手册](../release/mac-mini-deployment-runbook.md) 统一说明。`render-endpoint-compose.sh` 负责加载环境并验证 Compose，`.mjs` 负责生成配置；证书签发统一使用 `issue-intranet-certificate.sh`。

PostgreSQL 集成测试必须使用专用可丢弃测试库，禁止使用开发业务库或生产库。测试脚本统一经 `--env-file-if-exists=../.env` 读取 `.env` 中的 `DSH_WORK_TEST_DATABASE_URL`（本地指向 `dsh-work-postgres-local` 的 `postgres` 维护库即可，各套件自建一次性库）；也可在命令行显式覆盖：

```bash
DSH_WORK_TEST_DATABASE_URL='postgres://<test-user>:<test-password>@127.0.0.1:5432/dsh_work_test' pnpm test:integration src/modules/identity
```

`pnpm test:integration [目录...]` 与其他 `test:*:integration` 使用同一测试变量，按修改模块选择；集成测试逐个文件串行执行。CI 用 `pnpm test:integration --shard=<序号>/<总数>` 把文件分到多台机器：按各文件的用例数（加 1 计建库开销）贪心分配，每个文件只在一个分片运行。`pnpm ci:check` 不包含 PostgreSQL 集成测试和浏览器 E2E；GitHub Actions 在 `integration` 与 `browser` 两个 Job 中各自启动 PostgreSQL Service 运行它们。全部浏览器套件写在一份 [playwright.config.ts](../../playwright.config.ts) 里，每个套件是一个 Playwright project（`p0` 与各 P1 套件），各有自己的后端、Vite 与可丢弃数据库、端口互不重叠；`browser` Job 分四台机器：`p0` 用 Playwright 分片在两台机器上运行 `pnpm test:e2e --shard=1/2` 与 `--shard=2/2`（按测试文件切分，每台各起一份冒烟服务与 Vite，套件内仍串行）；`p1` 按耗时分两组，`pnpm test:e2e:p1:workbench`（个人工作台、团队空间、自动化）与 `pnpm test:e2e:p1:admin`（本地账号、登录选项、钉钉、MCP 与 Agent 管理、Skill 审核）各一台，两组合起来等于本地的 `pnpm test:e2e:p1`；组内套件之间在不同 worker 上并行（CI 最多 3 个），套件内部仍串行；本地一次跑完全部套件用 `pnpm test:e2e:all`。本地单跑一个套件用 `pnpm exec playwright test --project=<套件> [spec]`；配置只启动 `--project` 选中套件的服务，不带 `--project` 时启动全部（P1 套件需要 `DSH_WORK_TEST_DATABASE_URL`）。新增套件时在 `suites` 中加一项并选未占用的端口，`scripts/testing/playwright-p0-config.test.mjs` 会检查端口不重叠。`browser` Job 中任一套件失败时，上传制品 `browser-test-results-<p0-<矩阵序号>|p1-<workbench|admin>>-<重跑序号>`（取 `github.run_attempt`，首次运行为 1），保留 14 天。失败用例的 trace 与截图在 `test-results/` 下，目录名带套件名后缀；`playwright-report/` 是该机器上全部套件的 HTML 报告，可按 project 筛选。失败摘要看 Job 日志。下载后先解压，再用 `pnpm exec playwright show-trace <trace.zip>` 查看点击前后的页面、网络请求与控制台。偶发失败先看 trace，再决定修复还是重跑。仓库是公开的，制品在保留期内任何登录 GitHub 的用户都能下载，trace 含完整的请求与响应；因此 `browser` Job 只能使用测试夹具数据，不得引入真实密钥。

`patches/postgres@3.4.9.patch` 修正 postgres.js 在数据库断线时让进程退出、可能把事务后半段单独提交、等待中的 `reserve()` 不再返回、保留连接超过使用寿命后归还却不关闭（停机时 `end()` 一直等）的缺陷（前两项见上游 [#1248](https://github.com/porsager/postgres/issues/1248)，4.0.0 起修复）。升级 postgres 或修改补丁时必须跑 `pnpm test:integration src/infrastructure/postgres/database-connection-loss.integration.test.ts`；升到 4.x 后删除补丁，保留该测试。

PF-03 MCP Connector 治理使用 `pnpm test:mcp:integration`，在一次性数据库中验证平台生成标识、Bearer Token 加密存储/运行时解析/轮换、整体发现、按 Agent 选定解析、能力变更待确认与确认后摘要变化、取消租户容量上限、逐调用审计以及停用和删除门禁，以及员工个人 Token 的 Connector 按运行场景固定、Worker 启动时按员工解析与认证探测（本地假 MCP 服务）、跳过记录、删除 Connector 与停用员工时作废授权；该命令使用合成 Runtime，不替代真实 Streamable HTTP MCP 与目标 DSH 的 P2 验收。


PF-07 使用 `pnpm test:pf07:matrix` 校验版本化能力矩阵，`pnpm test:pf07:p1` 执行门禁内能力（PF-01、PF-02、PF-03、PF-05）的隔离 PostgreSQL 服务回归；真实环境证据与门禁按 [PF-07 验收手册](pf07-platform-acceptance.md) 单独记录。矩阵静态检查或 P1 绿灯不表示 P2 通过，PF-07 通过也不代表任何目标环境已验收。PF-04 持久化等待不属于 PF-07，它的集成套件（`pnpm test:integration src/infrastructure/postgres/pf04-persistent-wait.integration.test.ts`，CI 经 `pnpm test:integration` 运行）只作代码回归。

默认 `pnpm test:e2e` 始终新建上述 P0 冒烟服务，不连接开发数据库，也不复用已登录的开发实例。数据库和真实权限旅程使用各自的 `test:e2e:*` P1 配置与专用可丢弃测试库；P0 通过不表示真实 DSH 验收通过。HTTP/登录测试需要临时监听本机端口；`listen EPERM` 表示执行环境限制，应在允许本地监听的环境重跑。

## 必测场景与数据

[mvp-fixtures.json](fixtures/mvp-fixtures.json) 保存合成角色、空间、业务记录、知识和文件元数据，不能视为真实企业接口。服务端种子与前端原型 ID 以各自代码为准，不假定 fixture 已自动导入所有环境。

- 个人空间与团队空间的会话、文件和成果访问；非成员、跨用户及跨数据范围访问拒绝。
- Agent、Skill 测试后发布、版本锁定与回滚；内置工具采用代码注册表的显式清单，Skill 只能引用 Agent 可装配的工具，不能间接扩大工具范围；Runtime 紧急停用即时生效。
- 文件上传、解析、Run 关联、来源与成果版本、下载鉴权；路径穿越、伪造签名和超限文件拒绝。
- 取消、超时、Worker 崩溃、模型/Tool/网络故障；幂等请求不重复执行，只有失败 Run 可重试并生成新 Attempt。
- 执行期间数据库断线或短暂停止：进程不退出，恢复后补写终态，Run 不停在“运行中”（`run-settlement-connection-loss.integration.test.ts`）。
- 服务重启后活动 Attempt 失败收敛、排队任务恢复；SSE 使用 `Last-Event-ID` 重放，旧 Attempt 事件不能覆盖当前重试状态。
- 审计脱敏、凭据隔离、DSH 子进程环境白名单、权限变化即时生效。
- MCP Connector 按 Agent Version 的 `selected` 或 `none`（默认）范围装配；新增或 Schema 变化的 Tool 确认前不可调用；旧摘要 Attempt、停用或删除连接在后续调用复核时拒绝，实际 Tool 调用可追溯且凭据不进入 Manifest/Patch。
- 容量测试覆盖 1/3/5 并发与 50 Run 排队，记录受理/完成延迟、CPU、RSS、磁盘和失败率。模拟 Runtime 跑分不能推导真实模型吞吐或生产并发。
- 运行耗时基线：`pnpm report:run-timings`（读取 `DSH_WORK_DATABASE_URL`，只读）按阶段输出样本量、缺失数、p50/p95/最大值与失败率；`--since/--until` 限定时间，`--purpose` 选择员工运行、自动任务、摘要运行或全部，`--json` 输出原始汇总。

测试时间用带时区 ISO 8601，业务 ID 尽量稳定；不提交真实员工、业务正文、凭据或敏感二进制附件。真实模型探针及升级验证命令统一见 Runtime 指南。

跨空间输入、执行前复核和试运行证据隔离的规则见[功能规则](feature-rules.md#1-跨功能约束)，回归入口为 `pnpm test:unit` 与 `pnpm test:integration`（后者需要 `DSH_WORK_TEST_DATABASE_URL`）。

## 发布与业务验收条件

自动化通过只证明相应工程范围。项目当前只做功能开发与本机验证，不跟踪目标环境验收；日后恢复目标环境上线时，每个环境需提供以下验收证据，不沿用历史报告的“已完成”状态：

| 领域 | 必须验证 |
| --- | --- |
| 账号与登录 | 首位管理员初始化、至少两名管理员、员工首次改密、停用与本地收权立即生效、钉钉容器内免登与绑定 |
| 企业连接器与知识 | 真实只读接口、Owner、Schema、权限过滤、版本/生效时间、来源引用；合成知识不能替代 |
| 文件与数据出口 | 企业级恶意文件扫描、正式存储、数据分级、模型出口、保留和清理规则 |
| 生产容量 | 目标硬件上的真实模型、20 MB 文件并发、长对话、真实 Connector 延迟；重新确定并发和超时 |
| 网络与运行故障 | 真实断网、代理/Provider 故障、Worker 与服务重启、宿主机恢复；故障注入单测不替代现场演练 |
| 运维 | TLS、密钥、磁盘/证书告警、异机备份与恢复、应用回滚兼容性、RTO/RPO 和维护窗口 |

主分支要求 CI 的四个 Job（Static checks and build、Unit tests、PostgreSQL integration tests、Browser tests；后两个是矩阵 Job，检查名带分片后缀，如 `Browser tests (p0 1/2)`、`Browser tests (p1 admin)`，每个分片都须成功）全部成功，人工发布按同一组检查放行。普通 push 只运行 CI；人工发布、Release watcher、首次安装及回滚统一按 [部署手册](../release/mac-mini-deployment-runbook.md) 执行。已发布 Release、主分支 CI 成功和远端部署完成是三个独立事实。

### 个人工作闭环增量

规则见[功能规则第 2 节](feature-rules.md#2-个人工作区与内容)。运行 `pnpm test:integration src/infrastructure/postgres`（`review-b3`～`review-b5`、`review-d12` 与 `review-batch3-closure` 几个文件）；浏览器分别运行 `pnpm test:e2e` 与带专用测试库的 `pnpm exec playwright test --project=personal`。项目空间 P1 旅程运行 `pnpm exec playwright test --project=project-space`（专用可丢弃 PostgreSQL + 合成 Runtime）。浏览器受策略阻塞时必须记录失败，不得换成 Mock 页面后声称通过。个人库 P1 运行 `pnpm test:e2e:knowledge-personal`（一次性 PostgreSQL + WeKnora 测试替身）。提示词增强 P1 运行 `pnpm test:e2e:conversation-input`（一次性 PostgreSQL + 合成 Runtime）。

### 本地重排序 sidecar 候选（R07）

`pnpm test:reranker` 使用 Python 3 标准库和可终止的合成子进程验证忙拒绝、超时、断开、崩溃、连接上限与冷启动失败，纳入 `pnpm ci:unit`；不加载模型或访问业务库。真实 Qwen3 模型与生产切换仍为 opt-in，见 [候选说明](../../scripts/knowledge/reranker/README.md)。发布只交付候选脚本，不自动启用 sidecar。

本机 Node 26.8.1 的默认宿主 `localStorage` getter 在未提供存储文件时返回 undefined，会遮蔽 happy-dom 的浏览器实现，导致既有 UI 模式测试失败。本轮独立复现并验证：仅在运行测试时使用 `NODE_OPTIONS=--no-experimental-webstorage pnpm ci:unit` 可让 happy-dom 正常提供 Storage；不修改业务实现、断言或生产环境。CI 仍使用工作流固定的 Node 22.19。
