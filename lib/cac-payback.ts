/**
 * CAC payback / max Meta CAC — contribution-margin LTV by horizon.
 *
 * Builds break-even CAC at day 0 / 30 / 60 / 90 / 180 from:
 *   - Margin before ads (Shopify revenue − Shopify COGS − net ShipFusion − gateway) ÷ Shopify revenue
 *   - First-order value ≈ Shopify AOV (first-order AOV not isolated in this app)
 *   - Subscriber share of new customers (Loop new subscribers ÷ Shopify new customers)
 *   - Loop rebill-by-plan rates (4/8/12-week) for subscribers
 *   - Time-to-second-order one-time repeat rates for non-subscribers
 *
 * Target CAC = 90-day CM-LTV − fixed costs per new customer.
 * Does NOT change contribution-margin / Net Profit / existing CAC math.
 */

/**
 * Rebill plan constants inlined (mirrors lib/rebill-retention) so strip-types
 * unit tests don't need extensionless cross-imports.
 */
export const REBILL_PLAN_KEYS = ["4_week", "8_week", "12_week", "other"] as const
export type RebillPlanKey = (typeof REBILL_PLAN_KEYS)[number]

export const PLAN_INTERVAL_DAYS: Record<Exclude<RebillPlanKey, "other">, number> = {
  "4_week": 30,
  "8_week": 60,
  "12_week": 90,
}

export interface RebillRetentionCellLite {
  planKey: RebillPlanKey | string
  cohortKey: string
  orderNumber: number
  eligible: number
  reached: number
  valuePct?: number
}

export const PAYBACK_HORIZONS = [0, 30, 60, 90, 180] as const
export type PaybackHorizon = (typeof PAYBACK_HORIZONS)[number]

export type CacVsTargetStatus = "green" | "amber" | "red" | "unknown"

export interface SecondOrderCumPoint {
  day: number
  repeatRatePct: number
}

export interface CacPaybackHorizonRow {
  day: number
  expectedOrders: number
  /** Break-even / CM-LTV at this horizon (contribution $ per new customer). */
  cmLtv: number
  breakEvenCac: number
}

export interface CacPaybackResult {
  marginBeforeAdsPct: number
  firstOrderValue: number
  firstOrderCm: number
  subscriberShare: number
  subscriberShareSource: "loop_new_over_shopify_new" | "unavailable"
  planMix: { planKey: RebillPlanKey; weight: number; eligible: number }[]
  horizons: CacPaybackHorizonRow[]
  /** 90-day CM-LTV (primary target basis). */
  cmLtv90: number
  cmLtv180: number | null
  fixedCostsPerNewCustomer: number
  /** Recommended max Meta / blended CAC = CM-LTV90 − fixed per NC. */
  targetCac: number
  currentBlendedCac: number | null
  status: CacVsTargetStatus
  explainTooltip: string
  methodSummary: string
}

const CORE_PLANS: Exclude<RebillPlanKey, "other">[] = ["4_week", "8_week", "12_week"]

export function computeMarginBeforeAds(opts: {
  shopifyRevenue: number
  shopifyCOGS: number
  netFulfillmentCost: number
  gatewayFees: number
}): number {
  const rev = Number(opts.shopifyRevenue) || 0
  if (rev <= 0) return 0
  const margin =
    (rev -
      (Number(opts.shopifyCOGS) || 0) -
      (Number(opts.netFulfillmentCost) || 0) -
      (Number(opts.gatewayFees) || 0)) /
    rev
  return Math.max(0, margin)
}

