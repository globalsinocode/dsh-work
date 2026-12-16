import type { IncomingMessage } from 'node:http'

import type { LocalAuthService } from '../modules/identity/local-auth-service.ts'
import { IdentityAccessError } from '../modules/identity/request-security.ts'
import { readJsonBody, type Router } from './router.ts'

/** 初始化向导第一步展示的运行环境：只有状态与锁定版本，不含路径。 */
export interface SetupEnvironment {
  database: { status: 'available' | 'unavailable'; version?: string }
  dsh: { status: 'available' | 'unavailable' | 'not-configured'; version?: string; commit?: string }
  executionContainer: { status: 'available' | 'unavailable' | 'not-configured' }
  disk: { status: 'available' | 'low' | 'unavailable'; freeBytes?: number }
  credentialKey: { status: 'configured' | 'missing' }
}

/**
 * 浏览器初始化首位管理员（见 docs/release/local-authentication.md）。无需登录，凭初始化码访问；
 * 初始化码只在请求正文中传递，不进 URL。平台已初始化后一律 409。
 */
export function registerLocalSetupRoutes(router: Router, authentication: LocalAuthService, environment: () => Promise<SetupEnvironment>) {
  router.post('/auth/setup/verify', async request => {
    const input = await readSetupBody<{ code?: unknown }>(request)
    return authentication.verifySetupCode(request, input.code)
  })
  router.post('/auth/setup/environment', async request => {
    const input = await readSetupBody<{ code?: unknown }>(request)
    await authentication.verifySetupCode(request, input.code)
    return environment()
  })
  router.post('/auth/setup/admin', async (request, _context, response) => {
    const input = await readSetupBody<{ code?: unknown; username?: unknown; name?: unknown; password?: unknown }>(request)
    const result = await authentication.setupAdmin(request, {
      code: input.code, username: input.username, name: input.name, password: input.password,
    })
    response.setHeader('Set-Cookie', result.sessionCookie)
    response.setHeader('Cache-Control', 'no-store')
    return { location: result.location }
  })
}

async function readSetupBody<T extends object>(request: IncomingMessage): Promise<T> {
  const input = await readJsonBody<unknown>(request)
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new IdentityAccessError(422, 'invalid_request', '请求体必须为 JSON 对象')
  }
  return input as T
}
