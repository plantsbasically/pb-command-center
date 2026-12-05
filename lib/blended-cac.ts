/**
 * Blended CAC with Amazon halo attribution.
 *
 * Existing Shopify CAC (ltv-cac.ts) ignores Amazon customers Meta also drives.
 * This module adds an adjustable "Amazon halo %" — the share of estimated Amazon
 * new customers credited to Meta / non-Amazon ad spend — without changing CM math.
 *
 * Amazon new-to-brand counts are not in TW here. We take Amazon orders (TW
 * amazonOrders when stored; else Amazon revenue ÷ Amazon AOV) and multiply by a
 * new-to-brand share from Amazon Brand Analytics Customer Loyalty Analytics.
 */

/**
 * Channel spend shape (mirrors lib/ltv-cac ChannelSpendForCac).
 * Inlined so strip-types unit tests need no cross-module resolution.
 */
export interface ChannelSpendForCac {
  facebook: number
  google: number
  microsoft: number
  tiktok: number
  snapchat: number
  pinterest: number
  amazonAds: number
}

/** Conservative default: credit 20% of Amazon new customers to Meta halo. */
export const DEFAULT_AMAZON_HALO_PCT = 20

/**
 * Default Amazon AOV for order estimates when TW amazonOrders is missing.
 * ~$65.85 trailing 90-day Amazon AOV; rounded for settings UI.
 */
export const DEFAULT_AMAZON_AOV = 66

/**
 * Default share of Amazon orders that are new-to-brand.
 * Source: Amazon Brand Analytics → Customer Loyalty Analytics (~53%).
 */
export const DEFAULT_AMAZON_NEW_TO_BRAND_SHARE = 0.53

export type AmazonNewCustomersSource = "amazon_orders" | "revenue_over_aov_estimate"

/** Same basis as lib/ltv-cac shopifyAttributableAdSpend (blended − Amazon Ads − TikTok). */
function shopifyAttributableAdSpend(
  totalAdSpend: number,
  channel: Partial<ChannelSpendForCac>
): { cacAdSpend: number; excluded: number } {
  const amazon = Number(channel.amazonAds) || 0
  const tiktok = Number(channel.tiktok) || 0
  const excluded = amazon + tiktok
  const cacAdSpend = Math.max(0, (Number(totalAdSpend) || 0) - excluded)
  return { cacAdSpend, excluded }
}

export interface BlendedCacResult {
  /** Shopify-attributable spend ÷ (Shopify new + halo × Amazon new). */
  blendedCac: number
  /** Facebook/Meta spend ÷ Shopify new customers (no Amazon halo). */
  metaOnlyCac: number
  /** Total blended revenue ÷ total ad spend (MER). */
  blendedMer: number
  /** TW attributed revenue ÷ ad spend when provided. */
  blendedRoas: number | null
  cacAdSpend: number
  metaAdSpend: number
  totalAdSpend: number
  shopifyNewCustomers: number
  amazonOrders: number
  amazonNewCustomers: number
  amazonNewCustomersSource: AmazonNewCustomersSource
  amazonHaloPct: number
  amazonHaloCustomers: number
  blendedNewCustomers: number
  amazonRevenue: number
  amazonAov: number
  amazonNewToBrandShare: number
  aovUsedForEstimate: number | null
  explainTooltip: string
  assumptionsNote: string
}

export function clampHaloPct(pct: number): number {
  if (!Number.isFinite(pct)) return DEFAULT_AMAZON_HALO_PCT
  return Math.min(100, Math.max(0, pct))
}

export function clampAmazonAov(aov: number): number {
  if (!Number.isFinite(aov) || aov <= 0) return DEFAULT_AMAZON_AOV
  return aov
}

/** Accepts 0–1 fraction or 0–100 percent; stores as 0–1. */
export function clampNewToBrandShare(share: number): number {
  if (!Number.isFinite(share)) return DEFAULT_AMAZON_NEW_TO_BRAND_SHARE
  const asFraction = share > 1 ? share / 100 : share
  return Math.min(1, Math.max(0, asFraction))
}

/**
 * Prefer live/stored amazonOrders; else estimate orders ≈ amazonRevenue / Amazon AOV.
 * New customers = orders × new-to-brand share (then halo applied by caller).
 */
export function estimateAmazonNewCustomers(opts: {
  amazonOrders: number
  amazonRevenue: number
  amazonAov?: number
  /** @deprecated Use amazonAov — kept so older call sites still compile during edit. */
  aov?: number
  amazonNewToBrandShare?: number
}): {
  amazonOrders: number
  amazonNewCustomers: number
  source: AmazonNewCustomersSource
  aovUsedForEstimate: number | null
  amazonAov: number
  amazonNewToBrandShare: number
} {
  const revenue = Number(opts.amazonRevenue) || 0
  const amazonAov = clampAmazonAov(
    opts.amazonAov != null ? Number(opts.amazonAov) : Number(opts.aov) || 0
  )
  const ntbShare = clampNewToBrandShare(
    opts.amazonNewToBrandShare == null
      ? DEFAULT_AMAZON_NEW_TO_BRAND_SHARE
      : Number(opts.amazonNewToBrandShare)
  )

  const liveOrders = Number(opts.amazonOrders) || 0
  if (liveOrders > 0) {
    return {
      amazonOrders: liveOrders,
      amazonNewCustomers: liveOrders * ntbShare,
      source: "amazon_orders",
      aovUsedForEstimate: null,
      amazonAov,
      amazonNewToBrandShare: ntbShare,
    }
  }

  if (revenue > 0 && amazonAov > 0) {
    const estimated = revenue / amazonAov
    return {
      amazonOrders: estimated,
      amazonNewCustomers: estimated * ntbShare,
      source: "revenue_over_aov_estimate",
      aovUsedForEstimate: amazonAov,
      amazonAov,
      amazonNewToBrandShare: ntbShare,
    }
  }

  return {
    amazonOrders: 0,
    amazonNewCustomers: 0,
    source: "amazon_orders",
    aovUsedForEstimate: null,
    amazonAov,
    amazonNewToBrandShare: ntbShare,
  }
}

