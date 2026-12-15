# 员工端语音输入开发计划

对应设计方案：[voice-input-plan.md](voice-input-plan.md)  
状态：P0 交互原型已确认，可按阶段立项开发。

## 已确认的原型与产品边界

1. **桌面端（宽屏）**：发送按钮左侧提供麦克风图标；点击开始录音、再次点击结束并自动发送，录音中按 `Esc` 取消。
2. **移动端 / 钉钉 H5（窄屏）**：
   - 白底悬浮胶囊，右侧并排圆形描边**文字/语音模式切换图标**与**圆形 `+` 图标**（输入文字或执行中自动切换为发送/停止按钮）。
   - **默认文字模式**，记住员工上次选择；文字模式完全保持 #212 胶囊行为（点按展开卡片，工作空间、@ 提及、Skill 等不变）。
   - 语音模式下整条胶囊为“按住说话”；按下即创建 `AudioContext` 并开始采集缓冲，按住满 500ms 才建立 WebSocket，不足 500ms 只提示“说话时间太短”、不建连；上滑超过 `56px` 变红取消；浮层只展示波形、时长与实时字幕。
   - 两端均不显示识别服务商或模型名，语音发出的消息不加标记，占位文字不追加语音说明。
3. **自动发送与拦截边界**：
   - 仅当收到正常 `completed` 且开始录音时无草稿、无附件时自动触发 `submit()`；
   - 收尾 4.5 秒超时兜底、已有草稿/附件、或命中 `blockedReason` / 团队空间“带附件未 `@Agent`”时，文字只填入/追加到输入框，不自动发送；
   - Agent 执行中（`running`）隐藏语音入口；非 HTTPS 或无 `mediaDevices` 时自动隐藏。
4. **治理与数据边界**：管理端入口整合进「模型治理」（`ModelGovernanceView.vue` 第 3 个标签页「语音识别」），底层独立迁移 `0182`，API Key 加密入库，**总开关默认开启**（录入有效密钥后即生效，未配置密钥时员工端自动隐藏，管理员可随时关闭）；员工端不做外发提示；上游地址强校验 `wss://` + `*.aliyuncs.com` 白名单，仅平台管理员可改服务商、地址与密钥；单次最长时长属「平台配置」，没有平台配置修改权限时只读；语音用量记录按新增的 `speech_sessions.retention_days` 清理。

---

## 阶段拆解与 PR 规划

建议按 **1 个真机关卡 + 5 个独立可评审合入的 PR** 推进，总工期约 **7.5 天**：

### 关卡 M0：iOS 钉钉真机预检（Go/No-Go，0.5 天）

- **目标**：Android 手机浏览器与钉钉已通过；补测 **iOS 钉钉内置浏览器** 在 HTTPS 下的麦克风权限、16kHz PCM 采集（`AudioWorklet` 或降级）与音轨释放。
- **约束**：临时检测页仅用本地临时目录或脚本起 HTTPS 服务，**严禁放入 `apps/workbench-web/public/`**。
- **通过标准**：iOS 钉钉可正常采集并回放清晰 16kHz WAV，松手后系统录音指示灯立即消失。
- **结果**：2026-12-15 通过（iOS 钉钉采集与回放清晰、按下时即开始采集、松手后录音指示灯立即消失）。

---

### PR 1（M1b）：数据库迁移、语音连接设置与「模型治理」整合页（1.5 天）

先落地数据模型、配置存储与管理端入口，使后续流式服务可直接读取统一配置与用量存储。

#### 后端改动
- **新增迁移**：`server/migrations/0182_speech_input.sql`
  - `speech_settings`（单行表：`tenant_id`、`enabled` 默认 `true`、`provider`、`model`、`ws_url`、`credential_ref_id`、`updated_at`、`updated_by`）。
  - `speech_sessions`（用量表：`id`、`tenant_id`、`user_id`、`provider`、`model`、`audio_seconds`、`outcome`、`created_at`）。
