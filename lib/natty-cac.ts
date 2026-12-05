/**
 * Natty CAC — Kyle's Triple Whale custom metric.
 *
 *   ALL ad spend (TW blended ads across Meta + Google + Amazon Ads + TikTok + …)
 *   ÷ (Shopify orders + Amazon orders)
 *
 * Every order counts (repeat + subscription), not new customers.
 * Primary window: trailing 7 Pacific days ending yesterday.
 * Additive only — does not change CM / Net Profit / Blended CAC math.
 */

export const NATTY_CAC_TARGET = 46
export const NATTY_CAC_CEILING = 54
export const DEFAULT_AMAZON_AOV_FOR_NATTY = 66

export type NattyCacStatus = "green" | "amber" | "red" | "unknown"
export type AmazonOrdersSource = "amazon_orders" | "revenue_over_aov_estimate"

export interface ChannelSpendLite {
  facebook?: number
  google?: number
  microsoft?: number
  tiktok?: number
  snapchat?: number
  pinterest?: number
  amazonAds?: number
}

export interface NattyCacWindowResult {
  nattyCac: number
  totalAdSpend: number
  shopifyOrders: number
  amazonOrders: number
  totalOrders: number
  amazonOrdersSource: AmazonOrdersSource
  aovUsedForEstimate: number | null
  amazonRevenue: number
  dateStart: string
  dateEnd: string
  daysInWindow: number
  daysPresent: number
  status: NattyCacStatus
  /** Channel spend snapshot for the window (informational). */
  channelSpend: Required<ChannelSpendLite>
  /** Channels that look missing vs blended total (soft warnings for the card). */
  missingNotes: string[]
  explainTooltip: string
  subtitle: string
}

export interface NattyCacCardResult {
  /** Primary: trailing 7d ending yesterday Pacific. */
  trailing7d: NattyCacWindowResult
  /** Selected dashboard range (optional comparison). */
  selectedRange: NattyCacWindowResult | null
  target: number
  ceiling: number
  subtitle: string
}

export function nattyCacStatus(
  cac: number,
  target: number = NATTY_CAC_TARGET,
  ceiling: number = NATTY_CAC_CEILING
): NattyCacStatus {
  const t = Number.isFinite(target) && target > 0 ? target : NATTY_CAC_TARGET
  const c = Number.isFinite(ceiling) && ceiling > 0 ? ceiling : NATTY_CAC_CEILING
  if (!Number.isFinite(cac) || cac <= 0) return "unknown"
  if (cac <= t) return "green"
  if (cac <= c) return "amber"
  return "red"
}

export function resolveAmazonOrders(opts: {
  amazonOrders: number
  amazonRevenue: number
  amazonAov?: number
}): {
  amazonOrders: number
  source: AmazonOrdersSource
  aovUsedForEstimate: number | null
} {
  const live = Number(opts.amazonOrders) || 0
  if (live > 0) {
    return { amazonOrders: live, source: "amazon_orders", aovUsedForEstimate: null }
  }
  const revenue = Number(opts.amazonRevenue) || 0
  const aov = Number(opts.amazonAov)
  const useAov = Number.isFinite(aov) && aov > 0 ? aov : DEFAULT_AMAZON_AOV_FOR_NATTY
  if (revenue > 0 && useAov > 0) {
    return {
      amazonOrders: revenue / useAov,
      source: "revenue_over_aov_estimate",
      aovUsedForEstimate: useAov,
    }
  }
  return { amazonOrders: 0, source: "amazon_orders", aovUsedForEstimate: null }
}

function emptyChannel(): Required<ChannelSpendLite> {
  return {
    facebook: 0,
    google: 0,
    microsoft: 0,
    tiktok: 0,
    snapchat: 0,
    pinterest: 0,
    amazonAds: 0,
  }
}

export function normalizeChannelSpend(
  channel: Partial<ChannelSpendLite> | null | undefined
): Required<ChannelSpendLite> {
  const base = emptyChannel()
  if (!channel) return base
  for (const k of Object.keys(base) as (keyof Required<ChannelSpendLite>)[]) {
    base[k] = Number(channel[k]) || 0
  }
  return base
}

