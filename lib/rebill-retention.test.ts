/**
 * Rebill retention eligibility + rate math.
 * Run: npm test
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
  addDaysYmd,
  planKeyFromInterval,
  intervalDaysForPlan,
  isEligibleForOrder,
  ratePct,
  computeRebillRetentionCells,
  buildRebillRetentionSnapshot,
  cellsForPlan,
  DEFAULT_REBILL_GRACE_DAYS,
} from "./rebill-retention.ts"

describe("planKeyFromInterval", () => {
  it("maps 4/8/12 WEEK count+unit", () => {
    assert.equal(planKeyFromInterval(4, "WEEK"), "4_week")
    assert.equal(planKeyFromInterval(8, "week"), "8_week")
    assert.equal(planKeyFromInterval(12, "WEEKS"), "12_week")
    assert.equal(planKeyFromInterval(6, "WEEK"), "other")
    assert.equal(planKeyFromInterval(1, "MONTH"), "other")
  })

  it("parses Loop report delivery interval strings", () => {
    assert.equal(planKeyFromInterval(null, null, "4 WEEK"), "4_week")
    assert.equal(planKeyFromInterval(null, null, "8 WEEKS"), "8_week")
    assert.equal(planKeyFromInterval(null, null, "12 WEEK"), "12_week")
    assert.equal(planKeyFromInterval(null, null, "2 MONTH"), "other")
  })

  it("interval days match analysis buckets", () => {
    assert.equal(intervalDaysForPlan("4_week"), 30)
    assert.equal(intervalDaysForPlan("8_week"), 60)
    assert.equal(intervalDaysForPlan("12_week"), 90)
    assert.equal(intervalDaysForPlan("other"), null)
  })
})

describe("isEligibleForOrder", () => {
  it("requires start + (N-1)*interval + grace ≤ asOf", () => {
    // 4-week (30d): order 2 needs 30+14=44 days
    assert.equal(isEligibleForOrder("2026-01-01", 30, 2, "2026-02-14"), true) // +44
    assert.equal(isEligibleForOrder("2026-01-01", 30, 2, "2026-02-13"), false) // +43
    // order 3 needs 60+14=74 days → 2026-03-16
    assert.equal(isEligibleForOrder("2026-01-01", 30, 3, "2026-03-16"), true)
    assert.equal(isEligibleForOrder("2026-01-01", 30, 3, "2026-03-15"), false)
  })

  it("8-week and 12-week need longer windows before order 2", () => {
    // 8-week: 60+14=74 → Mar 16
    assert.equal(isEligibleForOrder("2026-01-01", 60, 2, "2026-03-16"), true)
    assert.equal(isEligibleForOrder("2026-01-01", 60, 2, "2026-03-15"), false)
    // 12-week: 90+14=104 → Apr 15
    assert.equal(isEligibleForOrder("2026-01-01", 90, 2, "2026-04-15"), true)
    assert.equal(isEligibleForOrder("2026-01-01", 90, 2, "2026-04-14"), false)
  })

  it("uses default grace of 14", () => {
    assert.equal(DEFAULT_REBILL_GRACE_DAYS, 14)
    assert.equal(addDaysYmd("2026-01-01", 44), "2026-02-14")
  })
})

describe("ratePct + computeRebillRetentionCells", () => {
  it("ratePct is one-decimal percent", () => {
    assert.equal(ratePct(784, 1000), 78.4)
    assert.equal(ratePct(0, 0), 0)
    assert.equal(ratePct(1, 3), 33.3)
  })

  it("excludes migrated and ineligible; buckets by plan + cohort", () => {
    const asOf = "2026-11-28"
    const cells = computeRebillRetentionCells(
      [
        // 4-week, started May 2025 — eligible for all orders 2..6
        {
          createdAt: "2025-05-15",
          ordersCompleted: 5,
          intervalCount: 4,
          intervalUnit: "WEEK",
        },
        {
          createdAt: "2025-05-20",
          ordersCompleted: 1,
          intervalCount: 4,
          intervalUnit: "WEEK",
        },
        // migrated — excluded
        {
          createdAt: "2025-05-15",
          ordersCompleted: 10,
          intervalCount: 4,
          intervalUnit: "WEEK",
          migrated: true,
        },
        // 8-week, started Oct 2026 — only eligible for order 2 if enough time
        // Oct 1 + 74d = Dec 14 → by Nov 28 not yet eligible for o2
        {
          createdAt: "2026-10-01",
          ordersCompleted: 1,
          intervalCount: 8,
          intervalUnit: "WEEK",
        },
        // 8-week, started Jan 2026 — eligible for o2..o5 maybe
        {
          createdAt: "2026-01-15",
          ordersCompleted: 3,
          intervalCount: 8,
          intervalUnit: "WEEK",
        },
        // other interval — skipped
        {
          createdAt: "2025-06-01",
          ordersCompleted: 4,
          intervalCount: 2,
          intervalUnit: "MONTH",
        },
      ],
      asOf,
      14
    )

    const o2All4 = cells.find(
      (c) => c.planKey === "4_week" && c.cohortKey === "all" && c.orderNumber === 2
    )!
    assert.equal(o2All4.eligible, 2)
    assert.equal(o2All4.reached, 1) // only the one with 5 orders
    assert.equal(o2All4.valuePct, 50)

    const o6All4 = cells.find(
      (c) => c.planKey === "4_week" && c.cohortKey === "all" && c.orderNumber === 6
    )!
    assert.equal(o6All4.eligible, 2)
    assert.equal(o6All4.reached, 0)

    // Oct 2026 8-week should not appear in o2 overall (ineligible)
    const o2All8 = cells.find(
      (c) => c.planKey === "8_week" && c.cohortKey === "all" && c.orderNumber === 2
    )
    assert.ok(o2All8)
    assert.equal(o2All8!.eligible, 1) // only Jan starter
    assert.equal(o2All8!.reached, 1)

    // May cohort present
    const may = cells.find(
      (c) => c.planKey === "4_week" && c.cohortKey === "2025-05-01" && c.orderNumber === 2
    )
    assert.ok(may)
    assert.equal(may!.eligible, 2)
  })

  it("buildRebillRetentionSnapshot lists plans with eligible > 0", () => {
    const cells = computeRebillRetentionCells(
      [
        {
          createdAt: "2025-06-01",
          ordersCompleted: 2,
          intervalCount: 4,
          intervalUnit: "WEEK",
        },
      ],
      "2026-11-28"
    )
    const snap = buildRebillRetentionSnapshot({
      snapshotDate: "2026-11-28",
      asOfDate: "2026-11-28",
      cells,
    })
    assert.deepEqual(snap.planKeys, ["4_week"])
    assert.match(snap.methodSummary, /grace/)
    const view = cellsForPlan(snap, "4_week")
    assert.equal(view.overall.length, 5)
    assert.ok(view.byCohort.length >= 1)
  })
})
