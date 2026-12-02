/**
 * 启动装配中的延迟绑定。
 *
 * DSH Runtime Adapter 必须先于依赖 Runtime 的服务（MCP 连接器、编排、项目任务等）构造，
 * 而 Adapter 执行工具时又要回调这些服务，所以 main.ts 里存在真实的构造环。这里把这些
 * 回调目标集中登记：每个端口只能提供一次，调用时按名取用，开始监听前 `assertComplete()`
 * 确认全部端口已提供，漏装配在启动时就失败，而不是等到第一次工具调用。
 */
export class LateBindings<Ports extends object> {
  readonly #labels: { readonly [K in keyof Ports]: string }
  readonly #values = new Map<keyof Ports, unknown>()

  /** labels：端口的中文名称，用于“××尚未就绪”与启动失败信息。 */
  constructor(labels: { readonly [K in keyof Ports]: string }) {
    this.#labels = labels
  }

  provide<K extends keyof Ports>(name: K, value: Ports[K]): Ports[K] {
    if (this.#values.has(name)) throw new Error(`${this.#labels[name]}重复装配`)
    this.#values.set(name, value)
    return value
  }

  /** 已提供时返回端口，否则抛出“××尚未就绪”。 */
  require<K extends keyof Ports>(name: K): Ports[K] {
    if (!this.#values.has(name)) throw new Error(`${this.#labels[name]}尚未就绪`)
    return this.#values.get(name) as Ports[K]
  }

  /** 未提供时返回 undefined，供有安全默认值的调用方使用。 */
  optional<K extends keyof Ports>(name: K): Ports[K] | undefined {
    return this.#values.get(name) as Ports[K] | undefined
  }

  /** 尚未提供的端口名称。 */
  missing(): string[] {
    return (Object.keys(this.#labels) as (keyof Ports)[])
      .filter(name => !this.#values.has(name))
      .map(name => this.#labels[name])
  }

  assertComplete(): void {
    const missing = this.missing()
    if (missing.length) throw new Error(`启动装配未完成：${missing.join('、')}`)
  }
}
