# 知识库目录与子树统计实施记录

- 日期：2026-12-12（Asia/Shanghai）。分支：feat/knowledge-navigation-counts-20261212；源码基线：24cadc33。
- 状态：实现与相关验证完成；本记录保留实现阶段证据，后续 PR、Release 与生产部署结果登记在站点发布记录。

## 行为

员工端知识库详情使用左侧懒加载目录、顶部当前位置、右侧当前库直属文档；窄屏提供目录抽屉。按服务端可见祖先自动定位，隐藏祖先不泄露名称。上传、预览和异步文档/知识库操作固定到发起时的目标库；快速导航丢弃旧响应，切换清空筛选与页码。

列表卡片文档数/解析中数使用服务端子树汇总；详情同时展示直属数与含子库汇总。原 documentCount/processingCount 及文档列表分页保持直属语义，删除不级联且仍用直属数确认。新增 nullable subtreeDocumentCount/subtreeProcessingCount，统计缺失或 stats=false 返回 null；汇总仅经过当前用户可浏览的 active 节点，不跨隐藏分支，不受对话检索 20 库上限影响。每个统计请求复用一次 WeKnora 库列表，目录 stats=false 不读取 WeKnora。无需数据库迁移。

## 验证

| 检查 | 结果 |
| --- | --- |
| pnpm verify | project/contracts/runtime/security 全部通过 |
| pnpm typecheck | 服务端及双前端通过 |
| pnpm lint | 架构、双前端 UI 规则、ESLint 通过 |
| pnpm build | server/admin-web/workbench-web 完整构建通过 |
| pnpm test:unit src/modules/knowledge/knowledge-tree-statistics.test.ts | 3/3：三层 17/8、未知统计、隐藏分支、循环与超过 20 子库 |
| pnpm test:integration src/http/knowledge-api.integration.test.ts | 11/11：真实迁移的临时 PostgreSQL；含直属分页、汇总、实时新增、移动、撤权及原权限回归 |
| workbench Vitest：两个知识库 View 与 components/knowledge | 27/27；含旧响应隔离及上传确认期间切换目标 |
| pnpm exec playwright test --project=p0 e2e/knowledge.spec.ts | 10/10；含目录、当前位置、前进后退、预览路径、权限入口与 390px 抽屉 |
| 手工浏览器预演 | 独立内存冒烟服务，根库展开、子库选中、直属文档与路径已核对 |
| git diff --check | 通过 |

合计 51 个相关自动化断言用例通过。首次 Playwright 启动因缺少锁定版本浏览器而失败；安装官方 Chromium 1234 后重新执行全部 10 个旅程通过。P0 内存与 P1 PostgreSQL/WeKnora HTTP 替身不证明真实 WeKnora 解析、OCR 或生产 DSH 检索质量。

数据库测试只使用专用临时 Docker PostgreSQL 16 容器（127.0.0.1:15480，tmpfs），每个套件自建/销毁一次性数据库；不连接生产。手工预演只连接 14274/14290 内存测试服务。

## 总报告与发布前置

部署侧统一报告：/Users/deploy/services/dsh-work/records/plans/2026-12-12-integrated-review-and-local-status.md。四份原文保留，统一报告记录版本、备份、知识库统计、OAuth 证据差异及 /init 检查。

现有 OAuth 工作树保持原样。current/releases、runtime.env 与生产数据库未修改。本次无数据库迁移；合入、CI、不可变 Release 与部署按仓库正式链路进行。生产仍在 v2026.12.07-01，85 MB 上传窗口的两处登记偏差仍在；发布前必须决定窗口收口或以正式源码承接。OAuth 生产切换、全量 OCR、SenseVoice、配置与历史数据清理未随本次实施。

## 本次发布口径

计划版本 v2026.12.12-01。根据站点 2026-12-09 上传偏离记录，下一次正式 Release 恢复 50 MB 属已定预期，本次不把临时 85 MB 补丁带入源码。备份沿用已确认的单机例外，实施时重新生成新鲜一致性备份并全量校验；不能将其记为异机灾备或恢复演练。

发布前追加验证：完整 P0 浏览器套件 110/110 通过；个人知识库 P1 生命周期 1/1 通过（独立临时 PostgreSQL）。个人库生命周期旅程已同步使用可展开知识库信息的可访问名称定位。
