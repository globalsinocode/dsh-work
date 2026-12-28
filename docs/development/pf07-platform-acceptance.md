# PF-07 平台能力验收与运行手册

**矩阵版本：** `agent-platform-capabilities/v2`，代码基线 `3217cbb`。矩阵在 [agent-platform-capabilities.v2.json](agent-platform-capabilities.v2.json)；基线只是能力实现的起点，实际验收必须填写参考环境运行的精确提交和版本。门禁内的五项能力包括无 Session 任务、外部动作回执、累计预算、MCP 和受控记忆（Agent 委派已于 2026-10-16 删除）。持久化等待于 2026-11-09 移出门禁，2026-11-23 决定不再作为门禁能力（见矩阵 `removed` 与下文）。Token/成本硬预算、MCP Resources/Prompts/stdio、原 ACP Session 恢复、持久化等待及通用外部异步写连接器仍不在可发布能力之列。

## 门禁范围

PF-07 是**平台能力门禁**，在受控的参考环境中证明能力实现与真实 Run/Attempt → Runtime Adapter → DSH 链路相符。参考环境是本机专用一次性数据库，使用真实 DSH 和模型、真实登录账号及批准的测试连接，可以安全地做故障注入和撤权。

**PF-07 通过只代表本机参考环境。** 项目当前只做功能开发与本机验证，不跟踪 Mac mini、生产环境和企业 MCP 等目标环境的部署验收；目标环境的结果也不能替代 PF-07 场景。

## 分层执行

1. **P0 契约：** 在代码版本固定后运行 `pnpm test:pf07:matrix`、`pnpm test:m1` 和 `pnpm test:unit`（2026-11-29 前为已删除的 `test:review:unit`，它是 `test:unit` 的子集）。矩阵检查确保能力有 P0/P1 命令和 P2 场景；它不运行能力测试。
2. **P1 服务：** 只用专用可丢弃 PostgreSQL 运行 `pnpm test:pf07:p1`。MCP 管理的 P1 浏览器旅程另运行 `pnpm test:e2e:mcp-admin`；个人任务与记忆的前端旅程按 [TEST-CATALOG](../../e2e/TEST-CATALOG.md) 选用现有 P0/P1 套件。记录每条命令、提交、运行环境、退出结果和失败日志引用。CI 执行全部服务集成套件（含 PF-04 的代码回归）；浏览器套件按对应配置单独执行。
3. **P2 真实链路：** 先固定参考环境、代码提交、登录身份、DSH Lock、Adapter、模型和批准连接。按矩阵逐场景执行真实 Run/Attempt，记录操作回执、审计/成果引用以及故障和撤权后的拒绝结果。MCP 及记忆的具体动作见验收目录的 `PF-MCP-P2`（[管理端与平台](../../e2e/catalog/admin-platform.md)）与 `PF-MEMORY-P2`（[Agent](../../e2e/catalog/agents.md)）；`PF-WAIT-P2` 不属于本门禁。无 Session、外部动作和预算按矩阵场景逐项执行。

## P2 记录与发布门禁

运行 `node scripts/acceptance/pf07.mjs --template > /tmp/pf07-evidence.json` 生成待填写记录；在受控位置填入每个场景的真实 `runIds`、`attemptIds`、`evidenceRefs`、结论，以及代码/部署版本、环境、时间、身份、DSH/Adapter/模型、批准能力、限制与验收人。引用应指向受控审计、测试报告或脱敏成果，不能粘贴 Token、凭据、敏感原文。不同环境或代码版本分别留记录；有影响执行语义的变更后重跑受影响场景。**不要直接将模板状态改成 `verified` 来代替实际验收。**

`node scripts/acceptance/pf07.mjs /path/to/pf07-evidence.json` 只检查字段、能力和场景完整性；验收人仍须逐项打开引用，核实真实身份、目标服务、Run/Attempt、动作效果和撤权/故障结果后签署结论。P0、P1、P2 在同一代码版本均通过且所有适用场景被复核，才算通过 PF-07；影响执行语义的变更后重跑受影响场景。某能力未使用时可以在具体 Agent 的发布范围中排除它，不能在平台整体 P2 记录里伪造通过。

