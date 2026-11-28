/**
 * Per-selling-plan rebill retention (order #2 … #6+).
 *
 * Why separate from day_30/60/90 cohorts: 8- and 12-week plans have not faced a
 * rebill by D30, so calendar retention hides plan mix shifts.
 *
 * Eligibility (matches Loop subscriptions-report analysis):
 *   for order #N, count a sub only if
 *     created + (N-1) × interval_days + grace_days ≤ as_of
 *   interval_days: 4-week→30, 8-week→60, 12-week→90
 *   grace_days default 14; Migration imports excluded.
 *
 * Rate = reached / eligible where reached means ordersCompleted ≥ N
 * (order 6 = 6+). Order #1 is checkout and is not shown.
 *
 * CM / margin math is untouched. Empty until ingest posts data.
 */

export const REBILL_ORDER_NUMBERS = [2, 3, 4, 5, 6] as const
export type RebillOrderNumber = (typeof REBILL_ORDER_NUMBERS)[number]

export const REBILL_PLAN_KEYS = ["4_week", "8_week", "12_week", "other"] as const
export type RebillPlanKey = (typeof REBILL_PLAN_KEYS)[number]

export const REBILL_PLAN_LABELS: Record<RebillPlanKey, string> = {
  "4_week": "4-week",
  "8_week": "8-week",
  "12_week": "12-week",
  other: "Other",
}

/** Calendar days per plan — matches Loop report bucketing (not 28/56/84). */
export const PLAN_INTERVAL_DAYS: Record<Exclude<RebillPlanKey, "other">, number> = {
  "4_week": 30,
  "8_week": 60,
  "12_week": 90,
}

export const DEFAULT_REBILL_GRACE_DAYS = 14

export interface RebillSubscriptionObs {
  /** Subscription start date YYYY-MM-DD (Pacific or UTC date portion). */
  createdAt: string
  /** Orders completed to date (includes checkout = order #1). */
  ordersCompleted: number
  /** Delivery interval count (e.g. 4) + unit (WEEK/MONTH/DAY). */
  intervalCount: number
  intervalUnit: string
  /** True when Created by = Migration (excluded from rates). */
  migrated?: boolean
  /** Optional free-form delivery interval string from Loop report, e.g. "4 WEEK". */
  deliveryInterval?: string | null
}

export interface RebillRetentionCell {
  planKey: RebillPlanKey
  /** "all" for overall; otherwise YYYY-MM-01 start-month cohort. */
  cohortKey: string
  orderNumber: RebillOrderNumber
  eligible: number
  reached: number
  /** reached / eligible × 100; 0 when eligible is 0. */
  valuePct: number
}

export interface RebillRetentionSnapshot {
  snapshotDate: string
  asOfDate: string
  graceDays: number
  source: string | null
  cells: RebillRetentionCell[]
  /** Plans present with any eligible > 0 (preferred UI tabs). */
  planKeys: RebillPlanKey[]
  methodSummary: string
}

/** Add calendar days to YYYY-MM-DD without Date timezone quirks. */
export function addDaysYmd(iso: string, days: number): string {
  const [y, m, d] = iso.split("-").map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d + days))
  return dt.toISOString().slice(0, 10)
}

/** First day of month for a YYYY-MM-DD created date. */
export function monthCohortKey(createdAtYmd: string): string {
  return `${createdAtYmd.slice(0, 7)}-01`
}

/**
 * Map Loop delivery interval → plan key.
 * Accepts report strings ("4 WEEK") or count+unit.
 */
export function planKeyFromInterval(
  intervalCount: number | null | undefined,
  intervalUnit: string | null | undefined,
  deliveryInterval?: string | null
): RebillPlanKey {
  const raw = String(deliveryInterval || "").trim().toUpperCase()
  if (raw) {
    const m = /^(\d+)\s*(WEEK|WEEKS|MONTH|MONTHS|DAY|DAYS)\b/.exec(raw)
    if (m) {
      return planKeyFromInterval(Number(m[1]), m[2], null)
    }
    if (raw === "4 WEEK" || raw === "4 WEEKS") return "4_week"
    if (raw === "8 WEEK" || raw === "8 WEEKS") return "8_week"
    if (raw === "12 WEEK" || raw === "12 WEEKS") return "12_week"
  }
  const count = Number(intervalCount)
  const unit = String(intervalUnit || "").toUpperCase()
  if (!Number.isFinite(count) || count <= 0) return "other"
  if (unit === "WEEK" || unit === "WEEKS") {
    if (count === 4) return "4_week"
    if (count === 8) return "8_week"
    if (count === 12) return "12_week"
  }
  return "other"
}

export function intervalDaysForPlan(planKey: RebillPlanKey): number | null {
  if (planKey === "other") return null
  return PLAN_INTERVAL_DAYS[planKey]
}

/**
 * Eligibility for paid order #N (N≥2).
 * created + (N-1)*intervalDays + graceDays ≤ asOf
 */
export function isEligibleForOrder(
  createdAtYmd: string,
  intervalDays: number,
  orderNumber: number,
  asOfYmd: string,
  graceDays: number = DEFAULT_REBILL_GRACE_DAYS
): boolean {
  if (!(orderNumber >= 2) || !(intervalDays > 0) || !(graceDays >= 0)) return false
  if (!/^\d{4}-\d{2}-\d{2}$/.test(createdAtYmd) || !/^\d{4}-\d{2}-\d{2}$/.test(asOfYmd)) {
    return false
  }
  const daysNeeded = (orderNumber - 1) * intervalDays + graceDays
  return addDaysYmd(createdAtYmd, daysNeeded) <= asOfYmd
}

