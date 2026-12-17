import { tenantId } from '../../domain/tenant.ts'
import { randomUUID } from 'node:crypto'
import type { IncomingMessage } from 'node:http'

import type { DatabaseClient, DatabaseTransaction } from '../../infrastructure/postgres/database.ts'
import {
  assertAudienceAccess, clearCookie, IdentityAccessError, normalizeReturnTo,
  parseCookies, resolveRequestOrigin, serializeCookie, validateRequestOrigin,
} from './request-security.ts'
import { assignNewAccountDepartment } from '../organization/postgres-organization-service.ts'
import { assertCanManageUser, requireAdminModuleActor } from '../authorization/admin-actor.ts'
import { isAuthorizationDenial } from '../../domain/authorization-errors.ts'
import { lockPlatformAdminInvariant, requireAnotherPlatformAdmin } from './administration-service.ts'
import { hashPassword, normalizeUsername, verifyPassword } from './password.ts'
import { loginAccountCandidates, normalizeLoginAccount } from './login-account.ts'
import { hashOpaque, randomOpaque } from './secure-values.ts'
import { generateSetupCode, hashSetupCode, normalizeSetupCode, SETUP_CODE_TTL_MINUTES } from './setup-codes.ts'
import { buildLocalAuthorizationContext, IdentitySessionRepository, type RawAuthorizationRow } from './session-repository.ts'
import { markVerifiedIdentity } from '../../domain/verified-identity.ts'
import type { ApiAudience, IdentityProvider, LocalIdentityConfiguration, RequestIdentity } from './types.ts'
import { LoginRateLimiter } from './login-rate-limiter.ts'
import {
  bindFromSelfTicket, consumeSelfBindTicket, insertDingTalkSession, invalidateUserBindings,
  peekSelfBindTicket, type SelfBindOutcome,
} from './dingtalk/dingtalk-bindings.ts'
import type { DingTalkSettingsProvider } from './dingtalk/dingtalk-settings.ts'

interface ValidatedSession {
  userId: string
  subject: string
  mustChangePassword: boolean
  provider: 'local-password' | 'dingtalk' | 'mobile-app'
  /** 本人的登录账号（手机号或邮箱）；只有钉钉身份、没有密码凭据时为 null。 */
  loginAccount: string | null
  /** 会话行上记录的授权版本；与当前版本不同时立即回写。 */
  sessionAuthorizationVersion: number
  /** `last_seen_at` 已超过节流间隔，需要回写。 */
  lastSeenStale: boolean
}

interface AuthenticatedSessionRow extends ValidatedSession, Omit<RawAuthorizationRow, 'id'> {}
const lastSeenThrottleSeconds = 60

interface CredentialRow {
  userId: string
  subject: string
  passwordHash: string
  mustChangePassword: boolean
  active: boolean
}

export interface LocalAccountInput {
  username: string
  password: string
  name: string
  /** 新建账号时从部门树选择的部门，成为该员工的主部门；不再接受自由填写的部门文字。 */
  departmentId?: string | null
  email?: string | null
}

/** Android App 登录时上报的设备（移动端规划 M0）：只用于按设备替换会话与管理端展示，不作为安全依据。 */
export interface MobileDevice {
  id: string
  name: string | null
}

const deviceIdPattern = /^[A-Za-z0-9._:-]{8,128}$/

/** 校验 App 上报的设备标识与名称；不合规时 422。 */
export function parseMobileDevice(input: { deviceId?: unknown; deviceName?: unknown }): MobileDevice {
  if (typeof input.deviceId !== 'string' || !deviceIdPattern.test(input.deviceId)) {
    throw new IdentityAccessError(422, 'invalid_device', '设备标识必须为 8–128 位字母、数字或 ._:- 字符')
  }
  const name = typeof input.deviceName === 'string' ? [...input.deviceName].filter(char => char >= ' ' && char !== '\u007f').join('').trim().slice(0, 80) : ''
  return { id: input.deviceId, name: name || null }
}

/** 钉钉内登录即绑定的结果（4.2 方式一）；未带待绑定凭证时为 undefined。 */
export type DingTalkLoginBinding =
  | { status: 'bound' }
  | { status: 'refused'; reason: Extract<SelfBindOutcome, { status: 'refused' }>['reason'] | 'ticket_invalid' }
  | { status: 'password_change_required' }

/** MCP 模块提供：员工停用时在提供方撤销其 OAuth 令牌。先在事务内、删除凭据之前取出，提交后再调用返回的函数。 */
export type CollectUserGrantRevocation = (transaction: DatabaseTransaction, userId: string, actorId: string) => Promise<() => void>

export class LocalAuthService {
  private readonly configuration: LocalIdentityConfiguration
  private readonly database: DatabaseClient
  private readonly repository: IdentitySessionRepository
  private readonly limiter: LoginRateLimiter
  /** 钉钉应用配置在每次使用时读取：管理端保存后立即生效。 */
  private readonly dingtalk: DingTalkSettingsProvider | null
  /** 登录会话有效期（秒）：平台配置“登录会话有效期”，每次签发时读取；未接入时用启动配置。 */
  private readonly sessionTtl: () => number
  private readonly collectGrantRevocation: CollectUserGrantRevocation | undefined

