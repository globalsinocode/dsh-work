# 员工端语音输入落地方案（WebSocket 流式 + 云端 ASR API）

## 1. 目标与范围

为员工工作台（`apps/workbench-web`）提供流式语音输入能力：边说话边展示实时识别文字，结束后自动将文字发送给 Agent，降低移动端、钉钉容器及高频对话场景的输入成本。

### 纳入范围（一期）

- **终端范围**：桌面端浏览器与移动端/钉钉容器 H5（`apps/workbench-web`）。
- **交互方式**：
  - 移动端 / 钉钉 H5：胶囊右侧切换文字/语音模式，语音模式下按住说话、上滑取消、松手自动发送。
  - 桌面端浏览器：点击开始录音、再次点击结束并自动发送（按 `Esc` 取消）。
- **传输协议**：前后端全双工 WebSocket 流式传输（前端实时采集 16kHz PCM 推送，服务端流式转发至云端 ASR 并回传实时字幕与终稿）。
- **ASR 引擎**：服务端抽象 `RealtimeAsrProvider` 适配器，一期默认对接 **阿里云百炼实时语音识别**（`paraformer-realtime-v2` / `fun-asr-realtime`），预留火山引擎豆包流式大模型 2.0 扩展口。
- **配置与治理**：管理端入口整合进现有「模型治理」页面（`ModelGovernanceView.vue`）作为第 3 个标签页「语音识别」，不新增左侧菜单；底层保持独立 `speech_settings` / `speech_sessions` 存储（不混入对话模型路由表），API Key 复用 `DSH_CREDENTIAL_MASTER_KEY` 加密入库，**总开关默认开启**（配置有效 API Key 后自动生效，管理员可随时手动关闭）；「平台配置」新增“单次最长时长”和“语音用量记录保留天数”两个数值项，并在总览中列出“在模型治理 → 语音识别查看”。接入用量统计与错误记录。

### 明确不纳入一期

- 原生 Android App（`mobile/android`）语音采集改造。
- 语音播报（TTS）或全双工实时语音通话。
- 音频文件落盘存储与历史语音回放（音频帧仅在服务端内存中实时透传，不落盘、不入库）。

---

## 2. 架构、安全边界与已拍板决策

```mermaid
sequenceDiagram
  participant U as 员工端 TaskComposer (Web/钉钉)
  participant P as Nginx / Vite Proxy
  participant S as dsh-work Server (ws)
  participant A as 阿里云百炼 WSS (DashScope)

  U->>P: 1. 发起 wss:///api/workbench/v1/speech/stream
  P->>S: 2. 校验 Cookie + 独立 WS Origin 强校验（防 CSWSH）
  S->>A: 3. 服务端携带加密解密后的 API Key 建立上游 WSS + run-task
  A-->>S: 4. task-started
  S-->>U: 5. { type: "ready" }
  loop 说话中（每 100ms）
    U->>S: 6. 二进制帧（16kHz / 16bit / 单声道 PCM）
    S->>A: 7. 透传音频帧
    A-->>S: 8. result-generated (中间态 / 句末定稿)
    S-->>U: 9. { type: "partial" | "final", text }
  end
  U->>S: 10. 结束发 { type: "stop" }（取消发 { type: "cancel" }）
  S->>A: 11. finish-task
  A-->>S: 12. task-finished
  S-->>U: 13. { type: "completed", text }，记录用量并关闭连接
  U->>U: 14. 复用 TaskComposer.submit() 发送给 Agent (经 DLP 与 DSH)
```

### 2.1 数据防护边界与已拍板风险豁免

