/**
 * Advisory-lock helper: reserved try-lock pairing + pool begin for xact locks.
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

type Call = { sql: string; values: unknown[]; via: "pool" | "reserved" | "tx" }

function makeMockSql(opts?: {
  tryLockOk?: boolean
  /** If true, reserved.begin throws the real postgres.js error. */
  reservedBeginThrows?: boolean
}) {
  const calls: Call[] = []
  let released = false
  let poolBeginCalls = 0
  let reservedBeginCalls = 0

  const makeTag = (via: Call["via"]) => {
    const runTag = async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join("?")
      calls.push({ sql, values, via })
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
    return runTag
  }

  const poolTag = makeTag("pool")
  const reservedTag = makeTag("reserved")
  const txTag = makeTag("tx")

  const reserved: SqlTag & { release(): void } = Object.assign(reservedTag, {
    release() {
      released = true
    },
    begin: async <T>(_cb: (sql: SqlTag) => T | Promise<T>): Promise<T> => {
      reservedBeginCalls++
      if (opts?.reservedBeginThrows !== false) {
        throw new Error("postgres client does not support begin() on reserved connections")
      }
      throw new Error("postgres client does not support begin() on reserved connections")
    },
  })

  const sql: SqlWithReserve = Object.assign(poolTag, {
    reserve: async () => reserved,
    begin: async <T>(cb: (sql: SqlTag) => T | Promise<T>): Promise<T> => {
      poolBeginCalls++
      return cb(txTag)
    },
  })

  return {
    sql,
    calls,
    wasReleased: () => released,
    poolBeginCount: () => poolBeginCalls,
    reservedBeginCount: () => reservedBeginCalls,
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
    assert.equal(unlock[0].via, "reserved")
    assert.equal(unlock[0].values[0], 872_014_002)
    const tryLock = mock.calls.filter((c) => c.sql.includes("pg_try_advisory_lock"))
    assert.equal(tryLock.length, 1)
    assert.equal(tryLock[0].via, "reserved")
    assert.equal(tryLock[0].values[0], 872_014_002)
    assert.equal(mock.reservedBeginCount(), 0)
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

  it("sets session statement_timeout (is_local=false) before try_lock", async () => {
    const mock = makeMockSql({ tryLockOk: true })
    await withTryAdvisoryLock(mock.sql, 1, async () => null, {
      statementTimeoutMs: 1234,
    })
    const timeouts = mock.calls.filter((c) => c.sql.includes("set_config"))
    assert.ok(timeouts.some((c) => c.values[0] === "1234" && c.values[1] === false))
  })
})

describe("withXactAdvisoryLock", () => {
  it("uses pool sql.begin + pg_advisory_xact_lock (never reserved.begin)", async () => {
    const mock = makeMockSql()
    const result = await withXactAdvisoryLock(mock.sql, 872_014_001, async (tx) => {
      await tx`CREATE TABLE IF NOT EXISTS noop ()`
      return 99
    })
    assert.equal(result, 99)
    assert.equal(mock.poolBeginCount(), 1)
    assert.equal(mock.reservedBeginCount(), 0)
    assert.equal(mock.wasReleased(), false) // no reserve for xact path
    assert.ok(
      mock.calls.some((c) => c.sql.includes("pg_advisory_xact_lock") && c.via === "tx")
    )
    assert.equal(
      mock.calls.filter((c) => c.sql.includes("pg_advisory_unlock")).length,
      0
    )
  })

  it("uses SET LOCAL (is_local=true) for lock_timeout inside the transaction", async () => {
    const mock = makeMockSql()
    await withXactAdvisoryLock(mock.sql, 1, async () => null, { lockTimeoutMs: 9000 })
    const lockTimeouts = mock.calls.filter(
      (c) => c.sql.includes("set_config") && c.values[0] === "9000"
    )
    assert.ok(lockTimeouts.length >= 1)
    assert.equal(lockTimeouts[0].via, "tx")
    assert.equal(lockTimeouts[0].values[1], true)
  })

  it("propagates errors from the transaction body", async () => {
    const mock = makeMockSql()
    await assert.rejects(
      () =>
        withXactAdvisoryLock(mock.sql, 1, async () => {
          throw new Error("ddl failed")
        }),
      /ddl failed/
    )
    assert.equal(mock.reservedBeginCount(), 0)
  })

  it("never calls begin() on a reserved connection (regression for PR #16)", async () => {
    // Mimic postgres.js: reserved.begin throws this exact error.
    const mock = makeMockSql({ reservedBeginThrows: true })
    // Success path must not touch reserved at all.
    await withXactAdvisoryLock(mock.sql, 872_014_001, async () => "ok")
    assert.equal(mock.reservedBeginCount(), 0)
    assert.equal(mock.poolBeginCount(), 1)

    // If someone mistakenly called reserved.begin(), it would throw:
    await assert.rejects(
      () => mock.sql.reserve().then((r) => r.begin!(async () => null)),
      /postgres client does not support begin\(\) on reserved connections/
    )
    assert.equal(mock.reservedBeginCount(), 1)
  })
})