  constructor(configuration: LocalIdentityConfiguration, database: DatabaseClient, dingtalk: DingTalkSettingsProvider | null = null, options: { sessionTtlSeconds?: () => number; collectGrantRevocation?: CollectUserGrantRevocation } = {}) {
    this.configuration = configuration
    this.collectGrantRevocation = options.collectGrantRevocation
    this.sessionTtl = options.sessionTtlSeconds ?? (() => configuration.sessionTtlSeconds)
    this.database = database
    this.repository = new IdentitySessionRepository(database)
    this.limiter = new LoginRateLimiter(database, configuration.sessionSecret)
    this.dingtalk = dingtalk
  }

  loginPage(request: IncomingMessage, audience: ApiAudience, returnTo: string | null) {
    const origin = resolveRequestOrigin(request, this.configuration.audiences[audience])
    const url = new URL('/login', origin)
    url.searchParams.set('return_to', normalizeReturnTo(returnTo, origin))
    return url.toString()
  }

  hasSessionCookie(request: IncomingMessage, audience: ApiAudience) {
    return Boolean(parseCookies(request.headers.cookie)[this.configuration.audiences[audience].sessionCookieName])
  }

  /** Only called after the selected login flow has validated its origin and credentials. */
  async revokeSession(request: IncomingMessage, audience: ApiAudience) {
    const settings = this.configuration.audiences[audience]
    const token = parseCookies(request.headers.cookie)[settings.sessionCookieName]
    if (token) await this.repository.logoutSession(hashOpaque(token), audience)
    return clearCookie(settings.sessionCookieName, this.configuration.cookieSecure)
  }

  /**
   * 账号密码登录。带 `dingtalkTicket`（钉钉内待绑定凭证）时即 `bind-login`：在同一事务中锁定账号与凭据、
   * 校验密码与 audience、消费凭证、写入绑定并签发 dingtalk 会话（4.2 方式一）。
   */
  async login(request: IncomingMessage, audience: ApiAudience, input: { username: unknown; password: unknown; returnTo?: string }, options: { dingtalkTicket?: string; device?: MobileDevice } = {}) {
    const settings = this.configuration.audiences[audience]
    validateRequestOrigin(request, settings)
    const origin = resolveRequestOrigin(request, settings)
    const ticket = options.dingtalkTicket
    const device = options.device
    if (device && (audience !== 'workbench' || ticket !== undefined)) {
      throw new IdentityAccessError(422, 'invalid_request', 'App 登录只用于员工端账号密码登录')
    }
    const dingtalkConfiguration = ticket !== undefined ? await this.dingtalk?.current() ?? null : null
    if (ticket !== undefined && (audience !== 'workbench' || !dingtalkConfiguration)) {
      throw new IdentityAccessError(503, 'dingtalk_not_configured', '钉钉登录未启用')
    }
    const username = normalizeUsername(input.username)
    const accountKey = `login:${username}`
    await this.limiter.consume(accountKey)
    // Derive outside the transaction so no row lock or pooled connection is held during scrypt.
    const [candidate] = await this.database<{ passwordHash: string }[]>`
      select c.password_hash as "passwordHash"
        from local_user_credentials c
        join users u on u.tenant_id = c.tenant_id and u.id = c.user_id
       where c.tenant_id = ${tenantId} and c.username = ${username} and u.identity_provider = 'local'
    `
    const valid = await verifyPassword(input.password, candidate?.passwordHash ?? null)
    const sessionToken = randomOpaque()
    const sessionHash = hashOpaque(sessionToken)
    const result = await this.database.begin(async transaction => {
      const [credential] = await transaction<CredentialRow[]>`
        select c.user_id as "userId", c.password_hash as "passwordHash",
               c.must_change_password as "mustChangePassword", u.external_subject as subject,
               (u.status = 'active' and u.business_user and t.status = 'active') as active
          from local_user_credentials c
          join users u on u.tenant_id = c.tenant_id and u.id = c.user_id
          join tenants t on t.id = u.tenant_id
         where c.tenant_id = ${tenantId} and c.username = ${username} and u.identity_provider = 'local'
         for update of u, c
      `
      // Recheck under the lock: a concurrent password change or reset invalidates the verified hash.
      if (!valid || !credential?.active || credential.passwordHash !== candidate?.passwordHash) {
        await localAudit(transaction, credential?.userId ?? 'anonymous', 'identity.login', 'failed')
        return null
      }
      const authorization = await this.repository.resolveAuthorization(credential.userId, transaction)
      assertAudienceAccess(audience, authorization.permissions, false)
      let binding: DingTalkLoginBinding | undefined
      if (ticket !== undefined) {
        if (credential.mustChangePassword) {
          // 需先修改初始密码：不消费凭证，改密请求带回同一凭证后才绑定。
          if (!await peekSelfBindTicket(transaction, ticket, origin)) return ticketRejected(transaction, credential.userId)
          binding = { status: 'password_change_required' }
        } else {
          const bound = await this.completeSelfBinding(transaction, credential.userId, ticket, origin, sessionHash, authorization.authorizationVersion, dingtalkConfiguration!.sessionTtlSeconds)
          if (!bound) return ticketRejected(transaction, credential.userId)
          binding = bound
          if (bound.status === 'bound') {
            await localAudit(transaction, credential.userId, 'identity.login', 'success', { audience, provider: 'dingtalk' }, 'dingtalk')
            return { mustChangePassword: false, binding }
          }
        }
      }
      if (device) {
        await this.insertMobileSession(transaction, credential.userId, sessionHash, authorization.authorizationVersion, device)
        await localAudit(transaction, credential.userId, 'identity.login', 'success', { audience, deviceId: device.id }, 'mobile-app')
        return { mustChangePassword: credential.mustChangePassword, binding }
      }
      await this.insertPasswordSession(transaction, credential.userId, audience, sessionHash, authorization.authorizationVersion)
      await localAudit(transaction, credential.userId, 'identity.login', 'success', { audience })
      return { mustChangePassword: credential.mustChangePassword, binding }
    })
    if (!result) throw new IdentityAccessError(401, 'invalid_credentials', '账号或密码错误，或账号已停用')
    if ('ticketRejected' in result) {
      throw new IdentityAccessError(409, 'dingtalk_ticket_invalid', '钉钉登录凭证已失效，请重新在钉钉中打开')
    }
    await this.limiter.clear(accountKey)
    const returnTo = normalizeReturnTo(typeof input.returnTo === 'string' ? input.returnTo : null, origin)
    const location = result.mustChangePassword
      ? new URL(`/change-password?return_to=${encodeURIComponent(returnTo)}`, origin).toString()
      : returnTo
    const ttl = result.binding?.status === 'bound' ? dingtalkConfiguration!.sessionTtlSeconds : this.sessionTtl()
    return {
      location,
      mustChangePassword: result.mustChangePassword,
      expiresInSeconds: ttl,
      sessionCookie: serializeCookie(settings.sessionCookieName, sessionToken, ttl, this.configuration.cookieSecure),
      ...(result.binding ? { dingtalkBinding: result.binding } : {}),
    }
  }