**当前证据状态：** PF-01～PF-05 代码级记录已存在。2026-09-23 的双账号隔离环境进度记录了真实 OIDC 的 MCP 写入、审计与回执，以及私人受控记忆的发布、检索和撤回；另一账号的实际 Run、审批与预算等场景仍未完成，不能当作全量 P2。较早的本地真实链路核对使用现有开发库和单身份，也不能代替专用环境验收。此前 P2 只有口头结论，未提供版本、身份、环境和 Run/Attempt 等原始记录；它发生在当前平台能力形成之前，不能作为 PF-07 的 P2 证据。2026-09-14 的真实 DSH 验收使用合成身份，也早于 PF-01～PF-06。PF-07 应按当前代码版本逐场景执行并留证，上述记录均不构成门禁通过；最新结论见下文。

2026-12-08 在 `52b68bc` 全量重跑后，19 个 P2 场景的结果未经验收人逐项确认；2026-12-25 验收人决定结项，不再跟踪，该轮不标记 `verified`，也不能作为通过依据。该轮查出平台写操作（`task_operations`）仍为 `accepted`，或已由管理员核对为已生效时，通用重试仍被受理；2026-12-25 已修复，两种情况都拦截，与 MCP 调用一致（集成测试覆盖，未用真实 DSH 复测）。修复前已核对的记录没有标记，不在拦截范围。

2026-11-09 在本机专用一次性数据库（`115888e`，真实 DSH `0.1.2-rc.1`、DeepSeek `deepseek-v4-pro`、本地独立账号，非 OIDC）执行一轮：P0（`pnpm test:pf07:matrix`、`pnpm test:m1`、`pnpm test:review:unit`）与 P1（`pnpm test:pf07:p1`（当时 `test:pf07:p1` 含 PF-04 集成套件，2026-11-23 起不含）、`pnpm test:e2e:mcp-admin`）通过，`test:m1` 首次有 4 个真实 Docker 用例因缺镜像跳过，拉取 `python:3.12-slim` 后重跑 209 个用例全部通过。该轮执行时矩阵共 25 个场景；其中 5 个随后移出门禁，`real-oidc-task` 已从矩阵删除（AI Hub/OIDC 登录已删除，未验证），门禁内现为 19 个。验收人（max）已确认全部 19 个（其中 4 个在同一运行代码的第二个专用一次性库补测）；证据记录已由验收人标记 `verified`，PF-07 平台能力门禁在参考环境通过，分类如下。证据只代表该本机环境，不代表 Mac mini 或生产部署，记录保存在 Git 工作区外的受控位置。

| 分类 | 数量 | 场景 |
|---|---|---|
| 验收人已确认（本地账号） | 15 | `session-neutral-task`：`real-dsh-task-result`、`revocation`、`runtime-failure`；`external-action`：`accepted-receipt`、`duplicate-delivery`；`cumulative-budget`：全部 4 项；`mcp-connector`：`real-discovery-and-call`、`credential-failure`、`catalog-change`、`disable-and-delete`；`controlled-memory`：`real-recall`、`version-isolation` |
| 验收人已确认（补测，本地账号） | 4 | `mcp-connector/secret-boundary`；`external-action`：`unknown-reconciliation`、`revocation`；`controlled-memory/identity-and-role-change` |
| 已移出门禁（未通过，不计入；2026-11-23 起从矩阵删除） | 5 | `persistent-wait`：全部 4 项；`controlled-memory/revocation-while-waiting` |

**移出门禁的原因：** 真实 Agent 的 `approvalMode` 固定为 `never`（[postgres-agent-service.ts](../../server/src/modules/agent/postgres-agent-service.ts)），真实 Run 进不了持久化等待，当前也没有需要人工审批的业务动作。这些场景没有通过，只是不再属于本门禁。

