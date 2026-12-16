# 项目工作规范

- Agent 执行只走既有 Run/Attempt → Runtime Adapter → DSH 链路：不要在前端、业务后端或新服务里直接调用模型 API 或另建工具调用循环；DSH 不可用时报告不可用，不降级。
- 改完运行相关测试与 `pnpm verify`、`pnpm lint`、`pnpm typecheck`；P0 冒烟（内存数据）通过不代表真实 DSH、登录或权限通过。
- 界面避免不必要的副标签和说明文字，让布局本身说明问题。
