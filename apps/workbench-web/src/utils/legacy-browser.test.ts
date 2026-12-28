import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { installLegacyBrowserSupport } from '@dsh-work/ui-core/legacy-browser'

const targets: Array<[object, string]> = [[Array.prototype, 'at'], [String.prototype, 'at'], [crypto, 'randomUUID'], [Object.getPrototypeOf(crypto), 'randomUUID']]

describe('旧版 Chrome 内核缺少的方法', () => {
  let saved: Array<PropertyDescriptor | undefined>
  beforeEach(() => {
    saved = targets.map(([target, name]) => Object.getOwnPropertyDescriptor(target, name))
    for (const [target, name] of targets) Reflect.deleteProperty(target, name)
  })
  afterEach(() => {
    targets.forEach(([target, name], index) => {
      Reflect.deleteProperty(target, name)
      if (saved[index]) Object.defineProperty(target, name, saved[index])
    })
  })

  it('缺少时补上，且不会被 for…in 枚举到', () => {
    expect('at' in Array.prototype).toBe(false)
    expect('randomUUID' in crypto).toBe(false)
    installLegacyBrowserSupport()
    expect([[1, 2, 3].at(-1), [1, 2, 3].at(0), [1, 2, 3].at(3), [1, 2, 3].at(-4), ([] as number[]).at(-1)]).toEqual([3, 1, undefined, undefined, undefined])
    expect('对话'.at(-1)).toBe('话')
    const keys: string[] = []
    for (const key in ['a']) keys.push(key)
    expect(keys).toEqual(['0'])
    const ids = Array.from({ length: 50 }, () => crypto.randomUUID())
    for (const id of ids) expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(new Set(ids).size).toBe(50)
  })

  it('浏览器自带时不替换', () => {
    const native = () => 'native'
    Object.defineProperty(Array.prototype, 'at', { value: native, configurable: true, writable: true })
    installLegacyBrowserSupport()
    expect(Array.prototype.at).toBe(native)
  })
})
