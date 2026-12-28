/**
 * 数据库断线回归（patches/postgres@3.4.9.patch）。
 *
 * 未打补丁的 postgres.js 3.4.9 在会话中断后仍会把事务回调里的后续语句写向已置空的 socket，
 * 抛出任何 Promise 都接不住的 TypeError；服务端对未捕获异常的处理是退出进程，所有执行中的任务随之失败。
 * 若连接池恰好已重连，这些语句还会在事务之外单独提交。node:test 会把未捕获异常与未处理的 rejection 记为失败，
 * 因此这里每条用例都同时断言“进程级没有异常”。
 */
import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'

import postgres, { type ReservedSql } from 'postgres'

import { createDatabase, type DatabaseClient } from './database.ts'
import { DroppableProxy, lostSession, proxiedDatabaseUrl } from './test-connection-proxy.ts'
import { createThrowawayDatabase, type ThrowawayDatabase } from './test-database.ts'

async function within<T>(label: string, promise: Promise<T>, milliseconds = 5_000): Promise<T> {
  const deadline = new AbortController()
  try {
    return await Promise.race([
      promise,
      sleep(milliseconds, undefined, { signal: deadline.signal }).then(() => { throw new Error(`${label}：${milliseconds} ms 内没有结束`) }),
    ])
  } finally {
    deadline.abort()
  }
}

async function rejectsAsLostSession(label: string, promise: Promise<unknown>): Promise<void> {
  await assert.rejects(within(label, promise), (error: { code?: string; message?: string }) => {
    assert.ok(lostSession.has(String(error.code)), `${label}：应以连接中断失败，实际为 ${error.code ?? ''} ${error.message ?? ''}`)
    return true
  })
}