- **平台配置数值项**：
  - `server/src/domain/platform-settings.ts`：新增 `speech.max_duration_seconds`（默认 `60`，范围 `10–120`）与 `speech_sessions.retention_days`（默认 `180`，范围 `30–730`，`group: 'retention'`），均 `savePermission: 'config'`。
  - `server/src/modules/platform-settings/runtime-parameters-overview.ts`：`RuntimeParameterOwner` 的模块联合类型增加 `'model'`；总览增加“语音输入：在模型治理 → 语音识别查看”入口项（归属 `{ kind: 'module', module: 'model' }`）；同步更新 `runtime-parameters-overview.test.ts`。
- **权限登记**：
  - `server/src/domain/admin-permissions.ts`：在 `ROUTE_SEGMENT_RULES` 登记 `speech: { kind: 'module', module: 'model' }`（与「模型治理」统一权限；服务层对服务商、上游地址与密钥修改单独复核 `isPlatformAdmin`）。
- **语音设置与用量模块**：
  - `server/src/modules/speech/speech-types.ts`：配置、会话事件、错误码与 `RealtimeAsrProvider` 端口定义。
  - `server/src/modules/speech/speech-settings.ts`：读写 `speech_settings`（默认 `enabled: true`，仅当 `enabled && hasValidApiKey` 时对员工端返回可用）、复用 `PostgresEncryptedCredentialStore` 加密 API Key、校验 `wss://` + `dashscope.aliyuncs.com` / `*.aliyuncs.com` 白名单、支持 `.env` 初始回退（同样走白名单校验）。
  - `server/src/modules/speech/postgres-speech-usage-store.ts`：写入单次会话用量与查询聚合统计（调用次数、累计时长、失败率）。
  - `server/src/modules/observability/postgres-data-retention-service.ts`：将 `speech_sessions` 按 `speech_sessions.retention_days` 纳入定期过期清理，清理结果计数一并返回。
- **管理端路由与装配**：
  - `server/src/http/admin/speech-admin-routes.ts`：`GET /api/admin/v1/speech/settings`（含单次最长时长当前值，只需 `model` 查看权限）、`PUT /api/admin/v1/speech/settings`（修改最长时长时服务端另要求 `config` 修改权限）、`GET /api/admin/v1/speech/usage`。
  - `server/src/main.ts`：初始化 `SpeechSettingsService` 与 `PostgresSpeechUsageStore` 并注册路由。

#### 管理端前端改动
- `apps/admin-web/src/views/ModelGovernanceView.vue`：在现有「Provider 与模型」「模型路由」旁新增第 3 个标签页 **「语音识别」**（可拆子组件 `SpeechSettingsPanel.vue`），并在顶部概况条补充语音识别状态与累计时长；包含默认开启的总开关（旁注一句“语音音频实时发往云端识别服务，不经数据防护遮盖”）、服务商（只列已实现的阿里云百炼）、模型、上游地址、加密 API Key（仅回显状态/掩码）、单次最长时长（需平台配置修改权限，否则只读）、只读用量卡片（不新增侧边栏路由）。无权限的字段直接置灰，不加“仅平台管理员”之类的标注。
- 在 `apps/admin-web/src/api/client.ts` 补充语音设置与用量 API 封装。

#### 验收与测试
- `server/src/modules/speech/speech-settings.test.ts`：覆盖默认开启且无密钥时不可用、非 `*.aliyuncs.com` / 非 `wss://` 拒绝保存、非平台管理员修改敏感项 403、只有 `model` 权限时读得到但改不了最长时长、密钥不回传明文、`.env` 回退优先级。
#### 文档
- `docs/design/data-model.md`：补 `speech_settings`、`speech_sessions` 两张表。
- `.env.example`：补 `DSH_WORK_SPEECH_API_KEY`、`DSH_WORK_SPEECH_MODEL`、`DSH_WORK_SPEECH_WS_URL` 注释（只在管理端未保存过时作初始值，同样走白名单）。
- 部署手册升级说明：迁移 `0182`、上述环境变量，以及“总开关默认开启，`.env` 里填了密钥升级后即生效”。

