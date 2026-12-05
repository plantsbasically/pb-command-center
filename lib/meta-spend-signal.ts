/**
 * Meta Spend Signal — SCALE / HOLD / CUT for Meta ad spend.
 *
 * Meta nCAC (trailing 7d ending yesterday PT):
 *   Meta ad spend ÷ (Shopify new customers + halo% × NTB% × Amazon orders)
 *
 * Uses the same Amazon-orders fallback and halo / NTB settings as Blended CAC.
 * Additive / display-only — does not change CM, profit, or existing CAC math.
 */

export const DEFAULT_NATTY_CAC_TARGET = 46
export const DEFAULT_NATTY_CAC_CEILING = 54
export const DEFAULT_META_NCAC_CUT_LINE = 100
export const DEFAULT_AMAZON_HALO_PCT = 15
export const DEFAULT_AMAZON_AOV = 66
export const DEFAULT_AMAZON_NEW_TO_BRAND_SHARE = 0.53

export type MetaSpendSignal = "SCALE" | "HOLD" | "CUT"
export type MetaSpendSignalOrNone = MetaSpendSignal | null
export type AmazonOrdersSource = "amazon_orders" | "revenue_over_aov_estimate"

export interface MetaNcacResult {
  metaNcac: number
  metaAdSpend: number
  shopifyNewCustomers: number
  amazonOrders: number
  amazonNewCustomers: number
  amazonHaloPct: number
  amazonNewToBrandShare: number
  amazonHaloCustomers: number
  attributedNewCustomers: number
  amazonOrdersSource: AmazonOrdersSource
  aovUsedForEstimate: number | null
  amazonAov: number
  amazonRevenue: number
  /** Effective halo × NTB as a fraction of Amazon orders (e.g. 0.15×0.53 ≈ 0.0795). */
  haloCreditFraction: number
  enoughData: boolean
}

export interface MetaSpendSignalDecision {
  signal: MetaSpendSignalOrNone
  label: string
  reason: string
  enoughData: boolean
}

export interface MetaSpendSignalCardResult {
  signal: MetaSpendSignalOrNone
  label: string
  reason: string
  enoughData: boolean
  metaNcac: number | null
  maxMetaCacTarget: number | null
  nattyCac: number | null
  nattyTarget: number
  nattyCeiling: number
  ncacCutLine: number
  amazonHaloPct: number
  amazonNewToBrandShare: number
  haloCreditFraction: number
  metaAdSpend: number
  shopifyNewCustomers: number
  amazonOrders: number
  amazonHaloCustomers: number
  attributedNewCustomers: number
  amazonOrdersSource: AmazonOrdersSource | null
  dateStart: string
  dateEnd: string
  daysPresent: number
  daysInWindow: number
  subtitle: string
  explainTooltip: string
}

export const META_SPEND_SIGNAL_SUBTITLE =
  "Trailing 7 days ending yesterday. Meta nCAC credits Meta with ~8% of Amazon orders as halo."

export function clampPositiveMoney(value: number, fallback: number): number {
  if (!Number.isFinite(value) || value <= 0) return fallback
  return value
}

export function clampHaloPct(pct: number): number {
  if (!Number.isFinite(pct)) return DEFAULT_AMAZON_HALO_PCT
  return Math.min(100, Math.max(0, pct))
}

export function clampNewToBrandShare(share: number): number {
  if (!Number.isFinite(share)) return DEFAULT_AMAZON_NEW_TO_BRAND_SHARE
  const asFraction = share > 1 ? share / 100 : share
  return Math.min(1, Math.max(0, asFraction))
}

export function resolveAmazonOrdersForNcac(opts: {
  amazonOrders: number
  amazonRevenue: number
  amazonAov?: number
}): {
  amazonOrders: number
  source: AmazonOrdersSource
  aovUsedForEstimate: number | null
  amazonAov: number
} {
  const amazonAov = clampPositiveMoney(
    opts.amazonAov == null ? 0 : Number(opts.amazonAov),
    DEFAULT_AMAZON_AOV
  )
  const live = Number(opts.amazonOrders) || 0
  if (live > 0) {
    return {
      amazonOrders: live,
      source: "amazon_orders",
      aovUsedForEstimate: null,
      amazonAov,
    }
  }
  const revenue = Number(opts.amazonRevenue) || 0
  if (revenue > 0 && amazonAov > 0) {
    return {
      amazonOrders: revenue / amazonAov,
      source: "revenue_over_aov_estimate",
      aovUsedForEstimate: amazonAov,
      amazonAov,
    }
  }
  return {
    amazonOrders: 0,
    source: "amazon_orders",
    aovUsedForEstimate: null,
    amazonAov,
  }
}

/**
 * Meta nCAC = Meta spend ÷ (Shopify new + halo% × NTB% × Amazon orders).
 */
