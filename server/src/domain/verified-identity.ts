/**
 * 单次 HTTP 请求内的已认证身份复用令牌。
 *
 * `LocalAuthService.authenticateApi` 刚刚通过实时查库验证了用户、租户、角色与权限后，
 * 紧随其后的路由层 `authorizeWorkbench` 往往发生在同一毫秒内。通过不可枚举的私有 Symbol +
 * WeakMap 传递当次刚查库的结果，避免在同一个请求内把 users/tenants/roles 重复查两遍；
 * 仅限 100ms 窗口、严格匹配 userId 与 roleIds，任何跨请求调用、测试手造 identity 或
 * 显式收窄 roleIds 都会自动回落到实时查库。
 */

export interface VerifiedIdentitySnapshot {
  userId: string
  roleIds: string[]
  permissions: string[]
  verifiedAt: number
}

const VERIFIED_IDENTITY_TOKEN = Symbol('dsh_work.verified_identity')
const identitySnapshots = new WeakMap<object, VerifiedIdentitySnapshot>()

/** 由认证服务在实时查库通过后登记，绑定到本次请求创建的 RequestIdentity 实例上。 */
export function markVerifiedIdentity(
  identity: object,
  snapshot: Omit<VerifiedIdentitySnapshot, 'verifiedAt'> & { verifiedAt?: number },
): void {
  identitySnapshots.set(identity, {
    userId: snapshot.userId,
    roleIds: [...snapshot.roleIds],
    permissions: [...snapshot.permissions],
    verifiedAt: snapshot.verifiedAt ?? Date.now(),
  })
}

/** 将与 RequestIdentity 绑定的已验证快照以私有 Symbol 附着到 sessionAuthorizationContext 上（可随对象展开透传，不进入 JSON/Object.keys）。 */
export function attachVerifiedIdentityToken<T extends object>(identity: object, context: T): T {
  const snapshot = identitySnapshots.get(identity)
  if (snapshot) {
    Object.defineProperty(context, VERIFIED_IDENTITY_TOKEN, {
      value: snapshot,
      enumerable: true,
      configurable: false,
      writable: false,
    })
  }
  return context
}

/** 读取单请求已验证快照；超时、用户不匹配或 roleIds 与快照不一致时返回 null。 */
export function readVerifiedIdentityToken(
  context: object | undefined,
  expectedUserId: string,
  expectedRoleIds: string[] | undefined,
  maxAgeMs = 100,
): { id: string; roleIds: string[]; permissions: string[] } | null {
  if (!context || typeof context !== 'object') return null
  const snapshot = (context as Record<symbol, unknown>)[VERIFIED_IDENTITY_TOKEN] as VerifiedIdentitySnapshot | undefined
  if (!snapshot) return null
  if (snapshot.userId !== expectedUserId) return null
  const age = Date.now() - snapshot.verifiedAt
  if (age < 0 || age > maxAgeMs) return null
  if (expectedRoleIds !== undefined) {
    if (expectedRoleIds.length !== snapshot.roleIds.length) return null
    for (let i = 0; i < expectedRoleIds.length; i += 1) {
      if (expectedRoleIds[i] !== snapshot.roleIds[i]) return null
    }
  }
  return {
    id: snapshot.userId,
    roleIds: [...snapshot.roleIds],
    permissions: [...snapshot.permissions],
  }
}