  /** 消费待绑定凭证并写入绑定；绑定成功时签发 dingtalk 会话。凭证无效返回 null。 */
  private async completeSelfBinding(
    transaction: DatabaseTransaction, userId: string, ticket: string, origin: string,
    sessionHash: string, authorizationVersion: number, dingtalkSessionTtlSeconds: number,
  ): Promise<DingTalkLoginBinding | null> {
    const consumed = await consumeSelfBindTicket(transaction, ticket, origin)
    if (!consumed) return null
    const outcome = await bindFromSelfTicket(transaction, userId, consumed)
    if (outcome.status === 'refused') {
      await localAudit(transaction, userId, 'identity.dingtalk.bind', 'failed', { reason: outcome.reason }, 'dingtalk')
      return { status: 'refused', reason: outcome.reason }
    }
    await insertDingTalkSession(transaction, {
      sessionHash, userId, bindingId: outcome.bindingId, authorizationVersion,
      ttlSeconds: dingtalkSessionTtlSeconds,
    })
    if (outcome.created) {
      await localAudit(transaction, userId, 'identity.dingtalk.bind', 'success', { bindingId: outcome.bindingId, boundBy: 'self' }, 'dingtalk')
    }
    return { status: 'bound' }
  }

  /** 浏览器密码登录只撤销此前的浏览器密码会话，不撤销钉钉与 App 会话（按来源撤销，4.3；移动端规划 M0）。 */
  private async insertPasswordSession(transaction: DatabaseTransaction, userId: string, audience: ApiAudience, sessionHash: string, authorizationVersion: number) {
    const expiresAt = new Date(Date.now() + this.sessionTtl() * 1000)
    await transaction`
      update authentication_sessions set revoked_at = now()
       where tenant_id = ${tenantId} and user_id = ${userId}
         and audience = ${audience} and revoked_at is null and authentication_provider = 'local-password'
    `
    await transaction`
      insert into authentication_sessions (
        session_hash, tenant_id, audience, user_id, authentication_provider,
        authorization_version, permissions_expires_at, expires_at
      ) values (
        ${sessionHash}, ${tenantId}, ${audience}, ${userId}, 'local-password',
        ${authorizationVersion}, ${expiresAt}, ${expiresAt}
      )
    `
  }

  /** App 登录：只替换同一台手机上的旧 App 会话，与浏览器、钉钉及其他手机的会话并存。 */
  private async insertMobileSession(transaction: DatabaseTransaction, userId: string, sessionHash: string, authorizationVersion: number, device: MobileDevice) {
    const expiresAt = new Date(Date.now() + this.sessionTtl() * 1000)
    await transaction`
      update authentication_sessions set revoked_at = now()
       where tenant_id = ${tenantId} and user_id = ${userId} and audience = 'workbench'
         and authentication_provider = 'mobile-app' and device_id = ${device.id} and revoked_at is null
    `
    await transaction`
      insert into authentication_sessions (
        session_hash, tenant_id, audience, user_id, authentication_provider,
        authorization_version, permissions_expires_at, expires_at, device_id, device_name
      ) values (
        ${sessionHash}, ${tenantId}, 'workbench', ${userId}, 'mobile-app',
        ${authorizationVersion}, ${expiresAt}, ${expiresAt}, ${device.id}, ${device.name}
      )
    `
  }