/** Soft notes when channel breakdown under-explains blended total. */
export function buildMissingSpendNotes(
  totalAdSpend: number,
  channel: Required<ChannelSpendLite>
): string[] {
  const notes: string[] = []
  const sumChannels =
    channel.facebook +
    channel.google +
    channel.microsoft +
    channel.tiktok +
    channel.snapchat +
    channel.pinterest +
    channel.amazonAds
  const residual = (Number(totalAdSpend) || 0) - sumChannels

  if (channel.amazonAds <= 0 && (Number(totalAdSpend) || 0) > 0) {
    notes.push(
      "Amazon Ads channel line is $0 in this window — if TW shows Amazon Ads spend, refresh daily_metrics or check the amazonads metric."
    )
  }
  if (channel.tiktok <= 0 && (Number(totalAdSpend) || 0) > 0) {
    notes.push(
      "TikTok Ads channel line is $0 in this window — spend may still be inside blended total if TW reports it under blendedAds only."
    )
  }
  if (residual > 1) {
    notes.push(
      `Blended ad spend exceeds summed named channels by $${residual.toFixed(0)} (other TW ad spend / custom ads still counted in the numerator).`
    )
  }
  return notes
}

export function computeNattyCacWindow(opts: {
  totalAdSpend: number
  shopifyOrders: number
  amazonOrders: number
  amazonRevenue: number
  amazonAov?: number
  channelSpend?: Partial<ChannelSpendLite> | null
  dateStart: string
  dateEnd: string
  daysPresent?: number
  /** Optional override (admin setting); defaults to $46. */
  target?: number
  /** Optional override (admin setting); defaults to $54. */
  ceiling?: number
}): NattyCacWindowResult {
  const totalAdSpend = Math.max(0, Number(opts.totalAdSpend) || 0)
  const shopifyOrders = Math.max(0, Number(opts.shopifyOrders) || 0)
  const amazonEst = resolveAmazonOrders({
    amazonOrders: opts.amazonOrders,
    amazonRevenue: opts.amazonRevenue,
    amazonAov: opts.amazonAov,
  })
  const totalOrders = shopifyOrders + amazonEst.amazonOrders
  const nattyCac = totalOrders > 0 ? totalAdSpend / totalOrders : 0
  const channelSpend = normalizeChannelSpend(opts.channelSpend)
  const missingNotes = buildMissingSpendNotes(totalAdSpend, channelSpend)
  const target =
    opts.target != null && Number.isFinite(Number(opts.target)) && Number(opts.target) > 0
      ? Number(opts.target)
      : NATTY_CAC_TARGET
  const ceiling =
    opts.ceiling != null && Number.isFinite(Number(opts.ceiling)) && Number(opts.ceiling) > 0
      ? Number(opts.ceiling)
      : NATTY_CAC_CEILING
  const status = nattyCacStatus(nattyCac, target, ceiling)

  const daysInWindow =
    opts.dateStart && opts.dateEnd
      ? Math.max(
          1,
          Math.round(
            (Date.parse(opts.dateEnd + "T00:00:00Z") -
              Date.parse(opts.dateStart + "T00:00:00Z")) /
              86400000
          ) + 1
        )
      : 1
  const daysPresent = opts.daysPresent != null ? opts.daysPresent : daysInWindow

  const amazonOrdersNote =
    amazonEst.source === "revenue_over_aov_estimate"
      ? `Amazon orders ≈ revenue ÷ $${amazonEst.aovUsedForEstimate?.toFixed(0)} AOV (TW amazonOrders missing on some days)`
      : `Amazon orders from TW amazonOrders`

  const explainTooltip = [
    `Natty CAC ($${nattyCac.toFixed(0)}) = all ad spend ($${totalAdSpend.toFixed(0)}) ÷ (${shopifyOrders.toLocaleString()} Shopify orders + ${amazonEst.amazonOrders.toFixed(0)} Amazon orders = ${totalOrders.toFixed(0)}).`,
    `Window ${opts.dateStart} → ${opts.dateEnd} Pacific (${daysPresent}/${daysInWindow} days present).`,
    `Target ≤ $${target.toFixed(0)}; hard ceiling $${ceiling.toFixed(0)}.`,
    amazonOrdersNote + ".",
    missingNotes.length ? missingNotes.join(" ") : "Named channel spend is included in the blended total.",
  ].join(" ")

  return {
    nattyCac,
    totalAdSpend,
    shopifyOrders,
    amazonOrders: amazonEst.amazonOrders,
    totalOrders,
    amazonOrdersSource: amazonEst.source,
    aovUsedForEstimate: amazonEst.aovUsedForEstimate,
    amazonRevenue: Number(opts.amazonRevenue) || 0,
    dateStart: opts.dateStart,
    dateEnd: opts.dateEnd,
    daysInWindow,
    daysPresent,
    status,
    channelSpend,
    missingNotes,
    explainTooltip,
    subtitle: `Cost per ORDER across all channels (includes repeat and subscription orders). Daily efficiency check; target ≤ $${target.toFixed(0)}, ceiling $${ceiling.toFixed(0)}.`,
  }
}