- **背景说明**：11-30 曾因自建内网 ASR 部署与维护工作量较大暂缓语音识别；本次改用云端流式 ASR API（阿里云百炼），以低接入成本获取高准确率的中文/中英混排实时转写能力。
- **与 D12 数据防护的关系（已拍板接受）**：当前只有模型网关接入了数据防护（`server/src/main.ts`），原始音频流无法在发往阿里云前进行文本级遮盖；转写出的文本经 `submit()` 提交给 Agent 时，仍会完整经过既有模型网关的数据防护检查。
- **管控方式（已拍板）**：
  - 语音能力**总开关默认开启**；由平台管理员在管理端「模型治理 → 语音识别」录入有效 API Key 后即自动生效（未录入密钥时员工端自动隐藏按钮），管理员也可随时手动关闭（开关旁注明音频流直发云端 ASR、不经文本脱敏）。
  - **员工端不做额外提示文案**，保持工作台界面简洁。

### 2.2 自动发送与原型前置约定（已拍板）

- 录音结束拿到上游定稿文本后，**自动触发 `submit()` 发送给 Agent**。
- 自动发送的边界（以下情况只把文字填进输入框，由员工确认后手动发送）：
  - 收尾超时兜底：未收到 `completed`，文字来自已定稿句或中间态。
  - 开始录音时输入框已有草稿或已选附件：语音文字追加到草稿末尾（以空格分隔），不自动发送，避免把未写完的草稿和附件一并发出。
  - 命中 `blockedReason` 或团队空间“带附件未 `@Agent`”等既有拦截。
- Agent 执行中（`running`）不显示语音按钮。
- 因 Agent 可调用带写操作的 MCP 工具，误识别直接执行存在风险，按团队“先原型后开发”约定，在进入正式开发前先完成 **P0 交互原型确认**。

### 2.3 安全与架构红线

1. **不绕过 DSH 执行链路**：语音转写仅做输入前处理，产出纯文本后走 `TaskComposer.vue` 既有 `submit()` → `Run/Attempt → Runtime Adapter → DSH`，符合 `AGENTS.md`。
2. **修复 WebSocket 跨站劫持（CSWSH）校验**：
   - `server/src/modules/identity/request-security.ts` 中的 `validateRequestOrigin` 对 `GET` 请求会直接跳过，**不得直接复用**于 WebSocket 握手。
   - 新增独立的 `validateWebSocketOrigin(request, identityConfiguration.audiences.workbench)`：在 `upgrade` 阶段强制要求 `request.headers.origin` 存在、经 `normalizeHeaderOrigin` 合法化，且精确匹配 `resolveRequestOrigin(request, settings)`；缺失或与请求入口不一致返回 `403`；请求入口本身不在 `allowedOrigins` 内时沿用 `resolveRequestOrigin` 的 `421`（与现有 HTTP 接口一致）。
   - 同时复用 `portalAuthenticator(localAuthentication)` 校验 `workbench` 会话 Cookie，未登录返回 `401`。
3. **模块分层与依赖约束（`pnpm check:architecture`）**：
   - 领域、配置与上游适配位于 `server/src/modules/speech/`，**不依赖 `http/` 或 `main.ts`**，不新增模块循环依赖。
   - HTTP/WS 路由挂载位于 `server/src/http/workbench/` 与 `server/src/http/admin/`，在 `server/src/main.ts` 统一装配。
4. **防止密钥被带走**：服务端会携带已保存的 API Key 连接上游地址，因此上游地址只接受 `wss://` 且主机为 `dashscope.aliyuncs.com` 或 `*.aliyuncs.com`、路径为 `/api-ws/v1/inference`，并且不跟随重定向；修改地址、服务商与密钥只允许平台管理员（`requirePlatformAdminOnly`，同 RP16 安全类）。
5. **资源与滥用防护**：
   - 单用户同时最多 **1 路**活跃语音会话。
   - 单次会话默认最长 **60 秒**（平台配置可调），到达上限后服务端主动发送 `finish-task`，按正常流程返回 `completed`（不视为错误）。
   - 音频空闲超时 **15 秒**按取消结束（不下发 `completed`）；单帧二进制大小限制 **32 KB**。
   - 服务停机时，在调用 `server.close()` **之前**同步关闭全部活跃语音会话（先发 `finish-task`/断开上游，再以 1001 关闭浏览器 WebSocket）。现有收尾都写在 `server.close()` 回调里，而该回调要等所有连接结束；已升级的 WebSocket 不会被 `closeAllConnections()` 断开，若写进回调，录音中停机会一直挂到被强杀。

