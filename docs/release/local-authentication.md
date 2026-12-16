# 独立账号登录

正式部署只提供 dsh-work 自己的账号密码认证（员工端在钉钉客户端内另可免登，见下文），没有管理端登录模式选择。员工端与管理端共用独立账号，分别签发 Session Cookie，访问资格来自既有本地角色、数据范围和用户状态。

账号仅由平台管理员创建，不开放自助注册。两端只展示账号密码登录。AI Hub 登录已于迁移 0129 删除。Agent 执行继续使用既有 Run/Attempt、Runtime Adapter 与 DSH。

## 初始化与部署

1. 备份目标数据库。配置以下基础字段；已有环境只修改相关字段，不覆盖 Runtime、存储或其他凭据。若仍有已移除的 `DSH_WORK_AUTH_MODE=prototype`，必须删除，否则服务拒绝启动。

```dotenv
DSH_WORK_DATABASE_URL=postgres://<user>:<password>@<host>:<port>/<database>
DSH_WORK_SESSION_SECRET=<至少32字符的独立随机值>
DSH_WORK_WORKBENCH_ORIGINS=http://localhost:4174
DSH_WORK_ADMIN_ORIGINS=http://localhost:4180
DSH_WORK_COOKIE_SECURE=false
```

生产必须使用 HTTPS、`NODE_ENV=production` 与 `DSH_WORK_COOKIE_SECURE=true`。用 `openssl rand -base64 48` 生成 Session Secret。多个可信入口以逗号分隔，通过 `DSH_WORK_WORKBENCH_DEFAULT_ORIGIN` / `DSH_WORK_ADMIN_DEFAULT_ORIGIN` 指定默认入口。反向代理覆盖客户端转发头，沿用部署预检的本机监听约束。

2. 初始化第一位独立管理员，两种方式任选其一：
   - **浏览器（默认）**：`./install.sh` 在服务就绪后运行 `pnpm --dir server run auth:setup-code`，打印一次性初始化链接 `<管理端默认入口>/setup#code=XXXX-XXXX-XXXX`。打开后确认运行环境（DSH 不可用时不能继续）、填写登录账号、用户名和密码，创建即登录并进入“模型治理”。发布包在加载 `runtime.env` 的受控终端执行 `node server/dist/modules/identity/setup-code.js`。
   - **终端**：在开发 checkout 根目录运行 `pnpm --filter @dsh-work/server auth:bootstrap`，命令读取 `.env`，执行迁移后询问账号、姓名和密码，密码输入不回显。发布包执行 `node server/dist/modules/identity/local-bootstrap.js`。自动化初始化通过标准输入提供 `username`、`name`、`password` JSON，不提供 `existingUserId`。

初始化码只在数据库中保存哈希，30 分钟有效、只能用一次；重新运行 `auth:setup-code` 会作废旧码。码放在 URL 片段里（浏览器不发给服务器），向导读取后从地址栏清除，只在 `/auth/setup/*` 的 POST 正文中发送，不进访问日志。`/auth/setup/*` 校验请求来源，所有初始化码请求共用一个限流窗口（连续 10 次错误锁 15 分钟）。没有默认密码。平台一旦初始化（初始化账本有记录或任一本地账号存在），终端命令与浏览器入口都永久关闭，不能用于恢复已丢失的管理员权限。

3. 启动应用，管理员在“员工与权限”创建独立账号并分别配置角色、数据范围。初始密码经安全渠道交付，员工首次登录及管理员重置后必须改密。建议保留第二位独立平台管理员。

## 账号隔离

同名或同邮箱的员工不合并：每个账号拥有自己的用户 ID，角色、个人数据和审计分别归属。员工授权列表只列出开通了登录账号的员工。

## 旧配置兼容

旧 `DSH_WORK_AUTH_MODE=local/oidc`、`AI_HUB_*`、`DSH_WORK_OIDC_*`、`DSH_WORK_DIRECTORY_SYNC_INTERVAL_SECONDS` 与 `DSH_WORK_ADMIN_BOOTSTRAP_ENABLED` 不再读取：服务照常启动，启动日志列出这些变量，提示从运行配置中删除。可信入口只来自 `DSH_WORK_*_ORIGINS`，不再回退到 `AI_HUB_*_PORTAL_URL`。原 `prototype` 模式已移除，设置后服务拒绝启动。

旧 `system_settings` 中的 `identity.login` 记录保留但不再读取，不影响启动，也不会因旧待生效选择撤销会话。旧登录设置页面及读写 API、用户绑定 API 均已移除。历史身份、授权和业务数据不删除。迁移 0129 删除残留的 AI Hub 会话；库中仍有 AI Hub 用户时迁移失败并提示先处理（生产库已确认没有）。

## 安全与运维行为

