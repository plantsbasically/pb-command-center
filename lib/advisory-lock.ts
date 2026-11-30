/**
 * Session advisory locks on a postgres.js pool (max > 1) must lock and unlock
 * on the same reserved connection. Pool-tagged `pg_advisory_lock` /
 * `pg_advisory_unlock` can run on different backends: unlock then fails with
 * "you don't own a lock of type ExclusiveLock", and the lock stays held until
 * that session disconnects (app restart).
 *
 * Prefer:
 * - `withXactAdvisoryLock` for short critical sections (DDL / claim)
 * - `withTryAdvisoryLock` when callers need try-lock semantics
 *
 * Do not run long external HTTP (ShipFusion, Shopify, …) while holding a
 * session lock or a reserved connection.
 */

/** Minimal surface we need from postgres.js `Sql` / reserved handles. */
export type SqlTag = {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (strings: TemplateStringsArray, ...values: any[]): Promise<any>
  begin?<T>(
    cb: (sql: SqlTag) => T | Promise<T>
  ): Promise<T>
  release?: () => void
}

export type SqlWithReserve = SqlTag & {
  reserve(): Promise<SqlTag & { release(): void }>
}

const DEFAULT_STATEMENT_TIMEOUT_MS = 5_000
const DEFAULT_LOCK_TIMEOUT_MS = 15_000

function asBool(value: unknown): boolean {
  return value === true || value === "t" || value === "true" || value === 1
}

/**
 * Non-blocking session lock on a reserved connection. `fn` runs while the
 * lock is held; unlock always happens in `finally` on the same connection.
 * Keep `fn` short — no ShipFusion / Shopify HTTP.
 */
export async function withTryAdvisoryLock<T>(
  sql: SqlWithReserve,
  lockKey: number,
  fn: () => Promise<T>,
  opts?: { statementTimeoutMs?: number }
): Promise<{ acquired: false } | { acquired: true; result: T }> {
  const reserved = await sql.reserve()
  let locked = false
  const statementTimeoutMs = opts?.statementTimeoutMs ?? DEFAULT_STATEMENT_TIMEOUT_MS
  try {
    // Bound lock/unlock statements so a wedged backend cannot hang forever.
    await reserved`SELECT set_config('statement_timeout', ${String(statementTimeoutMs)}, true)`
    const rows = await reserved`SELECT pg_try_advisory_lock(${lockKey}) AS ok`
    if (!asBool(rows?.[0]?.ok)) {
      return { acquired: false }
    }
    locked = true
    // Caller work may include short DB reads; clear timeout for the body.
    await reserved`SELECT set_config('statement_timeout', '0', true)`
    const result = await fn()
    return { acquired: true, result }
  } finally {
    if (locked) {
      try {
        await reserved`SELECT set_config('statement_timeout', ${String(statementTimeoutMs)}, true)`
        await reserved`SELECT pg_advisory_unlock(${lockKey})`
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err)
        console.warn(`[advisory-lock] unlock failed for key ${lockKey}:`, message)
      }
    }
    reserved.release()
  }
}

/**
 * Transaction-scoped advisory lock (`pg_advisory_xact_lock`). Auto-releases on
 * commit or rollback — no unlock pairing, no cross-connection leak.
 * Use for short DDL / migrations only.
 */
export async function withXactAdvisoryLock<T>(
  sql: SqlWithReserve,
  lockKey: number,
  fn: (tx: SqlTag) => Promise<T>,
  opts?: { lockTimeoutMs?: number }
): Promise<T> {
  const reserved = await sql.reserve()
  const lockTimeoutMs = opts?.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS
  try {
    if (typeof reserved.begin !== "function") {
      throw new Error("postgres client does not support begin() on reserved connections")
    }
    await reserved`SELECT set_config('lock_timeout', ${String(lockTimeoutMs)}, true)`
    return await reserved.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(${lockKey})`
      // Migration DDL should not inherit a tight lock_timeout from the wait.
      await tx`SELECT set_config('lock_timeout', '0', true)`
      return await fn(tx)
    })
  } finally {
    reserved.release()
  }
}
