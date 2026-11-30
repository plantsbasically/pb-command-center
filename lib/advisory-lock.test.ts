/**
 * Advisory-lock helper: reserved connection pairing + unlock in finally.
 * Run via: npm test
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
  withTryAdvisoryLock,
  withXactAdvisoryLock,
  type SqlTag,
  type SqlWithReserve,
} from "./advisory-lock.ts"

type Call = { sql: string; values: unknown[] }

function makeMockSql(opts?: {
  tryLockOk?: boolean
  beginImpl?: (cb: (tx: SqlTag) => Promise<unknown>) => Promise<unknown>
}) {
  const calls: Call[] = []
  let released = false
  let beginCalls = 0

  const runTag = async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const sql = strings.join("?")
    calls.push({ sql, values })
    if (sql.includes("pg_try_advisory_lock")) {
      return [{ ok: opts?.tryLockOk !== false }]
    }
    if (sql.includes("pg_advisory_unlock")) {
      return [{ pg_advisory_unlock: true }]
    }
    if (sql.includes("pg_advisory_xact_lock")) {
      return [{ pg_advisory_xact_lock: "" }]
    }
    if (sql.includes("set_config")) {
      return [{ set_config: values[0] ?? "" }]
    }
    return []
  }

  const reserved: SqlTag & { release(): void } = Object.assign(runTag, {
    release() {
      released = true
    },
    begin: async <T>(cb: (sql: SqlTag) => T | Promise<T>): Promise<T> => {
      beginCalls++
      if (opts?.beginImpl) {
        return opts.beginImpl(cb as (tx: SqlTag) => Promise<unknown>) as Promise<T>
      }
      return cb(runTag)
    },
  })

  const sql: SqlWithReserve = Object.assign(runTag, {
    reserve: async () => reserved,
  })

  return {
    sql,
    calls,
    wasReleased: () => released,
    beginCount: () => beginCalls,
  }
}

describe("withTryAdvisoryLock", () => {
  it("runs fn and unlocks on the same reserved connection when lock is acquired", async () => {
    const mock = makeMockSql({ tryLockOk: true })
    let ran = false
    const out = await withTryAdvisoryLock(mock.sql, 872_014_002, async () => {
      ran = true
      return "ok"
    })
    assert.deepEqual(out, { acquired: true, result: "ok" })
    assert.equal(ran, true)
    assert.equal(mock.wasReleased(), true)
    const unlock = mock.calls.filter((c) => c.sql.includes("pg_advisory_unlock"))
    assert.equal(unlock.length, 1)
    assert.equal(unlock[0].values[0], 872_014_002)
    const tryLock = mock.calls.filter((c) => c.sql.includes("pg_try_advisory_lock"))
    assert.equal(tryLock.length, 1)
    assert.equal(tryLock[0].values[0], 872_014_002)
  })

  it("skips fn and does not unlock when try_lock fails", async () => {
    const mock = makeMockSql({ tryLockOk: false })
    let ran = false
    const out = await withTryAdvisoryLock(mock.sql, 42, async () => {
      ran = true
      return "nope"
    })
    assert.deepEqual(out, { acquired: false })
    assert.equal(ran, false)
    assert.equal(mock.wasReleased(), true)
    assert.equal(
      mock.calls.filter((c) => c.sql.includes("pg_advisory_unlock")).length,
      0
    )
  })

  it("unlocks in finally when fn throws", async () => {
    const mock = makeMockSql({ tryLockOk: true })
    await assert.rejects(
      () =>
        withTryAdvisoryLock(mock.sql, 7, async () => {
          throw new Error("boom")
        }),
      /boom/
    )
    assert.equal(mock.wasReleased(), true)
    assert.equal(
      mock.calls.filter((c) => c.sql.includes("pg_advisory_unlock")).length,
      1
    )
  })

  it("sets statement_timeout before try_lock", async () => {
    const mock = makeMockSql({ tryLockOk: true })
    await withTryAdvisoryLock(mock.sql, 1, async () => null, {
      statementTimeoutMs: 1234,
    })
    const timeouts = mock.calls.filter((c) => c.sql.includes("set_config"))
    assert.ok(timeouts.some((c) => c.values.includes("1234")))
  })
})

describe("withXactAdvisoryLock", () => {
  it("uses begin + pg_advisory_xact_lock and releases the reserved connection", async () => {
    const mock = makeMockSql()
    const result = await withXactAdvisoryLock(mock.sql, 872_014_001, async (tx) => {
      await tx`CREATE TABLE IF NOT EXISTS noop ()`
      return 99
    })
    assert.equal(result, 99)
    assert.equal(mock.beginCount(), 1)
    assert.equal(mock.wasReleased(), true)
    assert.ok(mock.calls.some((c) => c.sql.includes("pg_advisory_xact_lock")))
    assert.equal(
      mock.calls.filter((c) => c.sql.includes("pg_advisory_unlock")).length,
      0
    )
  })

  it("releases reserved connection when the transaction body throws", async () => {
    const mock = makeMockSql()
    await assert.rejects(
      () =>
        withXactAdvisoryLock(mock.sql, 1, async () => {
          throw new Error("ddl failed")
        }),
      /ddl failed/
    )
    assert.equal(mock.wasReleased(), true)
  })
})