export function computeMetaNcac(opts: {
  metaAdSpend: number
  shopifyNewCustomers: number
  amazonOrders: number
  amazonRevenue: number
  amazonAov?: number
  amazonHaloPct?: number
  amazonNewToBrandShare?: number
}): MetaNcacResult {
  const metaAdSpend = Math.max(0, Number(opts.metaAdSpend) || 0)
  const shopifyNew = Math.max(0, Number(opts.shopifyNewCustomers) || 0)
  const haloPct = clampHaloPct(
    opts.amazonHaloPct == null ? DEFAULT_AMAZON_HALO_PCT : Number(opts.amazonHaloPct)
  )
  const ntbShare = clampNewToBrandShare(
    opts.amazonNewToBrandShare == null
      ? DEFAULT_AMAZON_NEW_TO_BRAND_SHARE
      : Number(opts.amazonNewToBrandShare)
  )
  const amazonEst = resolveAmazonOrdersForNcac({
    amazonOrders: opts.amazonOrders,
    amazonRevenue: opts.amazonRevenue,
    amazonAov: opts.amazonAov,
  })
  const amazonNewCustomers = amazonEst.amazonOrders * ntbShare
  const amazonHaloCustomers = amazonNewCustomers * (haloPct / 100)
  const attributedNewCustomers = shopifyNew + amazonHaloCustomers
  const metaNcac = attributedNewCustomers > 0 ? metaAdSpend / attributedNewCustomers : 0
  const haloCreditFraction = (haloPct / 100) * ntbShare

  return {
    metaNcac,
    metaAdSpend,
    shopifyNewCustomers: shopifyNew,
    amazonOrders: amazonEst.amazonOrders,
    amazonNewCustomers,
    amazonHaloPct: haloPct,
    amazonNewToBrandShare: ntbShare,
    amazonHaloCustomers,
    attributedNewCustomers,
    amazonOrdersSource: amazonEst.source,
    aovUsedForEstimate: amazonEst.aovUsedForEstimate,
    amazonAov: amazonEst.amazonAov,
    amazonRevenue: Number(opts.amazonRevenue) || 0,
    haloCreditFraction,
    enoughData: attributedNewCustomers > 0 && Number.isFinite(metaNcac),
  }
}

/**
 * Pure signal decision.
 * SCALE when Meta nCAC ≤ Max Meta CAC AND Natty ≤ target.
 * CUT when Meta nCAC > cut line OR Natty > ceiling.
 * HOLD otherwise. null when inputs are insufficient.
 */
export function decideMetaSpendSignal(opts: {
  metaNcac: number | null | undefined
  maxMetaCacTarget: number | null | undefined
  nattyCac: number | null | undefined
  nattyTarget?: number
  nattyCeiling?: number
  ncacCutLine?: number
}): MetaSpendSignalDecision {
  const nattyTarget = clampPositiveMoney(
    opts.nattyTarget == null ? 0 : Number(opts.nattyTarget),
    DEFAULT_NATTY_CAC_TARGET
  )
  const nattyCeiling = clampPositiveMoney(
    opts.nattyCeiling == null ? 0 : Number(opts.nattyCeiling),
    DEFAULT_NATTY_CAC_CEILING
  )
  const ncacCutLine = clampPositiveMoney(
    opts.ncacCutLine == null ? 0 : Number(opts.ncacCutLine),
    DEFAULT_META_NCAC_CUT_LINE
  )

  const metaNcac = Number(opts.metaNcac)
  const maxTarget = Number(opts.maxMetaCacTarget)
  const nattyCac = Number(opts.nattyCac)

  if (
    !Number.isFinite(metaNcac) ||
    metaNcac <= 0 ||
    !Number.isFinite(maxTarget) ||
    maxTarget <= 0 ||
    !Number.isFinite(nattyCac) ||
    nattyCac <= 0
  ) {
    return {
      signal: null,
      label: "Not enough data",
      reason: "Need Meta nCAC, Max Meta CAC target, and Natty CAC for the trailing 7-day window.",
      enoughData: false,
    }
  }

  const cut =
    metaNcac > ncacCutLine || nattyCac > nattyCeiling
  if (cut) {
    const parts: string[] = []
    if (metaNcac > ncacCutLine) {
      parts.push(`Meta nCAC $${metaNcac.toFixed(0)} > cut line $${ncacCutLine.toFixed(0)}`)
    }
    if (nattyCac > nattyCeiling) {
      parts.push(`Natty CAC $${nattyCac.toFixed(0)} > ceiling $${nattyCeiling.toFixed(0)}`)
    }
    return {
      signal: "CUT",
      label: "CUT",
      reason: parts.join(" · "),
      enoughData: true,
    }
  }

  const scale = metaNcac <= maxTarget && nattyCac <= nattyTarget
  if (scale) {
    return {
      signal: "SCALE",
      label: "SCALE",
      reason: `Meta nCAC $${metaNcac.toFixed(0)} ≤ target $${maxTarget.toFixed(0)} and Natty $${nattyCac.toFixed(0)} ≤ $${nattyTarget.toFixed(0)}`,
      enoughData: true,
    }
  }

  return {
    signal: "HOLD",
    label: "HOLD",
    reason: `Between bands — Meta nCAC $${metaNcac.toFixed(0)} vs target $${maxTarget.toFixed(0)}; Natty $${nattyCac.toFixed(0)} vs $${nattyTarget.toFixed(0)}–$${nattyCeiling.toFixed(0)}`,
    enoughData: true,
  }
}