**2026-11-23 决定移出 PF-07：** 原依据是外部业务应用凭调用上下文授权写入；2026-12-10 取消调用上下文（[MCP 员工个人授权方案](../design/mcp-user-authorization-plan.md) UA-S0）后改为：需要按员工权限判断写入的应用改用员工个人授权，由提供方按员工自己的凭据判断，共享凭据的 Connector 写入以该凭据的权限为准。平台不设写入准入，看不到近期需要人工审批的业务动作，因此持久化等待不再以“恢复条件”挂在门禁上。矩阵把这 5 个场景记入 `removed`，`pnpm test:pf07:p1` 不再包含 PF-04 集成套件（CI 的 `pnpm test:integration` 仍运行它，作为代码回归）。PF-04 代码保留但不是可发布能力，不得开放给 Agent 发布；出现需要人工审批的业务动作时重新设计，并作为新能力进入门禁，在该版本重跑 P0、P1、P2。

**受控记忆口径：** 员工端受控记忆已按产品决定移除（`MEMORY-EMPLOYEE-REMOVAL`），经验由管理员审核后按组织可见发布。`identity-and-role-change` 按现行模型验收：其他 Agent 不召回；Agent 岗位角色变化、来源员工停用、经验版本停用后不再使用；员工失去工作台权限时拒绝运行。

**拒绝类场景：** `mcp-connector/credential-failure` 与 `session-neutral-task/revocation` 在创建 Run 之前拒绝，“没有 Run”正是要验证的结果。矩阵用 `p2RejectedBeforeRun` 显式列出这类场景，它们可以不填 Run/Attempt，但仍须有通过结论和 traceId、execution 等证据引用；其他场景仍必须有 Run/Attempt。

**后续修复后的重跑：** `115888e` 之后合入了连接器健康说明修复（#104）、MCP 中断审计修复（#105）和结果未知的显示与对账（#106）。2026-11-09 在 `46951ba` 对应代码上补跑：P0（`pnpm test:pf07:matrix`、`pnpm test:m1`、`pnpm test:review:unit`）与 P1（`pnpm test:pf07:p1`（当时 `test:pf07:p1` 含 PF-04 集成套件，2026-11-23 起不含）、`pnpm test:e2e:mcp-admin`）全部通过，`test:m1` 无跳过；`mcp-connector` 的 5 个 P2 场景在 `40d9fdb`（与 `46951ba` 内容相同）的本机专用一次性库上重跑并经验收人确认通过，环境为真实 DSH `0.1.2-rc.1`、DeepSeek `deepseek-v4-pro`、本地独立账号（非 OIDC）。

**管理端调用对账上线后的重跑：** 2026-11-09 合入管理端调用对账页（#108）后，在 `66c3f69` 的本机专用一次性库上重跑 `mcp-connector` 的 5 个 P2 场景（真实 DSH、DeepSeek `deepseek-v4-pro` 路由、本地独立账号、靶场 MCP），并验证对账流程：结果未知时拦截重试、登记已生效后继续拦截、登记未生效后可重试、依据为空白时不能提交。验收人（max）已确认，重跑记录标记 `verified`。限制：对账页由验收人按文字记录确认，未亲眼查看，也未保留截图；“登记未生效”是模拟结论（靶场回执实际存在）；只读管理员和并发冲突未测；此轮未重跑 P0、P1 和其余场景。此轮发现的“点停止后页面跳回执行中”已由 #109（`bf631f6`）修复，修复在合并前的分支上用真实 DSH 复测通过，约 250 毫秒的重试竞态仅有单元测试覆盖，合并后的 `main` 未再跑真实链路。

**记录与基准：** 重跑记录单独保存在 Git 工作区外，只含受影响能力，不修改 `115888e` 的 `verified` 记录，也不用 `pf07.mjs` 校验（该脚本校验完整矩阵）。PF-07 的全量结论仍绑定 `115888e`，其后的代码差异以重跑记录补充。

**其余 14 个场景的影响评估：** `115888e..46951ba` 的运行时改动都限定在 MCP 调用的审计判定、步骤状态和未知结果对账上；其余 14 个场景不依赖这些路径（预算的取消与恢复使用无 MCP 的 Agent，外部动作按平台写工具验收），无需重跑。这是基于代码差异的评估，不是这些场景的实测。