export function ratePct(reached: number, eligible: number): number {
  if (!(eligible > 0)) return 0
  return Math.round((reached / eligible) * 1000) / 10 // one decimal
}

/**
 * Aggregate subscription observations into rebill retention cells.
 * Excludes migrated; skips "other" plans that lack a known interval.
 */
export function computeRebillRetentionCells(
  subs: RebillSubscriptionObs[],
  asOfDate: string,
  graceDays: number = DEFAULT_REBILL_GRACE_DAYS
): RebillRetentionCell[] {
  type Acc = { eligible: number; reached: number }
  const map = new Map<string, Acc>()

  function bump(planKey: RebillPlanKey, cohortKey: string, orderNumber: number, reached: boolean) {
    const key = `${planKey}|${cohortKey}|${orderNumber}`
    const cur = map.get(key) || { eligible: 0, reached: 0 }
    cur.eligible++
    if (reached) cur.reached++
    map.set(key, cur)
  }

  for (const sub of subs) {
    if (sub.migrated) continue
    const created = String(sub.createdAt || "").slice(0, 10)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(created)) continue
    const planKey = planKeyFromInterval(sub.intervalCount, sub.intervalUnit, sub.deliveryInterval)
    const intervalDays = intervalDaysForPlan(planKey)
    if (intervalDays == null) continue
    const orders = Number(sub.ordersCompleted)
    if (!Number.isFinite(orders) || orders < 0) continue
    const cohort = monthCohortKey(created)

    for (const orderNumber of REBILL_ORDER_NUMBERS) {
      if (!isEligibleForOrder(created, intervalDays, orderNumber, asOfDate, graceDays)) continue
      const reached = orders >= orderNumber
      bump(planKey, "all", orderNumber, reached)
      bump(planKey, cohort, orderNumber, reached)
    }
  }

  const cells: RebillRetentionCell[] = []
  for (const [key, acc] of map) {
    const [planKey, cohortKey, orderStr] = key.split("|")
    const orderNumber = Number(orderStr) as RebillOrderNumber
    cells.push({
      planKey: planKey as RebillPlanKey,
      cohortKey,
      orderNumber,
      eligible: acc.eligible,
      reached: acc.reached,
      valuePct: ratePct(acc.reached, acc.eligible),
    })
  }

  cells.sort((a, b) => {
    const pi = REBILL_PLAN_KEYS.indexOf(a.planKey) - REBILL_PLAN_KEYS.indexOf(b.planKey)
    if (pi !== 0) return pi
    if (a.cohortKey !== b.cohortKey) {
      if (a.cohortKey === "all") return -1
      if (b.cohortKey === "all") return 1
      return a.cohortKey < b.cohortKey ? 1 : -1 // newest month first
    }
    return a.orderNumber - b.orderNumber
  })

  return cells
}

export function buildRebillRetentionSnapshot(opts: {
  snapshotDate: string
  asOfDate: string
  graceDays?: number
  source?: string | null
  cells: RebillRetentionCell[]
}): RebillRetentionSnapshot {
  const graceDays = opts.graceDays ?? DEFAULT_REBILL_GRACE_DAYS
  const planKeys = REBILL_PLAN_KEYS.filter((pk) =>
    opts.cells.some((c) => c.planKey === pk && c.eligible > 0)
  )
  const methodSummary =
    `Per-plan rebill retention: share of non-migrated subscribers who reached ` +
    `paid order #2…#6+ (checkout = #1). Eligible for order #N only if ` +
    `start + (N−1)×interval + ${graceDays}d grace ≤ ${opts.asOfDate}. ` +
    `Intervals: 4-week=30d, 8-week=60d, 12-week=90d. Cell n = eligible denominator.`

  return {
    snapshotDate: opts.snapshotDate,
    asOfDate: opts.asOfDate,
    graceDays,
    source: opts.source ?? null,
    cells: opts.cells,
    planKeys,
    methodSummary,
  }
}

/** Dashboard helper: cells for one plan, overall ("all") row + monthly cohort rows. */
export function cellsForPlan(
  snapshot: RebillRetentionSnapshot | null,
  planKey: RebillPlanKey
): {
  overall: RebillRetentionCell[]
  byCohort: { cohortKey: string; cells: RebillRetentionCell[] }[]
} {
  if (!snapshot) return { overall: [], byCohort: [] }
  const planCells = snapshot.cells.filter((c) => c.planKey === planKey)
  const overall = REBILL_ORDER_NUMBERS.map(
    (n) =>
      planCells.find((c) => c.cohortKey === "all" && c.orderNumber === n) || {
        planKey,
        cohortKey: "all",
        orderNumber: n,
        eligible: 0,
        reached: 0,
        valuePct: 0,
      }
  )
  const cohortKeys = [
    ...new Set(planCells.filter((c) => c.cohortKey !== "all").map((c) => c.cohortKey)),
  ].sort((a, b) => (a < b ? 1 : -1))
  const byCohort = cohortKeys.map((cohortKey) => ({
    cohortKey,
    cells: REBILL_ORDER_NUMBERS.map(
      (n) =>
        planCells.find((c) => c.cohortKey === cohortKey && c.orderNumber === n) || {
          planKey,
          cohortKey,
          orderNumber: n,
          eligible: 0,
          reached: 0,
          valuePct: 0,
        }
    ),
  }))
  return { overall, byCohort }
}
