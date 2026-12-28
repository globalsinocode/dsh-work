# 数据模型

PostgreSQL 是产品事实来源。本文按领域说明表的作用、关系和不变量；准确字段、索引、外键及升级顺序以 [SQL 迁移](../../server/migrations/) 为准，不维护另一份 DDL 副本。

数据表与视图按下文领域归类（不含迁移记录表 `schema_migrations`），具体清单以 SQL 迁移为准。几乎所有表都以 `(tenant_id, id)` 为业务键，跨表外键带 `tenant_id`，所以引用不会跨租户；MVP 只有一个租户 `tenant-dsh-work`。`pnpm verify` 检查迁移创建的每张表都在本文出现，新增表时同步补充所属领域。

## 领域总览

```mermaid
flowchart LR
  subgraph 身份
    Users[用户 / 本地账号 / 外部身份映射] --> Roles[角色 / 权限 / 组织可见范围]
    Principal[执行身份 Principal<br/>人 · Agent · 系统]
  end
  Users --> Workspace[个人或团队 Workspace]
  Workspace --> Session[产品 Session]
  Workspace --> Task[Task / 触发来源]
  Session -. 可选关联 .-> Task
  Task --> Run[Run] --> Attempt[Attempt / 不可变 Manifest]
  Task --> Budget[累计预算]
  Principal -. 发起 / 执行 .-> Task
  Agent[Agent Version] --> Session
  Skill[Skill Version] --> Agent
  Tool[Tool 绑定修订 / MCP Connector] --> Agent
  Attempt --> Events[Run Event / 审计 / 用量]
  Attempt --> Sources[文件、知识、记忆快照]
  Attempt --> Wait[审批等待 / 检查点]
  Attempt --> Artifact[成果 Version]
  Agent --> Data[Agent 状态与数据集合]
  Automation[自动任务 / Agent 主动任务] --> Task
  Task --> Operation[外部 Operation / 回执]
```

## 1. 租户、身份与授权