**修复验证（不属于矩阵场景）：** 工程验证，未经验收人签署。均使用真实 DSH 和靶场：`5f6f431` 上覆盖了执行中取消、Run 超时和单次调用超时时审计记为未知，重试被拦；`40d9fdb` 上覆盖了取消后的步骤事件和管理员对账后放行。

**外部动作口径：** `external-action` 按平台写工具的 Task Operation（`task_operations`）验收；MCP 调用不产生 Operation，其回执与 `mcp_invocation_audits` 归入 `mcp-connector`。

## 可丢弃 MCP 写动作靶场

`pnpm test:pf07:fixture` 检查本地 Streamable HTTP MCP 的 Bearer 拒绝、工具清单、幂等写入、冲突与超时后权威回执；这一层只验证测试靶场自身。`pnpm probe:pf07:mcp` 从 `.env` 解析当前锁定的真实 DSH，临时启动仅监听 `127.0.0.1` 的靶场，执行发现及一次真实模型驱动的 MCP 写入和回执查询，最后销毁靶场与 Attempt 工作目录。脚本只输出工具名、临时 Run/Attempt ID、回执 ID 和脱敏调用结果，不输出临时 Bearer Token。

`pnpm probe:pf07:mcp:platform` 在 `DSH_WORK_TEST_DATABASE_URL` 指向的本地 PostgreSQL 维护实例中自建、迁移并销毁一次性数据库。它使用合成用户与真实平台服务登记、加密存储、解析 MCP；经真实 Run/Attempt → DSH 验证 Agent Version 的 `selected`、`none` 范围：写入和查询外部回执、审计实际 MCP 调用、排除未选 Connector，并用默认文件工具生成可从 Artifact 存储读取的文件。随后验证错误凭据、工具清单新增须确认、停用、删除、选定连接失效时拒绝新 Attempt，以及 Manifest 不含密钥。脚本的外部工具审批回调固定为测试允许，且会销毁数据库、文件和测试回执；这是隔离的工程回归，不能作为真实账号身份、人工审批或可事后查询的 P2 记录。命令只接受回环 PostgreSQL，禁止指向开发业务库或生产库。DSH 与生产一致经执行容器运行（执行隔离方案 4.9，与服务共用启动检查）：须设置 `DSH_WORK_EXECUTION_IMAGE` 指向本机已拉取、按摘要锁定的执行镜像，检查失败时探针直接失败、不回到宿主执行；启动检查会清扫遗留的 `dsh-exec-*` 容器，不要在本机服务有运行中的 Agent 任务时执行。

单独长时间运行靶场时，先在 Git 工作区外建立权限为 `0600` 的 Token 文件，设置 `PF07_MCP_TEST_TOKEN_FILE`，再运行 `node scripts/acceptance/pf07-mcp-fixture.mjs`；可设置 `PF07_MCP_TEST_PORT` 固定回环端口、`PF07_MCP_RECEIPTS_PATH` 保存权威写入 JSONL，以及 `PF07_MCP_CATALOG_VERSION=2` 模拟新增工具。不要把 Token 或回执文件提交到仓库。完成后停止服务，并清理一次性连接器、数据库和记录。

直接的 DSH Adapter 探针绕过了 dsh-work 的 Connector 数据库、加密存储、当前授权复核及持久化 Run/Attempt；隔离数据库探针虽补齐了这些链路，但使用合成身份与测试审批。因此**不能**把它们记录为矩阵中 `real-discovery-and-call` 的完整 P2 通过。P2 仍需在专用可丢弃数据库中通过管理端登记该靶场，使用真实登录身份创建 Run，由平台解析 Connector 并检查保留的 `mcp_invocation_audits` 与靶场回执；再在相同代码版本上执行凭据错误、清单漂移、停用删除和密钥边界等矩阵场景。外部动作的受理回执按平台写工具的 Task Operation 单独验收。