---

## 3. 接口与协议契约

### 3.1 能力探测接口（HTTP）

- **路径**：`GET /api/workbench/v1/speech/config`
- **鉴权**：员工端已登录会话（`workbench` audience）
- **响应**：

```json
{
  "data": {
    "enabled": true,
    "maxDurationSeconds": 60,
    "sampleRate": 16000
  },
  "meta": {
    "api": "workbench",
    "adapter": "postgres",
    "timestamp": "2026-12-14T00:00:00.000Z"
  }
}
```

> 不返回上游厂商、地址或密钥信息。前端同时校验 `data.enabled && window.isSecureContext && Boolean(navigator.mediaDevices?.getUserMedia)`，任一不满足（例如内网 HTTP 部署场景）即隐藏语音按钮。

### 3.2 流式转写接口（WebSocket）

- **路径**：`wss://<host>/api/workbench/v1/speech/stream`
- **握手校验**：升级阶段执行 `validateWebSocketOrigin` + `portalAuthenticator` + 服务启用检查；不通过直接返回 HTTP `401` / `403` / `421` / `503`。

#### 客户端 → 服务端消息

| 帧类型 | 内容 | 说明 |
| --- | --- | --- |
| Text JSON | `{ "type": "start", "languageHints": ["zh", "en"] }` | 建连后发送一次；`languageHints` 由服务端按白名单校验（允许 `zh`、`en`、`yue`、`ja`、`ko`，缺省 `["zh", "en"]`，非法值或重复值按 `speech_invalid_frame` 拒绝）。百炼文档：`fun-asr-realtime` 只认第一个提示且不支持 `yue`，因此该模型只在恰好一种可用语言时传给上游，否则由模型自动识别 |
| Binary | `Int16Array` 裸 PCM 字节流 | 16kHz、16-bit signed little-endian、单声道；每 100ms 约 3200 字节 |
| Text JSON | `{ "type": "stop" }` | 结束录音，通知上游收尾并返回最终定稿 |
| Text JSON | `{ "type": "cancel" }` | 取消本次录音，服务端立即断开上游并关闭连接 |

#### 服务端 → 客户端消息

| 帧类型 | 内容 | 说明 |
| --- | --- | --- |
| Text JSON | `{ "type": "ready" }` | 上游 `task-started` 就绪，前端开始推送缓冲/实时 PCM |
| Text JSON | `{ "type": "partial", "text": "帮我查一下..." }` | 当前未定稿句的实时识别文本 |
| Text JSON | `{ "type": "final", "text": "帮我查一下上周订单。", "committedText": "帮我查一下上周订单。" }` | 单句定稿事件，`committedText` 为累计完整已定稿文本 |
| Text JSON | `{ "type": "completed", "text": "帮我查一下上周订单。", "reason": "user_stop" }` | 正常结束下发终稿（`reason` 为 `user_stop` 或 `max_duration`），前端据此自动提交 |
| Text JSON | `{ "type": "error", "code": "speech_upstream_unavailable", "message": "语音识别服务暂时不可用，请稍后重试" }` | 异常错误通知，随后关闭连接 |

### 3.3 标准错误码

- `speech_not_configured`：管理端未开启语音输入或未配置有效 API Key。
- `speech_concurrency_limit`：当前账号已有进行中的语音会话。
- `speech_upstream_unavailable`：上游 ASR 建连失败、鉴权拒绝或异常中断。
- `speech_invalid_frame`：协议帧格式错误、非法语言参数或单帧超限。

