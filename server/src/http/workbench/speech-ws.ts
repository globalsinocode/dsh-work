import type { IncomingMessage, Server } from 'node:http'
import { STATUS_CODES } from 'node:http'
import type { Duplex } from 'node:stream'

import { WebSocketServer, type RawData, type WebSocket } from 'ws'

import type { ApiAuthenticator, LocalAudienceConfiguration, RequestIdentity } from '../../modules/identity/types.ts'
import { validateWebSocketOrigin } from '../../modules/identity/request-security.ts'
import type { SpeechSessionManager } from '../../modules/speech/speech-session-manager.ts'
import { SPEECH_MAX_FRAME_BYTES } from '../../modules/speech/speech-session-manager.ts'
import type { SpeechUpstream } from '../../modules/speech/speech-settings.ts'
import { sessionAuthorizationContext } from '../router.ts'

export const SPEECH_STREAM_PATH = '/api/workbench/v1/speech/stream'

export interface SpeechStreamDependencies {
  sessions: SpeechSessionManager
  audience: Pick<LocalAudienceConfiguration, 'allowedOrigins'>
  authenticate: ApiAuthenticator
  authorizeWorkbench?(input: { userId: string; roleIds?: string[]; dataScopes?: string[] }): Promise<unknown>
  /** 可用的上游连接；开关关闭或未配置 Key 时为 null（握手返回 503）。 */
  upstream(): Promise<SpeechUpstream | null>
}

/**
 * 员工端流式语音的 WebSocket 入口（语音输入方案 3.2）。升级请求不经路由，这里按顺序做路由会做的检查：
 * 请求入口（421）→ `Origin` 与入口一致（403）→ 登录（401）→ 工作台访问权限（403）→ 语音可用（503），通过后才升级。
 * 其他路径的升级请求一律断开。返回停机用的 `closeAll`：须在 `server.close()` 之前调用。
 */
export function attachSpeechStream(server: Server, deps: SpeechStreamDependencies) {
  // maxPayload 留出余量：超过 32 KB 的帧由会话先回 speech_invalid_frame 再关闭，而不是被 ws 直接以 1009 断开。
  const sockets = new WebSocketServer({ noServer: true, maxPayload: SPEECH_MAX_FRAME_BYTES * 2, perMessageDeflate: false })

  const onUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on('error', () => socket.destroy())
    void handleUpgrade(request, socket, head).catch(error => {
      console.error('speech upgrade failed', error instanceof Error ? error.message : 'unknown')
      reject(socket, 500)
    })
  }

  // 停机开始后不再接受新的语音连接：已升级的 WebSocket 不受 closeAllConnections() 管，会让 server.close() 一直等。
  let closing = false

  const handleUpgrade = async (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    const path = new URL(request.url ?? '/', 'http://localhost').pathname
    if (path !== SPEECH_STREAM_PATH || request.method !== 'GET') return reject(socket, 404)
    if (closing) return reject(socket, 503)
    let identity: RequestIdentity
    try {
      validateWebSocketOrigin(request, deps.audience)
      identity = await deps.authenticate(request, 'workbench')
      await deps.authorizeWorkbench?.({ userId: identity.userId, ...sessionAuthorizationContext(identity) })
    } catch (error) {
      return reject(socket, statusOf(error))
    }
    const upstream = await deps.upstream()
    if (!upstream || closing) return reject(socket, 503)
    if (socket.destroyed) return
    sockets.handleUpgrade(request, socket, head, browser => bind(browser, identity.userId, upstream))
  }

  const bind = (browser: WebSocket, userId: string, upstream: SpeechUpstream) => {
    browser.on('error', () => browser.terminate())
    if (closing) return browser.close(1001, 'server_shutdown')
    const connection = deps.sessions.start(userId, upstream, {
      send: message => {
        if (browser.readyState === browser.OPEN) browser.send(JSON.stringify(message))
      },
      close: (code, reason) => {
        if (browser.readyState === browser.OPEN || browser.readyState === browser.CONNECTING) browser.close(code, reason)
      },
    })
    if (!connection) return
    browser.on('message', (data: RawData, isBinary: boolean) => {
      const bytes = toBytes(data)
      if (isBinary) connection.onBinary(bytes)
      else connection.onText(Buffer.from(bytes).toString('utf8'))
    })
    browser.on('close', () => connection.onClose())
  }

  server.on('upgrade', onUpgrade)
  return {
    async closeAll() {
      closing = true
      await deps.sessions.closeAll()
      for (const client of sockets.clients) client.terminate()
    },
  }
}

function reject(socket: Duplex, status: number) {
  if (socket.destroyed) return
  socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status] ?? 'Error'}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => socket.destroy())
}

function statusOf(error: unknown) {
  const status = (error as { status?: unknown } | null)?.status
  return typeof status === 'number' && status >= 400 && status < 600 ? status : 500
}

function toBytes(data: RawData): Uint8Array {
  if (Array.isArray(data)) return Buffer.concat(data)
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  return data
}