  async authenticateApi(request: IncomingMessage, audience: ApiAudience, allowPasswordChange = false): Promise<RequestIdentity> {
    const settings = this.configuration.audiences[audience]
    resolveRequestOrigin(request, settings)
    validateRequestOrigin(request, settings)
    const token = parseCookies(request.headers.cookie)[settings.sessionCookieName]
    if (!token) throw new IdentityAccessError(401, 'authentication_required', '请先登录')
    const sessionHash = hashOpaque(token)
    const session = await this.findAuthenticatedSession(sessionHash, audience)
    if (!session) throw new IdentityAccessError(401, 'session_expired', '登录会话不存在或已过期')
    if (session.mustChangePassword && (!allowPasswordChange || session.provider === 'dingtalk')) {
      throw new IdentityAccessError(403, 'password_change_required', '请先修改初始密码')
    }
    // 钉钉会话不能用于修改密码（改密仍需密码会话）。
    if (allowPasswordChange && session.provider === 'dingtalk') {
      throw new IdentityAccessError(403, 'password_session_required', '请使用账号密码登录后修改密码')
    }
    const authorization = buildLocalAuthorizationContext({
      id: session.userId,
      name: session.name,
      department: session.department,
      authorizationVersion: session.authorizationVersion,
      roleIds: session.roleIds,
      roleCodes: session.roleCodes,
      permissions: session.permissions,
      dataScopes: session.dataScopes,
      departmentManager: session.departmentManager,
    })
    assertAudienceAccess(audience, authorization.permissions, !allowPasswordChange && !['GET', 'HEAD', 'OPTIONS'].includes(request.method ?? 'GET'))
    // 只读请求不再每次写会话行：授权版本变化时立即回写，否则 last_seen_at 每分钟最多回写一次。
    if (session.lastSeenStale || session.sessionAuthorizationVersion !== authorization.authorizationVersion) {
      await this.repository.updateAuthorizationVersion(sessionHash, authorization.authorizationVersion)
    }
    const identity: RequestIdentity = {
      audience, applicationId: settings.applicationId, sessionHash,
      userId: session.userId, subject: session.subject, ...authorization,
      identityProvider: session.provider,
      loginAccount: session.loginAccount,
    }
    markVerifiedIdentity(identity, {
      userId: identity.userId,
      roleIds: identity.roleIds,
      permissions: identity.permissions,
    })
    return identity
  }

  /**
   * 一条查询同时校验会话与读取当前授权（替代原先 findSession + resolveAuthorization 两次串行往返）：
   * - local-password：账号为本地账号且有效，并有密码凭据；
   * - mobile-app（仅员工端，Android App）：与 local-password 相同，要求本地账号有效并有密码凭据；
   * - dingtalk（仅员工端）：会话上的 binding_id 对应的绑定仍有效且属于该账号，不要求密码凭据；
   *   must_change_password 为真时同样拒绝（绑定前已要求先改密，此处兜底）。
   */
  private async findAuthenticatedSession(sessionHash: string, audience: ApiAudience): Promise<AuthenticatedSessionRow | null> {
    const [session] = await this.database<AuthenticatedSessionRow[]>`
      select s.user_id as "userId", u.external_subject as subject,
             coalesce(c.must_change_password, false) as "mustChangePassword",
             c.username as "loginAccount",
             s.authentication_provider as provider,
             s.authorization_version as "sessionAuthorizationVersion",
             s.last_seen_at < now() - make_interval(secs => ${lastSeenThrottleSeconds}) as "lastSeenStale",
             u.display_name as name,
             coalesce(u.department_id, '未分配部门') as department,
             u.local_authorization_version::integer as "authorizationVersion",
             coalesce(authz."roleIds", '{}') as "roleIds",
             coalesce(authz."roleCodes", '{}') as "roleCodes",
             coalesce(authz.permissions, '{}') as permissions,
             '{}'::text[] as "dataScopes" /* 数据范围已停用（RO-S1） */,
             exists (
               select 1 from org_department_managers dm
                 join org_departments d on d.tenant_id = dm.tenant_id and d.id = dm.department_id and d.status = 'active'
                where dm.tenant_id = u.tenant_id and dm.user_id = u.id
             ) as "departmentManager"
        from authentication_sessions s
        join users u on u.tenant_id = s.tenant_id and u.id = s.user_id
        join tenants t on t.id = u.tenant_id
        left join local_user_credentials c on c.tenant_id = u.tenant_id and c.user_id = u.id
        left join external_account_bindings b on s.authentication_provider = 'dingtalk'
         and b.id = s.binding_id and b.tenant_id = s.tenant_id
         and b.user_id = s.user_id and b.channel = 'dingtalk' and b.status = 'valid'
        left join lateral (
          select coalesce(array_agg(distinct r.id) filter (where r.id is not null), '{}') as "roleIds",
                 coalesce(array_agg(distinct r.code) filter (where r.code is not null), '{}') as "roleCodes",
                 coalesce(array_agg(distinct permission.value) filter (where permission.value is not null), '{}') as permissions
            from user_roles ur
            join roles r on r.tenant_id = ur.tenant_id and r.id = ur.role_id and r.status = 'active'
            left join lateral jsonb_array_elements_text(coalesce(r.permissions, '[]')) permission(value) on true
           where ur.tenant_id = u.tenant_id and ur.user_id = u.id
             and (ur.valid_until is null or ur.valid_until > now())
        ) authz on true
       where s.tenant_id = ${tenantId} and s.session_hash = ${sessionHash} and s.audience = ${audience}
         and s.revoked_at is null and s.expires_at > now()
         and u.status = 'active' and u.business_user and t.status = 'active' and u.identity_provider = 'local'
         and (
           (s.authentication_provider = 'local-password' and c.user_id is not null)
           or (s.authentication_provider = 'mobile-app' and s.audience = 'workbench' and c.user_id is not null)
           or (s.authentication_provider = 'dingtalk' and s.audience = 'workbench' and b.id is not null)
         )
    `
    return session ?? null
  }

