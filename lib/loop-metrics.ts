/**
 * Loop analytics ingest + read helpers.
 *
 * External assistant pulls Loop MCP metrics (~5 AM PT) and POSTs here.
 * Validation is pure (unit-tested); DB upserts lazy-load getDb() from lib/db.ts
 * so Node's test runner can import validators without resolving postgres.
 *
 * Rebill retention math lives in lib/rebill-retention.ts and is loaded via
 * dynamic import (keeps strip-types unit tests free of static cross-imports).
 */

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const DEFAULT_REBILL_GRACE_DAYS = 14
const REBILL_PLAN_KEYS = ["4_week", "8_week", "12_week", "other"] as const
const REBILL_ORDER_NUMBERS = [2, 3, 4, 5, 6] as const

export type RebillPlanKey = (typeof REBILL_PLAN_KEYS)[number]
export type RebillOrderNumber = (typeof REBILL_ORDER_NUMBERS)[number]

async function getDb() {
  const { getDb: db } = await import("./db")
  return db()
}
const GRANULARITIES = new Set(["day", "week", "month"])
const PLAN_KEY_SET = new Set<string>(REBILL_PLAN_KEYS)
const ORDER_NUM_SET = new Set<number>(REBILL_ORDER_NUMBERS)

export interface LoopDailyIngestRow {
  date: string
  newSubscribers: number
  reactivated: number
  resumed: number
  churned?: number | null
  activeSubscribers?: number | null
  activeSubscriptions?: number | null
  mrr?: number | null
  source?: string | null
  raw?: unknown
}

export interface LoopCohortIngestRow {
  cohortStart: string
  cohortGranularity: "day" | "week" | "month"
  cohortSize: number
  metric: string
  valuePct: number
  ltv?: number | null
  snapshotDate: string
  raw?: unknown
}

export interface LoopLtvIngestRow {
  snapshotDate: string
  segment: string
  customers: number
  revenuePerCustomer: number
  raw?: unknown
}

/** One aggregated rebill cell (preferred daily-job shape). */
export interface LoopRebillCellIngest {
  planKey: RebillPlanKey
  /** "all" or YYYY-MM-01 */
  cohortKey: string
  orderNumber: RebillOrderNumber
  eligible: number
  reached: number
}

export interface LoopRebillSubscriptionIngest {
  createdAt: string
  ordersCompleted: number
  intervalCount: number
  intervalUnit: string
  migrated?: boolean
  deliveryInterval?: string | null
}

export interface LoopRebillRetentionIngest {
  snapshotDate: string
  asOfDate: string
  graceDays?: number
  source?: string | null
  /** Pre-aggregated cells (preferred for the daily job). */
  cells?: LoopRebillCellIngest[]
  /**
   * Optional raw subscription summaries — if provided (and cells omitted),
   * upsert computes cells via lib/rebill-retention.ts.
   */
  subscriptions?: LoopRebillSubscriptionIngest[]
}

export interface LoopIngestPayload {
  daily?: LoopDailyIngestRow[]
  cohorts?: LoopCohortIngestRow[]
  ltv?: LoopLtvIngestRow[]
  rebillRetention?: LoopRebillRetentionIngest
}

export interface LoopIngestCounts {
  daily: number
  cohorts: number
  ltv: number
  rebillRetention: number
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
}

function asFiniteNumber(v: unknown, field: string): number {
  if (typeof v !== "number" || !Number.isFinite(v)) {
    throw new Error(`Invalid ${field}: expected finite number`)
  }
  return v
}

function asOptionalNumber(v: unknown, field: string): number | null {
  if (v === undefined || v === null) return null
  return asFiniteNumber(v, field)
}

function asDateString(v: unknown, field: string): string {
  if (typeof v !== "string" || !DATE_RE.test(v)) {
    throw new Error(`Invalid ${field}: expected YYYY-MM-DD`)
  }
  return v
}

function asNonNegInt(v: unknown, field: string): number {
  const n = asFiniteNumber(v, field)
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`Invalid ${field}: expected non-negative integer`)
  }
  return n
}

