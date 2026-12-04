/**
 * Blended CAC with Amazon halo.
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
  clampHaloPct,
  computeBlendedCac,
  estimateAmazonNewCustomers,
  DEFAULT_AMAZON_HALO_PCT,
} from "./blended-cac.ts"

describe("clampHaloPct", () => {
  it("defaults and clamps", () => {
    assert.equal(clampHaloPct(NaN), DEFAULT_AMAZON_HALO_PCT)
    assert.equal(clampHaloPct(-5), 0)
    assert.equal(clampHaloPct(150), 100)
    assert.equal(clampHaloPct(20), 20)
  })
})

describe("estimateAmazonNewCustomers", () => {
  it("prefers amazonOrders when present", () => {
    const r = estimateAmazonNewCustomers({
      amazonOrders: 100,
      amazonRevenue: 8000,
      aov: 80,
    })
    assert.equal(r.source, "amazon_orders")
    assert.equal(r.amazonNewCustomers, 100)
  })

  it("estimates from revenue / AOV when orders missing", () => {
    const r = estimateAmazonNewCustomers({
      amazonOrders: 0,
      amazonRevenue: 512925.14,
      aov: 80.29662376393033,
    })
    assert.equal(r.source, "revenue_over_aov_estimate")
    assert.ok(Math.abs(r.amazonNewCustomers - 6387.88) < 0.1)
  })
})

describe("computeBlendedCac Last 30d fixture (Nov 4–Dec 4)", () => {
  const base = {
    totalAdSpend: 1498304.6078,
    channelSpend: {
      facebook: 1432725.0604,
      google: 32839.0708,
      microsoft: 0,
      tiktok: 8385.03,
      snapchat: 0,
      pinterest: 0,
      amazonAds: 14579.64,
    },
    shopifyNewCustomers: 10640,
    amazonOrders: 0,
    amazonRevenue: 512925.14,
    aov: 80.29662376393033,
    revenue: 2070790.66,
    attributedRevenue: 1629634.85,
    amazonHaloPct: 20,
  }

  it("lands near ~$124 Blended CAC at 20% halo", () => {
    const r = computeBlendedCac(base)
    assert.ok(Math.abs(r.blendedCac - 123.8) < 1)
    assert.ok(Math.abs(r.metaOnlyCac - 134.65) < 0.5)
    assert.ok(Math.abs(r.blendedMer - 1.382) < 0.01)
    assert.equal(r.amazonNewCustomersSource, "revenue_over_aov_estimate")
    assert.equal(r.amazonHaloPct, 20)
    assert.match(r.explainTooltip, /Amazon halo|halo/i)
    assert.match(r.assumptionsNote, /AOV/)
  })

  it("uses live amazonOrders when provided", () => {
    const r = computeBlendedCac({ ...base, amazonOrders: 5000 })
    assert.equal(r.amazonNewCustomersSource, "amazon_orders")
    assert.equal(r.amazonNewCustomers, 5000)
  })
})