  /**
   * 退出登录（4.3）：浏览器或钉钉内退出撤销该账号在此 audience 的浏览器与钉钉会话；App 会话不受影响。
   * App 内退出只撤销本机这一条会话（移动端规划 M0）。
   */
  async logout(request: IncomingMessage, audience: ApiAudience) {
    const settings = this.configuration.audiences[audience]
    validateRequestOrigin(request, settings)
    const origin = resolveRequestOrigin(request, settings)
    const token = parseCookies(request.headers.cookie)[settings.sessionCookieName]
    if (token) await this.repository.logoutSession(hashOpaque(token), audience, { allSources: true })
    return { location: new URL('/login', origin).toString(), clearSessionCookie: clearCookie(settings.sessionCookieName, this.configuration.cookieSecure) }
  }

  /**
   * 修改密码。带 `dingtalkTicket` 时为钉钉内“修改初始密码并绑定”：改密成功后在同一事务中消费待绑定凭证、
   * 写入绑定并签发 dingtalk 会话（4.2 方式一第 4 步）。凭证失效时改密照常成功，只是不绑定。
   */
  async changePassword(request: IncomingMessage, audience: ApiAudience, input: { currentPassword: unknown; newPassword: unknown; returnTo?: string; dingtalkTicket?: unknown }) {
    const identity = await this.authenticateApi(request, audience, true)
    const settings = this.configuration.audiences[audience]
    const origin = resolveRequestOrigin(request, settings)
    const ticket = typeof input.dingtalkTicket === 'string' && input.dingtalkTicket ? input.dingtalkTicket : undefined
    if (ticket !== undefined && identity.identityProvider === 'mobile-app') {
      throw new IdentityAccessError(422, 'invalid_request', 'App 内修改密码不能绑定钉钉')
    }
    const dingtalkConfiguration = ticket !== undefined ? await this.dingtalk?.current() ?? null : null
    if (ticket !== undefined && (audience !== 'workbench' || !dingtalkConfiguration)) {
      throw new IdentityAccessError(503, 'dingtalk_not_configured', '钉钉登录未启用')
    }
    const passwordKey = `password:${identity.userId}`
    await this.limiter.consume(passwordKey)
    if (input.currentPassword === input.newPassword) throw new IdentityAccessError(422, 'password_unchanged', '新密码不能与当前密码相同')
    const passwordHash = await hashPassword(input.newPassword)
    // Verify outside the transaction; the locked recheck below rejects a hash changed meanwhile.
    const [current] = await this.database<{ passwordHash: string }[]>`
      select password_hash as "passwordHash" from local_user_credentials
       where tenant_id = ${tenantId} and user_id = ${identity.userId}
    `
    const currentValid = await verifyPassword(input.currentPassword, current?.passwordHash ?? null)
    const sessionToken = randomOpaque()
    const sessionHash = hashOpaque(sessionToken)
    const changed = await this.database.begin(async transaction => {
      // Use the same user/credential lock order as login, and recheck after hashing.
      const [credential] = await transaction<{ passwordHash: string; active: boolean }[]>`
        select c.password_hash as "passwordHash",
               (u.status = 'active' and u.business_user and t.status = 'active') as active
          from local_user_credentials c
          join users u on u.tenant_id = c.tenant_id and u.id = c.user_id
          join tenants t on t.id = u.tenant_id
         where c.tenant_id = ${tenantId} and c.user_id = ${identity.userId} and u.identity_provider = 'local'
         for update of u, c
      `
      const [session] = await transaction<{ provider: 'local-password' | 'mobile-app'; deviceId: string | null; deviceName: string | null }[]>`
        select authentication_provider as provider, device_id as "deviceId", device_name as "deviceName"
          from authentication_sessions
         where tenant_id = ${tenantId} and user_id = ${identity.userId}
           and session_hash = ${identity.sessionHash} and audience = ${audience}
           and authentication_provider in ('local-password', 'mobile-app') and revoked_at is null and expires_at > now() for update
      `
      if (!session || !credential?.active || !currentValid || credential.passwordHash !== current?.passwordHash) {
        await localAudit(transaction, identity.userId, 'identity.password.change', 'failed')
        return null
      }
      const authorization = await this.repository.resolveAuthorization(identity.userId, transaction)
      assertAudienceAccess(audience, authorization.permissions, false)
      await transaction`
        update local_user_credentials set password_hash = ${passwordHash}, must_change_password = false, updated_at = now()
         where tenant_id = ${tenantId} and user_id = ${identity.userId}
      `
      // 员工自己改密：绑定保留，但与现在一样撤销全部来源的会话（4.2“解绑与失效”）。
      await revokeUserSessions(transaction, identity.userId)
      await localAudit(transaction, identity.userId, 'identity.password.change', 'success', { audience })
      if (ticket !== undefined) {
        const binding = await this.completeSelfBinding(transaction, identity.userId, ticket, origin, sessionHash, authorization.authorizationVersion, dingtalkConfiguration!.sessionTtlSeconds)
        if (binding?.status === 'bound') return { binding }
        if (!binding) await localAudit(transaction, identity.userId, 'identity.dingtalk.bind', 'failed', { reason: 'ticket_invalid' }, 'dingtalk')
        await this.insertPasswordSession(transaction, identity.userId, audience, sessionHash, authorization.authorizationVersion)
        return { binding: binding ?? ({ status: 'refused', reason: 'ticket_invalid' } satisfies DingTalkLoginBinding) }
      }
      if (session.provider === 'mobile-app' && session.deviceId) {
        // App 内改密：全部来源仍被撤销，本机换发新的 App 会话。
        await this.insertMobileSession(transaction, identity.userId, sessionHash, authorization.authorizationVersion, { id: session.deviceId, name: session.deviceName })
        return { binding: undefined }
      }
      await this.insertPasswordSession(transaction, identity.userId, audience, sessionHash, authorization.authorizationVersion)
      return { binding: undefined }
    })
    if (!changed) throw new IdentityAccessError(401, 'invalid_credentials', '当前密码错误或会话已过期')
    await this.limiter.clear(passwordKey)
    const ttl = changed.binding?.status === 'bound' ? dingtalkConfiguration!.sessionTtlSeconds : this.sessionTtl()
    return {
      location: normalizeReturnTo(typeof input.returnTo === 'string' ? input.returnTo : null, origin),
      sessionCookie: serializeCookie(settings.sessionCookieName, sessionToken, ttl, this.configuration.cookieSecure),
      ...(changed.binding ? { dingtalkBinding: changed.binding } : {}),
    }
  }