export function buildMetaSpendSignalCard(opts: {
  metaAdSpend: number
  shopifyNewCustomers: number
  amazonOrders: number
  amazonRevenue: number
  amazonAov?: number
  amazonHaloPct?: number
  amazonNewToBrandShare?: number
  maxMetaCacTarget: number | null | undefined
  nattyCac: number | null | undefined
  nattyTarget?: number
  nattyCeiling?: number
  ncacCutLine?: number
  dateStart: string
  dateEnd: string
  daysPresent?: number
}): MetaSpendSignalCardResult {
  const nattyTarget = clampPositiveMoney(
    opts.nattyTarget == null ? 0 : Number(opts.nattyTarget),
    DEFAULT_NATTY_CAC_TARGET
  )
  const nattyCeiling = clampPositiveMoney(
    opts.nattyCeiling == null ? 0 : Number(opts.nattyCeiling),
    DEFAULT_NATTY_CAC_CEILING
  )
  const ncacCutLine = clampPositiveMoney(
    opts.ncacCutLine == null ? 0 : Number(opts.ncacCutLine),
    DEFAULT_META_NCAC_CUT_LINE
  )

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
      : 7
  const daysPresent = opts.daysPresent != null ? opts.daysPresent : daysInWindow

  const ncac = computeMetaNcac({
    metaAdSpend: opts.metaAdSpend,
    shopifyNewCustomers: opts.shopifyNewCustomers,
    amazonOrders: opts.amazonOrders,
    amazonRevenue: opts.amazonRevenue,
    amazonAov: opts.amazonAov,
    amazonHaloPct: opts.amazonHaloPct,
    amazonNewToBrandShare: opts.amazonNewToBrandShare,
  })

  const missingWindow = daysPresent <= 0
  const decision = missingWindow
    ? {
        signal: null as MetaSpendSignalOrNone,
        label: "Not enough data",
        reason: "No daily_metrics rows in the trailing 7-day window.",
        enoughData: false,
      }
    : decideMetaSpendSignal({
        metaNcac: ncac.enoughData ? ncac.metaNcac : null,
        maxMetaCacTarget: opts.maxMetaCacTarget,
        nattyCac: opts.nattyCac,
        nattyTarget,
        nattyCeiling,
        ncacCutLine,
      })

  const maxTarget =
    opts.maxMetaCacTarget != null && Number.isFinite(Number(opts.maxMetaCacTarget))
      ? Number(opts.maxMetaCacTarget)
      : null
  const nattyCac =
    opts.nattyCac != null && Number.isFinite(Number(opts.nattyCac))
      ? Number(opts.nattyCac)
      : null

  const haloPctLabel = `${(ncac.haloCreditFraction * 100).toFixed(0)}%`
  const explainTooltip = [
    decision.enoughData
      ? `Signal ${decision.label}: ${decision.reason}.`
      : `Signal unavailable: ${decision.reason}`,
    `Meta nCAC ($${ncac.metaNcac.toFixed(0)}) = Meta spend ($${ncac.metaAdSpend.toFixed(0)}) ÷ (${ncac.shopifyNewCustomers.toLocaleString()} Shopify new + ${ncac.amazonHaloPct}% × ${ncac.amazonNewToBrandShare * 100}% NTB × ${ncac.amazonOrders.toFixed(0)} Amazon orders ≈ ${ncac.attributedNewCustomers.toFixed(0)}).`,
    `Window ${opts.dateStart} → ${opts.dateEnd} Pacific (${daysPresent}/${daysInWindow} days). Halo credit ≈ ${haloPctLabel} of Amazon orders.`,
    `Cut when Meta nCAC > $${ncacCutLine.toFixed(0)} or Natty > $${nattyCeiling.toFixed(0)}. Scale when Meta nCAC ≤ Max Meta CAC and Natty ≤ $${nattyTarget.toFixed(0)}.`,
  ].join(" ")

  return {
    signal: decision.signal,
    label: decision.label,
    reason: decision.reason,
    enoughData: decision.enoughData,
    metaNcac: ncac.enoughData ? ncac.metaNcac : null,
    maxMetaCacTarget: maxTarget,
    nattyCac,
    nattyTarget,
    nattyCeiling,
    ncacCutLine,
    amazonHaloPct: ncac.amazonHaloPct,
    amazonNewToBrandShare: ncac.amazonNewToBrandShare,
    haloCreditFraction: ncac.haloCreditFraction,
    metaAdSpend: ncac.metaAdSpend,
    shopifyNewCustomers: ncac.shopifyNewCustomers,
    amazonOrders: ncac.amazonOrders,
    amazonHaloCustomers: ncac.amazonHaloCustomers,
    attributedNewCustomers: ncac.attributedNewCustomers,
    amazonOrdersSource: ncac.amazonOrdersSource,
    dateStart: opts.dateStart,
    dateEnd: opts.dateEnd,
    daysPresent,
    daysInWindow,
    subtitle: META_SPEND_SIGNAL_SUBTITLE,
    explainTooltip,
  }
}