/** Map snake_case or camelCase daily row → canonical camelCase. */
export function normalizeDailyRow(raw: unknown, index: number): LoopDailyIngestRow {
  if (!isPlainObject(raw)) throw new Error(`daily[${index}]: expected object`)
  const date = asDateString(raw.date ?? raw.Date, `daily[${index}].date`)
  const newSubscribers = asNonNegInt(
    raw.newSubscribers ?? raw.new_subscribers,
    `daily[${index}].newSubscribers`
  )
  const reactivated = asNonNegInt(
    raw.reactivated ?? raw.Reactivated,
    `daily[${index}].reactivated`
  )
  const resumed = asNonNegInt(raw.resumed ?? raw.Resumed, `daily[${index}].resumed`)
  return {
    date,
    newSubscribers,
    reactivated,
    resumed,
    churned: asOptionalNumber(raw.churned ?? raw.Churned, `daily[${index}].churned`),
    activeSubscribers: asOptionalNumber(
      raw.activeSubscribers ?? raw.active_subscribers,
      `daily[${index}].activeSubscribers`
    ),
    activeSubscriptions: asOptionalNumber(
      raw.activeSubscriptions ?? raw.active_subscriptions,
      `daily[${index}].activeSubscriptions`
    ),
    mrr: asOptionalNumber(raw.mrr ?? raw.MRR, `daily[${index}].mrr`),
    source: raw.source == null ? null : String(raw.source),
    raw: raw.raw !== undefined ? raw.raw : raw,
  }
}

export function normalizeCohortRow(raw: unknown, index: number): LoopCohortIngestRow {
  if (!isPlainObject(raw)) throw new Error(`cohorts[${index}]: expected object`)
  const cohortGranularity = String(
    raw.cohortGranularity ?? raw.cohort_granularity ?? ""
  ).toLowerCase()
  if (!GRANULARITIES.has(cohortGranularity)) {
    throw new Error(`cohorts[${index}].cohortGranularity: expected day|week|month`)
  }
  const metric = String(raw.metric ?? "").trim()
  if (!metric) throw new Error(`cohorts[${index}].metric: required`)
  return {
    cohortStart: asDateString(
      raw.cohortStart ?? raw.cohort_start,
      `cohorts[${index}].cohortStart`
    ),
    cohortGranularity: cohortGranularity as "day" | "week" | "month",
    cohortSize: asNonNegInt(
      raw.cohortSize ?? raw.cohort_size,
      `cohorts[${index}].cohortSize`
    ),
    metric,
    valuePct: asFiniteNumber(raw.valuePct ?? raw.value_pct, `cohorts[${index}].valuePct`),
    ltv: asOptionalNumber(raw.ltv, `cohorts[${index}].ltv`),
    snapshotDate: asDateString(
      raw.snapshotDate ?? raw.snapshot_date,
      `cohorts[${index}].snapshotDate`
    ),
    raw: raw.raw !== undefined ? raw.raw : raw,
  }
}

export function normalizeLtvRow(raw: unknown, index: number): LoopLtvIngestRow {
  if (!isPlainObject(raw)) throw new Error(`ltv[${index}]: expected object`)
  const segment = String(raw.segment ?? "").trim()
  if (!segment) throw new Error(`ltv[${index}].segment: required`)
  return {
    snapshotDate: asDateString(
      raw.snapshotDate ?? raw.snapshot_date,
      `ltv[${index}].snapshotDate`
    ),
    segment,
    customers: asNonNegInt(raw.customers, `ltv[${index}].customers`),
    revenuePerCustomer: asFiniteNumber(
      raw.revenuePerCustomer ?? raw.revenue_per_customer,
      `ltv[${index}].revenuePerCustomer`
    ),
    raw: raw.raw !== undefined ? raw.raw : raw,
  }
}

function asCohortKey(v: unknown, field: string): string {
  if (v === undefined || v === null || v === "" || v === "all") return "all"
  const s = String(v)
  if (s === "all") return "all"
  // Accept YYYY-MM or YYYY-MM-01
  if (/^\d{4}-\d{2}$/.test(s)) return `${s}-01`
  if (DATE_RE.test(s)) return `${s.slice(0, 7)}-01`
  throw new Error(`Invalid ${field}: expected "all" or YYYY-MM-01`)
}