  /**
   * 首位管理员：终端命令 auth:bootstrap，或浏览器凭初始化码（setupAdmin）。没有默认密码；
   * 平台已初始化（初始化账本有记录或任一本地账号存在）后两条入口都关闭。
   */
  async bootstrap(input: LocalAccountInput) {
    const username = normalizeLoginAccount(input.username)
    const passwordHash = await hashPassword(input.password)
    return this.database.begin(async transaction => {
      await lockPlatformAdminInvariant(transaction)
      if (await identityInitialized(transaction)) throw new IdentityAccessError(409, 'bootstrap_closed', '独立账号初始化已完成，不能重复初始化或通过此命令恢复权限')
      const userId = await insertFirstAdmin(transaction, input, username, passwordHash)
      await localAudit(transaction, userId, 'identity.local.bootstrap', 'success')
      return { userId, username }
    })
  }

  /** auth:setup-code：作废未用的初始化码并生成新码（30 分钟有效）。平台已初始化时拒绝。 */
  async issueSetupCode() {
    const code = generateSetupCode()
    const expiresAt = await this.database.begin(async transaction => {
      await lockPlatformAdminInvariant(transaction)
      if (await identityInitialized(transaction)) throw setupClosed()
      await transaction`update local_setup_codes set revoked_at = now() where tenant_id = ${tenantId} and revoked_at is null`
      const [row] = await transaction<{ expiresAt: Date }[]>`
        insert into local_setup_codes (code_hash, tenant_id, expires_at)
        values (${hashSetupCode(normalizeSetupCode(code)!)}, ${tenantId}, now() + make_interval(mins => ${SETUP_CODE_TTL_MINUTES}))
        returning expires_at as "expiresAt"
      `
      return row!.expiresAt
    })
    return { code, expiresAt }
  }

  /**
   * 校验初始化码，不消费。初始化码只有一个，限流用全局键（与登录一致，不按来源地址）：
   * 连续猜错 10 次锁 15 分钟；只有初始化码错误计入，表单错误不计。已初始化优先返回 409。
   */
  async verifySetupCode(request: IncomingMessage, code: unknown) {
    validateRequestOrigin(request, this.configuration.audiences.admin)
    if (await identityInitialized(this.database)) throw setupClosed()
    await this.checkSetupCode(code)
    return { valid: true as const }
  }

  /** 计入限流后核对初始化码（不消费），核对通过即清零计数；返回码的哈希。 */
  private async checkSetupCode(code: unknown) {
    await this.limiter.consume(setupRateLimitKey)
    const hash = setupCodeHash(code)
    const [row] = await this.database`
      select 1 from local_setup_codes
       where tenant_id = ${tenantId} and code_hash = ${hash} and revoked_at is null and expires_at > now()
    `
    if (!row) throw setupCodeInvalid()
    await this.limiter.clear(setupRateLimitKey)
    return hash
  }

  /** 浏览器向导第二步：凭初始化码创建首位管理员，同一事务内作废初始化码并签发管理端会话。 */
  async setupAdmin(request: IncomingMessage, input: { code: unknown; username: unknown; name: unknown; password: unknown }) {
    const settings = this.configuration.audiences.admin
    validateRequestOrigin(request, settings)
    if (await identityInitialized(this.database)) throw setupClosed()
    const hash = await this.checkSetupCode(input.code)
    const username = normalizeLoginAccount(input.username)
    const passwordHash = await hashPassword(input.password)
    const sessionToken = randomOpaque()
    const userId = await this.database.begin(async transaction => {
      await lockPlatformAdminInvariant(transaction)
      if (await identityInitialized(transaction)) throw setupClosed()
      const [consumed] = await transaction`
        update local_setup_codes set revoked_at = now()
         where tenant_id = ${tenantId} and code_hash = ${hash} and revoked_at is null and expires_at > now()
        returning code_hash
      `
      if (!consumed) throw setupCodeInvalid()
      const created = await insertFirstAdmin(transaction, { username: input.username as string, name: input.name as string, password: '' }, username, passwordHash)
      const authorization = await this.repository.resolveAuthorization(created, transaction)
      assertAudienceAccess('admin', authorization.permissions, false)
      await this.insertPasswordSession(transaction, created, 'admin', hashOpaque(sessionToken), authorization.authorizationVersion)
      await localAudit(transaction, created, 'identity.local.bootstrap', 'success', { via: 'setup-code' })
      return created
    })
    const origin = resolveRequestOrigin(request, settings)
    return {
      userId,
      location: new URL('/model-governance', origin).toString(),
      sessionCookie: serializeCookie(settings.sessionCookieName, sessionToken, this.sessionTtl(), this.configuration.cookieSecure),
    }
  }