/** Plan mix from overall (cohortKey=all) order-#2 eligible counts. */
export function planMixFromRebillCells(
  cells: RebillRetentionCellLite[] | null | undefined
): { planKey: RebillPlanKey; weight: number; eligible: number }[] {
  const overall = (cells || []).filter((c) => c.cohortKey === "all" && c.orderNumber === 2)
  const rows = CORE_PLANS.map((planKey) => {
    const cell = overall.find((c) => c.planKey === planKey)
    return { planKey: planKey as RebillPlanKey, eligible: cell?.eligible || 0, weight: 0 }
  })
  const total = rows.reduce((s, r) => s + r.eligible, 0)
  if (total <= 0) {
    // Equal mix fallback when rebill data missing — weights still sum to 1 for math stability
    const w = 1 / CORE_PLANS.length
    return CORE_PLANS.map((planKey) => ({ planKey: planKey as RebillPlanKey, weight: w, eligible: 0 }))
  }
  return rows.map((r) => ({ ...r, weight: r.eligible / total }))
}

function rebillRate(
  cells: RebillRetentionCellLite[],
  planKey: RebillPlanKey,
  orderNumber: number
): number {
  if (orderNumber <= 1) return 1
  const cell = cells.find(
    (c) => c.planKey === planKey && c.cohortKey === "all" && c.orderNumber === orderNumber
  )
  return cell && cell.eligible > 0 ? cell.reached / cell.eligible : 0
}

/**
 * Expected paid-order count by calendar day for a blended subscriber
 * (plan-mix weighted). E[orders] = Σ P(orders ≥ n) for orders that could
 * have fired by `day` using plan interval (no grace).
 */
export function expectedOrdersSubscriber(
  day: number,
  cells: RebillRetentionCellLite[],
  mix: { planKey: RebillPlanKey; weight: number }[]
): number {
  let expected = 0
  for (const row of mix) {
    if (row.planKey === "other" || !(row.weight > 0)) continue
    const interval = PLAN_INTERVAL_DAYS[row.planKey as Exclude<RebillPlanKey, "other">]
    if (!interval) continue
    let eo = 0
    for (let n = 1; n <= 6; n++) {
      const dayNeeded = (n - 1) * interval
      if (day >= dayNeeded) {
        eo += rebillRate(cells, row.planKey, n)
      }
    }
    expected += row.weight * eo
  }
  return expected
}

/** One-time: 1 + P(second order by day) from second-order cumulative curve. */
export function expectedOrdersOneTime(
  day: number,
  cumulative: SecondOrderCumPoint[] | null | undefined
): number {
  if (!cumulative?.length) return 1
  const sorted = [...cumulative].sort((a, b) => a.day - b.day)
  let rate = 0
  for (const p of sorted) {
    if (day >= p.day) rate = (Number(p.repeatRatePct) || 0) / 100
  }
  return 1 + Math.max(0, rate)
}

export function expectedOrdersBlended(
  day: number,
  opts: {
    subscriberShare: number
    cells: RebillRetentionCellLite[]
    mix: { planKey: RebillPlanKey; weight: number }[]
    oneTimeCumulative: SecondOrderCumPoint[] | null | undefined
  }
): number {
  const share = Math.min(1, Math.max(0, Number(opts.subscriberShare) || 0))
  const sub = expectedOrdersSubscriber(day, opts.cells, opts.mix)
  const ot = expectedOrdersOneTime(day, opts.oneTimeCumulative)
  return share * sub + (1 - share) * ot
}

export function cacVsTargetStatus(
  currentBlendedCac: number | null | undefined,
  targetCac: number,
  cmLtv90: number
): CacVsTargetStatus {
  if (currentBlendedCac == null || !(currentBlendedCac > 0) || !(targetCac > 0)) {
    return "unknown"
  }
  if (currentBlendedCac <= targetCac) return "green"
  if (currentBlendedCac <= cmLtv90) return "amber"
  return "red"
}

