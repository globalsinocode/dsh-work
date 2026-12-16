import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { expect, it, vi } from 'vitest'

const read = (app: string) => readFileSync(resolve(__dirname, `../../${app}/public/sw.js`), 'utf8')

/** 在假的 Worker 环境里执行 sw.js，返回登记的事件处理与各项调用。 */
function load(source: string, options: { failCaches?: boolean; failUnregister?: boolean } = {}) {
  const handlers: Record<string, (event: { waitUntil: (work: Promise<unknown>) => void }) => void> = {}
  const deleted: string[] = []
  const navigated: string[] = []
  const self = {
    addEventListener: (type: string, handler: (typeof handlers)[string]) => { handlers[type] = handler },
    skipWaiting: vi.fn(),
    registration: { unregister: vi.fn(async () => { if (options.failUnregister) throw new Error('unregister failed'); return true }) },
    clients: {
      matchAll: vi.fn(async () => [
        { url: 'https://dshw.example/oauth/mcp/start?request=r1', navigate: async (url: string) => { navigated.push(url) } },
        { url: 'https://dshw.example/c/chats', navigate: async () => { throw new TypeError('not controlled') } },
      ]),
    },
  }
  const caches = {
    keys: vi.fn(async () => { if (options.failCaches) throw new Error('storage unavailable'); return ['workbox-precache-v2', 'runtime'] }),
    delete: vi.fn(async (key: string) => { deleted.push(key); return true }),
  }
  new Function('self', 'caches', source)(self, caches)
  return { handlers, self, deleted, navigated }
}

it('退役的 Service Worker 安装即生效，清空缓存、注销自己并重新加载页面，不拦截请求', async () => {
  const { handlers, self, deleted, navigated } = load(read('workbench-web'))
  expect(Object.keys(handlers).sort()).toEqual(['activate', 'install'])
  handlers.install!({ waitUntil: () => undefined })
  expect(self.skipWaiting).toHaveBeenCalledOnce()
  let work: Promise<unknown> | undefined
  handlers.activate!({ waitUntil: (promise) => { work = promise } })
  await work
  expect(deleted).toEqual(['workbox-precache-v2', 'runtime'])
  expect(self.registration.unregister).toHaveBeenCalledOnce()
  expect(navigated).toEqual(['https://dshw.example/oauth/mcp/start?request=r1'])
})

it('清缓存或注销失败时其余步骤照常执行，页面仍会重新加载', async () => {
  for (const options of [{ failCaches: true }, { failUnregister: true }]) {
    const { handlers, self, navigated } = load(read('workbench-web'), options)
    let work: Promise<unknown> | undefined
    handlers.activate!({ waitUntil: (promise) => { work = promise } })
    await expect(work).resolves.toBeUndefined()
    expect(self.registration.unregister).toHaveBeenCalledOnce()
    expect(navigated).toEqual(['https://dshw.example/oauth/mcp/start?request=r1'])
  }
})

it('员工端与管理端使用同一份退役脚本', () => {
  const normalize = (source: string) => source.replace(/^ \* (员工端|管理端) public\/sw\.js 与本文件相同。$/m, '')
  expect(normalize(read('admin-web'))).toBe(normalize(read('workbench-web')))
})
