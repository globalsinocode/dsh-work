# 发布失败的处理

`state` 为 `FAILED_FIXABLE` 或 `ROLLED_BACK` 时，读 `error` 里的 `type`、`message`、`logs` 和 `hint`，找到原因再修改，然后从 `prepare_app` 开始重新发布。`ROLLED_BACK` 表示线上已恢复为上一个版本，同事不受影响。

| type | 含义和处理 |
| --- | --- |
| `scan_failed` | 代码包里有密钥。按 `logs` 给出的文件和行号删掉，不要用编码或拆分绕过扫描 |
| `build_failed` | 看 `logs` 末尾：类型错误、依赖名或版本不存在、删掉了模板必需的文件。不要改 Dockerfile |
| `start_failed` | 应用启动后就退出：入口不是 `src/server.ts`、引用了没装的依赖，或启动时查询了还不存在的表 |
| `migration_failed` | SQL 出错就改 SQL。已经执行成功的迁移文件不要改，新的变更写成新文件 |
| `healthcheck_failed` | 没有响应或 502：没有监听 `PORT`，或只监听了 127.0.0.1；404：`app.yaml` 的 `healthcheck` 路径不存在；500：看 `logs` |

`state` 为 `FAILED` 是平台的问题（`platform_error`、`internal_error`），不要再改代码重试，请员工联系平台管理员。

每次修改都要有明确依据。连续三次失败就停下，把情况和判断告诉员工，并说明这次的修改没有保留。应用名被别人占用时，换名字前先问员工。