export function normalizeRebillCell(raw: unknown, index: number): LoopRebillCellIngest {
  if (!isPlainObject(raw)) throw new Error(`rebillRetention.cells[${index}]: expected object`)
  const planKey = String(raw.planKey ?? raw.plan_key ?? "").trim()
  if (!PLAN_KEY_SET.has(planKey)) {
    throw new Error(
      `rebillRetention.cells[${index}].planKey: expected ${REBILL_PLAN_KEYS.join("|")}`
    )
  }
  const orderNumber = asNonNegInt(
    raw.orderNumber ?? raw.order_number,
    `rebillRetention.cells[${index}].orderNumber`
  )
  if (!ORDER_NUM_SET.has(orderNumber)) {
    throw new Error(`rebillRetention.cells[${index}].orderNumber: expected 2..6`)
  }
  const eligible = asNonNegInt(
    raw.eligible,
    `rebillRetention.cells[${index}].eligible`
  )
  const reached = asNonNegInt(raw.reached, `rebillRetention.cells[${index}].reached`)
  if (reached > eligible) {
    throw new Error(`rebillRetention.cells[${index}]: reached cannot exceed eligible`)
  }
  return {
    planKey: planKey as RebillPlanKey,
    cohortKey: asCohortKey(
      raw.cohortKey ?? raw.cohort_key ?? raw.cohortStart ?? raw.cohort_start,
      `rebillRetention.cells[${index}].cohortKey`
    ),
    orderNumber: orderNumber as RebillOrderNumber,
    eligible,
    reached,
  }
}

export function normalizeRebillSubscription(
  raw: unknown,
  index: number
): LoopRebillSubscriptionIngest {
  if (!isPlainObject(raw)) {
    throw new Error(`rebillRetention.subscriptions[${index}]: expected object`)
  }
  const createdAt = asDateString(
    typeof raw.createdAt === "string"
      ? raw.createdAt.slice(0, 10)
      : typeof raw.created_at === "string"
        ? String(raw.created_at).slice(0, 10)
        : raw.createdAt ?? raw.created_at,
    `rebillRetention.subscriptions[${index}].createdAt`
  )
  const ordersCompleted = asNonNegInt(
    raw.ordersCompleted ?? raw.orders_completed,
    `rebillRetention.subscriptions[${index}].ordersCompleted`
  )
  const deliveryInterval =
    raw.deliveryInterval ?? raw.delivery_interval ?? null
  const intervalCountRaw = raw.intervalCount ?? raw.interval_count
  const intervalUnitRaw = raw.intervalUnit ?? raw.interval_unit
  let intervalCount = 0
  let intervalUnit = ""
  if (deliveryInterval != null && String(deliveryInterval).trim()) {
    // count/unit optional when deliveryInterval present
    intervalCount =
      intervalCountRaw == null
        ? 0
        : asNonNegInt(
            intervalCountRaw,
            `rebillRetention.subscriptions[${index}].intervalCount`
          )
    intervalUnit = intervalUnitRaw == null ? "" : String(intervalUnitRaw)
  } else {
    intervalCount = asNonNegInt(
      intervalCountRaw,
      `rebillRetention.subscriptions[${index}].intervalCount`
    )
    intervalUnit = String(intervalUnitRaw ?? "").trim()
    if (!intervalUnit) {
      throw new Error(`rebillRetention.subscriptions[${index}].intervalUnit: required`)
    }
  }
  const migratedRaw = raw.migrated ?? raw.is_migrated ?? raw.isMigrated
  let migrated = false
  if (migratedRaw === true || migratedRaw === 1 || migratedRaw === "1") migrated = true
  const createdBy = raw.createdBy ?? raw.created_by
  if (typeof createdBy === "string" && createdBy.toLowerCase() === "migration") {
    migrated = true
  }
  return {
    createdAt,
    ordersCompleted,
    intervalCount,
    intervalUnit,
    migrated,
    deliveryInterval: deliveryInterval == null ? null : String(deliveryInterval),
  }
}

/**
 * Normalize rebillRetention block.
 * Prefer `cells`; if only `subscriptions` are present, keep them for upsert
 * (which computes cells via lib/rebill-retention.ts).
 */
