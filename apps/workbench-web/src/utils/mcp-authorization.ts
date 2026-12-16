import type { McpAuthorizationFailure } from '@/types/domain'

/** 员工 OAuth 没有完成的原因（MCP 员工个人授权方案 5.3“原页面更新”）：授权窗口与新标签页共用。 */
export function mcpAuthorizationReason(status: McpAuthorizationFailure, name: string): string {
  return {
    expired: '授权已超时，请重新授权。',
    denied: `你在 ${name} 拒绝了授权。`,
    wrong_account: '新标签页登录的是另一个账号，没有保存授权。请在新标签页切换账号后重新授权。',
    rejected: `${name} 没有通过这次授权，请重新授权；一直失败请联系管理员。`,
    insufficient_scope: `${name} 要求更多权限，没有保存授权。请联系管理员。`,
    unreachable: `${name} 暂时连不上，没有保存授权。请稍后重试，一直连不上请联系管理员。`,
    client_rejected: `${name} 没有接受平台的 OAuth 客户端，请联系管理员。`,
    token_too_large: `${name} 签发的令牌过长，没有保存授权。请联系管理员。`,
    connector_changed: `${name} 的设置刚刚被管理员修改，请重新授权。`,
  }[status]
}
