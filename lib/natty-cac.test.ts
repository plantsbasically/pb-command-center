/**
 * Natty CAC — all ad spend ÷ (Shopify + Amazon) orders.
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
  NATTY_CAC_TARGET,
  NATTY_CAC_CEILING,
  nattyCacStatus,
  resolveAmazonOrders,
  computeNattyCacWindow,
  buildNattyCacCard,
  nattyTrailing7dWindow,
  buildMissingSpendNotes,
  normalizeChannelSpend,
} from "./natty-cac.ts"

describe("nattyCacStatus", () => {
  it("colors green / amber / red against $46 / $54", () => {
    assert.equal(nattyCacStatus(40), "green")
    assert.equal(nattyCacStatus(46), "green")
    assert.equal(nattyCacStatus(50), "amber")
    assert.equal(nattyCacStatus(54), "amber")
    assert.equal(nattyCacStatus(54.01), "red")
    assert.equal(nattyCacStatus(57), "red")
    assert.equal(nattyCacStatus(0), "unknown")
  })
})

describe("resolveAmazonOrders", () => {
  it("prefers live amazonOrders", () => {
    const r = resolveAmazonOrders({
      amazonOrders: 1200,
      amazonRevenue: 80000,
      amazonAov: 66,
    })
    assert.equal(r.source, "amazon_orders")
    assert.equal(r.amazonOrders, 1200)
  })

  it("falls back to revenue ÷ Amazon AOV", () => {
    const r = resolveAmazonOrders({
      amazonOrders: 0,
      amazonRevenue: 66000,
      amazonAov: 66,
    })
    assert.equal(r.source, "revenue_over_aov_estimate")
    assert.equal(r.amazonOrders, 1000)
  })
})

describe("computeNattyCacWindow near TW $57", () => {
  it("computes spend ÷ (Shopify + Amazon) orders", () => {
    // Illustrative 7d neighborhood that lands near Kyle's TW $57 reading.
    const shopifyOrders = 2800
    const amazonOrders = 900
    const totalAdSpend = 210900 // 3700 orders × $57
    const r = computeNattyCacWindow({
      totalAdSpend,
      shopifyOrders,
      amazonOrders,
      amazonRevenue: 0,
      channelSpend: {
        facebook: 190000,
        google: 8000,
        amazonAds: 9000,
        tiktok: 3900,
      },
      dateStart: "2026-11-28",
      dateEnd: "2026-12-04",
      daysPresent: 7,
    })
    assert.ok(Math.abs(r.nattyCac - 57) < 0.1, `got ${r.nattyCac}`)
    assert.equal(r.status, "red")
    assert.equal(r.totalOrders, 3700)
    assert.equal(r.amazonOrdersSource, "amazon_orders")
    assert.match(r.subtitle, /ORDER/i)
  })

  it("includes residual blended spend beyond named channels", () => {
    const notes = buildMissingSpendNotes(100000, normalizeChannelSpend({
      facebook: 80000,
      google: 5000,
      amazonAds: 0,
      tiktok: 0,
    }))
    assert.ok(notes.some((n) => /Amazon Ads/i.test(n)))
    assert.ok(notes.some((n) => /TikTok/i.test(n)))
    assert.ok(notes.some((n) => /exceeds summed named channels/i.test(n)))
  })
})

describe("buildNattyCacCard", () => {
  it("promotes trailing 7d and keeps selected-range comparison", () => {
    const card = buildNattyCacCard({
      trailing7d: {
        totalAdSpend: 210900,
        shopifyOrders: 2800,
        amazonOrders: 900,
        amazonRevenue: 0,
        dateStart: "2026-11-28",
        dateEnd: "2026-12-04",
      },
      selectedRange: {
        totalAdSpend: 50000,
        shopifyOrders: 1000,
        amazonOrders: 200,
        amazonRevenue: 0,
        dateStart: "2026-12-01",
        dateEnd: "2026-12-04",
      },
    })
    assert.equal(card.target, NATTY_CAC_TARGET)
    assert.equal(card.ceiling, NATTY_CAC_CEILING)
    assert.ok(Math.abs(card.trailing7d.nattyCac - 57) < 0.1)
    assert.ok(card.selectedRange)
    assert.ok(Math.abs(card.selectedRange!.nattyCac - 50000 / 1200) < 0.01)
  })
})

describe("nattyTrailing7dWindow", () => {
  it("ends yesterday Pacific and spans 7 inclusive days", () => {
    // 2026-12-05 18:00 UTC = still Dec 5 morning Pacific (PST).
    const now = new Date("2026-12-05T18:00:00Z")
    const w = nattyTrailing7dWindow(now)
    assert.equal(w.end, "2026-12-04")
    assert.equal(w.start, "2026-11-28")
  })
})
