/**
 * 错误码说明（错误记录定位优化方案 6.5，EL7）：错误码 → 中文名、可能原因、处理建议与相关页面。
 * 服务端随错误记录接口返回，前端不维护第二份。键分三类，互不冲突：
 * - 错误码原样（运行失败码 `RUN_TIMEOUT`、接口错误码 `internal_error` 等）；
 * - `failure:<类型>`：浏览器接口失败的失败类型（网络失败、超时、设备离线）；
 * - `kind:<类型>`：没有错误码的浏览器与进程异常（渲染、脚本、Promise、白屏、实时流、进程异常）；
 * - `rule:<规则名>`：DSH 诊断输出命中的白名单规则（EL8）。
 */

export interface ErrorExplanationLink {
  label: string
  /** 管理端路由路径。 */
  path: string
}

/**
 * 失败分层（2026-12-04）：运行与工具失败码分三层，只用于说明与排查，不改变授权与执行。
 * - `platform`：平台与执行环境（服务重启、DSH、执行容器、容量、网络），由运维处理；
 * - `model_tool`：模型厂商与工具（额度、限流、密钥、连接器、工具执行），按模型治理或工具配置处理；
 * - `policy`：权限、审批与人为操作（撤权、审批、取消），一般无需处理。
 * 原因不确定的码（超时、无回答、未记录）与接口、浏览器类不分层。
 */
export type ErrorLayer = 'platform' | 'model_tool' | 'policy'

export interface ErrorExplanation {
  /** 说明所对应的键（错误码、`failure:<类型>` 或 `kind:<类型>`）。 */
  key: string
  name: string
  cause: string
  advice: string
  links: ErrorExplanationLink[]
  /** 执行与运行时类：详情另显示当前系统健康摘要。 */
  health: boolean
  /** 失败分层；不分层的为 null。 */
  layer: ErrorLayer | null
  /** 平台是否会自动重试：只有无人值守的定时执行被服务重启中断时重试一次（domain/restart-retry.ts）。 */
  autoRetry: string | null
}

const HEALTH = { label: '系统健康', path: '/health' }
const RUNTIMES = { label: 'Runtimes', path: '/runtimes' }
const MODELS = { label: '模型治理', path: '/model-governance' }
const CONFIG = { label: '平台配置', path: '/platform-config' }
const CONNECTORS = { label: 'MCP 连接器', path: '/connectors' }
const DATA_PROTECTION = { label: '数据防护', path: '/data-protection' }
const SKILLS = { label: 'Skill 管理', path: '/skills' }

/** 见 domain/restart-retry.ts。 */
const RESTART_AUTO_RETRY = '定时任务、Agent 主动任务与项目任务的定时执行会在重启后自动重试一次（从头执行）；员工停止过、之后已成功执行过、原运行有过或可能有过外部操作、或受理已超过 2 小时的不重试。'

type Entry = Omit<ErrorExplanation, 'key' | 'links' | 'health' | 'layer' | 'autoRetry'> & {
  links?: ErrorExplanationLink[]; health?: boolean; layer?: ErrorLayer; autoRetry?: string
}