- `apps/admin-web/src/views/ModelGovernanceView.test.ts`：补充「语音识别」标签页的表单校验、掩码展示、默认开启态与角色禁用态（含模型模块管理员不能改最长时长）测试。
- 执行：`pnpm --filter @dsh-work/server db:migrate && pnpm test:unit && pnpm test:m5:frontend && pnpm verify && pnpm lint && pnpm typecheck`。

---

### PR 2（M1a）：后端 WebSocket 流式服务与阿里云百炼适配（2 天）

> 实施记录（2026-12-15）：
> - 协议按百炼官方文档核对：`run-task` 的 `task_id` 用 32 位十六进制；跳过 `heartbeat` 结果；不传 `X-DashScope-DataInspection`。
> - 不跟随重定向，API Key 只发往已校验的地址。
> - 空闲超时按取消结束，不下发 `completed`。
> - 就绪前的音频最多缓存 3 秒。
> - 就绪前就收到 `stop` 时，就绪后继续收浏览器补发的音频，300 毫秒没有新音频（最长 1.5 秒）再收尾，员工端协议不变。
> - 停机开始后新的语音握手返回 503。
> - 2026-12-15 用真实百炼 Key 验证：两个模型都识别出合成语音「帮我查一下上周的订单。」，就绪约 2 秒、收尾约 0.7 秒。员工端须在就绪前就显示收音状态并缓存音频。
> - 管理员误填对话接口路径 `/compatible-mode/v1` 时握手 404，因此上游地址校验加上路径 `/api-ws/v1/inference`；之前保存的不合规地址按不可用处理。
> - 公网网关示例（部署手册 14.3）为语音路径单独转发 `Upgrade`。
> - 平台自带的 Nginx 已支持 WebSocket；发布包随 `pnpm deploy --prod` 带上 `ws`，两者都不用改。

#### 依赖与安全基础
- `server/package.json`：新增 `ws` 与 `@types/ws`。
- `server/src/modules/identity/request-security.ts`：新增独立 `validateWebSocketOrigin(request, settings)`——强制 `request.headers.origin` 存在、经 `normalizeHeaderOrigin` 合法化，且匹配 `resolveRequestOrigin`；缺失或与请求入口不一致返回 `403`；请求入口本身不在 `allowedOrigins` 内时沿用 `resolveRequestOrigin` 的 `421`（与现有 HTTP 接口一致）（不复用跳过 `GET` 的 `validateRequestOrigin`）。

#### 流式转写核心
- `server/src/modules/speech/dashscope-asr-provider.ts`：实现 `RealtimeAsrProvider`，对接百炼 WSS（`Authorization: Bearer` 鉴权、`run-task` → `task-started` → 透传 PCM → `result-generated` → `finish-task` → `task-finished`）。
- `server/src/modules/speech/speech-session-manager.ts`：
  - 单用户 1 路并发互斥；
  - `languageHints` 服务端白名单（`zh`、`en`、`yue`、`ja`、`ko`，默认 `["zh", "en"]`）；
  - 达到 `speech.max_duration_seconds` 自动触发 `finish-task` 并正常下发 `{ type: "completed", text, reason: "max_duration" }`；
  - 15 秒音频空闲超时、32 KB 单帧上限、取消/断连立即释放上游连接；
  - 结束写入 `speech_sessions` 用量，上游失败/鉴权异常写入 `PostgresErrorRecordsService`（不记录音频或识别原文）。
- `server/src/http/workbench/speech-routes.ts`：注册 `GET /api/workbench/v1/speech/config`（仅返回 `enabled`、`maxDurationSeconds`、`sampleRate`）。
- `server/src/http/workbench/speech-ws.ts`：处理 `/api/workbench/v1/speech/stream` 的 HTTP `upgrade`（依次执行 `validateWebSocketOrigin`、`portalAuthenticator`、配置可用性校验后升级 WS）。
- `server/src/main.ts`：在 `server.on('upgrade', ...)` 挂接语音 WS；服务停机时，在调用 `server.close()` **之前**同步关闭全部活跃语音会话（先发 `finish-task`/断开上游，再以 1001 关闭浏览器 WebSocket）。现有收尾都写在 `server.close()` 回调里，而该回调要等所有连接结束；已升级的 WebSocket 不会被 `closeAllConnections()` 断开，若写进回调，录音中停机会一直挂到被强杀。
- `apps/workbench-web/vite.config.ts`：在 `/api` 代理项补充 `ws: true`。