export function normalizeRebillRetention(
  raw: unknown
): {
  snapshotDate: string
  asOfDate: string
  graceDays: number
  source: string | null
  cells: LoopRebillCellIngest[]
  subscriptions: LoopRebillSubscriptionIngest[]
} | null {
  if (raw === undefined || raw === null) return null
  if (!isPlainObject(raw)) throw new Error("rebillRetention must be an object")
  const snapshotDate = asDateString(
    raw.snapshotDate ?? raw.snapshot_date,
    "rebillRetention.snapshotDate"
  )
  const asOfDate = asDateString(
    raw.asOfDate ?? raw.as_of_date ?? raw.snapshotDate ?? raw.snapshot_date,
    "rebillRetention.asOfDate"
  )
  const graceDays =
    raw.graceDays === undefined && raw.grace_days === undefined
      ? DEFAULT_REBILL_GRACE_DAYS
      : asNonNegInt(raw.graceDays ?? raw.grace_days, "rebillRetention.graceDays")
  const source = raw.source == null ? null : String(raw.source)

  const cellsRaw = raw.cells
  const subsRaw = raw.subscriptions
  if (cellsRaw !== undefined && !Array.isArray(cellsRaw)) {
    throw new Error("rebillRetention.cells must be an array")
  }
  if (subsRaw !== undefined && !Array.isArray(subsRaw)) {
    throw new Error("rebillRetention.subscriptions must be an array")
  }

  const cells =
    Array.isArray(cellsRaw) && cellsRaw.length > 0 ? cellsRaw.map(normalizeRebillCell) : []
  const subscriptions =
    cells.length === 0 && Array.isArray(subsRaw) && subsRaw.length > 0
      ? subsRaw.map(normalizeRebillSubscription)
      : []

  return { snapshotDate, asOfDate, graceDays, source, cells, subscriptions }
}

/** Resolve cells from pre-aggregated rows or raw subscriptions (async for rebill lib). */
export async function resolveRebillCells(block: {
  asOfDate: string
  graceDays: number
  cells: LoopRebillCellIngest[]
  subscriptions: LoopRebillSubscriptionIngest[]
}): Promise<LoopRebillCellIngest[]> {
  if (block.cells.length > 0) return block.cells
  if (block.subscriptions.length === 0) return []
  const { computeRebillRetentionCells } = await import("./rebill-retention")
  return computeRebillRetentionCells(
    block.subscriptions,
    block.asOfDate,
    block.graceDays
  ).map((c) => ({
    planKey: c.planKey,
    cohortKey: c.cohortKey,
    orderNumber: c.orderNumber,
    eligible: c.eligible,
    reached: c.reached,
  }))
}

/** Validate + normalize ingest body. Throws on shape errors. */
export function parseIngestPayload(body: unknown): {
  daily: LoopDailyIngestRow[]
  cohorts: LoopCohortIngestRow[]
  ltv: LoopLtvIngestRow[]
  rebillRetention: ReturnType<typeof normalizeRebillRetention>
} {
  if (!isPlainObject(body)) throw new Error("Body must be a JSON object")
  const dailyRaw = body.daily
  const cohortsRaw = body.cohorts
  const ltvRaw = body.ltv
  if (dailyRaw !== undefined && !Array.isArray(dailyRaw)) {
    throw new Error("daily must be an array")
  }
  if (cohortsRaw !== undefined && !Array.isArray(cohortsRaw)) {
    throw new Error("cohorts must be an array")
  }
  if (ltvRaw !== undefined && !Array.isArray(ltvRaw)) {
    throw new Error("ltv must be an array")
  }
  return {
    daily: (dailyRaw || []).map(normalizeDailyRow),
    cohorts: (cohortsRaw || []).map(normalizeCohortRow),
    ltv: (ltvRaw || []).map(normalizeLtvRow),
    rebillRetention: normalizeRebillRetention(body.rebillRetention ?? body.rebill_retention),
  }
}

function toJsonb(sql: Awaited<ReturnType<typeof getDb>>, value: unknown) {
  return sql.json(JSON.parse(JSON.stringify(value ?? null)) as Parameters<typeof sql.json>[0])
}

