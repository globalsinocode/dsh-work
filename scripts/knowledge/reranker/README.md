# 本地 Qwen3 重排序候选

本目录是 WeKnora 的可选推理 sidecar，供知识检索使用，不执行 Agent。默认只监听 `127.0.0.1:18082`；dsh-work 发布/启动不会启用它，也不会改变 WeKnora 模型配置。`server.py` 和 `guarded_server.py` 随不可变 Release 交付，不含模型权重或 Python 依赖。

## 行为与预算

- 保持现有 Qwen3 prompt、左补齐、截断及 P(yes) / raw logit 评分配方、TEI 索引顺序。仅计算最后 token 的 logits，不生成整段词表张量；不保留未使用的 KV cache。生产相关度门槛仍由原链路控制。
- 同时只有一个推理请求，无等待队列；繁忙立即 `503 busy` / `Retry-After: 2`。服务不重试当前请求，也不关闭重排序或改变上游降级策略。
- IPC 传输及推理共享默认 6 秒截止（暂停进程导致大请求写阻塞也受限），超时 `504 inference_timeout`；客户端断开同样终止推理子进程。原子串行回收旧进程后才允许启动替代进程，无法回收时维持 unavailable，避免两个模型并存。
- 模型异常/退出返回 `502`，失败请求不自动重放；冷却 2 秒后恢复。加载本地模型最多 90 秒；加载失败不后台无限重启，下次调用才可触发新加载。
- 最多 8 个 HTTP 连接/处理线程，socket 读取时限 2 秒；每次响应关闭连接，不保留 idle keepalive。最多 1 MiB JSON、64 段文本、每个字段 32768 字符。拒绝不完整 body、歧义 Content-Length、Transfer-Encoding、非字符串文档及非有限分数。
- `GET /health` 仅存活；`GET /ready` 在模型未加载/已退出/恢复中返回 503。状态只有 ready/busy、子进程 PID 和聚合计数。ready 不能证明下一次模型推理一定成功，必须配合极小合成文本推理探针。
- 不记录 query、文档、模型异常详情或原始请求路径。模型仅从本地路径读取，不联网下载。

## 配置与验证

现有本机依赖快照：Python 3.9 venv、torch 2.2.2、transformers 4.51.3、tokenizers 0.21.4、safetensors 0.7.0。候选依赖 Qwen3 forward 的 `logits_to_keep` 参数；更换这些依赖前须重新验证评分与资源上限。故障测试仅用 Python 标准库和合成引擎，不需要上述模型包：

```sh
pnpm test:reranker
```

该命令纳入 `pnpm ci:unit`。真实模型隔离启动示例（模型、venv 路径按受控环境提供，不复制生产环境文件）：

```sh
RERANK_MODEL_DIR=/absolute/local/Qwen3-Reranker-0.6B \
RERANK_HOST=127.0.0.1 RERANK_PORT=18082 \
RERANK_BATCH=8 RERANK_MAX_TOKENS=2048 RERANK_TIMEOUT_SECONDS=6 \
/absolute/venv/bin/python scripts/knowledge/reranker/server.py
```

`RERANK_STARTUP_SECONDS` 默认 90；batch 限 1～8、token 限 1～8192。提高这些上限或推理时限不能作为上线前的隐式调优。

## 生产切换前仍需完成

1. 将最终提交经 PR/完整 CI/不可变 Release 固化；只读核对现有模型与 venv 版本、配置及 SHA-256，备份现有 launchd 配置与源码。不得从可变工作树直接长期运行。
2. 在隔离端口完成真实代表性检索、并发繁忙/慢推理/取消/恢复演练；核对 WeKnora 默认链路对 502/503/504 的实际行为和诊断，没有降低阈值或静默改变注入来源。单纯 `/ready` 或合成引擎绿灯不关闭 R07。
3. 根据端到端 10 秒检索预算评审 sidecar 的 6 秒候选时限。固定样本比较排序分数、召回、p95/p99 和 RSS；在实际模型上确认断开后的子进程回收与恢复耗时。当前代码不承诺原生 MPS 卡死的触发原因已经查清。
4. 维护窗内将 launchd 的脚本入口指向固定 Release 内的 `server.py`，保留现有 Python/模型/host/port/batch/token 值。Docker 到宿主服务的可达性需按实际绑定验证；默认 loopback 18082 是隔离设置，不直接替代生产 8082。
5. 验证真实最小推理、WeKnora 默认检索、并发拒绝、超时取消及告警接收；对模型就绪时间、繁忙/超时/错误计数设运行期观测并留实窗证据。计数为当前进程内存值，重启归零，持久化日报/告警仍属 R06。
6. 回滚时停候选，恢复已备份的 launchd 入口/环境，再做真实推理及默认检索验证。只改 sidecar 不重解析文档、不更换模型、不改变索引；禁止将其扩大为 OCR 索引回滚承诺。

故障测试证明 HTTP/进程边界，真实模型合成测试证明有限样本协议及评分；两者都不能替代真实业务检索质量、长期运行稳定性与生产验收。


## 2026-12-14 真实链路门禁

同镜像快照的默认检索验证发现：WeKnora 可能在重排序返回 502/503/504 后，以 HTTP 200 返回 `meta.rerank.outcome=model_error` 和未重排结果。平台客户端拒绝 `model_error` / `model_unavailable`，不注入这些结果，管理端保留失败诊断。检索及元数据共用 10 秒预算，知识检索工具的取消传递到 HTTP。

当前候选仍未获准替代生产 8082：真实 19 段载荷首轮 6.62 秒、热态约 5.84 秒，原 6 秒侧车预算不能稳定容纳；长度重组 batch 的概率偏差约 0.00423、raw 偏差 0.07031，超过固定的 1e-5 容差，因此未采纳，也未提高预算。真实问题的关键词查询在生产与快照数据库均复现 ParadeDB `Unsupported query shape`，不能宣称完整混合检索正常。本次平台修复不修改 sidecar 算法、期限、生产入口、模型、默认重排序配置、索引或相关度。15 分钟/100 次正常实窗及切换后实窗须在阻断修复后重新执行；单次诊断和故障测试不替代这些门禁。


## 2026-12-15 用户确认的20秒方案

用户2026-12-15授权：保留现有模型和评分，整轮20秒；先真实链路及稳定性验收，门禁通过后才正式发布部署。

初次检索、补充检索和文档元数据共用一个20秒截止，不重试、失败无注入、取消传递。配置默认/上限20秒，保留较小存量值；部署时沿用既有权限/审计保存20秒，不迁移覆盖。知识工具25秒上限保留。管理运行概览显示共享期限，不再乘请求数。

不改模型、候选池、batch8/token2048、评分、索引、0.5阈值及DSH链路。sidecar用现有显式参数16秒（通用默认6秒保留），WeKnora18秒及目标模型compat64/1先隔离验证。概率/raw差≤1e-5，p95≤16秒/p99<20秒、正常零不可用、完整故障和15分钟且100次资源窗后才发布/部署。

涉及weknora-client默认、domain/platform-settings参数与边界测试、runtime-parameters-overview共享期限与断言、sidecar说明。沿用已有deadline/取消/无注入回归，新增20接受/21拒绝、较小存量保持；全部CI及正式签名Release保持。