#### 验收与测试
- `server/src/modules/speech/speech-session-manager.test.ts`（基于 `FakeAsrProvider`）：并发互斥、语言白名单、时长上限正常 `completed`、空闲超时、上游报错写错误记录、用量入库。
- `server/src/http/workbench/speech-ws.test.ts`：重点覆盖 **GET 握手缺失/非法 `Origin` 返回 403**、入口不在允许列表返回 421、未登录返回 401、未启用返回 503、端到端流式收发与 `cancel`，以及录音中调用停机流程时语音会话先被关闭、`server.close()` 回调能执行。

---

### PR 3（M2a）：移动端胶囊文字/语音双模式外壳（1 天）

只改胶囊布局与模式切换，不接录音，便于单独评审 #212 胶囊的回归。

- `apps/workbench-web/src/components/TaskComposer.vue`：胶囊右侧加模式切换图标（语音不可用时不显示）；默认文字模式并记住上次选择；文字模式保持 #212 全部行为（点按展开卡片、工作空间、@ 提及、Skill、附件、发送/停止）；语音模式下整条胶囊显示“按住说话”，`running` 时退回发送/停止按钮。
- `apps/workbench-web/src/components/TaskComposer.test.ts`：现有 136、146 行断言“不存在 `aria-label="语音输入"`”是防旧原型残留的守卫，改为“语音不可用时不存在、可用时存在”；补模式切换、记住选择、文字模式展开回归测试。
- 执行：`pnpm test:m5:frontend && pnpm validate:ui && pnpm lint && pnpm typecheck`。

> 实施记录（2026-12-15）：`TaskComposer` 新增 `voiceAvailable` 属性（默认 false），本 PR 不接入任何调用方，PR 4 接上配置后才出现切换图标。收起与语音模式下右侧都是上传与切换图标，语音模式的“按住说话”占左侧整条；执行中退回停止按钮，记住的语音选择保留。旧守卫断言（不存在 `aria-label="语音输入"`）仍成立，保留。

---

### PR 4（M2b）：员工端音频采集与录音交互（1.5 天）

#### 前端音频采集层
- `apps/workbench-web/src/api/speech.ts`：封装 `/api/workbench/v1/speech/config` 查询与同源 `wss://` 地址构造。
- `apps/workbench-web/src/audio/pcm-capture-worklet.ts`：16kHz / 16-bit / 单声道线性重采样 `AudioWorkletProcessor`，每 100ms 输出 3200B `Int16Array`。
- `apps/workbench-web/src/composables/useVoiceInput.ts`：
  - 可用性门控：`config.enabled && window.isSecureContext && Boolean(navigator.mediaDevices?.getUserMedia)`；
  - 首次权限预检：`try/catch` 调用 `navigator.permissions?.query({ name: 'microphone' })`，结合内存 `micGranted` 标记（防止不支持 `permissions.query` 的旧版 Safari/WebView 每次重复拦截）；未授权时首次仅弹授权不录音；
  - 手势同步阶段创建并 `resume()` `AudioContext`、调用 `getUserMedia` 开始采集，经静音 `GainNode(0)` 保活（不得放进计时器回调）；只有 WebSocket 推迟建立；不支持 `AudioWorklet` 时降级 `ScriptProcessorNode`；
  - 按下到 `ready` 期间（含移动端 500ms 等待与建连）缓冲最多 2 秒 PCM，就绪后依次刷出；
  - `stop` 后等待 `completed` 最长 **4.5 秒**超时兜底（超时取已定稿 + 非空中间态，返回 `timedOut: true` 仅填框不发）；
  - 全退出路径（完成/取消/出错/切页/卸载）彻底停止 `MediaStreamTrack`、关闭 `AudioContext` 与 `WebSocket`。