export async function upsertLoopMetrics(payload: {
  daily: LoopDailyIngestRow[]
  cohorts: LoopCohortIngestRow[]
  ltv: LoopLtvIngestRow[]
  rebillRetention?: ReturnType<typeof normalizeRebillRetention>
}): Promise<LoopIngestCounts> {
  const sql = await getDb()
  let daily = 0
  let cohorts = 0
  let ltv = 0
  let rebillRetention = 0

  for (const row of payload.daily) {
    const churned = row.churned ?? null
    const activeSubscribers = row.activeSubscribers ?? null
    const activeSubscriptions = row.activeSubscriptions ?? null
    const mrr = row.mrr ?? null
    const source = row.source ?? null
    await sql`
      INSERT INTO loop_daily_metrics (
        date, new_subscribers, reactivated, resumed, churned,
        active_subscribers, active_subscriptions, mrr, source, raw, updated_at
      ) VALUES (
        ${row.date},
        ${row.newSubscribers},
        ${row.reactivated},
        ${row.resumed},
        ${churned},
        ${activeSubscribers},
        ${activeSubscriptions},
        ${mrr},
        ${source},
        ${toJsonb(sql, row.raw)},
        NOW()
      )
      ON CONFLICT (date) DO UPDATE SET
        new_subscribers = EXCLUDED.new_subscribers,
        reactivated = EXCLUDED.reactivated,
        resumed = EXCLUDED.resumed,
        churned = EXCLUDED.churned,
        active_subscribers = EXCLUDED.active_subscribers,
        active_subscriptions = EXCLUDED.active_subscriptions,
        mrr = EXCLUDED.mrr,
        source = EXCLUDED.source,
        raw = EXCLUDED.raw,
        updated_at = NOW()
    `
    daily++
  }

  for (const row of payload.cohorts) {
    const ltv = row.ltv ?? null
    await sql`
      INSERT INTO loop_cohort_retention (
        cohort_start, cohort_granularity, cohort_size, metric,
        value_pct, ltv, snapshot_date, raw
      ) VALUES (
        ${row.cohortStart},
        ${row.cohortGranularity},
        ${row.cohortSize},
        ${row.metric},
        ${row.valuePct},
        ${ltv},
        ${row.snapshotDate},
        ${toJsonb(sql, row.raw)}
      )
      ON CONFLICT (cohort_start, cohort_granularity, metric, snapshot_date) DO UPDATE SET
        cohort_size = EXCLUDED.cohort_size,
        value_pct = EXCLUDED.value_pct,
        ltv = EXCLUDED.ltv,
        raw = EXCLUDED.raw
    `
    cohorts++
  }

  for (const row of payload.ltv) {
    await sql`
      INSERT INTO loop_ltv_snapshot (
        snapshot_date, segment, customers, revenue_per_customer, raw
      ) VALUES (
        ${row.snapshotDate},
        ${row.segment},
        ${row.customers},
        ${row.revenuePerCustomer},
        ${toJsonb(sql, row.raw)}
      )
      ON CONFLICT (snapshot_date, segment) DO UPDATE SET
        customers = EXCLUDED.customers,
        revenue_per_customer = EXCLUDED.revenue_per_customer,
        raw = EXCLUDED.raw
    `
    ltv++
  }

  const rebill = payload.rebillRetention
  if (rebill) {
    const cells = await resolveRebillCells(rebill)
    if (cells.length > 0) {
      // Replace this snapshot's cells so removed cohorts don't linger.
      await sql`DELETE FROM loop_rebill_retention WHERE snapshot_date = ${rebill.snapshotDate}::date`
      for (const cell of cells) {
        await sql`
          INSERT INTO loop_rebill_retention (
            snapshot_date, as_of_date, grace_days, plan_key, cohort_key,
            order_number, eligible, reached, source, raw, updated_at
          ) VALUES (
            ${rebill.snapshotDate},
            ${rebill.asOfDate},
            ${rebill.graceDays},
            ${cell.planKey},
            ${cell.cohortKey},
            ${cell.orderNumber},
            ${cell.eligible},
            ${cell.reached},
            ${rebill.source},
            ${toJsonb(sql, cell)},
            NOW()
          )
          ON CONFLICT (snapshot_date, plan_key, cohort_key, order_number) DO UPDATE SET
            as_of_date = EXCLUDED.as_of_date,
            grace_days = EXCLUDED.grace_days,
            eligible = EXCLUDED.eligible,
            reached = EXCLUDED.reached,
            source = EXCLUDED.source,
            raw = EXCLUDED.raw,
            updated_at = NOW()
        `
        rebillRetention++
      }
    }
  }

  return { daily, cohorts, ltv, rebillRetention }
}