export const NATTY_CAC_SUBTITLE =
  "Cost per ORDER across all channels (includes repeat and subscription orders). Daily efficiency check; target ≤ $46, ceiling $54."

export const BLENDED_CAC_SUBTITLE =
  "What each NEW customer actually cost: Shopify ad spend ÷ new Shopify customers + halo share of new Amazon customers."

export const MAX_CAC_TARGET_SUBTITLE =
  "The most a NEW customer can cost and still break even in 90 days. Compare to blended CAC."

/** Trailing 7 Pacific days ending yesterday → { start, end }. */
export function nattyTrailing7dWindow(now: Date = new Date()): {
  start: string
  end: string
} {
  // Inline Pacific yesterday to keep strip-types tests free of ./dates resolution.
  const today = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Los_Angeles",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now)
  const [y, m, d] = today.split("-").map(Number)
  const endDt = new Date(Date.UTC(y, m - 1, d - 1))
  const startDt = new Date(Date.UTC(y, m - 1, d - 7))
  const fmt = (dt: Date) => dt.toISOString().slice(0, 10)
  return { start: fmt(startDt), end: fmt(endDt) }
}

export function buildNattyCacCard(opts: {
  trailing7d: {
    totalAdSpend: number
    shopifyOrders: number
    amazonOrders: number
    amazonRevenue: number
    amazonAov?: number
    channelSpend?: Partial<ChannelSpendLite> | null
    dateStart: string
    dateEnd: string
    daysPresent?: number
  }
  selectedRange?: {
    totalAdSpend: number
    shopifyOrders: number
    amazonOrders: number
    amazonRevenue: number
    amazonAov?: number
    channelSpend?: Partial<ChannelSpendLite> | null
    dateStart: string
    dateEnd: string
    daysPresent?: number
  } | null
  /** Admin setting override; defaults to $46 / $54. */
  target?: number
  ceiling?: number
}): NattyCacCardResult {
  const target =
    opts.target != null && Number.isFinite(Number(opts.target)) && Number(opts.target) > 0
      ? Number(opts.target)
      : NATTY_CAC_TARGET
  const ceiling =
    opts.ceiling != null && Number.isFinite(Number(opts.ceiling)) && Number(opts.ceiling) > 0
      ? Number(opts.ceiling)
      : NATTY_CAC_CEILING
  const trailing7d = computeNattyCacWindow({ ...opts.trailing7d, target, ceiling })
  const selectedRange = opts.selectedRange
    ? computeNattyCacWindow({ ...opts.selectedRange, target, ceiling })
    : null
  return {
    trailing7d,
    selectedRange,
    target,
    ceiling,
    subtitle: `Cost per ORDER across all channels (includes repeat and subscription orders). Daily efficiency check; target ≤ $${target.toFixed(0)}, ceiling $${ceiling.toFixed(0)}.`,
  }
}