export function computeBlendedCac(opts: {
  totalAdSpend: number
  channelSpend: Partial<ChannelSpendForCac>
  shopifyNewCustomers: number
  amazonOrders: number
  amazonRevenue: number
  /** Amazon AOV for revenue÷AOV fallback (default 66). Not Shopify AOV. */
  amazonAov?: number
  /** @deprecated Prefer amazonAov. */
  aov?: number
  /** Fraction 0–1 (or percent 0–100) of Amazon orders that are new-to-brand. */
  amazonNewToBrandShare?: number
  revenue: number
  attributedRevenue?: number
  amazonHaloPct?: number
}): BlendedCacResult {
  const haloPct = clampHaloPct(
    opts.amazonHaloPct == null ? DEFAULT_AMAZON_HALO_PCT : Number(opts.amazonHaloPct)
  )
  const { cacAdSpend } = shopifyAttributableAdSpend(opts.totalAdSpend, opts.channelSpend)
  const metaAdSpend = Number(opts.channelSpend.facebook) || 0
  const shopifyNew = Math.max(0, Number(opts.shopifyNewCustomers) || 0)

  const amazonEst = estimateAmazonNewCustomers({
    amazonOrders: opts.amazonOrders,
    amazonRevenue: opts.amazonRevenue,
    amazonAov: opts.amazonAov ?? opts.aov,
    amazonNewToBrandShare: opts.amazonNewToBrandShare,
  })

  const amazonHaloCustomers = amazonEst.amazonNewCustomers * (haloPct / 100)
  const blendedNewCustomers = shopifyNew + amazonHaloCustomers
  const blendedCac = blendedNewCustomers > 0 ? cacAdSpend / blendedNewCustomers : 0
  const metaOnlyCac = shopifyNew > 0 ? metaAdSpend / shopifyNew : 0
  const totalAdSpend = Number(opts.totalAdSpend) || 0
  const revenue = Number(opts.revenue) || 0
  const blendedMer = totalAdSpend > 0 ? revenue / totalAdSpend : 0
  const attributed = Number(opts.attributedRevenue) || 0
  const blendedRoas = totalAdSpend > 0 && attributed > 0 ? attributed / totalAdSpend : null

  const ntbPctLabel = `${(amazonEst.amazonNewToBrandShare * 100).toFixed(0)}%`
  const ordersNote =
    amazonEst.source === "revenue_over_aov_estimate"
      ? `Amazon orders estimated as Amazon revenue ÷ Amazon AOV ($${amazonEst.aovUsedForEstimate?.toFixed(0) ?? "?"}; editable in Fixed Costs / Settings; default $${DEFAULT_AMAZON_AOV} from ~90-day Amazon AOV) because TW amazonOrders is unavailable for older daily_metrics rows.`
      : `Amazon orders from TW amazonOrders (stored per day in daily_metrics when available).`

  const assumptionsNote = `${ordersNote} Amazon new customers = orders × ${ntbPctLabel} new-to-brand share (Amazon Brand Analytics → Customer Loyalty Analytics; editable in Fixed Costs / Settings). Halo ${haloPct}% is an assumption — edit in Fixed Costs / Settings.`

  const explainTooltip = [
    `Blended CAC ($${blendedCac.toFixed(0)}) = Shopify-attributable ad spend ($${cacAdSpend.toFixed(0)}, excludes Amazon Ads & TikTok) ÷ (${shopifyNew.toLocaleString()} Shopify new + ${haloPct}% × ${amazonEst.amazonNewCustomers.toFixed(0)} Amazon new ≈ ${blendedNewCustomers.toFixed(0)} customers).`,
    `Meta-only CAC ($${metaOnlyCac.toFixed(0)}) = Meta/Facebook spend ($${metaAdSpend.toFixed(0)}) ÷ ${shopifyNew.toLocaleString()} Shopify new customers (no Amazon halo).`,
    `Blended MER (${blendedMer.toFixed(2)}×) = total revenue ÷ total ad spend.`,
    assumptionsNote,
  ].join(" ")

  return {
    blendedCac,
    metaOnlyCac,
    blendedMer,
    blendedRoas,
    cacAdSpend,
    metaAdSpend,
    totalAdSpend,
    shopifyNewCustomers: shopifyNew,
    amazonOrders: amazonEst.amazonOrders,
    amazonNewCustomers: amazonEst.amazonNewCustomers,
    amazonNewCustomersSource: amazonEst.source,
    amazonHaloPct: haloPct,
    amazonHaloCustomers,
    blendedNewCustomers,
    amazonRevenue: Number(opts.amazonRevenue) || 0,
    amazonAov: amazonEst.amazonAov,
    amazonNewToBrandShare: amazonEst.amazonNewToBrandShare,
    aovUsedForEstimate: amazonEst.aovUsedForEstimate,
    explainTooltip,
    assumptionsNote,
  }
}
