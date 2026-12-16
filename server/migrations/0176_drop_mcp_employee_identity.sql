-- MCP 员工个人授权方案 UA-S0（docs/design/mcp-user-authorization-plan.md 5.0，UA9）：取消“发送员工身份”。
-- 删除 0131 新增的开关列与每个 Attempt 的调用上下文表；不可回滚，降级会丢开关状态与历史调用上下文的关联表。
-- mcp_invocation_audits.call_context 保留为历史记录，此后写入为空。
alter table mcp_connector_profiles drop column if exists employee_identity_enabled;
drop table if exists mcp_attempt_call_contexts;
