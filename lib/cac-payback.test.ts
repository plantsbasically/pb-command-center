/**
 * CAC payback / max Meta CAC — matches Nov 4–Dec 4 2026 manual neighborhood.
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
  cacVsTargetStatus,
  computeCacPayback,
  computeMarginBeforeAds,
  expectedOrdersOneTime,
  planMixFromRebillCells,
} from "./cac-payback.ts"
import type { RebillRetentionCellLite } from "./cac-payback.ts"

const REBILL_CELLS: RebillRetentionCellLite[] = [
  { planKey: "4_week", cohortKey: "all", orderNumber: 2, eligible: 8786, reached: 6897, valuePct: 78.5 },
  { planKey: "4_week", cohortKey: "all", orderNumber: 3, eligible: 7732, reached: 3704, valuePct: 47.9 },
  { planKey: "4_week", cohortKey: "all", orderNumber: 4, eligible: 6988, reached: 2258, valuePct: 32.3 },
  { planKey: "4_week", cohortKey: "all", orderNumber: 5, eligible: 6291, reached: 1523, valuePct: 24.2 },
  { planKey: "4_week", cohortKey: "all", orderNumber: 6, eligible: 5795, reached: 1109, valuePct: 19.1 },
  { planKey: "8_week", cohortKey: "all", orderNumber: 2, eligible: 6010, reached: 4249, valuePct: 70.7 },
  { planKey: "8_week", cohortKey: "all", orderNumber: 3, eligible: 3940, reached: 1520, valuePct: 38.6 },
  { planKey: "8_week", cohortKey: "all", orderNumber: 4, eligible: 2434, reached: 594, valuePct: 24.4 },
  { planKey: "8_week", cohortKey: "all", orderNumber: 5, eligible: 1176, reached: 248, valuePct: 21.1 },
  { planKey: "8_week", cohortKey: "all", orderNumber: 6, eligible: 810, reached: 114, valuePct: 14.1 },
  { planKey: "12_week", cohortKey: "all", orderNumber: 2, eligible: 3363, reached: 2230, valuePct: 66.3 },
  { planKey: "12_week", cohortKey: "all", orderNumber: 3, eligible: 1950, reached: 667, valuePct: 34.2 },
  { planKey: "12_week", cohortKey: "all", orderNumber: 4, eligible: 1038, reached: 250, valuePct: 24.1 },
  { planKey: "12_week", cohortKey: "all", orderNumber: 5, eligible: 521, reached: 104, valuePct: 20 },
  { planKey: "12_week", cohortKey: "all", orderNumber: 6, eligible: 157, reached: 38, valuePct: 24.2 },
]

const OT_CUM = [
  { day: 30, repeatRatePct: 2.9862877218740986 },
  { day: 60, repeatRatePct: 6.094808126410835 },
  { day: 90, repeatRatePct: 8.280954834277864 },
  { day: 180, repeatRatePct: 11.254811393379523 },
]

describe("computeMarginBeforeAds", () => {
  it("matches ~76% on Last 30d Shopify economics", () => {
    const m = computeMarginBeforeAds({
      shopifyRevenue: 1534709.37,
      shopifyCOGS: 191940.784,
      netFulfillmentCost: 126140.32,
      gatewayFees: 48437.3367,
    })
    assert.ok(Math.abs(m * 100 - 76.12) < 0.2)
  })
})

describe("planMixFromRebillCells", () => {
  it("weights by order-2 eligible", () => {
    const mix = planMixFromRebillCells(REBILL_CELLS)
    const four = mix.find((m) => m.planKey === "4_week")!
    assert.ok(Math.abs(four.weight - 0.484) < 0.01)
  })
})

describe("expectedOrdersOneTime", () => {
  it("reads cumulative curve", () => {
    assert.ok(Math.abs(expectedOrdersOneTime(90, OT_CUM) - 1.0828) < 0.001)
  })
})

describe("computeCacPayback Last 30d neighborhood", () => {
  it("lands near FO~$61, D90~$96, D180~$111, target~$85–90", () => {
    const r = computeCacPayback({
      shopifyRevenue: 1534709.37,
      shopifyCOGS: 191940.784,
      netFulfillmentCost: 126140.32,
      gatewayFees: 48437.3367,
      aov: 80.29662376393033,
      shopifyNewCustomers: 10640,
      loopNewSubscribers: 5058,
      fixedCostsInPeriod: 79526.6737,
      rebillCells: REBILL_CELLS,
      oneTimeCumulative: OT_CUM,
      currentBlendedCac: 123.8,
    })

    assert.ok(Math.abs(r.firstOrderCm - 61.12) < 1)
    assert.ok(Math.abs(r.cmLtv90 - 96.45) < 2)
    assert.ok(r.cmLtv180 != null && Math.abs(r.cmLtv180 - 111.39) < 2)
    assert.ok(r.targetCac >= 85 && r.targetCac <= 92)
    assert.equal(r.status, "red")
    assert.match(r.explainTooltip, /90-day/)
  })
})

describe("cacVsTargetStatus", () => {
  it("colors green / amber / red", () => {
    assert.equal(cacVsTargetStatus(80, 89, 96), "green")
    assert.equal(cacVsTargetStatus(92, 89, 96), "amber")
    assert.equal(cacVsTargetStatus(120, 89, 96), "red")
  })
})