> 达到最长录音时长不再作为错误码返回，而是自动触发 `finish-task` 并正常下发 `{ type: "completed", text, reason: "max_duration" }`。

---

## 4. 后端模块、平台配置与可观测性设计

### 4.1 目录与文件规划

```text
server/
├── migrations/0182_speech_input.sql    # speech_settings（单行连接设置）与 speech_sessions（用量记录）两张表
└── src/
    ├── modules/speech/
    │   ├── speech-types.ts                 # 配置、事件、错误码与 RealtimeAsrProvider 端口定义
    │   ├── speech-settings.ts              # 连接设置读写与加密凭据（照 dingtalk-settings / knowledge-connection），上游地址白名单，.env 仅作初始回退
    │   ├── speech-settings.test.ts         # 地址白名单、权限分级、密钥不回传明文
    │   ├── postgres-speech-usage-store.ts  # 会话用量写入与汇总查询
    │   ├── dashscope-asr-provider.ts       # 阿里云百炼 WSS 协议适配实现
    │   ├── speech-session-manager.ts       # 并发控制、时长自动收尾、空闲超时、白名单校验、用量与错误上报
    │   └── speech-session-manager.test.ts  # 单元测试（基于 FakeAsrProvider）
    ├── modules/platform-settings/          # 新增数值项 speech.max_duration_seconds、speech_sessions.retention_days；总览加一行“在模型治理 → 语音识别查看”
    ├── modules/observability/postgres-data-retention-service.ts  # 纳入 speech_sessions 过期清理
    ├── http/workbench/
    │   ├── speech-routes.ts                # 注册 GET /api/workbench/v1/speech/config
    │   ├── speech-ws.ts                    # 处理 /api/workbench/v1/speech/stream 的 upgrade（含独立 CSWSH Origin 校验）
    │   └── speech-ws.test.ts               # 覆盖 GET 握手非法/缺失 Origin 403、入口不在允许列表 421、未登录 401、流式收发与时长收尾
    └── http/admin/
        └── speech-admin-routes.ts          # 语音识别设置的查看与保存、用量汇总（归口 model 模块权限）

apps/admin-web/src/
└── views/ModelGovernanceView.vue           # 新增第 3 个标签页「语音识别」：开关、服务商、模型、上游地址、API Key（掩码）与用量
```

### 4.2 语音连接设置与凭据管理

现有 `PostgresPlatformSettingsService` 只保存数值，开关、地址与密钥不放进「平台配置」；同时为避免 ASR 模型混入 LLM 对话路由表，底层保持独立 `speech_settings` 表，前端入口整合进「模型治理」（`ModelGovernanceView.vue` 第 3 个标签页），密钥复用 `PostgresEncryptedCredentialStore`：

- **「模型治理 → 语音识别」配置项**：
  - 总开关：**默认开启**（配置有效 API Key 后自动生效，管理员可随时关闭），旁注“开启后员工端语音音频将实时发往云端 ASR 转写，不经文本数据防护遮盖”。
  - 服务商：一期固定 `dashscope`，预留扩展（后续支持豆包 ASR 2.0 / 企业内网 FunASR）。
  - 模型：默认 `paraformer-realtime-v2`。
  - 上游地址：默认 `wss://dashscope.aliyuncs.com/api-ws/v1/inference`；只接受 `wss://` 且主机为 `dashscope.aliyuncs.com` 或 `*.aliyuncs.com`（业务空间专属域名），其他一律拒绝保存。
  - API Key：通过 `DSH_CREDENTIAL_MASTER_KEY` 加密保存，页面只回显配置状态/掩码，绝不回传明文。
- **「平台配置」数值项**（`savePermission: 'config'`）：
  - `speech.max_duration_seconds`：单次最长时长（默认 `60`，范围 `10–120`）。
  - `speech_sessions.retention_days`：语音用量记录保留天数（默认 `180`，范围 `30–730`，与模型请求明细一致），数据保留清理按此计算到期时间。