export async function getLoopMetricsStatus(): Promise<{
  empty: boolean
  latestDailyDate: string | null
  latestCohortSnapshotDate: string | null
  latestLtvSnapshotDate: string | null
  latestRebillSnapshotDate: string | null
  missingDailyDatesLast90: string[]
}> {
  const { todayPacific, addDaysISO } = await import("./dates")
  const sql = await getDb()
  const [dailyMax] = await sql`SELECT MAX(date)::text AS d FROM loop_daily_metrics`
  const [cohortMax] = await sql`SELECT MAX(snapshot_date)::text AS d FROM loop_cohort_retention`
  const [ltvMax] = await sql`SELECT MAX(snapshot_date)::text AS d FROM loop_ltv_snapshot`
  const [rebillMax] = await sql`SELECT MAX(snapshot_date)::text AS d FROM loop_rebill_retention`
  const today = todayPacific()
  const presentRows = await sql`
    SELECT date::text AS d FROM loop_daily_metrics
    WHERE date >= ${addDaysISO(today, -90)}::date
  `
  const present = new Set(presentRows.map((r) => r.d as string))
  const missingDailyDatesLast90: string[] = []
  for (let i = 1; i <= 90; i++) {
    const key = addDaysISO(today, -i)
    if (!present.has(key)) missingDailyDatesLast90.push(key)
  }
  missingDailyDatesLast90.sort()

  const latestDailyDate = (dailyMax?.d as string) || null
  const empty = !latestDailyDate && present.size === 0

  return {
    empty,
    latestDailyDate,
    latestCohortSnapshotDate: (cohortMax?.d as string) || null,
    latestLtvSnapshotDate: (ltvMax?.d as string) || null,
    latestRebillSnapshotDate: (rebillMax?.d as string) || null,
    missingDailyDatesLast90,
  }
}

export async function getLoopMetricsRange(start: string, end: string) {
  const sql = await getDb()
  const dailyRows = await sql`
    SELECT
      date::text AS date,
      new_subscribers,
      reactivated,
      resumed,
      churned,
      active_subscribers,
      active_subscriptions,
      mrr,
      source,
      updated_at
    FROM loop_daily_metrics
    WHERE date >= ${start}::date AND date <= ${end}::date
    ORDER BY date ASC
  `

  const [latestCohortSnap] = await sql`
    SELECT MAX(snapshot_date)::text AS d FROM loop_cohort_retention
  `
  const cohortSnapshotDate = (latestCohortSnap?.d as string) || null
  const cohorts = cohortSnapshotDate
    ? await sql`
        SELECT
          cohort_start::text AS cohort_start,
          cohort_granularity,
          cohort_size,
          metric,
          value_pct,
          ltv,
          snapshot_date::text AS snapshot_date
        FROM loop_cohort_retention
        WHERE snapshot_date = ${cohortSnapshotDate}::date
        ORDER BY cohort_start DESC, metric ASC
      `
    : []

  const [latestLtvSnap] = await sql`
    SELECT MAX(snapshot_date)::text AS d FROM loop_ltv_snapshot
  `
  const ltvSnapshotDate = (latestLtvSnap?.d as string) || null
  const ltv = ltvSnapshotDate
    ? await sql`
        SELECT
          snapshot_date::text AS snapshot_date,
          segment,
          customers,
          revenue_per_customer
        FROM loop_ltv_snapshot
        WHERE snapshot_date = ${ltvSnapshotDate}::date
        ORDER BY segment ASC
      `
    : []

  const rebillRetention = await loadLatestRebillRetention(sql)

  return {
    daily: dailyRows.map((r) => ({
      date: r.date as string,
      newSubscribers: Number(r.new_subscribers),
      reactivated: Number(r.reactivated),
      resumed: Number(r.resumed),
      churned: r.churned == null ? null : Number(r.churned),
      activeSubscribers: r.active_subscribers == null ? null : Number(r.active_subscribers),
      activeSubscriptions: r.active_subscriptions == null ? null : Number(r.active_subscriptions),
      mrr: r.mrr == null ? null : Number(r.mrr),
      source: (r.source as string) || null,
      updatedAt: r.updated_at,
    })),
    cohorts: {
      snapshotDate: cohortSnapshotDate,
      rows: cohorts.map((r) => ({
        cohortStart: r.cohort_start as string,
        cohortGranularity: r.cohort_granularity as string,
        cohortSize: Number(r.cohort_size),
        metric: r.metric as string,
        valuePct: Number(r.value_pct),
        ltv: r.ltv == null ? null : Number(r.ltv),
        snapshotDate: r.snapshot_date as string,
      })),
    },
    ltv: {
      snapshotDate: ltvSnapshotDate,
      rows: ltv.map((r) => ({
        snapshotDate: r.snapshot_date as string,
        segment: r.segment as string,
        customers: Number(r.customers),
        revenuePerCustomer: Number(r.revenue_per_customer),
      })),
    },
    rebillRetention,
  }
}