- 新建登录账号仅接受中国大陆 11 位手机号（可带 `+86`）或邮箱（最长 254 字符）；手机号统一去掉 `+86`，邮箱忽略大小写。创建时检查已有登录账号，已停用账号仍占用账号名，不以资料中的联系邮箱匹配或合并身份；已有用户名仍可登录。新设置的密码为 8–64 个字符，不去除空格，不要求任意字符组合。初始化管理员、新建账号、重置和改密统一校验；已有长密码仍可登录和验证当前密码，改密时使用新规则。
- 密码使用 Node.js 异步 scrypt、随机盐、固定 `N=131072, r=8, p=1` 和恒定时间比较。参数依据 [OWASP 密码存储指南](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html)，实现使用 [Node.js crypto](https://nodejs.org/api/crypto.html#cryptoscryptpassword-salt-keylen-options-callback)。数据库和审计不保存明文密码。
- 登录和改密按账号限流：持久化的 15 分钟窗口内同一账号最多 10 次尝试，超出返回 429 并等待窗口结束；登录或改密成功后清零该账号窗口，因此只有连续失败才会锁定。不按连接来源限流：反向代理后所有请求共享同一来源地址，按来源计数会变成全公司共用的额度。需要按真实客户端 IP 限流时，在受信反向代理（nginx）层配置。密码派生（scrypt，每次约 128 MiB 内存）在数据库事务外执行，不持有行锁；并发上限默认 min(4, CPU 核数) 且至少 2，可用 `DSH_WORK_PASSWORD_HASH_CONCURRENCY`（1–16）按内存调整；超出并发的请求在最多 64 个的有界队列中等待，队列满时返回 429 `login_busy`。
- Cookie 为不透明随机值，数据库只存摘要；HttpOnly、SameSite=Lax，生产使用 Secure 与 `__Host-`。登录、改密、退出和管理写请求均校验同源。Session 默认 8 小时，平台管理员可在管理端“平台配置 › 登录与钉钉”中调整（1～168 小时，只影响之后签发的会话）；`DSH_WORK_SESSION_TTL_SECONDS` 只在页面从未保存过时作为初始值，页面保存后以页面为准。
- 首次登录（含管理员重置后）完成改密后，员工端和管理端均直接返回原访问页面，无需再次登录。改密与会话轮换在同一事务内完成：撤销所有旧会话，只为当前门户签发新会话；失败时不签发会话、不跳转。
- 每次 API 请求重新读取当前账号状态及本地授权。停用、密码变更和会话撤销立即阻止旧 Session；撤权不等待会话自然到期。
- **钉钉会话来源（钉钉接入方案 4.3，DT-S1）：** 在钉钉容器内免登签发的是同一独立账号的会话，来源记为 `dingtalk`（`RequestIdentity.identityProvider`），会话上保存 `binding_id`，校验时要求该绑定仍有效、账号有效，不要求密码凭据；默认 12 小时（平台管理员在管理端“平台配置 › 登录与钉钉”中调整），过期后在钉钉内自动重新免登。钉钉会话不能用于修改密码。沿用员工端会话 Cookie 名。
- **Android App 会话来源（[移动端方案](../design/android-app-plan.md) M0）：** App 经 `POST /auth/workbench/mobile/login`（账号、密码、`deviceId`、可选 `deviceName`）登录，只用于员工端，来源记为 `mobile-app`，会话上保存设备标识与名称；返回 `{ mustChangePassword, expiresInSeconds }`，Cookie 与网页相同由 `Set-Cookie` 下发（App 原样写入 WebView，不依赖 Cookie 名）。校验规则与密码会话相同；有效期暂用“登录会话有效期”。App 内可修改密码，改密后为本机换发新的 App 会话。
- **按来源撤销：** 钉钉免登只撤销该账号此前的 `dingtalk` 会话；浏览器密码登录只撤销此前的浏览器密码会话，手机钉钉、App 与桌面浏览器的会话并存。App 重新登录只替换同一 `deviceId` 的旧 App 会话；App 内退出只撤销本机会话；浏览器或钉钉内退出撤销浏览器与钉钉会话，不撤销 App 会话。解绑、改绑、停用、员工改密与管理员重置密码撤销全部来源的会话；管理员重置密码与停用账号同时使钉钉绑定失效，员工自己改密时绑定保留。钉钉内首次登录即绑定的流程与拒绝情形见[钉钉接入方案](../design/dingtalk-integration-plan.md) 4.2；同一账号在钉钉内的尝试另按钉钉 `userid` 限流（15 分钟 30 次）。
- 最后一位有效且已开通独立登录的平台管理员不能被停用或撤去平台管理员角色。没有登录账号的种子账号不计入兜底管理员。
- 本期忘记密码由另一位平台管理员重置，不包含邮箱找回、短信或 MFA。

## 接口和验证

接口见 `server/src/http/local-auth-routes.ts`、`server/src/http/session-routes.ts` 与 `server/src/http/admin/`。独立认证沿用 `0077_local_identity.sql` 的凭据、初始化账本、限流表和会话提供方字段，`0078_local_login_accounts.sql` 扩展账号字段约束以支持邮箱与手机号，保留已有用户名、身份和授权；`0117_dingtalk_account_bindings.sql` 新增钉钉绑定、待绑定/代绑确认凭证与会话 `binding_id`，并把会话来源扩展为 `dingtalk`；`0129_remove_ai_hub_login.sql` 删除 AI Hub 会话来源、令牌列和相关表，`users.identity_provider` 只允许 `local`。`0141_mobile_app_sessions.sql` 增加 `mobile-app` 会话来源与会话上的 `device_id`、`device_name`。

```bash
pnpm test:unit src/modules/identity
pnpm test:integration src/modules/identity
pnpm exec playwright test --project=local-auth
pnpm exec playwright test --project=login-options
```

数据库与浏览器集成测试使用专用可丢弃测试库与合成账号，验证默认能力、残留旧配置只警告、账号隔离和绑定入口移除；不执行真实 Agent 或模型。生产 TLS、代理、凭据交付和部署恢复仍须另行验收。