- **单次最长时长在语音识别标签页的读写**：`GET /api/admin/v1/speech/settings` 一并返回当前值（只需 `model` 查看权限，标签页加载不调用平台配置接口，避免没有平台配置权限的管理员 403）；在标签页修改时随 `PUT /api/admin/v1/speech/settings` 提交，服务端对这一项单独要求「平台配置」修改权限（`requireAdminModuleActor(..., 'config', 'write')`），没有该权限时字段只读。也可在「平台配置」页修改，两处读写同一个值。
- **权限**：归口「模型治理」（`model` 模块）权限——查看需 `model` 查看权限；开关与模型可由 `model` 修改权限保存；服务商、上游地址与 API Key 只允许平台管理员修改。
- **环境变量回退（仅首次未保存时生效）**：`DSH_WORK_SPEECH_API_KEY`、`DSH_WORK_SPEECH_MODEL`、`DSH_WORK_SPEECH_WS_URL` 仅在管理端从未保存过语音设置时作为初始值；`.env` 中的地址同样按白名单校验，不合规则视为未配置。页面保存后始终以数据库为准。

### 4.3 用量统计与错误记录

- **用量统计**：每次语音会话结束时写入 `speech_sessions`：`userId`、有效音频时长（秒，按实际推送的 PCM 字节数 / 32000 计算）、结束原因（`completed` / `canceled` / `error`）。一期不估算费用。语音输入页展示调用次数、累计时长与失败率；记录按 `speech_sessions.retention_days` 纳入数据保留清理。
- **错误记录**：上游建连失败、鉴权拒绝（401/403）、上游异常断开及未预期异常，统一写入既有 `PostgresErrorRecordsService`，便于管理员在错误记录页定位问题（不记录音频内容或用户语音原文）。

### 4.4 代理与基础设施核查

- **生产 Nginx（`deploy/nginx/proxy_params` + `default.conf.template`）**：已配置 `Upgrade` / `Connection`、`proxy_buffering off` 与 `3600s` 超时，**无需修改**。
- **本地开发（`apps/workbench-web/vite.config.ts`）**：在 `server.proxy['/api']` 补充 `ws: true`。

---

## 5. 前端音频采集与交互设计

### 5.1 新增与改造文件

```text
apps/workbench-web/src/
├── api/speech.ts                       # 请求 /api/workbench/v1/speech/config 与构造 WSS URL
├── audio/pcm-capture-worklet.ts        # AudioWorkletProcessor：降采样至 16kHz 并输出 Int16 PCM
├── composables/useVoiceInput.ts        # 录音状态机、权限预检、WS 生命周期与资源清理
├── composables/useVoiceInput.test.ts   # 状态机、取消、超时、非 HTTPS 隐藏与异常分支单测
└── components/TaskComposer.vue         # 集成桌面端点击启停、移动端长按上滑取消与自动提交
```

### 5.2 音频采集方案（AudioWorklet + 降级）

- **可用性门控**：仅在 `config.enabled && window.isSecureContext && Boolean(navigator.mediaDevices?.getUserMedia)` 全满足时展示语音入口。
- **首次权限预检**：在用户触发录音前用 try/catch 调用 `navigator.permissions?.query({ name: 'microphone' })`（旧版 iOS Safari 与部分 WebView 不支持，会抛错）；查询失败或状态为 `prompt` 时，首次按下只调用 `getUserMedia` 弹出系统授权、不开始录音，授权后下一次按下才开始录音，避免系统弹窗打断长按手势；`denied` 时轻提示去系统设置开启。
- **同步唤醒 `AudioContext`**：必须在用户点击/按下手势的同步阶段创建并 `resume()` `AudioContext`、调用 `getUserMedia`，经静音 `GainNode(gain = 0)` 连接至 `destination` 保活音频图，避免 WebKit/Safari/钉钉容器下 `AudioContext` 停在 `suspended` 导致 0 帧。只有 WebSocket 可以推迟建立。
- **重采样与首包缓冲**：`AudioWorkletProcessor` 将硬件采样率（44.1k/48k）线性重采样为 16kHz / 16-bit / 单声道 PCM，每 100ms（3200B）发送一帧；不支持 `AudioWorklet` 时降级 `ScriptProcessorNode`。建连至 `ready` 期间的 PCM 全部留在浏览器（上限为单次最长时长；真实百炼就绪约 2 秒，服务端就绪前最多收 3 秒），就绪后顺序刷出，松手早于就绪时发完再发 `stop`，防止吞掉开头两字。
- **彻底释放资源**：结束、取消、出错或页面卸载时，立即停止所有 `MediaStreamTrack`、关闭 `AudioContext` 与 `WebSocket`。

