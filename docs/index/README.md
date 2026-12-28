# 文档导航

`docs/` 只保留对后续开发和上线仍有约束或参考价值的文档，分四类：`index`、`development`（架构、规范、契约与开发测试）、`design`（数据模型和进行中的方案）、`release`（身份接入、Runtime 与部署）。已完成的批次记录、交接快照、评审证据、一次性人工验收清单和已并入规范的实施方案不在工作树中保留，需要时从 Git 历史查阅。

| 阅读目的 | 文档 |
| --- | --- |
| 了解产品与仓库 | [项目入口](../../README.md) |
| 开发约束与统一 Agent 执行要求 | [项目工作规范](../../AGENTS.md) |
| 启动开发、选择测试、准备验收 | [开发与测试](../development/development.md) |
| 理解业务、权限、系统边界和未完成事项 | [架构总览](../development/overview.md) |
| 修改模块接口与事件 | [内部端口与契约](../development/internal-ports.md) |
| 理解数据关系与迁移约束 | [数据模型](../design/data-model.md) |
| 项目空间、个人内容、管理助手、Skill、定时任务、验证发布等产品与安全规则 | [功能规则](../development/feature-rules.md) |
| DT-S1 账号绑定与钉钉内免登已实施到代码级，真实钉钉验收（P2）未做，2026-12-25 结项；DT-S2 工作通知与群组提醒未实施 | [钉钉接入方案](../design/dingtalk-integration-plan.md) |
| M0、v0.1、内部分发已合并，待部署内测：Android App 混合架构（Compose 高频页 + WebView 员工端）、当前进度、里程碑与待确认事项 | [移动端方案（Android 优先）](../design/android-app-plan.md) |
| 已实施（android-v0.1.0 已发布），正式服务器未部署：Android 固定签名发布、员工端下载页、App 内更新 | [Android 内部分发](../design/android-distribution.md) |
| 已实现（EG-S1、EG-S2），Linux Docker 与本机 Ferry 完整流程 2026-12-25 结项，未实际验收：执行容器经平台出站代理访问出站白名单中的企业内部服务 | [执行容器出站白名单方案](../design/execution-egress-allowlist-plan.md) |
| UA1～UA22 已确认，UA-S0～UA-S2 均已实现（迁移 0176、0177、0180），本机真实 DSH 已验证 GitHub（不支持自动注册），支持自动注册的 OAuth 提供方未验证，2026-12-25 结项；连接器编辑（UA19～UA21，只改名称与说明）UA-S3 已实现；内网 OAuth 允许 HTTP 的部署开关（UA22）UA-S4 已实现：MCP Connector 员工个人授权（个人 Token、OAuth） | [MCP 员工个人授权方案](../design/mcp-user-authorization-plan.md) |
| 平台基线真实验收（PF-07） | [PF-07 验收手册](../development/pf07-platform-acceptance.md) |
| 进行中：执行观测、上下文延续与性能 | [Runtime 执行架构渐进优化方案](../design/runtime-execution-optimization-plan.md) |
| 项目空间产品决策与切片背景（S0～S6、2026-12 改进与 TK-S1～TK-S3 已实现；现行规则以功能规则为准；本机真实 DSH 验收已执行，钉钉真机与定时长时间运行 2026-12-25 结项，未实际验收） | [项目空间方案](../design/project-space-plan.md) |
| 已实现（CD1～CD9，迁移 0190）：对话删除（单聊按轮删除、删除与 AI 同事的全部对话、群聊从列表移除） | [对话删除方案](../design/chat-delete-plan.md) |
| 已实现（迁移 0182）：员工端流式语音输入（云端 ASR，音频不经数据防护、识别文字回填后由员工手动发送、总开关默认开启） | [语音输入方案](../design/voice-input-plan.md) |
| 方案已确认（FP-1～FP-5），FP-S0、FP-S1a 已实现，FP-S1b 已实现，FP-S2 不做，FP-S3（扫描件识别）已实现：上传附件统一到容器解析（修复中文 PDF 读不对、大表格取样、长文档截取） | [附件解析方案](../design/attachment-parsing-plan.md) |
| 已实现（TP-1～TP-6，迁移 0191）：定时任务因权限不足等原因连续 3 次无法执行时自动暂停并通知 | [定时任务自动暂停方案](../design/automation-auto-pause-plan.md) |
| 已实现（GC-S1～S5，迁移 0192～0195；连续提问合并或排队，迁移 0197）：群聊中员工与 Agent 协作，发版前须用生产模型跑一遍自动回复样本 | [群聊协作方案](../design/group-agent-collaboration-plan.md) |
| 已实现（GR1～GR9，迁移 0189）：全局规则，所有 AI 同事共同遵守的企业规则 | [全局规则方案](../design/global-rules-plan.md) |
| 独立账号登录 | [独立登录](../release/local-authentication.md) |
| 安装、验证与升级执行内核 | [DSH Runtime](../release/dsh-runtime-delivery.md) |
| 发布、首次安装、升级、备份、恢复及地址变更 | [Mac mini 部署手册](../release/mac-mini-deployment-runbook.md) |

浏览器验收目录见 [e2e/TEST-CATALOG.md](../../e2e/TEST-CATALOG.md)。某次跑测结果放 PR、发布说明或仓库外证据，不进工作树。

机器可读契约与测试夹具放在 `development/`：

- [Runtime Manifest Schema](../development/runtime-manifest.schema.json)、[Run Event Schema](../development/run-event.schema.json)
- [平台能力矩阵](../development/agent-platform-capabilities.v2.json)
- [通用参考 Agent 包](../development/fixtures/reference-text-agent/agent.yaml)、[合成测试数据](../development/fixtures/mvp-fixtures.json)

维护规则：

1. API 字段以可执行契约与测试为准，物理数据结构以 [SQL 迁移](../../server/migrations/) 为准，内部类型以源码为准；文档解释边界和规则，不复制完整实现。
2. 同一主题只维护一个入口；新决策直接更新对应文档，不另建重复方案、路线图或已完成清单。
3. 方案全部交付后，把仍有效的规则并入[功能规则](../development/feature-rules.md)或架构文档，然后删除方案；交付记录、评审证据和一次性核查不进工作树。
4. 文档写可复现命令和验收条件；测试、CI、发布、远端部署和真实业务验收分别记录，不能互相替代。
5. 接口、配置、命令改变时同步更新文档和校验；过期说明直接删除，已提交历史由 Git 保存。
