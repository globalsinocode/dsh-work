---
name: 应用开发（平台内置）
description: 员工要求新建、修改或发布网页小应用（报名表、登记表、审批单、台账、看板等）时，先激活本方法再动手：从 Ferry 模板开始改，按约定处理访问者身份、数据库和密钥，打包上传并跟踪发布结果。
version: 1.2.0
allowed-tools: [read, glob, grep]
---

# 应用开发

用 Ferry 的工具把员工的需求做成网页应用并发布。命令都在 `bash` 中运行。发布失败时读取本 Skill 目录下的 `references/publish-failures.md`。

## 写代码

1. **从模板开始。** 用 `list_templates` 选模板，用 `get_template` 取文件写到新目录。要保存数据或上传文件用 `node-postgres`，只有页面、文档或浏览器内小工具用 `static`。不要从零写，不要换语言或框架；不要改 Dockerfile，入口保持 `src/server.ts`。
2. **app.yaml。** `name` 改成应用名（小写字母、数字、连字符），`visibility` 填员工选定的范围：`self` 仅自己，`department` 本部门，`company` 全公司。
3. **访问者身份。** 不做注册登录。Ferry 把访问者放在请求头 `X-Ferry-User-Id` 和 `X-Ferry-User-Name`（UTF-8 百分号编码），应用负责人的 ID 在 `X-Ferry-App-Owner-Id`，按模板的 `visitor()` 读取；`static` 模板用 `fetch("/whoami")`。`/__ferry/` 开头的路径留给 Ferry。
4. **数据权限在服务端判断。** “只能看或改自己的”要在查询、修改、删除接口里按用户 ID 过滤，只在页面隐藏没有用。记录提交人时存用户 ID，姓名另存一列，不用姓名判断是不是本人。
5. **成员和角色。** Ferry 没有“审批人”这类角色，需要时由应用在自己的数据库里按用户 ID 定义，在 `node-postgres` 模板的示例上改（`migrations/002_members.sql`、`roleOf()` 和 `/members` 页面）。负责人默认是应用管理员：`X-Ferry-App-Owner-Id` 和 `X-Ferry-User-Id` 相同就是负责人本人，转交后自动换人，不要把任何人的 ID 写死在代码里。不向员工要同事的 ID：管理员在成员页搜人，页面用 `fetch` 调用 `GET /__ferry/users?q=姓名`（可加 `department`（部门 ID）、`page`、`pageSize`，每页最多 50），按 ID 批量查用 `ids=ID1,ID2`，返回 `unavailable: true` 的是离职或不能打开应用的人，提示管理员移除。`/__ferry/` 接口只能在页面里调用，应用后端调不到。修改角色的接口只有管理员能调用。做好后告诉员工成员页在哪里、怎么用。
6. **数据库。** 连接串只读 `DATABASE_URL`，端口只读 `PORT`，都不写死。改表结构在 `migrations/` 下新增文件，不改已发布过的迁移文件；给已有的表加字段时设默认值，保留旧数据。迁移在新代码启动之后才执行，所以启动时不要查询业务表。
7. **上传文件。** 附件、图片、表格等存进数据库，不写本地磁盘：每次发布、回滚、重启都会换新容器，磁盘上的文件会丢失。新建附件表，`bytea` 存内容，另存文件名、类型、大小和上传人 ID；页面把文件读成 base64 放在 JSON 里提交（修改数据的请求只接受 JSON），服务端解码后写库。单个文件不超过 10 MB，页面和服务端都检查，超过时提示；要存更大或大量文件时，告诉员工 Ferry 目前不支持。下载走应用自己的接口，按访问者身份检查权限，都带 `X-Content-Type-Options: nosniff`。只有 `image/png`、`image/jpeg`、`image/gif`、`image/webp` 能在页面里直接显示，Content-Type 由服务端从这四个里取；其他文件（包括 SVG、HTML）一律 `Content-Disposition: attachment`、Content-Type 用 `application/octet-stream`。中文文件名写成 `attachment; filename*=UTF-8''${encodeURIComponent(文件名)}`，直接写 `filename="中文名"` 会让接口报错。
8. **第三方密钥。** 代码从 `process.env.<名称>` 读取（大写字母、数字、下划线，例如 `LLM_API_KEY`），读不到就只关闭这项功能。告诉员工在 Ferry 控制台该应用的“密钥”里填写，填好后再发布一次。不要把密钥写进代码，也不要运行 `env` 或读取 `.env`。
9. **表单。** 员工再次打开自己填过的表单时，自动带出已填的内容，避免重新提交时清空。提交后给出成功或失败的提示。

## 发布

1. 调用 `prepare_app`，取得 `version` 和 `uploadUrl`。`uploadUrl` 只能用一次，到 `uploadExpiresAt` 失效，过期就重新调用。
2. 在应用目录里打包，`app.yaml` 要在压缩包根目录。先删掉 `node_modules`、`dist`、`.git` 和 `.env`：
   `python3 -c "import shutil; shutil.make_archive('../app', 'zip', '.')"`
3. 上传：`curl -sS -T ../app.zip "<uploadUrl>"`。返回里有 `version` 才算成功；返回错误就按提示改好，重新打包上传。
4. 调用 `publish_app`，参数为应用名和 `version`。返回后先在回复里写出 `releaseId`（“发布编号：…”），再继续：中途中断时，下一轮要靠它查询结果。
5. 每次先执行 `sleep 15`，再调用 `get_publish_status`，直到 `done` 为 `true`，一般一到三分钟。
6. 按返回的 `nextAction` 处理。返回里有 `confirmUrl` 时，连同访问地址一起发给员工，说明确认后同事才能打开。
7. 拿到 `get_publish_status` 确认发布成功且返回有效访问地址后，若本次可用 `app_shortcut_save`，调用 `app_shortcut_save` 将该应用收录到员工本人的个人应用目录：`appKey` 填 Ferry 应用名（重新发布同一应用时会更新原入口，不重复新增），`name` 填给员工看的应用名称，`url` 填访问地址，`description` 填简短说明。发布失败或尚未完成时不要调用。

## 修改已有应用

用 `download_app` 取得下载地址（10 分钟内有效），用 `curl` 下载，用 `python3` 解压到新目录，再在上面修改。本轮取回或写过的代码继续用，不要重复下载：线上的是旧版本，会丢掉还没发布的修改。回复结束后代码不保留，所以要问员工的事在动手前问清，改完在同一轮里发布。

## 下线、回滚和可见范围

- 下线后地址立即失效，数据保留，用同一个应用名重新发布即可恢复；长期不用的可能被平台管理员彻底删除。下线成功后，若本次可用 `app_shortcut_remove`，调用 `app_shortcut_remove`（`appKey` 填 Ferry 应用名）同步从员工个人应用目录移除该入口。
- 回滚只恢复代码，不恢复数据。
- `set_visibility` 扩大范围要员工在网页上确认，缩小范围立即生效。只给某几个人或某些部门看，要员工自己在 Ferry 控制台设置“指定范围”。
- 员工问“我发布过哪些应用”时，始终调用 Ferry 工具查询线上应用列表，不要以个人应用目录为准（个人应用目录只是快捷入口书签）。