### 5.3 `TaskComposer.vue` 分端交互设计

状态流转：`idle → requesting_mic → connecting → recording → finalizing → idle`

- **桌面端交互（宽屏）**：
  - 发送按钮左侧提供麦克风图标按钮，**点击一次开始录音**（按钮切换为录音态/停止图标），**再次点击结束并自动发送**；录音中按 `Esc` 取消。
- **移动端 / 钉钉 H5 交互（窄屏）**：
  - **文字/语音双模式**：胶囊右侧为模式切换图标与 `+`。默认文字模式，记住员工上次选择（本地存储）。文字模式完全保持 #212 胶囊行为（点按展开卡片，工作空间、@ 提及、Skill 等不变）；语音模式下整条胶囊变为“按住说话”按钮（Pointer Events，`touch-action: none`、`user-select: none`、`contextmenu.prevent`）。
  - **两个时刻都从按下（`pointerdown`）起算**：按下的同步阶段创建并 `resume()` `AudioContext`、调用 `getUserMedia` 开始采集并缓冲 PCM（不能放进计时器回调，iOS 钉钉会让计时器里创建的 `AudioContext` 停在暂停状态）；按住满 **500ms** 才建立 WebSocket 与上游会话，并把缓冲的 PCM 依次刷出。不足 500ms 松手：停止音轨、关闭 `AudioContext`，只提示“说话时间太短”，不建连、不记用量。
  - 手指上滑超过 `56px` 切为红色取消态，松手即发 `cancel` 取消本次录音。
  - **界面精简**：浮层只呈现实时识别文字、声波/时长反馈与取消态视觉变化，不堆砌“松开发送 · 上滑取消”等说明性副文字。
- **两端共同**：员工端不显示识别服务商或模型名；语音发出的消息与手动发送的消息外观一致，不加“语音发送”标记；占位文字沿用现有文案，不追加语音说明；轻提示只说结果（如“已追加到输入框”）。
- **尾字定稿与自动提交**：
  - 短按判定统一从按下起算：移动端不足 500ms 不建连（见上）；桌面端两次点击间隔不足 500ms 时发 `cancel`、不提交。
  - 正常结束进入 `finalizing`，发送 `{ type: 'stop' }` 并等待 `completed`，超时兜底 **4.5 秒**；若超时仍未收到 `completed`，取已定稿文本拼上最后的非空中间态填进输入框，**不自动发送**，并关闭连接。
  - 收到 `completed` 且开始录音时输入框为空、无附件：调用 `submit()` 自动发送。
  - 开始录音时已有草稿或附件：文字追加到草稿末尾，**不自动发送**。
  - 命中 `blockedReason` 或团队空间“带附件未 `@Agent`”等拦截：文字保留在输入框。
  - Agent 执行中（`running`）不显示语音按钮。

---

## 6. 分阶段实施计划与验收清单