| 表 | 作用 | 关键不变量 |
| --- | --- | --- |
| `tenants` | 租户 | 新租户自动创建平台系统 Principal |
| `users` | 本地用户 | 主键稳定；`identity_provider` 只允许 `local`（迁移 0129 删除 AI Hub 登录）；新用户自动获得唯一默认个人空间与人类 Principal |
| `local_user_credentials` | 独立账号密码 | 用户名全租户唯一；密码以加盐 scrypt 保存；初始密码必须修改 |
| `local_identity_bootstrap` | 首个独立管理员的一次性初始化 | 每租户只能消费一次 |
| `local_setup_codes` | 浏览器初始化首位管理员的一次性初始化码 | 只存哈希，30 分钟有效；每租户最多一个未作废的码，创建管理员时同一事务内作废 |
| `local_auth_rate_limits` | 登录限流计数 | 键是 HMAC，不保存用户名或地址；多进程与重启共享 |
| `authentication_sessions` | 服务端 Session | 浏览器只持有不透明 Cookie，数据库只存摘要；来源 `local-password` / `dingtalk`（迁移 0117、0129，必须显式写入），`dingtalk` 会话必须带 `binding_id`、按该绑定有效性校验并按它撤销，密码会话不得带 |
| `external_account_bindings` | 平台账号与外部渠道账号的绑定（迁移 0117，[钉钉接入方案](dingtalk-integration-plan.md) 4.2；本期 `channel = 'dingtalk'`） | 有效记录中平台账号与外部账号各自唯一（部分唯一索引）；状态只有 `valid` / `invalid`，未绑定即没有有效记录；`self_rebind_locked` 只出现在失效记录上；只存钉钉 userid、姓名与部门，不存手机号 |
| `external_binding_tickets` | 服务端短时单次凭证：钉钉内待绑定凭证与管理员代绑确认凭证（迁移 0117） | 只存凭证哈希；原子消费，重复使用、过期、来源或目标员工 / 管理员不符一律无效；代绑凭证只存脱敏手机号与 HMAC |
| `external_channel_status` | 外部渠道连接检查结果（迁移 0118，钉钉集成页） | 每租户每渠道一行；只存检查时间、结论与各接口权限探测结果，不存凭据 |
| `dingtalk_departure_checks` | 每日钉钉离职检查记录（迁移 0118） | 同一租户至多一条 `running`（部分唯一索引），超过 6 小时未结束的视为中断并标为 `failed` 后再开始新检查；只有明确“用户不存在”才判为离职；判为离职超过有效绑定 10% 时 `paused` 并保存待确认的绑定 ID，管理员确认或忽略后结束 |
| `dingtalk_app_configurations` | 钉钉企业内部应用配置（迁移 0119，DT30） | 每租户一行；`configured` 时 CorpId、AgentId、AppKey 必填；AppSecret 不存本表，页面保存的以 `credential_ref` 指向 `credential_secrets` 中的加密值，来自部署配置时 `credential_ref` 为空、只在内存使用；`cleared` 后部署配置不再自动生效；`parameters_revision`（迁移 0137）为会话有效期、待绑定凭证有效期、每日代绑上限与接口超时四项的修订号，这四项在“平台配置”中修改，部署配置只在首次建立时作初始值 |
| `org_departments` | 部门树（迁移 0113，ORG-S1，[功能规则第 10 节](../development/feature-rules.md#10-组织架构org-s1ro-s4)） | 每租户一个根部门（迁移创建）；`path` 为根到本部门的 ID 路径，不能移到自己下级之下；同一上级下有效部门不重名；删除置为 `removed`；写操作按租户串行 |
| `org_department_members` | 员工所属部门（迁移 0113） | 员工可属于多个部门、至多一个主部门；`users.department_id` 只作显示，等于主部门名称，没有主部门时为空；迁移 0113 清空了历史部门文本 |
| `org_department_managers` | 部门负责人（迁移 0159，RO-S4） | 部门树上的属性，可多人；整体替换，部门删除时清除；负责人的员工端身份为“部门负责人”，不是角色 |
| `external_knowledge_base_maintainers` | 知识库维护人（迁移 0160，RO-S5b） | 每个知识库在员工端管理文档的员工，管理端整体替换，最多 20 人；维护人总能看到所维护的知识库；取代 `knowledge:docs` |
| `knowledge_permission_report` | 知识库权限迁移报告（迁移 0160，RO-S5b） | 迁移设定的维护人、失去员工端知识库管理的员工、去掉 `knowledge:*` 后裁剪或删除的角色；只读，供管理员复核 |
| `role_consolidation_report` | 角色收敛迁移报告（迁移 0159，RO-S4） | 被删与裁剪的角色、换算的部门授权、推导或无法推导的部门负责人、迁移前后每名员工的权限增减；只读，供管理员复核 |
| `resource_visibility_grants` | Agent、Skill、企业知识库的可见范围（迁移 0157，RO-S2） | `subject_type` 为 `all`（全体员工，`subject_id` 为空）、`department`（可选含下级）或 `user`；同一资源同一对象至多一条；读取时按员工当前部门与在职状态实时计算；知识库的部门授权仍在 `external_knowledge_base_grants`，本表只存全体员工与人员 |
| `resource_visibility_migration_report` | 迁移 0157 的逐人差异报告 | 按角色可见换算为可见范围后，每名在职员工可用 Agent 与 Skill 的增减（`gained` / `lost`）；只写一次，供管理员复核 |
| `roles`、`user_roles` | 本地角色、用户角色 | 过期角色不生效；任何变更由触发器递增本地授权版本，请求按当前版本重新计算；`roles.permissions` 可含管理端模块权限码（`admin:<模块>:read|write`，[功能规则第 13 节](../development/feature-rules.md#13-管理端模块权限amp-s1amp-s2)）；主键为 (tenant_id, user_id, role_id)，来源列 `source_key` 已删除（RO-S7，迁移 0162） |
| `system_settings` | 早期的租户级设置 | 当前代码未读写 |

## 2. 执行身份

每次执行都区分“谁发起”和“以谁的身份执行”。执行身份（Principal）分三类：人、Agent、平台系统，由触发器随用户、Agent、租户创建自动生成。

| 表 | 作用 | 关键不变量 |
| --- | --- | --- |
| `execution_principals` | 执行身份 | 每个用户、Agent、系统键各唯一一个；`authorization_version` 随授权变化递增 |
| `agent_capability_approvals` | Agent 已批准的能力（迁移 0158，RO-S3） | 属于 Agent 而非版本；键为 `skill:<Skill 标识>`、`mcp:<Connector 标识>`、`switch:<能力开关>` 或 `knowledge`；版本声明而未批准的能力阻断验证、发布与执行，`knowledge` 未批准只是不检索；撤销批准推进执行身份的 `authorization_version` |

Task 创建时由触发器写入发起 Principal：员工请求为本人，系统任务为平台 Principal，Agent 主动任务为该 Agent 且要求规则仍启用、接收人一致；调用方不得自带执行者或审批者。Attempt 创建时触发器把执行 Principal 固定到 Manifest 声明的 Agent（无 Agent 时为平台 Principal），与 Manifest 的 `principal_context` 不一致即拒绝。

## 3. 工作空间与团队协作

| 表 | 作用 | 关键不变量 |
| --- | --- | --- |
| `workspaces` | 个人或团队空间 | 每位用户唯一默认个人空间；团队空间可归档，归档后只读 |
| `workspace_brief_versions` | 项目空间简报（迁移 0088） | 每次保存新增版本，最新版本即当前简报；任务对话与群聊的执行在 Manifest `project_context` 中固定所用版本 |
| `project_tasks`、`project_task_files` | 项目任务及其引用的共享文件版本（迁移 0088） | 业务层工作项，不复用执行层 `tasks`；两类任务均以 `session_id` 关联任务对话，状态存于 `project_tasks.status`（未开始 / 进行中 / 已完成）；逻辑移除。`follow_user_id`（迁移 0178，TK-S2）为跟进人，复合外键指向 `workspace_members`，成员删除时只置空该列 |
| `project_task_completion_claims` | Agent 自主完成的登记（迁移 0179，TK-S3） | 按 Run 一条，记下登记时的 Attempt；外键（执行、Attempt、任务、Agent 成员）均 on delete cascade；执行成功收尾时 `outcome` 记为 applied（已标记完成）或 discarded（`discard_reason`），不在调用时改任务状态 |
| `project_task_events` | 员工任务的状态变更、完成与改派记录（迁移 0092） | 关联任务、事件发生时的任务对话与操作人，外键均带租户；改派到新对话后旧事件不迁移；作为系统记录展示，不进入 Agent 对话历史 |
| `runs.cancel_requested_by` | 请求停止 Run 的员工（迁移 0090） | 线程与 Run 详情标注由谁停止；只记录第一个请求，系统撤权取消不写入 |
| `workspace_members` | 空间成员与身份（`owner`、`member`，迁移 0173 移除 `admin`、`viewer`） | 个人空间成员关系受触发器保护；团队空间必须有且只有一名创建人（延迟约束触发器，违反时错误码 `DW001`） |
| `workspace_capability_grants` | 空间可用的 Agent、Skill、Tool 版本 | 团队资源按成员与能力授权，默认拒绝 |
| `workspace_grant_sources` | 能力授权的来源（Agent 成员、手工、历史未对账） | 一项授权可有多个来源；全部来源撤销后授权失效 |
| `workspace_agent_members` | 团队空间里的 Agent 成员 | 同一 Agent 在一个空间只有一条；固定到具体 Agent Version |
| `workspace_revocation_events` | 成员移除、角色变化、Agent 停用等收权事件 | 去重后持久排队，由撤权扫描取消已失权的运行，可重放 |
| `workspace_activity_events` | 团队动态（成员、Agent、文件、归档） | 按去重键幂等；元数据不含文件正文；会话附件不进入动态 |
| `workspace_notification_states` | 每位成员的已读位置与静音 | 已读时间只前进不回拨 |
| `conversation_read_states` | 协作模式对话列表按对话对象（单聊的 AI 同事 / 群组）的已读位置（迁移 0096） | 按账号 + 对话对象唯一；已读时间只前进不回拨；与 `workspace_notification_states` 分开保存；迁移时已有对话对象记为已读 |
| `message_mentions` | 群聊与共享讨论中 @ 同事的站内提醒（项目空间方案 D38，迁移 0103） | 按消息 + 接收人唯一，与消息同一事务写入；只登记发送时的现任成员且不含发送者；读取时重查成员身份；`read_at` 为本人已读时间，与对话对象已读位置和按空间静音分开 |
| `user_notifications` | 员工端站内通知：与本人相关的事件（@ 我、任务指派、我创建的任务完成、被加入项目，迁移 0110；定时执行暂停或停止、定时任务没成功、Skill 审核结论，迁移 0111；钉钉绑定变更；群聊中 Agent 已回复、等待确认、执行失败，迁移 0192） | 按接收人 + 业务发生唯一，与业务变更同一事务写入，触发人本人不登记；只存对象 ID 与代码值，名称与可见性在读取时按接收人当前权限解析；打开群组标记 @ 提醒已读时同步 `mention` 通知，并把该群的 Agent 执行通知标为已读；钉钉等推送渠道以本表为来源；每天清扫删除 90 天前的记录（迁移 0112 按时间建索引） |
| `user_app_shortcuts` | 员工个人应用目录：经应用开发专家发布的小应用快捷入口（迁移 0181） | 按 `(tenant_id, owner_user_id, app_key)` 唯一，仅发起员工本人可见可删，是平台自有书签不代表 Ferry 线上状态；删除用户级联删除；删除来源会话或 Run 时使用列级 `ON DELETE SET NULL (source_session_id)` / `(source_run_id)` 保留目录记录；数据库层校验字段长度，应用层经 `new URL()` 规范化并默认允许合法 `http:` / `https:` 地址，严格拒绝危险协议、userinfo（含空 `@`）、空主机名、空白/控制字符、超长地址与超长片段，服务端零 SSRF |
| `speech_settings` | 员工端语音输入的识别连接（迁移 0182，[语音输入方案](voice-input-plan.md) 4.2） | 每个租户一行：总开关（默认开启）、服务商（只有 `dashscope`）、识别模型（应用层按固定列表校验）、上游地址（只接受 `wss://`、主机为 `dashscope.aliyuncs.com` 或 `*.aliyuncs.com`、路径为 `/api-ws/v1/inference`；不符合的已保存地址按不可用处理）、API Key 的凭据引用与末四位；`credential_ref_id` 为空表示使用部署配置 `DSH_WORK_SPEECH_*` 的 Key，此时地址跟随部署配置（开关与模型以管理端为准），部署配置的 Key 不入库；更换地址须同时填写 Key |
| `speech_sessions` | 语音用量（迁移 0182） | 每次语音会话一行，只记服务商、模型、音频秒数与结束原因（完成、取消、出错），不存音频或识别文字；删除用户级联删除；按平台配置 `speech_sessions.retention_days`（默认 180 天）每天清理 |

## 4. 会话、Task 与运行

```mermaid
flowchart LR
  Task[tasks] --> Run[runs] --> Attempt[run_attempts] --> Event[run_events]
  Task --> Account[task_budget_accounts] --> Usage[attempt_budget_usage]
  Attempt --> Usage
  Attempt --> Checkpoint[run_checkpoints] --> Approval[run_approval_requests]
  Approval -. 批准后恢复 .-> Attempt
  Task --> Op[task_operations]
```

| 表 | 作用 | 关键不变量 |
| --- | --- | --- |
| `sessions`、`messages` | 产品会话与消息 | 必须归属空间；个人会话锁定 Agent Version，团队会话按消息绑定 Agent 成员；产品 Session 不等于 DSH Session；`messages.merged`（迁移 0193）标记在提问卡片上作答、或点“交给它”转出的原问题，时间线不单独显示；`messages.handed_off`（迁移 0194）标记其中转出的原问题，不进后续对话历史与摘要；`messages.reply_to_message_id`（迁移 0192）只存被回复消息的 ID，原文在显示与派发时读取 |
| `session_summaries` | 长对话中段的摘要（EX-02） | 覆盖首条消息之后、到 `covered_through` 为止的消息；每个会话最多一条 pending；由无 Session 的 `session-summary` 运行生成，成功后不可修改，较新的摘要取代旧的 |
| `tasks` | 一次业务请求 | 按来源类型和关联键幂等受理；API/event 请求摘要不可漂移；可选关联 Session |
| `task_operations` | Task 的外部动作与回执 | 按 Task + 操作键唯一，参数摘要不可漂移；效果未知必须查询后收敛 |
| `runs` | Task 下的执行 | 每个 Run 必须归属 Task：会话 Run 未带 Task 时触发器自动创建，无会话 Run 必须显式提供；Run 状态变化由触发器同步到 Task；`client_terminal`（迁移 0149，UO-S1）记发起终端类别，不来自终端的运行为 `none`，空值只出现在迁移前的旧行；`original_asker_id`（迁移 0192）为原提问者，空表示就是发起人，不参与授权；群聊讨论里直接 @ Agent 的执行记 `question_agent_member_id` 与 `question_file_ids`，被并入后一次执行时记 `superseded_by_run_id`（迁移 0197，功能规则 3.4），员工界面、通知与错误记录都不显示这样的执行 |
| `run_attempts` | 一次实际执行 | 按序创建，Manifest 编译后以 SHA-256 锁定且不可变；重试新建 Attempt，不覆盖历史 |
| `run_events` | 运行事件 | 先落库再推送；按整个 Run 的持久化顺序续传 |
| `task_budget_accounts`、`attempt_budget_usage` | 累计预算与每个 Attempt 的预留/结算 | 预算范围默认是 Task 自身；Attempt 先预留后结算；Attempt 进入等待或终态而应用未结算时，触发器按时间戳兜底结算或释放 |
| `run_checkpoints` | 审批等待的恢复检查点 | 内容与摘要不可变；每次等待一个关联键；只能被一个恢复 Attempt 消费 |
| `run_approval_requests` | 动作审批 | 绑定动作、参数摘要、资源、执行身份、数据版本和有效期；决定只能写一次；批准后从检查点新建 Attempt |
| `approvals` | 早期的审批记录 | 已由 `run_approval_requests` 取代，当前代码未读写 |

## 5. Agent 与发布治理

| 表 | 作用 | 关键不变量 |
| --- | --- | --- |
| `agents`、`agent_versions` | Agent 与其版本 | 版本状态为草稿、待发布（`candidate`，验证时原地冻结）、已发布、停用（被丢下的待发布版本或被引用的放弃草稿）；待发布、已发布与停用版本内容不可修改（触发器，待发布只能改为已发布或停用，迁移 `0155`）；`agents.name`、`description`、`welcome_message` 只是当前版本的展示副本，发布与回滚时更新；`agents.revision` 为 Agent 修改的整数乐观并发修订（迁移 `0155`）；版本定义只存 `agent_spec`（迁移 `0154` 删除了重复的扁平列）：其中记录精确的 Skill 引用与各能力开关 `agent_spec.capabilities`（联网搜索、项目任务管理、推荐 AI 同事、可创建 Skill、读取网页，开关清单见 `server/src/domain/agent-capabilities.ts` 注册表；内置工具随代码发布，不在版本中保存），平台字段 `mcp_scope` 仍为版本列，不含可见范围；可见范围（`resource_visibility_grants`）与能力批准（`agent_capability_approvals`）、指定的模型（`agents.provider_model_id`，迁移 `0196`，空表示跟随平台默认路由）属于 Agent，立即生效；新建 Agent 自动生成执行身份与数据平面安装记录 |
| `agent_test_cases` | Agent 的自定义测试问题 | 属于 Agent 而非版本，跨版本复用；每个 Agent 最多 20 条，按位置唯一 |
| `agent_validations` | 一次验证 | 绑定一个冻结的待发布版本（`candidate`）；每个 Agent 只有一个有效验证（`running`/`completed`），开始新验证时旧验证标为 `superseded`；发布后标为 `published` |
| `agent_validation_cases` | 验证案例及结果 | 开始验证时快照示例问题、主动任务输入与自定义问题；记录 Run/Attempt、运行次数、三项机器检查与判定；判为不通过必须有原因；服务重启时未完成的案例标为中断 |
| `agent_version_skills` | 早期的版本—Skill 关联表 | 当前引用保存在 `agent_versions` 上，该表未被读写 |

## 6. Skill

| 表 | 作用 | 关键不变量 |
| --- | --- | --- |
| `skills`、`skill_versions` | Skill 与其版本 | 已发布版本不可修改（触发器）；文件夹正文经存储端口按内容寻址保存，数据库只存引用与文件索引；分类为服务端清单值（历史未知值在读取投影中归“其他”，已发布版本不回写）；`skills.covered_builtin_scenarios` 是管理员设置的“覆盖内置场景”（Skill 级，不随版本固定）；Skill 可见范围在 `resource_visibility_grants`（RO-S2，不随版本固定）。平台内置 Skill 随代码发布，不在这两张表中 |
| `skill_version_dependencies` | Skill 依赖 | 依赖精确版本，不能依赖自身；Skill 声明的内置工具（`tool_refs`）须在注册表中且引用它的 Agent 可装配 |
| `skill_installations` | 管理端安装计划 | 每次安装 Run 一条；完成时必须指向已保存的版本 |
| `skill_test_bindings` | 严格试运行与精确 Attempt 的绑定 | 不可修改（触发器）；绑定配置与 Runtime 指纹 |
| `skill_runtime_activations`、`skill_python_executions` | Attempt 内的 Skill 激活兼容投影与 Python 执行记录 | 旧激活表为一版回滚兼容投影；Python 证据按 Attempt 隔离 |
| `skill_runtime_activation_events` | Skill 激活追加事件（迁移 0185，原 0152） | 区分 `platform_preactivation` 与 `model_activation`；前者每 Attempt/Skill/版本幂等一条，后者保留每次成功调用；严格试运行只认可模型事件 |
| `skill_submissions`、`skill_submission_versions` | 员工 Skill 提交与其不可变版本（功能规则 5.6，迁移 `0108`） | 提交归属提交员工，来源字段第一期只有“对话创建”（`conversation`，须带会话）；同一会话同名草稿归为一个提交（部分唯一索引）。状态 draft / pending / approved / rejected；`skill_id` 指向审核试运行时存下的 Skill（通过前不进入 Skill 列表、`installation_key` 为空，通过时写入），`reviewed_version_id` 为审核结论针对的版本（迁移 `0109`）。版本的 `skill_version_id` 为管理员开始试运行时存下的 Skill 待发布版本（一对一；`skill_installations.channel` 新增 `submission`）。版本只保存 Skill 文件夹引用与文件索引（`artifact`）、包摘要、兼容性与脚本数，并记录保存它的 Run 与 Attempt，会话详情据此挂草稿卡片。`agent_spec.capabilities.skillCreation` 为“可创建 Skill”开关 |
| `agent_recommendations` | Attempt 内推荐的 AI 同事（功能规则 2.4） | 关联 Run、Attempt、发起员工与被推荐的 Agent；只保存位置、限长的推荐理由与可选的“发给该同事的问题”（`suggested_prompt`，用于预填），名称与说明读取时取当前启用版本；会话详情只显示各 Run 当前 Attempt 的记录，同一 Attempt 再次推荐整组替换。群聊中发起员工为原提问者；`private_only` 标明只能单聊，受理“交给它”记在 `handoff_run_id`、`handed_off_by_user_id`、`handed_off_at`（迁移 0194，三列同时有值或同时为空），所指执行没有 Attempt 就已失败或取消时按未受理处理 |
| `agent_plans` | Attempt 内向员工提出的执行计划（功能规则 2.6） | 关联 Run、Attempt、员工与 Agent 版本；`summary` 为一句概述，`steps` 为 2～10 个步骤（标题与可选说明）；只给员工本人看，会话详情只显示各 Run 当前 Attempt 的记录，同一 Attempt 再次提出整份替换；确认或修改意见作为下一条消息发出，不在此表保存 |
| `agent_user_questions` | Attempt 内向员工提出的问题（功能规则 2.5） | 关联 Run、Attempt、被提问的员工与 Agent 版本；`questions` 为 1～3 个问题（问题、可选标题、选项与是否多选）；只显示各 Run 当前 Attempt 的记录，同一 Attempt 再次提问整组替换。个人对话只给被提问的员工看，回答作为下一条消息发出，不在此表保存；群聊全体成员可见，受理的回答记在 `answer`、`answered_by_user_id`、`answered_at`、`answer_run_id`（迁移 0193，四列同时有值或同时为空），所指执行没有 Attempt 就已失败或取消时按未受理处理 |
| `skill_release_records` | 发布、启用、停用、回滚记录 | 只追加 |
| `skill_test_runs` | 早期的测试记录 | 只保留历史 |

## 7. 工具、Connector 与凭据

| 表 | 作用 | 关键不变量 |
| --- | --- | --- |
| （无表） | 内置工具 | 随代码发布，见 [内置工具注册表](../../server/src/modules/runtime/builtin-tools.ts)；迁移 `0096` 删除了原工具治理表 |
| `tool_audit_logs` | 内置与平台工具调用审计 | 直接记录工具名称（`tool_name`） |
| `connectors`、`connector_health_checks` | 连接器与健康检查 | 健康状态与配置分离 |
| `mcp_connector_profiles` | MCP 连接器的发现清单与生效清单 | 只支持 Streamable HTTP；新增或输入 Schema 变化的 Tool 须确认后进入生效清单；员工个人 Token 的 Connector（`connectors.auth_type = 'user_token'`）没有清单，`token_instructions` 为员工获取 Token 的方法（迁移 0177，UA10） |
| `mcp_user_authorizations` | 员工对个人 Token 的 Connector 的授权（迁移 0177，[MCP 员工个人授权方案](mcp-user-authorization-plan.md) 5.2） | 每个 Connector 每名员工一条；Token 存为该员工独占的凭据引用（`credential_ref_id` 唯一，删除凭据引用级联删除授权）；状态为有效或需要重新授权（启动前检查认证无效时标记，只改本次检查所用的凭据）；启动前检查通过时记最近使用时间；删除 Connector 或停用员工时删除授权与密文；员工 OAuth（迁移 0180）的访问令牌与刷新令牌合为一份密文，`token_expires_at` 为有效期（提供方没有给时为空），`refresh_claim_id`、`refresh_claim_until` 为限时的刷新占用，刷新写入新的凭据引用、授权时间不变 |
| `mcp_oauth_clients` | 员工 OAuth 的 Connector 的客户端与授权服务器信息（迁移 0180，[MCP 员工个人授权方案](mcp-user-authorization-plan.md) 5.3） | 每个 Connector 一份；自动注册或管理员填写；`network_scope` 为登记时确定的地址范围，OAuth 请求按它限制；Client Secret 存为独占的凭据引用；`scopes` 为登记时选定的权限，`offline_access` 单独记；重新注册换掉客户端并作废全部授权；删除 Connector 时一并删除 |
| `mcp_oauth_subject_bindings` | 员工 OAuth 预置的外部身份（迁移 0188） | 同一租户、连接器下，员工与提供方 subject 一一对应。平台管理员预置。仅对声明身份核对的提供方生效，回调核对通过后才保存员工令牌。 |
| `mcp_oauth_authorization_requests` | 员工发起的 OAuth 授权请求及其结果（迁移 0180） | `state` 只存摘要、只能用一次，用掉后清空 `code_verifier`；`result` 为空表示进行中，过了 `expires_at` 仍为空即超时；过期满 1 天后每天清理 |
| `mcp_attempt_skips` | 运行时跳过的个人授权 Connector（迁移 0177） | 按 Attempt + Connector 唯一；原因为未授权、需要重新授权或连不上；Worker 启动时写入，同一 Attempt 再次启动时按本次结果覆盖，加载成功的删除；随 Attempt 删除 |
| `credential_refs`、`credential_secrets` | 凭据引用与加密密文 | 密文为 AES-256-GCM；接口不回显、不导出密钥正文 |
| `speech_transcription_settings` | 下游原语音转写配置（迁移 0145，2026-12-16 代码已删除，表只留作历史，数据由下游迁移 0187 清空并删除其 API Key；语音输入见 `speech_settings`） | 每租户至多一条；API Key 只经 `credential_refs`/`credential_secrets` 加密保存并返回末四位；记录固定 HTTPS 地址、模型、启用状态、管理员确认的地域/留存/训练用途/子处理方/可验证 zero-retention 证据/批准引用与最近检查结果；不保存音频或转写正文 |
| `speech_transcription_attempts`、`speech_transcription_slots` | 下游原语音上传尝试、账本与在途槽位（迁移 0147，表只留作历史，数据由 0187 清空） | 只存次数、字节数、音频秒数、状态与稳定错误码；`ip_key` 为客户端地址不可逆摘要；不保存音频、转写正文、文件名或原始 IP；槽位按用户唯一、租约过期可回收 |
| `prompt_enhancements`、`prompt_enhancement_slots` | 提示词增强业务记录与在途槽位（功能规则第 2.5 节） | 只保存草稿长度、HMAC 请求摘要、增强结果与安全终态，不保存原文；`(user_id, request_id)` 幂等，`run_id` 绑定后唯一；`succeeded/failed/cancelled` 为不可回退终态，终态满 7 天由独立清理服务删除；在途槽位按用户唯一并在终态释放 |

## 8. 模型与 Runtime

| 表 | 作用 | 关键不变量 |
| --- | --- | --- |
| `model_providers`、`provider_models`、`model_routes` | Provider、模型与平台路由 | 只存凭据引用（厂商密钥在 `credential_secrets` 加密保存）；启用的默认路由或 Agent 指定的模型写入 Attempt 快照与 Manifest 的 `model_route`，决定新运行经模型网关调用的模型（MR-S2）；没有可用路由时新运行被拒绝 |
| `model_gateway_requests` | 模型网关请求记录（迁移 0121，DLP-S1） | 每个经网关的模型请求一条：Attempt、路由、请求模型、接口（对话 / 联网搜索）、来源（网关拒绝 / 厂商 / 连接）、结果、状态码、厂商错误码与输入、输出、缓存读写 token；厂商未返回的用量为空，不记为 0。用于计量与 Attempt 失败分类；不保存请求或回复正文、错误消息、令牌与密钥 |
| `data_protection_terms`、`data_protection_allowlist` | 保密词表与白名单（迁移 0123，DLP-S2），保存即生效 |
| `data_protection_input_blocks` | 输入预检拦截记录（迁移 0124）：入口与命中次数，不含原值；`messages.not_sent_to_model` 标记被拦截的消息，构建历史时排除 |
| `data_protection_gateway_events` | 网关每个请求的数据防护审计：类别次数、处理方式、是否含图片；不保存原值、哈希或上下文（D8） |
| `agent_global_rules` | 全局规则：所有 AI 同事共同遵守的企业规则（迁移 0189，[方案](global-rules-plan.md) 4.2） | 单条 2000 字、已启用合计 4000 字、最多 20 条；只有平台管理员能修改；执行时已启用的规则固定进 Manifest `platform_rules` |
| `agent_global_rules_revisions` | 全局规则的修订号（迁移 0189） | 每租户一行，任何修改都递增，修改时先锁它 |
| `egress_allowlist` | 执行容器出站白名单（迁移 0175，[出站白名单方案](execution-egress-allowlist-plan.md) 5.5） | 全平台一份；主机规范化后唯一（小写、去末尾点、Punycode、IP 规范形式），端口列表 1～32 个；只有平台管理员能新增、编辑、删除（服务层 `requirePlatformAdminOnly`），每次修改写审计 `egress.allowlist.create/update/delete`；修改后立即重写出站代理读取的白名单文件 |
| `attempt_egress_sessions` | 获得出站网络的 Attempt（迁移 0175） | 第一条命令前接入网络时写入：Attempt 开始时固定的白名单快照与上行上限（EG6、EG7）；没有出站网络的 Attempt 无记录；随 Attempt 删除 |
| `attempt_egress_connections` | 出站代理记录的每个连接（迁移 0175，EG4） | 主机、端口、实际连接的 IP、上下行字节、结果（放行 / 拒绝 / 中途断开）与原因、起止时间；不含请求或响应内容；按代理逐行生成的 id 去重，Attempt 结束、定期清扫或服务启动时从代理日志导入 |
| `runtimes`、`runtime_configurations` | Runtime 与其配置 | 健康与调度状态分离；配置追加版本，包含内置工具紧急停用清单 `disabled_tools`（只接受 DSH 工具）与内置 Skill 紧急停用清单 `disabled_builtin_skills`；Runtime 不等于每次执行的 Worker |

## 9. 文件与成果

| 表 | 作用 | 关键不变量 |
| --- | --- | --- |
| `file_objects`、`file_extractions` | 不可变文件对象与解析结果 | 存储键不用用户文件名；字节经存储端口保存。`extractor_version`：文本与 CSV 为 `m4-basic-v1`（服务进程内解析），PDF/DOCX/XLSX/PPTX 为 `exec-office-v2`（一次性容器内解析；此前的成果为 `exec-office-v1`，此前上传的 Office 与 PDF 为 `m4-basic-v1`）；`detected_type` 含 `pptx`（迁移 0102） |
| `run_input_files` | Attempt 的输入文件 | 每次 Attempt 固定原文件与解析版本，只读，执行前重新鉴权；只挂原始文件的二进制成果没有解析版本（`extraction_id` 为空，执行隔离 2b-4） |
| `workspace_files`、`workspace_file_versions` | 团队共享文件的逻辑文件与版本 | 新版本不覆盖不可变对象；逻辑移除保留历史；历史 Run 仍指向实际使用的对象 |
| `artifacts`、`artifact_versions` | 运行成果 | 新增版本，不覆盖旧文件；关联 Session 或 Task；下载检查空间、会话共享规则或 Task 所有人 |

## 10. 知识与记忆

| 表 | 作用 | 关键不变量 |
| --- | --- | --- |
| `external_knowledge_connections` | 企业知识库（WeKnora）连接 | 每个企业最多一条；管理端保存的 API Key 经 `credential_refs`/`credential_secrets` 加密存储，本表只存引用与末四位，未保存时由部署配置提供；记录统一嵌入模型、启用状态、最近成功与失败时间，以及最近一次检索的重排序结果与时间（迁移 0127）。`configuration_revision`（迁移 0183，原 0150）是连接地址与凭据配置的单调修订号：管理端换址、轮换/吊销受管凭据或部署配置启动换址时，在同一连接行事务内 `+1`，建库与删除提交用它固定当时配置（固定与守卫规则见[企业知识库父子库方案](knowledge-base-hierarchy-plan.md)） |
| `external_knowledge_bases` | 经平台创建的知识库 | 同一连接下外部 ID 唯一；归属为部门（`owner_department_id`）或员工（`owner_user_id`）二选一，个人库仅所有者可见且不进入部门授权计算；记录建库时的嵌入模型。`parent_id`（迁移 0183，原 0150）为同租户自引用父库，禁止指向自己，按 `(tenant_id, parent_id)` 建部分索引 `external_knowledge_bases_parent_idx`；子库与父库同连接、同归属范围，最多 3 层（层数由服务层按真实父链计算，不存 `depth` 列），父库授权不自动下放，子库按自己的部门授权可见。删除为置 `deleted`，不再检索；外部删除进行中置 `deleting` 占位：只允许从 `active` 进入，进入时固化 `deleting_previous_status`（仅 `active`）、`deleting_connection_revision`、`deleting_connection_base_url`、`deleting_connection_fingerprint`（SHA-256 hex）、`deleting_credential_ref` 与 `deleting_credential_version`，释放占位时整组清空（CHECK 强制两态）；普通列表、检索与员工可操作视图排除 `deleting`，占位期间禁止连接换址与凭据轮换/吊销；旧端点只经受控加密读取，诊断只读指纹。更换连接地址后原有知识库置 `unavailable`（原连接已更换），不参与检索、员工端不显示，平台管理员确认新地址中存在后可恢复 |
| `external_knowledge_base_grants` | 知识库按部门的可见范围授权 | 同一知识库同一部门只有一条有效授权；可选包含下级；区分员工与管理员授予；可见范围读取时实时计算 |
| `session_knowledge_bases` | 会话所选知识库 | 员工在个人空间对话中添加；每次执行与员工当前可见知识库取交集后检索 |
| `group_auto_replies` | 群助手自动回复的待回复记录（迁移 0195，功能规则 3.4） | 随发言在同一事务登记，保存合并的消息、档位、到点与截止时间、状态、结果、来源、执行、回复消息与“请协助”的消息，不保存正文；同一群最多一条执行中，同一位提问者在一个群里最多一条等待中，由唯一索引保证。档位与协助同事在 `workspaces.auto_reply_mode`、`auto_reply_helper_user_id` |
| `workspace_knowledge_bases` | 群里添加的知识库（迁移 0194） | 只存选择与添加人；是否因有成员无权访问而暂停不落库，读取与检索时按在职员工成员计算 |
| `run_knowledge_citations` | Attempt 注入的企业知识引用快照 | 不依赖外部文档仍存在；同一 Attempt 内按序号唯一；`source` 区分执行前检索与 Agent 检索工具（迁移 0128），两者共用序号，同一分段在同一 Attempt 中只记一次；用于回答末尾的引用与执行详情来源 |
| `memory_proposals` | Agent 在运行中提出的短期记忆建议 | 只有人能确认范围与保留期后提交审核；按 Attempt + 提案键幂等 |
| `memory_consents` | 来源用户对记忆使用范围的授权 | 可撤回；撤回后不能再发布 |
| `memory_candidates` | 待审核的记忆候选 | 按提交人 + 提交键幂等；只能被处理一次 |
| `memory_entries`、`memory_versions` | 已发布的记忆与其版本 | 版本不可修改（触发器）；按可见范围（个人、空间、组织）检索，员工须在 Agent 可见范围内（RO-S5c） |
| `run_memory_sources` | Attempt 引用的记忆版本 | 固定到具体版本 |

## 11. 自动任务与 Agent 主动任务

| 表 | 作用 | 关键不变量 |
| --- | --- | --- |
| `agent_automations` | 员工拥有的定时自动任务 | 固定 Agent Version 与空间；受理时以创建时的授权上限求交 |
| `automation_executions` | 每次触发 | 按任务 + 触发 ID 幂等；受理、跳过、中断三种结果；补跑记录缺失时间窗；服务重启中断的定时触发以 `kind = 'retry'` 重试一次，`retry_of_execution_id` 唯一指向原执行 |
| `agent_routines` | Agent 拥有的主动任务 | 启用时由管理员确认，执行按 Agent 已批准的能力复核（RO-S3）；接收人只是披露对象，不是发起人 |
| `agent_routine_executions` | 主动任务的每次触发 | 按规则 + 触发 ID 幂等；受理时必须同时关联 Task 与 Run；重启中断重试同 `automation_executions` |

## 12. 管理助手

| 表 | 作用 | 关键不变量 |
| --- | --- | --- |
| `admin_assistant_task_proposals` | 通用助手生成的委派提案 | 每个 Run 一条；内容以摘要锁定；确认后才启动专用助手 |
| `admin_assistant_action_plans` | 专用助手生成的写入计划 | 每个 Run 一条；以变更前状态与摘要锁定，状态已变化则拒绝执行 |

## 13. 审计、用量与运营

| 表 | 作用 | 关键不变量 |
| --- | --- | --- |
| `audit_events` | 管理与执行审计 | 可按用户、空间、Session、Run、Attempt 追踪；不含提示词、业务正文或密钥 |
| `tool_audit_logs` | 工具调用审计 | 只记录参数摘要 |
| `mcp_invocation_audits` | MCP 调用审计 | 按 Attempt + 调用 ID 唯一；参数只存摘要；结果未知需管理员核对登记；登记未生效才解除重试拦截，登记已生效继续拦截；`call_context` 只保留迁移 0176 前“发送员工身份”留下的历史记录，此后为空；`auth_type` 记本次所用的认证方式（迁移 0177 起，此前为空），个人授权时 `actor_user_id` 即凭据所属员工 |
| `model_usage_events` | 模型用量 | 每个 Attempt 对话一行、联网搜索另一行（迁移 0122，按 `(attempt, endpoint)` 唯一）。有网关记录时 `measurement = gateway`：实际模型取厂商成功返回的请求，记录请求次数（含重试）、失败次数与缓存读写 token（厂商未返回为空，不记为 0）；没有网关记录时为 `session-log`（DSH 会话日志）或 `estimated`（按文本长度估算），`estimated` 与之一致。取消的运行有网关记录时也记录。按执行计数的聚合用 `count(distinct attempt_id)` |
| `error_groups` | 错误记录：按指纹归并的问题（OBS-S1，迁移 0133） | 来源为员工端、管理端、服务端、服务进程或运行失败（`runtime`，类型 `run`，迁移 0151，来源与类型改为具名约束）；按 `(tenant, fingerprint)` 唯一，即“同类”的判定依据；`endpoint` 为接口模板（迁移 0150，只存服务端路由表匹配出的模板，匹配不到为“未登记接口”）；消息在服务端脱敏后保存（失败提示只存错误码与动作名）；浏览器上报每个租户每个来源每小时新增超过 200 个时并入该来源的汇总组（按租户与来源加锁计数），服务端与进程异常不受此限 |
| `error_occurrences` | 错误记录样本 | 每行是一次失败的一端，管理端列表按链路编号把浏览器与服务端样本合并为一条（查询时合并，不改存储）；`source`、`kind` 从问题组冗余，`failure`（接口返回错误/网络失败/超时/设备离线）、`background`、`elapsed_ms` 记接口失败的情形（迁移 0150）；浏览器样本时间取上报的发生时间、裁剪到收到前 10 分钟以内；同一员工同一问题 1 分钟内（以样本时间为中心）的重复只累加 `repeat_count`；不存请求体、对话正文、查询参数、接口原始路径与完整 User-Agent，浏览器堆栈只留帧位置，服务端未预期异常的堆栈为相对服务端根目录的路径；`run_id` 只来自路由参数、浏览器上报或运行失败；运行失败样本（`source = runtime`，EL-S3）由 Runtime Adapter 在 Attempt 失败后写入，`diagnostic`（jsonb，≤2 KB，迁移 0151）只存 JSON-RPC 错误码、DSH 错误分类、退出码与信号和诊断白名单规则命中（规则名与文件名、端口号或模块名），不存诊断原文与失败消息，不带链路编号、不做 1 分钟去重，不在“错误”标签与编号查询中出现，只在“运行问题”详情按运行编号读取；接口链路编号经 `run_id` 关联运行；保留 90 天，专用任务每天分批清理 |
| `knowledge_retrieval_observations` | 企业知识库执行前检索观测 | 按 Attempt 去重；记录耗时、结果、原始命中及注入数、两位最高分、库 ID 与可归属标记。保留 90 天 |
| `knowledge_retrieval_collection` | 知识库聚合进度 | 每租户的采集启动时刻和最近处理的业务日；和已完成日报同事务推进 |
| `knowledge_retrieval_daily` | 已结束业务日的检索快照 | 分时区记录样本、分数、原因与库级分布。保留 365 天 |
| `knowledge_retrieval_alerts` | 检索告警状态 | 每租户、规则、库最多一条未恢复的告警。状态转换与运维错误记录同事务提交，已恢复告警保留 365 天 |
| `product_events` | 页面访问（OBS-S2，迁移 0134） | 只记已登录员工的页面路由名、端（员工端/管理端）、是否在钉钉内与终端类别（`terminal`，迁移 0149，服务端按登录来源与 User-Agent 判定，不存完整 User-Agent），不记网址与页面内容；同一员工同一端同一终端同一页面 30 分钟内只记一次；保留天数按运行参数（默认 180 天），与错误记录同一清理任务分批删除 |
| `platform_settings` | 运行参数（RP-S1，迁移 0136） | 只存页面保存过的运维参数（键、值、版本号、最后修改人）；键、默认值、范围与保存权限只在代码登记表 `domain/platform-settings.ts` 中定义，没有记录或值为 null 的键按默认值；恢复默认时保留该行、值存 null、版本号继续递增；Runtime 容量与超时、钉钉四项不在本表（分别在 `runtimes` / `runtime_configurations` 与 `dingtalk_app_configurations`），经平台配置接口读写；每次保存写审计 `platform.setting.update` |
| `operational_events`（视图） | 运营事件投影 | 只读投影，不含业务正文 |

## 数据库触发器

不变量尽量由数据库保证，应用逻辑出错也不会写出不一致的数据。

| 触发器（表） | 作用 |
| --- | --- |
| `agent_versions_immutable`、`skill_versions_immutable`、`memory_versions_immutable`、`skill_test_bindings_immutable` | 已发布版本与证据不可修改 |
| `users_personal_workspace_provisioning`（users） | 为新用户创建默认个人空间 |
| `personal_workspace_membership_guard`、`team_workspace_single_owner`（workspace_members） | 保护个人空间成员关系；团队空间必须有且只有一名负责人（`DW001`） |
| `roles_bump_local_authorization`、`user_roles_bump_local_authorization` | 授权变化递增本地授权版本 |
| `users_create_execution_principal`、`agents_create_execution_principal`、`tenants_create_execution_principal` | 自动创建人、Agent、系统执行身份 |
| `tasks_assign_initiator_principal` | 按来源写入并校验 Task 发起身份 |
| `run_attempts_pin_task_executor_principal` | 把 Attempt 执行身份固定到声明的 Agent 或平台 |
| `runs_ensure_task_identity`、`runs_sync_task_status` | 会话 Run 自动建 Task；Run 状态同步到 Task |
| `runs_ensure_budget_account`、`run_attempts_settle_budget_fallback` | 建立预算账户；Attempt 结束时兜底结算或释放预留 |

## 运行终态与恢复

Run 和 Attempt 的普通状态转换不能从终态回退。只有失败或取消的 Run 接受显式重试：创建新 Attempt 并重新排队，原 Attempt 和事件保持不变。

服务重启将失去 Worker 的活动 Attempt 收敛为失败，只恢复尚未执行的排队 Manifest；审批等待和管理助手动作各自在启动时对账。浏览器使用稳定事件 ID 续传，不能用单 Attempt 的序号替代全 Run 顺序。

## 迁移入口

**下游占用的编号：** `0183`～`0188` 已由下游 fork `globalsinocode/dsh-work` 使用（2026-12-16 同步：下游原 0150～0153 改号为 0183～0186，另加 0187；同日 Data Hub 试点又加 0188，OAuth 身份映射），上游不得使用，下一个上游迁移从 `0189` 开始。

- [基础模型](../../server/migrations/0001_m2_platform.sql) 与后续运行、能力和文件迁移。
- [对象授权](../../server/migrations/0010_m4_authorization.sql)、[个人空间](../../server/migrations/0013_m5_personal_workspaces.sql)、[团队空间授权](../../server/migrations/0022_team_workspace_authorization.sql)。
- [服务端 Session](../../server/migrations/0014_m6_ai_hub_sso.sql)、[本地授权](../../server/migrations/0016_identity_owned_authorization.sql)、[业务员工](../../server/migrations/0017_business_user_directory.sql)、[升级对账](../../server/migrations/0018_fail_closed_directory_reconciliation.sql)、[独立账号](../../server/migrations/0077_local_identity.sql)。
- [多入口 OIDC 事务](../../server/migrations/0020_multi_origin_oidc.sql)、[团队共享文件逻辑移除](../../server/migrations/0024_workspace_file_removal.sql)、[逻辑文件与版本](../../server/migrations/0025_workspace_file_versions.sql)。
- [对话删除](../../server/migrations/0190_chat_delete.sql)：消息与 Run 的逻辑删除标记、会话历史修订号（摘要按它失效）、群组从本人对话列表移除。
- [全局规则](../../server/migrations/0189_agent_global_rules.sql)：新增 `agent_global_rules` 与每租户一行的修订号 `agent_global_rules_revisions`；编号先预留、晚于 0190～0197 合入，执行器按“未执行”补跑。
- [定时任务自动暂停](../../server/migrations/0191_automation_auto_pause.sql)：连续被拒次数与自动暂停原因。
- [群聊回复与执行通知](../../server/migrations/0192_group_reply_notifications.sql)：消息引用、原提问者、三类群聊执行通知。
- [群里提问与代答](../../server/migrations/0193_group_agent_questions.sql)：提问受理的回答、回答人与对应执行，并入卡片的消息标记。
- [群助手](../../server/migrations/0194_group_assistant.sql)：推荐的“只能单聊”与“交给它”受理记录、转出问题的标记、群知识库，内置规划助手改为群助手并更新各空间的成员版本。
- [群助手自动回复](../../server/migrations/0195_group_auto_reply.sql)：空间的档位与协助同事、待回复记录、动态类型 `auto_reply_changed`。
- [Agent 指定模型](../../server/migrations/0196_agent_model_binding.sql)：`agents.provider_model_id`，外键保证被使用的模型不能删除。
- [群聊连续提问合并](../../server/migrations/0197_group_question_merge.sql)：`runs` 的提问 Agent 成员、提问附件与并入的执行。
- [删除 AI Hub 登录](../../server/migrations/0129_remove_ai_hub_login.sql)：删除 0014～0020、0042 建立的 OIDC 事务、初始管理员认领与目录同步表及会话令牌列。
- [Agent 发布治理](../../server/migrations/0039_agent_release_governance.sql)、[自动任务](../../server/migrations/0040_agent_automations.sql)、[工具绑定修订](../../server/migrations/0047_tool_binding_revisions.sql)、[MCP 治理](../../server/migrations/0053_mcp_connector_governance.sql)。
- [PF-01 Task 与外部操作基础](../../server/migrations/0050_task_operation_foundation.sql)、[无 Session 执行与 Task Artifact](../../server/migrations/0051_session_neutral_task_execution.sql)、[累计预算](../../server/migrations/0052_task_cumulative_budgets.sql)。
- [持久化等待与审批](../../server/migrations/0061_persistent_wait_and_approval.sql)、[受控记忆](../../server/migrations/0062_controlled_memory.sql)、[执行身份](../../server/migrations/0064_execution_principals.sql)。
- [Agent 数据平面](../../server/migrations/0072_agent_data_plane.sql)（已由 0087 删除）、[Agent 主动任务](../../server/migrations/0074_agent_owned_routines.sql)、[负责人错误码](../../server/migrations/0080_workspace_owner_errcode.sql)、[知识分段检索](../../server/migrations/0081_knowledge_chunks.sql)（已由 0115 删除）。
- [删除 Agent 委派](../../server/migrations/0083_remove_agent_delegation.sql)：移除 `task_delegations` 与版本上的委派策略；历史子任务仍保留 `delegation` 来源类型，但不能重试。
- [Agent 级岗位权限](../../server/migrations/0084_agent_level_access.sql)：可见角色从版本迁到 Agent（取当前发布版本，未发布取草稿），删除版本上的可见角色与数据范围上限。
- [Agent 验证与发布](../../server/migrations/0085_agent_validations.sql)：版本增加待发布状态并冻结不可变；新增自定义测试问题、验证与验证案例；发布记录转为审计事件后删除候选、试运行、版本证据、Agent 包、早期测试与发布记录六张表。
- [Agent 运行记录索引](../../server/migrations/0086_agent_run_history_index.sql)：详情页按 Task 的执行身份读取最近 Run。
- [删除 Agent 数据平面](../../server/migrations/0087_remove_agent_data_plane.sql)：删除工作数据（集合、记录、提案、私有状态、安装实例）共 11 张表；旧版本定义中的 `data` 声明不再读取。
- [删除旧的角色与数据范围存储](../../server/migrations/0161_drop_legacy_role_scope_storage.sql)（RO-S6）：删除 `data_scope_grants`、`agent_principal_scope_grants`、`agent_principal_role_grants`、`org_department_grants` 四张表，以及 `agents`、`skills` 的 `visible_role_ids`，`agent_routines` 的 `approved_role_ids`、`approved_data_scopes`，`authentication_sessions.data_scopes`，`memory_candidates`、`memory_versions` 的 `allowed_role_ids`；已固定的 Manifest 快照不变。
- [删除用户角色来源列](../../server/migrations/0162_user_roles_drop_source_key.sql)（RO-S7）：删除 `user_roles.source_key` 及其索引和检查约束，主键改为 (tenant_id, user_id, role_id)，员工角色触发器不再写来源。
- [删除安全审计员角色](../../server/migrations/0163_drop_auditor_role.sql)：删除 RO-S4 遗留的 `role-auditor`（`admin:read`、`audit:read`）及其持有关系，持有人写入 `role_consolidation_report`（`role_removed`）；需要只读管理的人改授模块管理员角色。
- [企业知识库接入 WeKnora](../../server/migrations/0115_weknora_knowledge.sql)：新增连接、知识库、部门授权、会话所选知识库与引用快照五张表，给带 `workbench:use` 的角色加 `knowledge:view`；删除原有本地知识库四张表、两篇合成文档与检索函数。
- [知识库重排序结果](../../server/migrations/0127_knowledge_rerank_outcome.sql)：连接上增加最近一次检索的重排序结果与时间，供管理端健康状态显示（知识库优化 O5）。
- [知识引用来源](../../server/migrations/0128_knowledge_citation_source.sql)：引用快照增加 `source`，区分执行前检索与 Agent 检索工具（功能规则第 11 节，KO9）。
- [补写 Skill 安装名称](../../server/migrations/0130_backfill_skill_installation_key.sql)：为经已删除的文本接口写入的 Skill 与种子 Skill 补写 `installation_key`（规则同 0035，审核中的员工提交、已被占用的名称除外，同名只补一行），使安装同名包生成其下一版本（功能规则 5.3）。
- [MCP 发送员工身份](../../server/migrations/0131_mcp_employee_identity.sql)：Connector 的“发送员工身份”开关、每个 Attempt 下发的调用上下文与调用审计的 `call_context`（外部业务应用接入方案 EA-S1）；开关列与调用上下文表已由 0176 删除。
- [读取网页开关](../../server/migrations/0132_agent_web_fetch.sql)：`agent_versions.web_fetch_enabled`（默认关闭；迁移 `0154` 起改为 `agent_spec.capabilities.webFetch`），见读取网页方案。
- [错误记录](../../server/migrations/0133_error_tracking.sql)：新增 `error_groups` 与 `error_occurrences`，按指纹归并并脱敏保存，见错误记录与使用情况方案；[页面访问](../../server/migrations/0134_product_events.sql)：新增 `product_events`（OBS-S2）；[使用情况索引](../../server/migrations/0135_usage_analytics_indexes.sql)：按发起人查询运行与未使用名单的索引。
- 上游 `027a5de4` 带来的 7 个迁移：[运行参数](../../server/migrations/0136_platform_settings.sql)：新增 `platform_settings`（RP-S1）；[钉钉参数修订](../../server/migrations/0137_dingtalk_parameters_revision.sql)：钉钉四项参数改用 `parameters_revision`；[会话活动索引](../../server/migrations/0138_runs_by_session_updated_index.sql)；[删除重复事件索引](../../server/migrations/0139_drop_duplicate_run_events_index.sql)；[Attempt Manifest 派生列](../../server/migrations/0140_run_attempts_manifest_columns.sql)；[移动端会话来源](../../server/migrations/0141_mobile_app_sessions.sql)；[保留期清理索引](../../server/migrations/0142_retention_purge_indexes.sql)。除 0139 删除重复索引外均只新增表、列或索引，向后兼容。
- 下游自有功能的迁移（原 0136～0141，2026-12-02 因与上游撞号重编号为 0143～0148）：[个人知识库归属](../../server/migrations/0143_personal_knowledge_bases.sql)：`external_knowledge_bases.owner_user_id` 与部门归属二选一；[Skill 分类清单](../../server/migrations/0144_skill_category_taxonomy.sql)：历史自由文本归为“其他”；[语音转写](../../server/migrations/0145_speech_transcription.sql)、[提示词增强](../../server/migrations/0146_prompt_enhancements.sql)、[转写上传限额](../../server/migrations/0147_speech_transcription_limits.sql)、[转写策略证据](../../server/migrations/0148_speech_transcription_policy_evidence.sql)：新增语音转写与提示词增强的表、列和索引，见功能规则第 2.5 节。
- [终端统计](../../server/migrations/0149_usage_terminals.sql)：`product_events.terminal` 与 `runs.client_terminal` 可空终端类别列（上游运营概览改版 UO-S1，原编号 0143，为避开下游 0143～0148 改为 0149；语句幂等、不改写已有行），见运营概览改版方案。
- [知识库父子树与删除占位](../../server/migrations/0183_knowledge_base_hierarchy.sql)：`external_knowledge_connections.configuration_revision`；`external_knowledge_bases.parent_id`（同租户自引用 FK 与部分索引）与 `deleting` 状态、删除快照列；无旧数据回填（迁移前存量库都是根库），见[企业知识库父子库方案](knowledge-base-hierarchy-plan.md)。
- [清空旧语音转写](../../server/migrations/0187_purge_speech_transcription.sql)（下游，2026-12-16）：清空 `speech_transcription_settings`、`speech_transcription_attempts`、`speech_transcription_slots`，并删除旧配置引用的 `credential_refs`（`credential_secrets` 级联删除）；只删数据，不删表。

- [取消发送员工身份](../../server/migrations/0176_drop_mcp_employee_identity.sql)（UA-S0）：删除 `mcp_connector_profiles.employee_identity_enabled` 与 `mcp_attempt_call_contexts`，不可回滚；`mcp_invocation_audits.call_context` 保留为历史记录（MCP 员工个人授权方案 5.0）。
- [MCP 员工个人授权](../../server/migrations/0177_mcp_user_authorizations.sql)（UA-S1a）：新增 `mcp_user_authorizations`、`mcp_attempt_skips`、`mcp_connector_profiles.token_instructions` 与 `mcp_invocation_audits.auth_type`；只加表与列，可与上一版本同时运行；回退到上一版本前不能存在个人 Token 的 Connector（上一版本不认识该认证方式）。
- [MCP 员工 OAuth](../../server/migrations/0180_mcp_oauth.sql)（UA-S2a）：新增 `mcp_oauth_clients`、`mcp_oauth_authorization_requests` 与 `mcp_user_authorizations` 的令牌有效期、刷新占用，调用审计的认证方式增加 `user_oauth`；只加表与列、放宽取值，可与上一版本同时运行；登记过员工 OAuth 的 Connector 后，回退前须先删除它们。
- [个人应用目录](../../server/migrations/0181_user_app_shortcuts.sql)：新增 `user_app_shortcuts` 表与按 `(tenant_id, owner_user_id, updated_at desc)` 的查询索引，带租户复合外键（用户级联删除、来源会话与 Run 列级置空）及长度 `CHECK` 约束；只加表与索引，可与上一版本同时运行。
- [语音输入](../../server/migrations/0182_speech_input.sql)（语音输入 PR 1）：新增 `speech_settings`、`speech_sessions` 与按 `(tenant_id, created_at)` 的清理索引；只加表与索引，可与上一版本同时运行。
迁移编号按文件名前缀登记，不按文件数量推算：`0039` 前缀有两个历史文件（`0039_agent_release_governance.sql`、`0039_skill_test_attempt_evidence.sql`），这是已执行迁移不得改名留下的重复编号，新增迁移使用下一个未占用编号（如 `0149`、`0150`）。

新增变更使用新的顺序迁移，保留已应用迁移；迁移运行器以咨询锁串行执行并校验已执行迁移的 SHA-256，修改已执行迁移会拒绝启动。应用回滚不会自动降低 Schema，至少保持上一版本兼容；破坏性清理需独立安排。操作流程见 [部署手册](../release/mac-mini-deployment-runbook.md)。

## 数据保留与安全

模型隐藏推理和密钥不进入数据库、日志或 SSE。消息正文与运营审计分开管理；管理端治理摘要不等于开放全量业务消息读取。文件进入 Runtime 前执行权限、类型和路径校验，企业扫描、保留期、备份与清理策略需要按环境落实。数据库与 `DSH_WORK_DATA_ROOT`（上传文件、成果、Skill 文件）必须成组备份和恢复。

完整契约见 [内部端口与契约](../development/internal-ports.md)，回归和真实验收要求见 [开发与测试](../development/development.md)。

- [OAuth 身份映射](../../server/migrations/0188_mcp_oauth_verified_subjects.sql)新增按连接器保存的用户信息地址和身份映射。管理端探活只核对操作员本人已授权的会话。
