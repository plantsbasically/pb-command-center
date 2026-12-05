/**
 * Meta Spend Signal — Meta nCAC + SCALE / HOLD / CUT.
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
  DEFAULT_META_NCAC_CUT_LINE,
  DEFAULT_NATTY_CAC_CEILING,
  DEFAULT_NATTY_CAC_TARGET,
  buildMetaSpendSignalCard,
  computeMetaNcac,
  decideMetaSpendSignal,
  resolveAmazonOrdersForNcac,
} from "./meta-spend-signal.ts"

describe("resolveAmazonOrdersForNcac", () => {
  it("prefers live amazonOrders", () => {
    const r = resolveAmazonOrdersForNcac({
      amazonOrders: 800,
      amazonRevenue: 50000,
      amazonAov: 66,
    })
    assert.equal(r.source, "amazon_orders")
    assert.equal(r.amazonOrders, 800)
  })

  it("falls back to revenue ÷ Amazon AOV", () => {
    const r = resolveAmazonOrdersForNcac({
      amazonOrders: 0,
      amazonRevenue: 6600,
      amazonAov: 66,
    })
    assert.equal(r.source, "revenue_over_aov_estimate")
    assert.equal(r.amazonOrders, 100)
  })
})

describe("computeMetaNcac", () => {
  it("divides Meta spend by Shopify new + halo×NTB×Amazon orders", () => {
    // 15% × 53% = 7.95% of 1000 Amazon orders ≈ 79.5 halo customers
    // Shopify new 920 → attributed ≈ 999.5
    // Meta spend $84,450 → nCAC ≈ $84.49
    const r = computeMetaNcac({
      metaAdSpend: 84450,
      shopifyNewCustomers: 920,
      amazonOrders: 1000,
      amazonRevenue: 0,
      amazonHaloPct: 15,
      amazonNewToBrandShare: 0.53,
    })
    assert.ok(Math.abs(r.haloCreditFraction - 0.15 * 0.53) < 1e-9)
    assert.ok(Math.abs(r.amazonHaloCustomers - 79.5) < 0.01)
    assert.ok(Math.abs(r.metaNcac - 84450 / (920 + 79.5)) < 0.01)
    assert.equal(r.enoughData, true)
    assert.equal(r.amazonOrdersSource, "amazon_orders")
  })

  it("marks not enough data when attributed new customers are 0", () => {
    const r = computeMetaNcac({
      metaAdSpend: 10000,
      shopifyNewCustomers: 0,
      amazonOrders: 0,
      amazonRevenue: 0,
    })
    assert.equal(r.enoughData, false)
    assert.equal(r.metaNcac, 0)
  })
})

describe("decideMetaSpendSignal", () => {
  const base = {
    maxMetaCacTarget: 84.45,
    nattyTarget: DEFAULT_NATTY_CAC_TARGET,
    nattyCeiling: DEFAULT_NATTY_CAC_CEILING,
    ncacCutLine: DEFAULT_META_NCAC_CUT_LINE,
  }

  it("SCALEs when Meta nCAC ≤ target and Natty ≤ $46", () => {
    const d = decideMetaSpendSignal({
      ...base,
      metaNcac: 80,
      nattyCac: 44,
    })
    assert.equal(d.signal, "SCALE")
    assert.equal(d.label, "SCALE")
    assert.equal(d.enoughData, true)
  })

  it("CUTs when Meta nCAC > cut line", () => {
    const d = decideMetaSpendSignal({
      ...base,
      metaNcac: 110,
      nattyCac: 40,
    })
    assert.equal(d.signal, "CUT")
    assert.match(d.reason, /cut line/i)
  })

  it("CUTs when Natty > ceiling even if Meta nCAC is fine", () => {
    const d = decideMetaSpendSignal({
      ...base,
      metaNcac: 70,
      nattyCac: 55,
    })
    assert.equal(d.signal, "CUT")
    assert.match(d.reason, /ceiling/i)
  })

  it("HOLDs in the middle band", () => {
    const d = decideMetaSpendSignal({
      ...base,
      metaNcac: 90,
      nattyCac: 50,
    })
    assert.equal(d.signal, "HOLD")
    assert.equal(d.label, "HOLD")
  })

  it("returns Not enough data when inputs are missing", () => {
    const d = decideMetaSpendSignal({
      ...base,
      metaNcac: null,
      nattyCac: 50,
    })
    assert.equal(d.signal, null)
    assert.equal(d.label, "Not enough data")
    assert.equal(d.enoughData, false)
  })

  it("uses equality on SCALE / CUT boundaries", () => {
    assert.equal(
      decideMetaSpendSignal({ ...base, metaNcac: 84.45, nattyCac: 46 }).signal,
      "SCALE"
    )
    assert.equal(
      decideMetaSpendSignal({ ...base, metaNcac: 100, nattyCac: 40 }).signal,
      "HOLD"
    )
    assert.equal(
      decideMetaSpendSignal({ ...base, metaNcac: 100.01, nattyCac: 40 }).signal,
      "CUT"
    )
    assert.equal(
      decideMetaSpendSignal({ ...base, metaNcac: 70, nattyCac: 54 }).signal,
      "HOLD"
    )
    assert.equal(
      decideMetaSpendSignal({ ...base, metaNcac: 70, nattyCac: 54.01 }).signal,
      "CUT"
    )
  })
})

describe("buildMetaSpendSignalCard", () => {
  it("assembles SCALE card with subtitle and comparisons", () => {
    const card = buildMetaSpendSignalCard({
      metaAdSpend: 60000,
      shopifyNewCustomers: 1000,
      amazonOrders: 500,
      amazonRevenue: 0,
      amazonHaloPct: 15,
      amazonNewToBrandShare: 0.53,
      maxMetaCacTarget: 84.45,
      nattyCac: 42,
      dateStart: "2026-11-28",
      dateEnd: "2026-12-04",
      daysPresent: 7,
    })
    assert.equal(card.signal, "SCALE")
    assert.ok(card.metaNcac != null && card.metaNcac < 84.45)
    assert.match(card.subtitle, /Trailing 7 days ending yesterday/i)
    assert.match(card.subtitle, /~8%/)
    assert.equal(card.nattyTarget, 46)
    assert.equal(card.ncacCutLine, 100)
  })
})
