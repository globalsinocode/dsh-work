/**
 * 补上 Chrome 86～91 内核（部分员工的浏览器与 Windows 钉钉）缺少的方法；构建目标见各应用的 vite.config.ts。
 * 必须是各应用入口的第一个导入，先于使用这些方法的代码执行。
 */
function at<T>(this: ArrayLike<T>, index: number): T | undefined {
  const position = Math.trunc(index) || 0
  return this[position < 0 ? this.length + position : position]
}

/** `crypto.randomUUID` 需要 Chrome 92，且只在 HTTPS 或 localhost 下提供；`getRandomValues` 没有这些限制。 */
function randomUUID() {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6]! & 0x0f) | 0x40
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-')
}

function define(target: object, name: string, value: unknown) {
  if (!(name in target)) Object.defineProperty(target, name, { value, writable: true, configurable: true })
}

export function installLegacyBrowserSupport() {
  define(Array.prototype, 'at', at)
  define(String.prototype, 'at', function (this: string, index: number) { return at.call(this, index) })
  define(crypto, 'randomUUID', randomUUID)
}

installLegacyBrowserSupport()