export function computeCacPayback(opts: {
  shopifyRevenue: number
  shopifyCOGS: number
  netFulfillmentCost: number
  gatewayFees: number
  aov: number
  shopifyNewCustomers: number
  loopNewSubscribers: number | null | undefined
  fixedCostsInPeriod: number
  rebillCells: RebillRetentionCellLite[] | null | undefined
  oneTimeCumulative: SecondOrderCumPoint[] | null | undefined
  currentBlendedCac?: number | null
}): CacPaybackResult {
  const margin = computeMarginBeforeAds(opts)
  const aov = Number(opts.aov) || 0
  const firstOrderCm = aov * margin
  const newCust = Math.max(0, Number(opts.shopifyNewCustomers) || 0)
  const loopNew = Number(opts.loopNewSubscribers)
  const hasSubShare = Number.isFinite(loopNew) && loopNew >= 0 && newCust > 0
  const subscriberShare = hasSubShare ? Math.min(1, Math.max(0, loopNew / newCust)) : 0

  const cells = opts.rebillCells || []
  const mix = planMixFromRebillCells(cells)
  const hasRebill = cells.some((c) => c.cohortKey === "all" && c.eligible > 0)

  const horizons: CacPaybackHorizonRow[] = PAYBACK_HORIZONS.map((day) => {
    const expectedOrders =
      day === 0
        ? 1
        : expectedOrdersBlended(day, {
            subscriberShare,
            cells,
            mix,
            oneTimeCumulative: opts.oneTimeCumulative,
          })
    const cmLtv = expectedOrders * firstOrderCm
    return {
      day,
      expectedOrders,
      cmLtv,
      breakEvenCac: cmLtv,
    }
  })

  const cmLtv90 = horizons.find((h) => h.day === 90)?.cmLtv ?? firstOrderCm
  const cmLtv180 = horizons.find((h) => h.day === 180)?.cmLtv ?? null
  const fixedCostsPerNewCustomer =
    newCust > 0 ? (Number(opts.fixedCostsInPeriod) || 0) / newCust : 0
  const targetCac = Math.max(0, cmLtv90 - fixedCostsPerNewCustomer)
  const currentBlendedCac =
    opts.currentBlendedCac == null ? null : Number(opts.currentBlendedCac) || 0
  const status = cacVsTargetStatus(currentBlendedCac, targetCac, cmLtv90)

  const methodSummary =
    `Margin before ads ${(margin * 100).toFixed(1)}% = (Shopify revenue − Shopify COGS − net ShipFusion fulfillment − gateway fees) ÷ Shopify revenue. ` +
    `First-order CM ≈ AOV $${aov.toFixed(0)} × margin = $${firstOrderCm.toFixed(0)}. ` +
    `Subscriber share ${(subscriberShare * 100).toFixed(0)}% from Loop new subscribers ÷ Shopify new customers. ` +
    `Subscribers: plan-mix-weighted Loop rebill rates (4/8/12-week). One-time: Time-to-second-order repeat curve. ` +
    `Target CAC = 90-day CM-LTV − fixed costs per new customer.`

  const explainTooltip = [
    `Day-0 break-even CAC ≈ $${firstOrderCm.toFixed(0)} (first-order contribution margin).`,
    `90-day CM-LTV ≈ $${cmLtv90.toFixed(0)}; 180-day ≈ $${(cmLtv180 ?? 0).toFixed(0)}.`,
    `Target / max CAC ≈ $${targetCac.toFixed(0)} (90-day CM-LTV minus $${fixedCostsPerNewCustomer.toFixed(0)} fixed cost per new customer).`,
    currentBlendedCac != null
      ? `Current Blended CAC $${currentBlendedCac.toFixed(0)} is ${status} vs target.`
      : `Blended CAC not available yet.`,
    !hasRebill
      ? `Rebill-by-plan data missing — subscriber repeat path is incomplete.`
      : `Rebill + second-order data loaded.`,
    methodSummary,
  ].join(" ")

  return {
    marginBeforeAdsPct: margin * 100,
    firstOrderValue: aov,
    firstOrderCm,
    subscriberShare,
    subscriberShareSource: hasSubShare ? "loop_new_over_shopify_new" : "unavailable",
    planMix: mix,
    horizons,
    cmLtv90,
    cmLtv180,
    fixedCostsPerNewCustomer,
    targetCac,
    currentBlendedCac,
    status,
    explainTooltip,
    methodSummary,
  }
}
