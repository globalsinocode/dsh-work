/**
 * 断线测试用的本机 TCP 代理：在测试客户端与数据库之间切断连接，不影响数据库本身。
 */
import { createServer, connect, type AddressInfo, type Socket } from 'node:net'

export type Interruption = 'fin' | 'rst' | 'fatal'

export class DroppableProxy {
  private readonly pairs = new Set<{ client: Socket; upstream: Socket }>()
  private readonly server
  private trap: { text: string; how: Interruption; skip: number; delivered: boolean } | undefined
  private stallText: string | undefined
  private refuseNext = false
  private unresponsive = false
  readonly target: { host: string; port: number }

  constructor(target: { host: string; port: number }) {
    this.target = target
    this.server = createServer({ allowHalfOpen: true }, client => {
      if (this.refuseNext) {
        this.refuseNext = false
        client.resetAndDestroy()
        return
      }
      const upstream = connect(target.port, target.host)
      const pair = { client, upstream }
      this.pairs.add(pair)
      client.on('end', () => { if (!this.unresponsive) client.end() })
      client.on('data', chunk => {
        if (this.unresponsive) return
        if (this.stallText && chunk.includes(this.stallText)) {
          this.stallText = undefined
          return
        }
        if (this.trap && chunk.includes(this.trap.text) && this.trap.skip-- <= 0) {
          const { how, delivered } = this.trap
          this.trap = undefined
          if (!delivered) return this.interrupt(pair, how)
          upstream.removeAllListeners('data')
          upstream.once('data', () => this.interrupt(pair, how))
        }
        upstream.write(chunk)
      })
      upstream.on('data', chunk => { if (!client.destroyed && !this.unresponsive) client.write(chunk) })
      client.on('error', () => upstream.destroy())
      upstream.on('error', () => client.destroy())
      client.on('close', () => { this.pairs.delete(pair); upstream.destroy() })
      upstream.on('close', () => client.end())
    })
  }

  async listen(): Promise<number> {
    await new Promise<void>(resolve => this.server.listen(0, '127.0.0.1', resolve))
    return (this.server.address() as AddressInfo).port
  }

  dropAll(how: Interruption): void {
    for (const pair of [...this.pairs]) this.interrupt(pair, how)
  }

  /**
   * 客户端发出包含该文本的报文时中断这条连接（只触发一次）。`skip`：先放过几次；
   * `delivered`：报文仍送达数据库，只丢失回应，用来模拟“已提交但没有收到确认”。
   */
  interruptWhenSent(text: string, how: Interruption, { skip = 0, delivered = false } = {}): void {
    this.trap = { text, how, skip, delivered }
  }

  /** 客户端发出包含该文本的报文时丢弃它而不断开连接（只触发一次），用来模拟数据库迟迟不回应。 */
  stallWhenSent(text: string): void {
    this.stallText = text
  }

  get stalled(): boolean {
    return this.stallText === undefined
  }

  /** 数据库从此不再回应：连接都保持（包括之后的新连接），但不转发任何数据，对方关闭时也不理会。 */
  stallAll(): void {
    this.unresponsive = true
  }

  /** 下一条新连接在建立时被重置。 */
  refuseNextConnection(): void {
    this.refuseNext = true
  }

  /** 数据库停止：断开全部连接并拒绝新连接，直到返回的函数被调用。 */
  async outage(how: Interruption = 'fin'): Promise<() => Promise<void>> {
    const port = (this.server.address() as AddressInfo).port
    const closed = new Promise<void>(resolve => this.server.close(() => resolve()))
    for (const { client, upstream } of [...this.pairs]) {
      this.interrupt({ client, upstream }, how)
      client.destroySoon()
    }
    await closed
    return () => new Promise<void>(resolve => this.server.listen(port, '127.0.0.1', resolve))
  }

  get trapped(): boolean {
    return this.trap === undefined
  }

  async close(): Promise<void> {
    for (const { client, upstream } of this.pairs) { client.destroy(); upstream.destroy() }
    await new Promise<void>(resolve => this.server.close(() => resolve()))
  }

  private interrupt({ client, upstream }: { client: Socket; upstream: Socket }, how: Interruption): void {
    upstream.removeAllListeners('data')
    if (how === 'rst') client.resetAndDestroy()
    else if (how === 'fatal') client.end(fatalShutdown())
    else client.end()
    upstream.destroy()
  }
}

/** PostgreSQL 关闭时发给每个会话的 `FATAL 57P01`。 */
function fatalShutdown(): Buffer {
  const fields = Buffer.from('SFATAL\0VFATAL\0C57P01\0Mterminating connection due to administrator command\0\0')
  const header = Buffer.alloc(5)
  header.write('E')
  header.writeInt32BE(fields.length + 4, 1)
  return Buffer.concat([header, fields])
}

export const lostSession = new Set(['CONNECTION_CLOSED', 'ECONNRESET', 'EPIPE', '57P01'])

/** 启动代理并给出经过代理的数据库地址。 */
export async function proxiedDatabaseUrl(databaseUrl: string): Promise<{ proxy: DroppableProxy; url: string }> {
  const url = new URL(databaseUrl)
  const proxy = new DroppableProxy({ host: url.hostname, port: Number(url.port || 5432) })
  url.hostname = '127.0.0.1'
  url.port = String(await proxy.listen())
  return { proxy, url: url.toString() }
}
