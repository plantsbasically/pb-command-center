/**
 * Blended CAC with Amazon halo attribution.
 *
 * Existing Shopify CAC (ltv-cac.ts) ignores Amazon customers Meta also drives.
 * This module adds an adjustable "Amazon halo %" — the share of estimated Amazon
 * new customers credited to Meta / non-Amazon ad spend — without changing CM math.
 *
 * Amazon new-customer counts are not in TW/Shopify here. When amazonOrders is
 * missing, we estimate orders from amazonRevenue ÷ Shopify AOV and treat that
 * order count as a new-customer proxy (labeled on the card).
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
  aovUsedForEstimate: number | null
  explainTooltip: string
  assumptionsNote: string
}

export function clampHaloPct(pct: number): number {
  if (!Number.isFinite(pct)) return DEFAULT_AMAZON_HALO_PCT
  return Math.min(100, Math.max(0, pct))
}

/**
 * Prefer live amazonOrders; else estimate orders ≈ amazonRevenue / AOV.
 */
export function estimateAmazonNewCustomers(opts: {
  amazonOrders: number
  amazonRevenue: number
  aov: number
}): {
  amazonOrders: number
  amazonNewCustomers: number
  source: AmazonNewCustomersSource
  aovUsedForEstimate: number | null
} {
  const orders = Number(opts.amazonOrders) || 0
  const revenue = Number(opts.amazonRevenue) || 0
  const aov = Number(opts.aov) || 0

  if (orders > 0) {
    return {
      amazonOrders: orders,
      amazonNewCustomers: orders,
      source: "amazon_orders",
      aovUsedForEstimate: null,
    }
  }

  if (revenue > 0 && aov > 0) {
    const estimated = revenue / aov
    return {
      amazonOrders: estimated,
      amazonNewCustomers: estimated,
      source: "revenue_over_aov_estimate",
      aovUsedForEstimate: aov,
    }
  }

  return {
    amazonOrders: 0,
    amazonNewCustomers: 0,
    source: "amazon_orders",
    aovUsedForEstimate: null,
  }
}

export function computeBlendedCac(opts: {
  totalAdSpend: number
  channelSpend: Partial<ChannelSpendForCac>
  shopifyNewCustomers: number
  amazonOrders: number
  amazonRevenue: number
  aov: number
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
    aov: opts.aov,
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

  const assumptionsNote =
    amazonEst.source === "revenue_over_aov_estimate"
      ? `Amazon new customers estimated as Amazon revenue ÷ Shopify AOV ($${amazonEst.aovUsedForEstimate?.toFixed(0) ?? "?"}) because TW amazonOrders is unavailable on the daily_metrics path. Halo ${haloPct}% is an assumption — edit in Fixed Costs / Settings.`
      : `Amazon new customers proxied from TW amazonOrders (no separate Amazon new-customer metric). Halo ${haloPct}% is an assumption — edit in Fixed Costs / Settings.`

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
    aovUsedForEstimate: amazonEst.aovUsedForEstimate,
    explainTooltip,
    assumptionsNote,
  }
}