  async createAccount(input: LocalAccountInput, actorId: string) {
    const username = normalizeLoginAccount(input.username)
    const passwordHash = await hashPassword(input.password)
    return this.database.begin(async transaction => {
      await assertIdentityWriter(transaction, actorId)
      const userId = await insertAccount(transaction, input, username, passwordHash, true)
      // 新账号由触发器自动持有“员工”（RO-S4），部门只决定可见范围，不带角色。
      if (input.departmentId) await assignNewAccountDepartment(transaction, { userId, departmentId: input.departmentId, actorId })
      await revokeUserSessions(transaction, userId)
      await localAudit(transaction, actorId, 'identity.local.create', 'success', { userId })
      return { userId, username }
    })
  }

  async checkLoginAccount(input: unknown, actorId: string) {
    const username = normalizeLoginAccount(input)
    return this.database.begin(async transaction => {
      await assertIdentityWriter(transaction, actorId)
      return { username, available: !await loginAccountExists(transaction, username) }
    })
  }

  async resetPassword(userId: string, password: unknown, actorId: string) {
    if (userId === actorId) throw new IdentityAccessError(422, 'self_reset_forbidden', '请通过修改密码验证自己的当前密码')
    const passwordHash = await hashPassword(password)
    await this.database.begin(async transaction => {
      await assertIdentityWriter(transaction, actorId)
      await mapDenial(assertCanManageUser(transaction, actorId, userId))
      const [credential] = await transaction`
        update local_user_credentials set password_hash = ${passwordHash}, must_change_password = true, updated_at = now()
         where tenant_id = ${tenantId} and user_id = ${userId}
           and exists (select 1 from users u where u.tenant_id = ${tenantId} and u.id = ${userId} and u.identity_provider = 'local') returning user_id
      `
      if (!credential) throw new IdentityAccessError(404, 'local_account_missing', '该员工尚未开通独立登录')
      // 管理员重置密码通常意味着密码可能泄露：钉钉绑定同时失效（4.2“解绑与失效”）。
      const invalidated = await invalidateUserBindings(transaction, userId, 'admin_password_reset')
      await revokeUserSessions(transaction, userId)
      await localAudit(transaction, actorId, 'identity.password.reset', 'success', { userId, ...(invalidated.length ? { dingtalkBindingInvalidated: 'true' } : {}) })
    })
    return { userId }
  }

  async setStatus(userId: string, status: unknown, actorId: string) {
    if (status !== 'active' && status !== 'disabled') throw new IdentityAccessError(422, 'invalid_status', '账号状态无效')
    const revokeGrants = await this.database.begin(async transaction => {
      let revoke: (() => void) | undefined
      await lockPlatformAdminInvariant(transaction)
      await assertIdentityWriter(transaction, actorId)
      await mapDenial(assertCanManageUser(transaction, actorId, userId))
      const [user] = await transaction`
        select 1 from users u join local_user_credentials c on c.tenant_id = u.tenant_id and c.user_id = u.id
         where u.tenant_id = ${tenantId} and u.id = ${userId} for update of u
      `
      if (!user) throw new IdentityAccessError(404, 'local_account_missing', '该员工尚未开通独立登录')
      if (status === 'disabled') {
        const [admin] = await transaction`
          select ur.user_id from user_roles ur join roles r on r.id = ur.role_id and r.tenant_id = ur.tenant_id
           where ur.tenant_id = ${tenantId} and ur.user_id = ${userId} and r.id = 'role-platform-admin'
             and r.status = 'active' and (ur.valid_until is null or ur.valid_until > now())
        `
        if (admin) await requireAnotherPlatformAdmin(transaction, userId)
      }
      await transaction`update users set status = ${status}, local_authorization_version = local_authorization_version + 1, updated_at = now() where tenant_id = ${tenantId} and id = ${userId}`
      if (status === 'disabled') {
        await invalidateUserBindings(transaction, userId, 'account_disabled')
        await revokeUserSessions(transaction, userId)
        revoke = await this.collectGrantRevocation?.(transaction, userId, actorId)
        // MCP 员工个人授权方案 5.2 作废：员工停用时删除其个人授权的凭据（凭据引用级联删除密文与授权）。
        await transaction`
          delete from credential_refs cr
           using mcp_user_authorizations a
           where a.tenant_id = cr.tenant_id and a.credential_ref_id = cr.id
             and a.tenant_id = ${tenantId} and a.user_id = ${userId}
        `
      }
      await localAudit(transaction, actorId, 'identity.local.status', 'success', { userId, status })
      return revoke
    })
    revokeGrants?.()
    return { userId, status }
  }
}

const setupRateLimitKey = 'setup-code'

