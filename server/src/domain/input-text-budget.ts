const MiB = 1024 * 1024
export const maxInputTextBytes = 20 * MiB

/** 准入、跨轮延续与 Manifest 编译共用。只有 XLSX 可使用额外额度。 */
export class InputTextBudget {
  private total = 0
  private other = 0

  /** 超限时不扣额度，便于继续尝试后面的跨轮附件。 */
  admit(name: string, bytes: number): string | null {
    const other = this.other + (/\.xlsx$/i.test(name) ? 0 : bytes)
    if (other > MiB) return '本轮非 XLSX 文件的解析文本合计超过 1 MB，请减少或拆分文件'
    if (this.total + bytes > maxInputTextBytes) return '本轮文件解析文本合计超过 20 MB，请减少或拆分文件'
    this.total += bytes
    this.other = other
    return null
  }
}