async function loadLatestRebillRetention(
  sql: Awaited<ReturnType<typeof getDb>>
) {
  const [latest] = await sql`SELECT MAX(snapshot_date)::text AS d FROM loop_rebill_retention`
  const snapshotDate = (latest?.d as string) || null
  if (!snapshotDate) return null
  const rows = await sql`
    SELECT
      snapshot_date::text AS snapshot_date,
      as_of_date::text AS as_of_date,
      grace_days,
      plan_key,
      cohort_key,
      order_number,
      eligible,
      reached,
      source
    FROM loop_rebill_retention
    WHERE snapshot_date = ${snapshotDate}::date
    ORDER BY plan_key ASC, cohort_key ASC, order_number ASC
  `
  if (!rows.length) return null
  const { buildRebillRetentionSnapshot, ratePct } = await import("./rebill-retention")
  const cells = rows.map((r) => {
    const eligible = Number(r.eligible) || 0
    const reached = Number(r.reached) || 0
    return {
      planKey: r.plan_key as RebillPlanKey,
      cohortKey: r.cohort_key as string,
      orderNumber: Number(r.order_number) as RebillOrderNumber,
      eligible,
      reached,
      valuePct: ratePct(reached, eligible),
    }
  })
  return buildRebillRetentionSnapshot({
    snapshotDate,
    asOfDate: (rows[0].as_of_date as string) || snapshotDate,
    graceDays: Number(rows[0].grace_days) || DEFAULT_REBILL_GRACE_DAYS,
    source: (rows[0].source as string) || null,
    cells,
  })
}

/** Latest per-plan rebill retention snapshot for the dashboard. */
export async function getLatestRebillRetention() {
  try {
    const sql = await getDb()
    return await loadLatestRebillRetention(sql)
  } catch (err: any) {
    console.warn("getLatestRebillRetention failed:", err?.message)
    return null
  }
}

/** Latest Loop LTV snapshot rows (for LTV:CAC). */
export async function getLatestLoopLtvSnapshot(): Promise<{
  snapshotDate: string
  rows: { segment: string; customers: number; revenuePerCustomer: number }[]
} | null> {
  try {
    const sql = await getDb()
    const [latest] = await sql`SELECT MAX(snapshot_date)::text AS d FROM loop_ltv_snapshot`
    const snapshotDate = (latest?.d as string) || null
    if (!snapshotDate) return null
    const rows = await sql`
      SELECT
        segment,
        customers,
        revenue_per_customer
      FROM loop_ltv_snapshot
      WHERE snapshot_date = ${snapshotDate}::date
      ORDER BY segment ASC
    `
    if (!rows.length) return null
    return {
      snapshotDate,
      rows: rows.map((r) => ({
        segment: r.segment as string,
        customers: Number(r.customers) || 0,
        revenuePerCustomer: Number(r.revenue_per_customer) || 0,
      })),
    }
  } catch (err: any) {
    console.warn("getLatestLoopLtvSnapshot failed:", err?.message)
    return null
  }
}

/** Lightweight summary for main /api — sum of new subscribers in range. */
export async function getLoopMetricsSummary(start: string, end: string): Promise<{
  newSubscribers: number
  reactivated: number
  resumed: number
  days: number
} | null> {
  try {
    const sql = await getDb()
    const [row] = await sql`
      SELECT
        COALESCE(SUM(new_subscribers), 0)::int AS new_subscribers,
        COALESCE(SUM(reactivated), 0)::int AS reactivated,
        COALESCE(SUM(resumed), 0)::int AS resumed,
        COUNT(*)::int AS days
      FROM loop_daily_metrics
      WHERE date >= ${start}::date AND date <= ${end}::date
    `
    if (!row || Number(row.days) === 0) return null
    return {
      newSubscribers: Number(row.new_subscribers),
      reactivated: Number(row.reactivated),
      resumed: Number(row.resumed),
      days: Number(row.days),
    }
  } catch (err: any) {
    console.warn("getLoopMetricsSummary failed:", err?.message)
    return null
  }
}

export function verifyLoopIngestSecret(header: string | null): boolean {
  const secret = process.env.LOOP_INGEST_SECRET
  if (!secret) return false
  if (!header) return false
  const [scheme, token] = header.split(" ")
  if (scheme?.toLowerCase() !== "bearer" || !token) return false
  return token === secret
}