const ENTRIES: Record<string, Entry> = {
  // —— 运行失败码 ——
  RUN_TIMEOUT: {
    name: '运行超时',
    cause: '运行时长达到上限，通常是工具调用卡住、模型长时间没有响应，或任务本身过大。',
    advice: '看“卡在哪里”：同一工具反复超时时检查该工具；卡在启动阶段时检查执行镜像与 Runtime 容量；任务过大时请员工缩小范围，或在平台配置中调整运行时限。',
    links: [HEALTH, CONFIG], health: true,
  },
  RUNTIME_EXECUTION_FAILED: {
    name: '运行时执行失败',
    cause: 'DSH 在执行中返回了内部错误（常见为 Internal error），平台没有拿到更具体的分类。',
    advice: '对照同一时间的系统健康（磁盘余量、执行镜像）；反复出现时按运行编号在服务器上查看 DSH 日志。',
    links: [HEALTH, RUNTIMES], health: true,
  },
  RUNTIME_WORKER_CRASH: {
    name: '执行进程异常退出',
    cause: 'DSH 执行进程在运行中意外退出，常见于内存不足或执行环境被清理。',
    advice: '检查服务器内存与磁盘余量；集中出现时查看 Runtime 日志中的退出原因。',
    links: [HEALTH, RUNTIMES], health: true,
  },
  RUNTIME_UNAVAILABLE: {
    name: '执行服务不可用',
    cause: 'DSH 或平台模型网关暂时不可用，本次运行没有开始执行。',
    advice: '在系统健康与 Runtimes 中检查 DSH 状态；服务刚重启时稍后重试即可。',
    links: [HEALTH, RUNTIMES], health: true,
  },
  RUNTIME_DISPATCH_FAILED: {
    name: '运行派发失败',
    cause: '平台把运行交给执行服务时失败，运行没有开始。',
    advice: '检查 DSH 与执行镜像状态；持续出现时查看服务端日志。',
    links: [HEALTH, RUNTIMES], health: true,
  },
  RUNTIME_CANCELLED_UNEXPECTEDLY: {
    name: '执行被意外中止',
    cause: 'DSH 报告运行被取消，但平台没有发出取消。',
    advice: '对照同一时间是否有服务重启或执行进程异常；反复出现时查看 Runtime 日志。',
    links: [HEALTH, RUNTIMES], health: true,
  },
  EXECUTION_CONTAINER_UNAVAILABLE: {
    name: '执行容器不可用',
    cause: '执行镜像缺失或 Docker 不可用，平台无法为运行启动执行容器（本机曾因每日清理删除执行镜像出现）。',
    advice: '在系统健康中检查执行镜像与 Docker；重新构建或拉取执行镜像后会自动恢复。',
    links: [HEALTH], health: true,
  },
  EXECUTION_CONTAINER_UNRECOVERABLE: {
    name: '执行容器无法恢复',
    cause: '执行容器没能静止或回收，任务被停止，成果没有收集。',
    advice: '检查 Docker 状态与磁盘余量；必要时清理残留容器后重试。',
    links: [HEALTH], health: true,
  },
  EXECUTION_WORKSPACE_LIMIT: {
    name: '工作区超出大小上限',
    cause: '运行中工作区写入的文件超过上限，任务被停止。',
    advice: '请员工减少一次处理的文件数量或大小；确有需要时调整工作区上限。',
    links: [CONFIG],
  },
  EXECUTION_DISK_LOW: {
    name: '磁盘余量不足',
    cause: '数据卷剩余空间低于阈值，平台暂停运行命令。',
    advice: '清理服务器磁盘空间（旧镜像、日志、过期文件）后重试。',
    links: [HEALTH, CONFIG], health: true,
  },
  BACKGROUND_CAPACITY_EXHAUSTED: {
    name: '后台容量已满',
    cause: '同时进行的后台运行达到上限，本次运行没有开始。',
    advice: '稍后重试；经常出现时在平台配置中调整后台并发上限。',
    links: [CONFIG],
  },
  AUTOMATION_CAPACITY_EXHAUSTED: {
    name: '定时任务容量已满',
    cause: '同时进行的定时任务达到上限，本次没有执行。',
    advice: '错开定时任务的执行时间，或在平台配置中调整并发上限。',
    links: [CONFIG],
  },
  SERVICE_RESTARTED: {
    name: '服务重启中断',
    cause: '运行进行中平台服务重启（升级或进程异常退出），运行无法从中断处继续。',
    advice: '对照同一时间的服务进程异常；升级时选择空闲时段。员工对话需员工自行重新发起。',
    links: [HEALTH],
    autoRetry: RESTART_AUTO_RETRY,
  },
  SERVICE_SHUTDOWN: {
    name: '服务关闭中断',
    cause: '运行进行中执行服务正在关闭，已生成的内容会保留。',
    advice: '一般无需处理；升级时选择空闲时段。',
    autoRetry: RESTART_AUTO_RETRY,
  },
  AUTHORIZATION_REVOKED: {
    name: '执行授权已撤销',
    cause: '运行中员工的权限或 AI 同事的可用范围被收回，平台停止了运行。',
    advice: '确认收权是否符合预期；员工仍需使用时重新授权。',
  },
  AUTHORIZATION_CHECK_UNAVAILABLE: {
    name: '授权检查不可用',
    cause: '平台在运行中复核权限时无法完成检查，为安全起见停止了运行。',
    advice: '检查数据库与服务端状态后重试。',
    links: [HEALTH], health: true,
  },
  MODEL_INVOCATION_FAILED: {
    name: '模型调用失败',
    cause: '模型服务返回错误，本轮生成没有完成。',
    advice: '在模型治理中检查该模型的密钥与可用性；偶发时稍后重试。',
    links: [MODELS],
  },
  MODEL_UPSTREAM_UNAVAILABLE: {
    name: '模型服务暂时不可用',
    cause: '连接模型厂商失败、超时或厂商服务端出错。',
    advice: '查看模型厂商状态；持续失败时更换默认模型路由，或该 Agent 指定的模型。',
    links: [MODELS],
  },
  MODEL_ROUTE_UNAVAILABLE: {
    name: '模型路由不可用',
    cause: '请求的模型与本次运行固定的模型路由不符，或运行创建于路由生效之前。',
    advice: '检查模型治理中的默认路由，或该 Agent 指定的模型；重新执行会按当前设置运行。',
    links: [MODELS],
  },
  MODEL_CREDENTIAL_INVALID: {
    name: '模型厂商密钥不可用',
    cause: '平台保存的模型厂商密钥缺失、无效或已被吊销。',
    advice: '在模型治理中重新录入该厂商的 API Key。',
    links: [MODELS],
  },
  MODEL_QUOTA_EXHAUSTED: {
    name: '模型厂商额度已用尽',
    cause: '模型厂商返回额度或余额不足。',
    advice: '充值，或更换默认模型路由、该 Agent 指定的模型。',
    links: [MODELS],
  },
  MODEL_RATE_LIMITED: {
    name: '模型厂商限流',
    cause: '模型厂商限制了请求频率，自动重试后仍未成功。',
    advice: '频繁出现时检查厂商配额，或错开定时任务。',
    links: [MODELS],
  },
  NETWORK_UNAVAILABLE: {
    name: '执行环境网络不可用',
    cause: '执行中访问外部网络失败或连接中断。',
    advice: '检查服务器出网与代理设置；只在某个网站失败时多为对方限制。',
    links: [HEALTH],
  },
  CONNECTOR_TIMEOUT: {
    name: '企业系统连接超时',
    cause: '任务启动时连接 MCP 连接器（企业系统）或调用它超时。',
    advice: '检查该连接器的服务状态与网络。',
    links: [CONNECTORS],
  },
  CONNECTOR_UNAVAILABLE: {
    name: '企业系统不可用',
    cause: 'MCP 连接器（企业系统）不可用或拒绝连接。',
    advice: '在 MCP 连接器中检查连接状态与凭据。',
    links: [CONNECTORS],
  },
  APPROVAL_EXPIRED: {
    name: '审批已过期',
    cause: '等待审批的运行超过有效期，没有继续执行。',
    advice: '提醒审批人及时处理；员工可重新发起。',
  },
  APPROVAL_REJECTED: {
    name: '审批被拒绝',
    cause: '审批人拒绝了运行中的操作。',
    advice: '一般无需处理。',
  },
  APPROVAL_ORPHANED: {
    name: '审批状态不一致',
    cause: '等待审批的运行与审批记录对不上，平台已结束该运行。',
    advice: '员工可重新发起；反复出现时查看服务端日志。',
  },
  CANCELLED: {
    name: '已取消',
    cause: '运行被取消：多为员工点了停止，或权限被收回。',
    advice: '一般无需处理；同一 AI 同事反复被取消时，检查是否运行过慢。',
  },
  EMPTY_ANSWER: {
    name: '成功但没有回答',
    cause: '运行完成但没有回答文字，常见于命令被拒绝、模型只调用了工具，或磁盘余量不足时命令被拒绝。',
    advice: '打开运行查看步骤；同时检查磁盘余量。',
    links: [HEALTH], health: true,
  },
  UNKNOWN: {
    name: '未记录原因',
    cause: '运行失败但没有记录错误码，多为较早版本的运行。',
    advice: '打开运行查看步骤与事件。',
  },
  // —— 工具失败码 ——
  TOOL_TIMEOUT: {
    name: '工具调用超时',
    cause: '某个工具在时限内没有返回结果。',
    advice: '看“卡在哪里”中的工具名：命令类工具检查脚本是否卡住，连接器检查对方服务。',
  },
  TOOL_PERMISSION_DENIED: {
    name: '工具调用被拒绝',
    cause: '工具调用不在 AI 同事或员工的授权范围内，或命令被安全策略拦截。',
    advice: '确认 AI 同事的能力配置；确属需要时调整授权。',
  },
  TOOL_EXECUTION_FAILED: {
    name: '工具执行失败',
    cause: '工具执行返回错误。',
    advice: '打开运行查看该工具的结果。',
  },
  TOOL_INPUT_INVALID: {
    name: '工具参数不符合要求',
    cause: '模型给出的工具参数没有通过校验。',
    advice: '偶发时无需处理；同一工具反复出现时检查工具描述。',
  },
  TOOL_UNAVAILABLE: {
    name: '工具不可用',
    cause: '调用的工具当前不可用（被停用或所依赖的服务不可用）。',
    advice: '在 Runtimes 中检查内置工具与停用列表。',
    links: [RUNTIMES],
  },
  TOOL_RESULT_UNKNOWN: {
    name: '工具结果未知',
    cause: '工具调用中断，平台无法确认是否已经执行。',
    advice: '对有副作用的操作（写入企业系统）请到对方系统核对结果。',
  },
  // —— 接口错误码 ——
  internal_error: {
    name: '服务端未预期异常',
    cause: '服务端代码遇到未处理的异常，属于平台缺陷。',
    advice: '按堆栈定位代码并修复。',
  },
  operation_failed: {
    name: '服务端未预期异常',
    cause: '服务端代码遇到未处理的异常，属于平台缺陷。',
    advice: '按堆栈定位代码并修复。',
  },
  request_failed: {
    name: '请求失败',
    cause: '接口返回失败但没有给出错误码。',
    advice: '对照同一链路编号的服务端记录。',
  },
  workbench_runtime_not_configured: {
    name: '对话服务未配置',
    cause: '员工端对话所需的执行服务没有配置或不可用。',
    advice: '在系统健康与 Runtimes 中检查 DSH 配置。',
    links: [HEALTH, RUNTIMES], health: true,
  },
  assistant_unavailable: {
    name: '管理助手不可用',
    cause: '管理端助手所需的数据库或执行服务没有配置。',
    advice: '检查 DSH 配置与数据库连接。',
    links: [HEALTH], health: true,
  },
  FILE_EXTRACTION_UNAVAILABLE: {
    name: '文件解析不可用',
    cause: '员工上传的 PDF、Word 或表格没能开始解析：Docker 或执行镜像不可用，或同时上传较多、排队超过 60 秒。文件没有保存。',
    advice: '在系统健康中检查执行镜像与 Docker，恢复后自动可用；偶尔出现多为排队，员工重试即可。',
    links: [HEALTH], health: true,
  },
  DATA_POLICY_UNAVAILABLE: {
    name: '数据防护不可用',
    cause: '发往模型前的数据防护检查无法完成（规则未能加载或检查服务异常），为避免泄露，本轮没有发送给模型。',
    advice: '在数据防护页确认规则状态；持续出现时检查服务端日志与数据库连接。',
    links: [DATA_PROTECTION, HEALTH],
  },
  MODEL_ROUTE_NOT_READY: {
    name: '模型路由未就绪',
    cause: '默认模型路由尚未配置完成，或该 Agent 指定的模型已停用，或所需的模型密钥未录入、未通过校验。',
    advice: '在模型治理中完成默认路由、模型与密钥配置，或为该 Agent 改用其他模型后重试。',
    links: [MODELS],
  },
  MCP_DISCOVERY_UNAVAILABLE: {
    name: 'MCP 检查能力不可用',
    cause: '当前 DSH Runtime 没有接入 MCP 工具发现能力，无法检查连接器提供的工具。',
    advice: '在 Runtimes 中确认 DSH 版本与配置；升级或重启 Runtime 后重试。',
    links: [RUNTIMES, CONNECTORS], health: true,
  },
  MCP_CONNECTION_TEST_FAILED: {
    name: 'MCP 连通测试失败',
    cause: '平台无法连上该 MCP 连接器，常见为地址、凭据或网络不通。',
    advice: '在 MCP 连接器页核对地址与凭据，确认服务器能访问该地址后重新测试。',
    links: [CONNECTORS],
  },
  MCP_CONNECTOR_ENABLE_PROBE_FAILED: {
    name: 'MCP 连接器启用探测失败',
    cause: '启用前平台先探测连接器，没有通过，连接器保持停用；失败类别见提示（如超时、连不上、认证失败）。',
    advice: '在 MCP 连接器页核对地址与凭据，确认服务器能访问该地址后重新启用。',
    links: [CONNECTORS],
  },
  MCP_SERVICE_UNREACHABLE: {
    name: '授权时 MCP 服务连不上',
    cause: '员工保存个人 Token 时，平台无法连上该服务，Token 没有保存；常见为地址不对、服务未启动或平台服务器访问不到。',
    advice: '在 MCP 连接器页核对地址，确认平台服务器能直接访问该服务后，请员工重新授权。',
    links: [CONNECTORS],
  },
  MCP_OAUTH_UNREACHABLE: {
    name: '登记时读不到 OAuth 授权信息',
    cause: '管理员检查授权方式、登记或重新注册时，平台连不上该服务或它的授权服务器，没有登记或改动客户端；常见为服务暂时不可用，或平台服务器访问不到。',
    advice: '确认平台服务器能直接访问该服务及其授权服务器（不经代理）后，在 MCP 连接器页重试。',
    links: [CONNECTORS],
  },
  MCP_OAUTH_CLIENT_REJECTED: {
    name: 'MCP 的 OAuth 客户端被拒',
    cause: '运行启动前刷新员工的 OAuth 令牌时，提供方不接受平台的客户端：常见为 Client Secret 到期、被重置，或客户端在提供方被删除。令牌过期后，员工的运行会跳过该连接器。',
    advice: '在 MCP 连接器页打开该连接器的详情：客户端为自动注册的，点“重新注册”，员工须重新授权；手工填写的，更换 Client Secret，员工不需要重新授权，但客户端已在提供方被删除时，只能删除该连接器后重新登记。',
    links: [CONNECTORS],
  },
  MCP_OAUTH_REFRESH_REJECTED: {
    name: 'MCP 的 OAuth 令牌无法刷新',
    cause: '提供方拒绝了刷新请求，且原因不是员工的授权失效；常见为提供方调整了授权要求。',
    advice: '按错误码核对提供方对该客户端的设置；持续出现时重新登记该连接器。',
    links: [CONNECTORS],
  },
  MCP_OAUTH_INSUFFICIENT_SCOPE: {
    name: 'MCP 服务要求更多权限',
    cause: '员工的授权有效，但登记时选择的权限不够，服务拒绝访问，运行跳过了该连接器。员工重新授权得到的权限相同。',
    advice: '登记后不能改权限：用需要的权限重新登记该连接器，再请员工授权。',
    links: [CONNECTORS],
  },
  SKILL_DEPENDENCIES_UNAVAILABLE: {
    name: 'Skill 依赖未就绪',
    cause: 'Skill 声明的 Python 依赖尚未配置并通过验证，因此不能发布。',
    advice: '在 Skill 管理中完成依赖登记与验证后再发布。',
    links: [SKILLS],
  },
  agent_runs_unavailable: {
    name: 'Agent 运行记录不可用',
    cause: '服务端没有配置 PostgreSQL，无法读取 Agent 运行记录。',
    advice: '检查数据库连接配置后重启服务。',
    links: [HEALTH],
  },
  agent_validation_unavailable: {
    name: 'Agent 验证服务不可用',
    cause: '服务端没有配置 PostgreSQL，Agent 发布前的验证无法进行。',
    advice: '检查数据库连接配置后重启服务。',
    links: [HEALTH],
  },
  skill_installation_unavailable: {
    name: 'Skill 安装服务不可用',
    cause: '服务端没有配置 PostgreSQL，无法安装 Skill。',
    advice: '检查数据库连接配置后重启服务。',
    links: [HEALTH],
  },
  forbidden: {
    name: '没有权限',
    cause: '员工或管理员没有该操作的权限。',
    advice: '确认权限设置是否符合预期。',
  },
  not_found: {
    name: '对象不存在',
    cause: '要操作的对象不存在或已被删除。',
    advice: '一般无需处理。',
  },
  invalid_request: {
    name: '请求不符合要求',
    cause: '请求参数没有通过校验。',
    advice: '同一页面反复出现时检查前端版本是否与服务端一致。',
  },
  // —— 浏览器失败类型 ——
  'failure:network': {
    name: '网络失败',
    cause: '请求没有到达服务器或连接中断：员工网络不稳定、服务重启中，或反向代理超时。',
    advice: '对照同一时间是否有服务重启或服务端失败；集中在某个接口时检查该接口耗时与代理超时。',
  },
  'failure:timeout': {
    name: '请求超时',
    cause: '浏览器等待超时，服务端没有在时限内响应。',
    advice: '检查该接口的耗时与服务端负载。',
  },
  'failure:offline': {
    name: '设备离线',
    cause: '员工设备当时没有网络连接。',
    advice: '一般无需处理。',
  },
  // —— 没有错误码的异常 ——
  'kind:render': {
    name: '页面渲染错误',
    cause: '前端组件渲染时抛出异常，属于前端缺陷。',
    advice: '按堆栈定位组件并修复。',
  },
  'kind:script': {
    name: '脚本异常',
    cause: '前端脚本抛出未处理的异常，属于前端缺陷。',
    advice: '按堆栈定位代码并修复。',
  },
  'kind:promise': {
    name: '未处理的异步异常',
    cause: '前端异步操作失败且没有被处理。',
    advice: '按堆栈定位代码，补上失败处理。',
  },
  'kind:load': {
    name: '页面加载失败',
    cause: '页面脚本或资源没有加载成功（白屏），常见于发版后旧页面请求已删除的资源，或网络中断。',
    advice: '确认发版后员工已刷新页面；集中出现时检查静态资源服务。',
  },
  'kind:stream': {
    name: '实时进度中断',
    cause: '运行进度的实时流断开且重连失败，员工看不到最新进度。',
    advice: '检查反向代理对长连接的超时设置；运行本身不受影响。',
  },
  'kind:uncaught': {
    name: '服务进程异常',
    cause: '服务端进程出现未处理的异常或 Promise 拒绝，属于平台缺陷。',
    advice: '按堆栈定位代码并修复。',
  },
  // —— DSH 诊断规则（EL8，`rule:<规则名>`，规则见 modules/runtime/dsh-diagnostic-rules.ts）——
  'rule:fs_permission_denied': {
    name: '文件无权限',
    cause: 'DSH 读写工作区或执行环境中的文件时被拒绝（EACCES / EPERM），常见于目录属主或权限不对。',
    advice: '在服务器上检查 Runtime 工作目录与执行镜像挂载目录的属主和权限。',
    links: [HEALTH, RUNTIMES], health: true,
  },
  'rule:fs_not_found': {
    name: '文件不存在',
    cause: 'DSH 要用的文件或目录不存在（ENOENT），常见于工作区被提前清理或安装不完整。',
    advice: '确认 Runtime 安装完整、工作区没有被其他清理任务删除。',
    links: [RUNTIMES], health: true,
  },
  'rule:disk_full': {
    name: '磁盘空间不足',
    cause: '服务器磁盘已满（ENOSPC），DSH 无法写入会话或输出文件。',
    advice: '清理磁盘或扩容；系统健康中的磁盘余量低于阈值时会拒绝新运行。',
    links: [HEALTH], health: true,
  },
  'rule:connection_refused': {
    name: '连接被拒绝',
    cause: 'DSH 连接的服务没有在该端口监听（ECONNREFUSED），常见于模型网关、数据库或 MCP 服务未启动。',
    advice: '按提取的端口确认对应服务已启动；模型网关端口时检查服务端是否正常。',
    links: [HEALTH, CONNECTORS], health: true,
  },
  'rule:connection_reset': {
    name: '连接被重置',
    cause: '与外部服务的连接被对方中断（ECONNRESET），常见于代理超时或服务重启。',
    advice: '稍后重试；反复出现时检查代理与对方服务的日志。',
    links: [HEALTH], health: true,
  },
  'rule:dns_failed': {
    name: '域名解析失败',
    cause: 'DSH 无法解析外部服务的域名（ENOTFOUND / EAI_AGAIN），常见于服务器 DNS 或网络配置问题。',
    advice: '在服务器上检查 DNS 配置与外网访问；内网部署时确认连接器地址可解析。',
    links: [HEALTH, CONNECTORS], health: true,
  },
  'rule:out_of_memory': {
    name: '内存不足',
    cause: 'DSH 执行进程内存耗尽（heap out of memory / ENOMEM），常见于处理过大的文件或并发运行过多。',
    advice: '检查服务器内存与并发运行数；必要时请员工拆小任务。',
    links: [HEALTH, RUNTIMES], health: true,
  },
  'rule:module_not_found': {
    name: '缺少依赖模块',
    cause: 'DSH 或其工具缺少需要的模块，常见于 Runtime 安装不完整或升级后依赖未装好。',
    advice: '按提取的模块名在服务器上重新安装 Runtime 依赖，并在 Runtimes 中复查。',
    links: [RUNTIMES], health: true,
  },
}