/** 平台是否已初始化：初始化账本有记录或任一本地账号存在。终端与浏览器两条首位管理员入口共用。 */
export async function identityInitialized(database: DatabaseClient | DatabaseTransaction) {
  const [row] = await database`
    select tenant_id from local_identity_bootstrap where tenant_id = ${tenantId}
    union all select tenant_id from local_user_credentials where tenant_id = ${tenantId} limit 1
  `
  return Boolean(row)
}

async function insertFirstAdmin(transaction: DatabaseTransaction, input: LocalAccountInput, username: string, passwordHash: string) {
  const userId = await insertAccount(transaction, input, username, passwordHash, false)
  await transaction`
    insert into user_roles (tenant_id, user_id, role_id, granted_by)
    values (${tenantId}, ${userId}, 'role-platform-admin', ${userId}) on conflict do nothing
  `
  await transaction`insert into local_identity_bootstrap (tenant_id, user_id) values (${tenantId}, ${userId})`
  return userId
}

function setupCodeHash(code: unknown) {
  const normalized = normalizeSetupCode(code)
  if (!normalized) throw setupCodeInvalid()
  return hashSetupCode(normalized)
}

function setupClosed() {
  return new IdentityAccessError(409, 'setup_closed', '平台已完成初始化，请使用管理员账号登录')
}

function setupCodeInvalid() {
  return new IdentityAccessError(401, 'setup_code_invalid', '初始化链接无效或已过期，请在服务器上重新运行 ./install.sh 获取新链接')
}

async function insertAccount(transaction: DatabaseTransaction, input: LocalAccountInput, username: string, passwordHash: string, mustChangePassword: boolean) {
  if ('existingUserId' in input) throw new IdentityAccessError(422, 'account_binding_unsupported', '不支持绑定既有账号，请创建独立账号')
  if (await loginAccountExists(transaction, username)) throw new IdentityAccessError(409, 'local_account_exists', '登录账号已存在，请使用其他手机号或邮箱')
  const userId = `user-${randomUUID()}`
  const name = requiredText(input.name, '姓名', 80)
  const email = optionalText(input.email, '邮箱', 254)
  await transaction`
    insert into users (id, tenant_id, external_subject, display_name, status, identity_provider, business_user, email)
    values (${userId}, ${tenantId}, ${`local:${randomUUID()}`}, ${name}, 'active', 'local', true, ${email})
  `
  const [created] = await transaction`
    insert into local_user_credentials (tenant_id, user_id, username, password_hash, must_change_password)
    values (${tenantId}, ${userId}, ${username}, ${passwordHash}, ${mustChangePassword}) on conflict do nothing returning user_id
  `
  if (!created) throw new IdentityAccessError(409, 'local_account_exists', '登录账号已存在，请使用其他手机号或邮箱')
  return userId
}

async function loginAccountExists(transaction: DatabaseTransaction, username: string) {
  const candidates = loginAccountCandidates(username)
  const [existing] = await transaction`
    select 1 from local_user_credentials where tenant_id = ${tenantId} and username = any(${candidates}::text[])
    limit 1
  `
  return Boolean(existing)
}

/** 修改员工与权限（功能规则第 13 节）：只认本地授予的模块权限。 */
async function assertIdentityWriter(transaction: DatabaseTransaction, userId: string) {
  try {
    await requireAdminModuleActor(transaction, userId, 'identity', 'write')
  } catch (error) {
    if (isAuthorizationDenial(error)) throw new IdentityAccessError(403, 'permission_denied', '当前用户没有员工与权限的修改权限')
    throw error
  }
}

/** 防提权拒绝（功能规则第 13 节）以身份模块的错误类型返回，保留原因文案。 */
async function mapDenial(check: Promise<unknown>) {
  try {
    await check
  } catch (error) {
    if (isAuthorizationDenial(error)) throw new IdentityAccessError(403, 'permission_denied', error instanceof Error ? error.message : '没有权限')
    throw error
  }
}

async function revokeUserSessions(transaction: DatabaseTransaction, userId: string) {
  await transaction`update authentication_sessions set revoked_at = now() where tenant_id = ${tenantId} and user_id = ${userId} and revoked_at is null`
}

async function ticketRejected(transaction: DatabaseTransaction, userId: string) {
  await localAudit(transaction, userId, 'identity.dingtalk.bind', 'failed', { reason: 'ticket_invalid' }, 'dingtalk')
  return { ticketRejected: true as const }
}

async function localAudit(
  transaction: DatabaseTransaction, actorId: string, action: string, result: 'success' | 'failed',
  context: Record<string, string> = {}, provider: IdentityProvider = 'local-password',
) {
  await transaction`
    insert into audit_events (id, tenant_id, actor_type, actor_id, action, object_type, object_id, result, trace_id, safe_context)
    values (${`audit-${randomUUID()}`}, ${tenantId}, ${actorId === 'anonymous' ? 'system' : 'user'}, ${actorId}, ${action},
      'local_identity', ${context.userId ?? actorId}, ${result}, ${`trace-identity-${randomUUID()}`},
      ${transaction.json({ provider, ...context })})
  `
}

function requiredText(value: unknown, label: string, max: number) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) throw new IdentityAccessError(422, 'invalid_request', `${label}必须为 1–${max} 个字符`)
  return value.trim()
}

function optionalText(value: unknown, label: string, max: number) {
  return value === null || value === undefined || value === '' ? null : requiredText(value, label, max)
}