describe('数据库断线时只影响当前语句，不影响进程', () => {
  let throwaway: ThrowawayDatabase
  let proxy: DroppableProxy
  let proxiedUrl: string

  before(async () => {
    throwaway = await createThrowawayDatabase({ namePrefix: 'dsh_work_connection_loss_test', migrate: false })
    await throwaway.client`create table connection_loss (note text primary key)`
    ;({ proxy, url: proxiedUrl } = await proxiedDatabaseUrl(throwaway.url))
  })

  after(async () => {
    await proxy.close()
    await throwaway.dispose()
  })

  /** 用例结束后确认连接池仍可用，并且停机时 `end()` 不会一直等。 */
  async function withPool(maxConnections: number, run: (database: DatabaseClient) => Promise<void>): Promise<void> {
    const database = createDatabase({ url: proxiedUrl, maxConnections })
    try {
      await run(database)
      const [row] = await within('断线后的下一条查询', database<{ ok: number }[]>`select 1 as ok`)
      assert.equal(row?.ok, 1)
    } finally {
      await within('关闭连接池', database.end())
    }
  }

  for (const how of ['fin', 'rst', 'fatal'] as const) {
    test(`事务两条语句之间断线（${how}）：事务与后续语句都以连接中断失败`, async () => {
      await withPool(2, async database => {
        let later: Promise<unknown> | undefined
        const transaction = database.begin(async sql => {
          await sql`insert into connection_loss (note) values (${`between-${how}`})`
          proxy.dropAll(how)
          await sleep(50)
          later = Promise.resolve(sql`select 1`)
          await later
        })
        await rejectsAsLostSession('事务', transaction)
        await sleep(100)
        assert.ok(later, '回调应当执行到第二条语句')
        await rejectsAsLostSession('事务内的后续语句', later)
      })
      const rows = await throwaway.client`select 1 from connection_loss where note = ${`between-${how}`}`
      assert.equal(rows.length, 0, '中断的事务不应留下数据')
    })

    test(`事务内语句执行中断线（${how}）：事务失败，自动回滚不再写向已断开的连接`, async () => {
      await withPool(2, async database => {
        const transaction = database.begin(async sql => {
          await sql`select 1`
          setTimeout(() => proxy.dropAll(how), 50)
          await sql`select pg_sleep(5)`
        })
        await rejectsAsLostSession('事务', transaction)
        await sleep(50)
      })
    })

    test(`保留连接断线（${how}）：后续语句失败，release() 不把失效连接放回连接池`, async () => {
      await withPool(2, async database => {
        const reserved = await database.reserve()
        await reserved`select 1`
        proxy.dropAll(how)
        await sleep(50)
        await rejectsAsLostSession('保留连接上的语句', Promise.resolve(reserved`select 1`))
        reserved.release()
        await Promise.all(Array.from({ length: 4 }, () => within('release 之后的查询', Promise.resolve(database`select 1`))))
      })
    })

    test(`新连接读取数组类型时断线（${how}）：不产生未处理的 rejection`, async () => {
      await withPool(1, async database => {
        proxy.interruptWhenSent('pg_catalog.pg_type', how)
        // 驱动可能自动重连后成功，也可能把中断交给调用方；两者都可以，但必须有结果。
        await within('首条查询', Promise.resolve(database`select 1`).catch((error: { code?: string }) => {
          assert.ok(lostSession.has(String(error.code)), `应以连接中断失败，实际为 ${error.code}`)
        }))
        assert.ok(proxy.trapped, '应当在读取数组类型时中断')
        const [row] = await within('数组解析', database<{ tags: string[] }[]>`select array['a','b']::text[] as tags`)
        assert.deepEqual(row?.tags, ['a', 'b'])
      })
    })

    test(`连接池占满时排队的 reserve() 遇到断线（${how}）：取得新连接，归还后连接池可用`, async () => {
      await withPool(1, async database => {
        const busy = rejectsAsLostSession('占用连接的查询', Promise.resolve(database`select pg_sleep(5)`))
        await sleep(50)
        const waiting = database.reserve()
        await sleep(20)
        proxy.dropAll(how)
        await busy
        const reserved = await within('排队的 reserve()', waiting)
        const [row] = await within('保留连接上的语句', Promise.resolve(reserved<{ ok: number }[]>`select 1 as ok`))
        assert.equal(row?.ok, 1)
        reserved.release()
      })
    })

    test(`首个 reserve() 在读取数组类型时断线（${how}）：取得重连后的连接`, async () => {
      await withPool(1, async database => {
        proxy.interruptWhenSent('pg_catalog.pg_type', how)
        const reserved = await within('首个 reserve()', database.reserve())
        assert.ok(proxy.trapped, '应当在读取数组类型时中断')
        await within('保留连接上的语句', Promise.resolve(reserved`select 1`))
        reserved.release()
      })
    })
  }

  test('reserve() 建立连接失败：以连接中断拒绝，之后的重连不会把连接交给已失败的等待者', async () => {
    await withPool(1, async database => {
      await database`select 1`
      const busy = rejectsAsLostSession('占用连接的查询', Promise.resolve(database`select pg_sleep(5)`))
      await sleep(50)
      const waiting = database.reserve()
      await sleep(20)
      proxy.refuseNextConnection()
      proxy.dropAll('fin')
      await busy
      await rejectsAsLostSession('排队的 reserve()', waiting)
    })
  })

  test('连接池的首个 reserve() 建立连接失败：之后的查询仍能取得连接', async () => {
    await withPool(1, async database => {
      proxy.refuseNextConnection()
      await rejectsAsLostSession('首个 reserve()', database.reserve())
    })
  })

  test('事务断线后连接池已为其他调用方重连：后续写入不会脱离事务单独提交', async () => {
    await withPool(1, async database => {
      let later: Promise<unknown> | undefined
      let queued: Promise<unknown> | undefined
      const transaction = database.begin(async sql => {
        await sql`insert into connection_loss (note) values ('first-half')`
        queued = Promise.resolve(database`select 1`)
        proxy.dropAll('fin')
        await within('排队的查询在新会话上完成', queued)
        later = Promise.resolve(sql`insert into connection_loss (note) values ('second-half')`)
        await later
      })
      await rejectsAsLostSession('事务', transaction)
      await within('等待排队的查询', queued!)
      await sleep(50)
      await rejectsAsLostSession('事务内的后续写入', later!)
    })
    const rows = await throwaway.client`select note from connection_loss where note in ('first-half', 'second-half')`
    assert.deepEqual(rows.map(row => row.note), [])
  })

  /** 保留连接达到使用寿命（max_lifetime）：驱动要等它归还后才能关闭。 */
  async function withAgedReservation(run: (database: DatabaseClient, connection: ReservedSql, pid: number) => Promise<void>) {
    const database = postgres(proxiedUrl, { max: 1, max_lifetime: 1, onnotice: () => undefined })
    try {
      const connection = await database.reserve()
      const [session] = await connection<{ pid: number }[]>`select pg_backend_pid() as pid`
      await sleep(1_100)
      await run(database, connection, session!.pid)
    } finally {
      await within('关闭连接池', database.end())
    }
  }

  test('保留连接超过使用寿命后归还：随即关闭，end() 不会一直等', async () => {
    await withAgedReservation(async (_database, connection) => {
      await connection`select 1`
      connection.release()
    })
  })

  test('保留连接超过使用寿命后归还：之后与排队的查询改用新连接', async () => {
    await withAgedReservation(async (database, connection, pid) => {
      const queued = database<{ pid: number }[]>`select pg_backend_pid() as pid`.then(rows => rows[0]!.pid)
      // 查询在下一个微任务才交给连接池；等它排上队再归还。
      await sleep(20)
      connection.release()
      assert.notEqual(await within('排队的查询', queued), pid)
      const [next] = await within('之后的查询', database<{ pid: number }[]>`select pg_backend_pid() as pid`)
      assert.notEqual(next!.pid, pid)
    })
  })

  test('保留连接超过使用寿命、归还时语句仍在执行：语句完成后才关闭', async () => {
    await withAgedReservation(async (_database, connection) => {
      const running = connection<{ ok: number }[]>`select 1 as ok from pg_sleep(0.2)`.then(rows => rows[0]!.ok)
      await sleep(50)
      connection.release()
      assert.equal(await within('执行中的语句', running), 1)
    })
  })

  test('保留连接归还后再使用或重复归还：语句报错，不影响连接池', async () => {
    const misuse = async (database: DatabaseClient, connection: ReservedSql) => {
      connection.release()
      await sleep(50)
      await assert.rejects(within('归还后的语句', Promise.resolve(connection`select 1`)), { code: 'CONNECTION_RELEASED' })
      connection.release()
      for (const label of ['下一条查询', '再下一条查询']) await within(label, Promise.resolve(database`select 1`), 2_000)
    }
    await withAgedReservation(misuse)
    await withPool(1, async database => { await misuse(database, await database.reserve()) })
  })

  test('停机开始后才归还保留连接：end() 随即结束', async () => {
    const database = createDatabase({ url: proxiedUrl, maxConnections: 2 })
    const connection = await database.reserve()
    const closing = database.end()
    await sleep(50)
    await connection`select 1`
    connection.release()
    await within('关闭连接池', closing, 2_000)
  })

  test('停机等待期间断线：end() 随连接中断结束，不会一直等', async () => {
    const database = createDatabase({ url: proxiedUrl, maxConnections: 2 })
    await database`select 1`
    const pending = rejectsAsLostSession('执行中的查询', Promise.resolve(database`select pg_sleep(5)`))
    await sleep(50)
    const closing = database.end()
    await sleep(50)
    proxy.dropAll('fin')
    await pending
    await within('关闭连接池', closing, 2_000)
  })

  describe('数据库不再回应时强制结束连接池：每一种等待都返回', () => {
    type Waiting = (database: DatabaseClient, stall: () => void) => Promise<Promise<unknown>[]> | Promise<unknown>[]
    const waits: Record<string, Waiting> = {
      普通查询与排队的调用: async (database, stall) => {
        stall()
        const running = [database`select ${1}::int`, database`select ${2}::int`].map(query => query.execute())
        await sleep(20)
        return [...running, database`select 3`, database.reserve(), database.begin(sql => sql`select 4`)]
      },
      事务内一条语句: (database, stall) => [database.begin(async sql => { await sql`select 1`; stall(); await sql`select ${1}::int` })],
      事务内同时发出多条语句: (database, stall) => [database.begin(async sql => {
        await sql`select 1`
        stall()
        await Promise.all([sql`select ${1}::int`, sql`select ${2}::int`, sql`select ${3}::int`])
      })],
      保留连接上同时发出多条语句: async (database, stall) => {
        const connection = await database.reserve()
        stall()
        return [connection`select ${1}::int`, connection`select ${2}::int`]
      },
      取消监听: async (database, stall) => {
        const subscription = await database.listen('connection_loss_probe', () => undefined)
        stall()
        return [subscription.unlisten()]
      },
    }
    for (const [name, wait] of Object.entries(waits)) {
      test(name, async () => {
        const stalled = await proxiedDatabaseUrl(throwaway.url)
        const database = createDatabase({ url: stalled.url, maxConnections: 2 })
        try {
          await Promise.all([database`select 1`, database`select 1`])
          const waiting = Promise.allSettled(await wait(database, () => stalled.proxy.stallAll()))
          await sleep(100)
          await within('强制结束连接池', database.end({ timeout: 0 }), 1_000)
          for (const result of await within('等待中的调用', waiting, 1_000)) {
            assert.equal(result.status === 'rejected' && (result.reason as { code?: string }).code, 'CONNECTION_DESTROYED')
          }
        } finally {
          await stalled.proxy.close()
        }
      })
    }
  })

  test('在不同时刻反复断线：每个事务都有结果，连接池随后恢复', async () => {
    const database = createDatabase({ url: proxiedUrl, maxConnections: 4 })
    try {
      await database`select 1`
      for (let round = 0; round < 24; round += 1) {
        const transactions = Array.from({ length: 4 }, () => database.begin(async sql => {
          for (let step = 0; step < 6; step += 1) {
            await sql`select ${step}::int`
            if (step % 2) await sleep(1)
          }
        }).then(() => undefined, (error: { code?: string; message?: string }) => {
          assert.ok(lostSession.has(String(error.code)), `第 ${round} 轮：${error.code ?? ''} ${error.message ?? ''}`)
        }))
        await sleep(round % 8)
        proxy.dropAll((['fin', 'rst', 'fatal'] as const)[round % 3]!)
        await within(`第 ${round} 轮事务`, Promise.all(transactions))
        await within(`第 ${round} 轮恢复`, Promise.resolve(database`select 1`).catch((error: { code?: string }) => {
          assert.ok(lostSession.has(String(error.code)))
        }))
      }
      const [row] = await within('最后的查询', database<{ ok: number }[]>`select 1 as ok`)
      assert.equal(row?.ok, 1)
    } finally {
      await within('关闭连接池', database.end())
    }
  })
})