const LAYER_KEYS: Record<ErrorLayer, string[]> = {
  platform: [
    'RUNTIME_EXECUTION_FAILED', 'RUNTIME_WORKER_CRASH', 'RUNTIME_UNAVAILABLE', 'RUNTIME_DISPATCH_FAILED',
    'RUNTIME_CANCELLED_UNEXPECTEDLY', 'EXECUTION_CONTAINER_UNAVAILABLE', 'EXECUTION_CONTAINER_UNRECOVERABLE',
    'EXECUTION_WORKSPACE_LIMIT', 'EXECUTION_DISK_LOW', 'BACKGROUND_CAPACITY_EXHAUSTED', 'AUTOMATION_CAPACITY_EXHAUSTED',
    'SERVICE_RESTARTED', 'SERVICE_SHUTDOWN', 'AUTHORIZATION_CHECK_UNAVAILABLE', 'NETWORK_UNAVAILABLE',
  ],
  model_tool: [
    'MODEL_INVOCATION_FAILED', 'MODEL_UPSTREAM_UNAVAILABLE', 'MODEL_ROUTE_UNAVAILABLE', 'MODEL_CREDENTIAL_INVALID',
    'MODEL_QUOTA_EXHAUSTED', 'MODEL_RATE_LIMITED', 'CONNECTOR_TIMEOUT', 'CONNECTOR_UNAVAILABLE',
    'TOOL_TIMEOUT', 'TOOL_PERMISSION_DENIED', 'TOOL_EXECUTION_FAILED', 'TOOL_INPUT_INVALID', 'TOOL_UNAVAILABLE',
    'TOOL_RESULT_UNKNOWN',
  ],
  policy: ['AUTHORIZATION_REVOKED', 'APPROVAL_EXPIRED', 'APPROVAL_REJECTED', 'APPROVAL_ORPHANED', 'CANCELLED'],
}

