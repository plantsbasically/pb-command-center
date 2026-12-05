/**
 * Blended CAC with Amazon halo.
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
  clampHaloPct,
  clampAmazonAov,
  clampNewToBrandShare,
  computeBlendedCac,
  estimateAmazonNewCustomers,
  DEFAULT_AMAZON_HALO_PCT,
  DEFAULT_AMAZON_AOV,
  DEFAULT_AMAZON_NEW_TO_BRAND_SHARE,
} from "./blended-cac.ts"

describe("clampHaloPct", () => {
  it("defaults and clamps", () => {
    assert.equal(clampHaloPct(NaN), DEFAULT_AMAZON_HALO_PCT)
    assert.equal(clampHaloPct(-5), 0)
    assert.equal(clampHaloPct(150), 100)
    assert.equal(clampHaloPct(20), 20)
  })
})

describe("clampAmazonAov / clampNewToBrandShare", () => {
  it("defaults and clamps AOV", () => {
    assert.equal(clampAmazonAov(NaN), DEFAULT_AMAZON_AOV)
    assert.equal(clampAmazonAov(0), DEFAULT_AMAZON_AOV)
    assert.equal(clampAmazonAov(-10), DEFAULT_AMAZON_AOV)
    assert.equal(clampAmazonAov(66), 66)
  })

  it("accepts fraction or percent for NTB share", () => {
    assert.equal(clampNewToBrandShare(NaN), DEFAULT_AMAZON_NEW_TO_BRAND_SHARE)
    assert.equal(clampNewToBrandShare(0.53), 0.53)
    assert.equal(clampNewToBrandShare(53), 0.53)
    assert.equal(clampNewToBrandShare(-1), 0)
    assert.equal(clampNewToBrandShare(150), 1)
  })
})

describe("estimateAmazonNewCustomers", () => {
  it("prefers amazonOrders and applies NTB share", () => {
    const r = estimateAmazonNewCustomers({
      amazonOrders: 100,
      amazonRevenue: 8000,
      amazonAov: 66,
      amazonNewToBrandShare: 0.53,
    })
    assert.equal(r.source, "amazon_orders")
    assert.equal(r.amazonOrders, 100)
    assert.ok(Math.abs(r.amazonNewCustomers - 53) < 0.001)
    assert.equal(r.aovUsedForEstimate, null)
  })

  it("estimates from revenue / Amazon AOV when orders missing, then applies NTB", () => {
    const r = estimateAmazonNewCustomers({
      amazonOrders: 0,
      amazonRevenue: 512925.14,
      amazonAov: 66,
      amazonNewToBrandShare: 0.53,
    })
    assert.equal(r.source, "revenue_over_aov_estimate")
    const expectedOrders = 512925.14 / 66
    assert.ok(Math.abs(r.amazonOrders - expectedOrders) < 0.1)
    assert.ok(Math.abs(r.amazonNewCustomers - expectedOrders * 0.53) < 0.1)
    assert.equal(r.aovUsedForEstimate, 66)
  })

  it("does not use Shopify AOV for the revenue fallback", () => {
    const shopifyAov = 80.29662376393033
    const r = estimateAmazonNewCustomers({
      amazonOrders: 0,
      amazonRevenue: 512925.14,
      // legacy `aov` alias should still mean Amazon AOV when amazonAov omitted
      aov: DEFAULT_AMAZON_AOV,
      amazonNewToBrandShare: 0.53,
    })
    assert.equal(r.source, "revenue_over_aov_estimate")
    assert.notEqual(r.aovUsedForEstimate, shopifyAov)
    assert.equal(r.aovUsedForEstimate, DEFAULT_AMAZON_AOV)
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
    amazonAov: 66,
    amazonNewToBrandShare: 0.53,
    revenue: 2070790.66,
    attributedRevenue: 1629634.85,
    amazonHaloPct: 15,
  }

  it("lands near ~$131 Blended CAC at 15% halo with Amazon AOV + 53% NTB", () => {
    // Prior bug treated every Amazon order as new and used Shopify AOV (~$81)
    // → ~$124. Corrected: orders = 512925/66 ≈ 7772; new = 7772×0.53 ≈ 4119;
    // halo 15% → ≈ 618; blended new ≈ 11258; CAC ≈ 1475340/11258 ≈ $131.
    const r = computeBlendedCac(base)
    assert.ok(Math.abs(r.blendedCac - 131.05) < 1.5, `got ${r.blendedCac}`)
    assert.ok(Math.abs(r.metaOnlyCac - 134.65) < 0.5)
    assert.ok(Math.abs(r.blendedMer - 1.382) < 0.01)
    assert.equal(r.amazonNewCustomersSource, "revenue_over_aov_estimate")
    assert.equal(r.amazonHaloPct, 15)
    assert.equal(r.amazonAov, 66)
    assert.equal(r.amazonNewToBrandShare, 0.53)
    assert.match(r.explainTooltip, /Amazon halo|halo/i)
    assert.match(r.assumptionsNote, /Amazon AOV|Brand Analytics/i)
    assert.match(r.assumptionsNote, /53%|new-to-brand/i)
  })

  it("defaults halo to 15% when omitted", () => {
    const { amazonHaloPct: _omit, ...withoutHalo } = base
    const r = computeBlendedCac(withoutHalo)
    assert.equal(r.amazonHaloPct, DEFAULT_AMAZON_HALO_PCT)
    assert.equal(DEFAULT_AMAZON_HALO_PCT, 15)
  })

  it("uses live amazonOrders × NTB share when provided", () => {
    const r = computeBlendedCac({ ...base, amazonOrders: 5000 })
    assert.equal(r.amazonNewCustomersSource, "amazon_orders")
    assert.equal(r.amazonOrders, 5000)
    assert.ok(Math.abs(r.amazonNewCustomers - 2650) < 0.001)
  })

  it("is ~1.5× lower Amazon new than the old Shopify-AOV / 100% NTB estimate", () => {
    const corrected = computeBlendedCac(base)
    const oldStyleOrders = base.amazonRevenue / 80.29662376393033
    // Old treated every order as new; new applies 53% NTB on Amazon AOV orders.
    assert.ok(corrected.amazonNewCustomers * 1.4 < oldStyleOrders)
    assert.ok(corrected.amazonNewCustomers * 1.7 > oldStyleOrders)
  })
})