| 阶段 | 预计工时 | 交付内容 | 关卡与验收标准 |
| --- | --- | --- | --- |
| **P0：原型确认（前置关卡）** | 0.5 天 | 桌面端点击启停、移动端长按/上滑取消、实时字幕浮层及自动发送拦截兜底的可交互原型 | 确认交互形态与自动发送风险边界后再进入开发 |
| **M0：多端真机预检（Go/No-Go 关卡）** | 0.5 天 | 在 HTTPS 环境下验证 **iOS 钉钉**、Android 钉钉（已通过）、手机浏览器（已通过）及桌面浏览器麦克风采集与 WSS 连通性（临时测试页不放 `public/`） | **iOS 钉钉内置浏览器必须实测通过**，否则评估手机钉钉降级策略 |
| **M1a：后端流式服务** | 2 天 | `modules/speech/` 会话与上游适配、`speech-routes.ts`、`speech-ws.ts`（独立 CSWSH Origin 校验）、错误记录、`vite.config.ts` `ws: true` | 服务端单测与 WS 集成测试全过（含 GET 非法/缺失 Origin 403、入口不在允许列表 421、未登录 401、语言白名单、并发限流、达时长正常 `completed`、错误入库） |
| **M1b：语音设置与用量** | 1.5 天 | 迁移 `0182`、`speech-settings.ts`（默认开启）、用量记录与数据保留、「模型治理」新增语音识别标签页与两个平台配置数值项、`RuntimeParameterOwner` 增加 `model` 模块 | 上游地址白名单、平台管理员才能改地址/服务商/密钥、没有平台配置修改权限不能改最长时长、密钥不回传明文、用量入库与按保留天数清理均有测试 |
| **M2a：移动端胶囊双模式** | 1 天 | `TaskComposer.vue` 胶囊文字/语音模式切换（默认文字、记住选择），文字模式保持 #212 行为 | 胶囊展开、@ 提及、Skill、附件回归测试通过；更新 `TaskComposer.test.ts` 中“不存在语音输入按钮”的旧断言 |
| **M2b：前端采集与交互** | 1.5 天 | `useVoiceInput.ts`、PCM Worklet、桌面点击 + 移动按住交互、非 HTTPS 自动隐藏 | Vitest 覆盖状态机、桌面点击发送/Esc 取消、移动按下即采集、不足 500ms 不建连/上滑取消、超时兜底只填不发、有草稿或附件只追加不发、执行中隐藏按钮、权限查询失败回退、非 HTTPS 隐藏及音轨释放 |
| **M3：联调、验收与门禁** | 1 天 | 真实百炼 API Key 端到端联调、iOS/Android 钉钉真机回归、Playwright E2E（Mock WS） | 通过 `pnpm verify`、`pnpm lint`（含 `check:architecture` / `validate:ui`）、`pnpm typecheck` 与新增 E2E 用例 |

### 上线前必查项

- [ ] GET 升级 WebSocket 握手缺失或携带非法 `Origin` 时返回 `403`，入口不在允许列表时返回 `421`（单测覆盖）。
- [ ] 录音中停机，进程能在收尾超时内正常退出，不被强杀。
- [ ] 管理端关闭开关或未录入密钥时，员工端无报错且语音按钮不可见；内网 HTTP 环境下同样自动隐藏。
- [ ] 录音结束后等待最长 4.5 秒收尾，尾字不截断；达到最长时长自动收尾走正常 `completed` 发送，不报错；超时兜底只填进输入框不发送。
- [ ] 输入框已有草稿或附件时，语音文字只追加不自动发送；Agent 执行中不显示语音按钮。
- [ ] 上游地址填非 `*.aliyuncs.com` 的地址保存失败；非平台管理员无法修改地址、服务商与密钥。
- [ ] 取消 / `Esc` / 切走页面后，上游百炼连接与麦克风占用在 1 秒内彻底释放。
- [ ] 「模型治理 → 语音识别」标签页可见调用次数、累计时长与失败率，异常失败写入错误记录。
- [ ] `pnpm verify && pnpm lint && pnpm typecheck && pnpm test:unit && pnpm test:m5:frontend` 全部通过。