const LAYERS: Record<string, ErrorLayer> = Object.fromEntries(
  (Object.entries(LAYER_KEYS) as Array<[ErrorLayer, string[]]>).flatMap(([layer, keys]) => keys.map(key => [key, layer])),
)

export const ERROR_EXPLANATION_KEYS: readonly string[] = Object.keys(ENTRIES)

/** 查找说明；未登记的返回 null（页面显示原码与“暂无说明”）。 */
export function explainError(key: string | null | undefined): ErrorExplanation | null {
  if (!key) return null
  const entry = Object.hasOwn(ENTRIES, key) ? ENTRIES[key] : undefined
  if (!entry) return null
  return {
    key, name: entry.name, cause: entry.cause, advice: entry.advice, links: entry.links ?? [], health: entry.health ?? false,
    layer: entry.layer ?? LAYERS[key] ?? null, autoRetry: entry.autoRetry ?? null,
  }
}

/** 错误码的中文名；未登记的原样返回。 */
export function errorLabel(code: string): string {
  return explainError(code)?.name ?? code
}

/** 当前系统健康摘要（执行与运行时类错误的详情中显示；“当前状态，不代表发生时”）。 */
export interface RuntimeHealthSummary {
  dsh: 'available' | 'unavailable'
  executionContainer: 'available' | 'unavailable'
  diskLow: boolean
}