#### 输入框分端交互改造
- `apps/workbench-web/src/components/TaskComposer.vue`：
  - **桌面端**：麦克风点击启停 + 浮层实时字幕/计时/波形 + `Esc` 取消；
  - **移动端 / 钉钉 H5**：在 PR 3 的语音模式上接录音：按下即采集，按住满 500ms 才建连并变绿，不足 500ms 停止音轨、只提示“说话时间太短”、不建连不记用量；上滑 > 56px 变红取消；浮层只展示波形、时长与实时字幕；
  - **两端**：不显示服务商或模型名；语音发出的消息不加标记；占位文字不追加语音说明；
  - **边界严格落实**：短按统一从按下起算 500ms（移动端不足不建连；桌面端两次点击间隔不足时发 `cancel`）；`running` 隐藏语音入口；有草稿/附件/超时兜底/`blockedReason` 时只填回或追加到输入框，不自动提交；无草稿无附件且收到 `completed` 时自动调用 `submit()`。

#### 验收与测试
- `apps/workbench-web/src/composables/useVoiceInput.test.ts` 与 `apps/workbench-web/src/components/TaskComposer.test.ts`：覆盖桌面点击启停/`Esc` 取消、移动端按下即采集、不足 500ms 不建连/上滑取消、4.5s 超时只填不发、有草稿/附件只追加不发、执行中隐藏、非 HTTPS 隐藏、权限查询抛错回退与 `micGranted` 生效、音轨释放。
- `docs/development/feature-rules.md`：补语音输入规则（可用条件、自动发送边界、谁能改哪些设置、音频不经数据防护）。
- 执行：`pnpm test:m5:frontend && pnpm validate:ui && pnpm lint && pnpm typecheck`。

> 实施记录（2026-12-15）：
> - 真实百炼就绪约 2 秒，加上移动端按住 500ms，就绪前的音频超过 2 秒；而服务端就绪前最多收 3 秒。因此浏览器把就绪前的音频全部留在本地（上限为单次最长时长），就绪后按 3200 字节一帧发出；松手早于就绪时等就绪、发完再发 `stop`，4.5 秒兜底从发出 `stop` 起算。
> - 权限预查在进入语音入口时完成并记住，按下时不 await 任何东西，AudioContext 与 getUserMedia 都在手势的同步阶段发起；AudioContext 用硬件默认采样率，在主线程线性重采样到 16kHz。
> - AudioWorklet 从内联 Blob 加载（构建后仍是 JS），不支持时退回 ScriptProcessorNode。
> - 握手被拒时浏览器只能看到 1006，所以就绪前断开一律提示“语音识别服务暂时不可用”，并重新获取语音能力。
> - 语音能力由 `TaskComposer` 自己获取（`useSpeechConfig`，全页共用），PR 3 的 `voiceAvailable` 属性随之去掉；宽屏与窄屏首页（非对话胶囊）都用桌面式麦克风。

---

### PR 5（M3）：真实联调、真机回归、E2E 与发布门禁（1 天）

- **真实联调**：配置真实阿里云百炼 API Key，验证桌面 Chrome/Edge/Safari + Android/iOS 钉钉全链路（长句、短句、尾字、60s 上限、上滑取消、管理端开关即时生效、用量与错误记录入库）。
- **Playwright E2E**：在 `e2e/` 新增冒烟用例，浏览器侧模拟 WebSocket（不依赖外网百炼 API），只覆盖前端旅程：桌面与窄屏核心流程及管理端配置联动。服务端的来源校验、鉴权与会话管理由 PR 2 的 `speech-ws.test.ts`（配 `FakeAsrProvider`）覆盖，E2E 不重复。
  > 实施记录（2026-12-15）：`e2e/speech-input.spec.ts`（SPEECH-E2E-01～05，登记在 `e2e/catalog/workbench.md`）；P0 冒烟服务新增内存语音设置（`server/src/testing/p0-smoke/memory-speech.ts`），管理端开关与员工端能力接口共用；浏览器内换掉麦克风并用 `page.routeWebSocket` 模拟语音流。真机与真实百炼见 SPEECH-P2，待做。
- **全量发布门禁**：
  ```bash
  pnpm ci:static
  pnpm ci:unit
  pnpm test:e2e
  ```
