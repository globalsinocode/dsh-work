import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useSendLock } from './useSendLock'

describe('useSendLock', () => {
  beforeEach(() => setActivePinia(createPinia()))

  it('blocks repeats for one conversation across component instances, and unlocks after failure', async () => {
    const first = useSendLock(() => 'a')
    let fail!: (cause: Error) => void
    const pending = first.sendOnce(() => new Promise((_resolve, reject) => { fail = reject }))
    const repeat = vi.fn(async () => undefined)

    // 切走再回来会重建组件：新实例仍知道这个对话在发送。
    const remounted = useSendLock(() => 'a')
    expect(remounted.sending.value).toBe(true)
    await remounted.sendOnce(repeat)
    expect(repeat).not.toHaveBeenCalled()

    const other = useSendLock(() => 'b')
    expect(other.sending.value).toBe(false)
    await other.sendOnce(repeat)
    expect(repeat).toHaveBeenCalledTimes(1)

    fail(new Error('上传失败'))
    await expect(pending).rejects.toThrow('上传失败')
    expect(remounted.sending.value).toBe(false)
    await remounted.sendOnce(repeat)
    expect(repeat).toHaveBeenCalledTimes(2)
  })
})
