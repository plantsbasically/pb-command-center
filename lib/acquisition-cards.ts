/**
 * Assemble Blended CAC + CAC payback + Natty CAC + Meta Spend Signal payloads.
 * Additive only — does not mutate contribution-margin fields.
 */

import { computeBlendedCac, type BlendedCacResult } from "./blended-cac"
import {
  computeCacPayback,
  type CacPaybackResult,
  type RebillRetentionCellLite,
  type SecondOrderCumPoint,
} from "./cac-payback"
import {
  buildNattyCacCard,
  nattyTrailing7dWindow,
  type NattyCacCardResult,
} from "./natty-cac"
import {
  buildMetaSpendSignalCard,
  type MetaSpendSignalCardResult,
} from "./meta-spend-signal"
import type { MetricsResult } from "./calculations"
import type { ChannelSpend } from "./triplewhale"

export async function buildAcquisitionCards(opts: {
  metrics: MetricsResult
  channelSpend: Partial<ChannelSpend>
  attributedRevenue?: number
  amazonOrders?: number
  loopNewSubscribers?: number | null
  rebillCells?: RebillRetentionCellLite[] | null
  oneTimeCumulative?: SecondOrderCumPoint[] | null
  amazonHaloPct?: number
  amazonAov?: number
  amazonNewToBrandShare?: number
  nattyCacTarget?: number
  nattyCacCeiling?: number
  metaNcacCutLine?: number
  /** Selected dashboard range bounds (for Natty selected-range comparison). */
  dateStart?: string
  dateEnd?: string
  daysPresent?: number
  /**
   * Trailing 7d (ending yesterday PT) inputs. When omitted, Natty trailing7d
   * falls back to the selected-range metrics (caller should prefer a real window).
   */
  trailing7d?: {
    totalAdSpend: number
    shopifyOrders: number
    shopifyNewCustomers?: number
    amazonOrders: number
    amazonRevenue: number
    channelSpend?: Partial<ChannelSpend> | null
    dateStart: string
    dateEnd: string
    daysPresent?: number
  } | null
}): Promise<{
  blendedCac: BlendedCacResult
  cacPayback: CacPaybackResult
  nattyCac: NattyCacCardResult
  metaSpendSignal: MetaSpendSignalCardResult
  amazonHaloPct: number
}> {
  let haloPct = opts.amazonHaloPct
  let amazonAov = opts.amazonAov
  let amazonNewToBrandShare = opts.amazonNewToBrandShare
  let nattyCacTarget = opts.nattyCacTarget
  let nattyCacCeiling = opts.nattyCacCeiling
  let metaNcacCutLine = opts.metaNcacCutLine
  if (
    haloPct == null ||
    amazonAov == null ||
    amazonNewToBrandShare == null ||
    nattyCacTarget == null ||
    nattyCacCeiling == null ||
    metaNcacCutLine == null
  ) {
    try {
      const { getAppSettings } = await import("./db")
      const settings = await getAppSettings()
      if (haloPct == null) haloPct = settings.amazonHaloPct
      if (amazonAov == null) amazonAov = settings.amazonAov
      if (amazonNewToBrandShare == null) amazonNewToBrandShare = settings.amazonNewToBrandShare
      if (nattyCacTarget == null) nattyCacTarget = settings.nattyCacTarget
      if (nattyCacCeiling == null) nattyCacCeiling = settings.nattyCacCeiling
      if (metaNcacCutLine == null) metaNcacCutLine = settings.metaNcacCutLine
    } catch {
      if (haloPct == null) haloPct = 15
      if (amazonAov == null) amazonAov = 66
      if (amazonNewToBrandShare == null) amazonNewToBrandShare = 0.53
      if (nattyCacTarget == null) nattyCacTarget = 46
      if (nattyCacCeiling == null) nattyCacCeiling = 54
      if (metaNcacCutLine == null) metaNcacCutLine = 100
    }
  }

  const blendedCac = computeBlendedCac({
    totalAdSpend: opts.metrics.adSpend,
    channelSpend: opts.channelSpend,
    shopifyNewCustomers: opts.metrics.newCustomers,
    amazonOrders: opts.amazonOrders ?? 0,
    amazonRevenue: opts.metrics.amazonRevenue,
    amazonAov,
    amazonNewToBrandShare,
    revenue: opts.metrics.revenue,
    attributedRevenue: opts.attributedRevenue,
    amazonHaloPct: haloPct,
  })

  const cacPayback = computeCacPayback({
    shopifyRevenue: opts.metrics.shopifyRevenue,
    shopifyCOGS: opts.metrics.shopifyCOGS,
    netFulfillmentCost: opts.metrics.netFulfillmentCost,
    gatewayFees: opts.metrics.gatewayFees,
    aov: opts.metrics.aov,
    shopifyNewCustomers: opts.metrics.newCustomers,
    loopNewSubscribers: opts.loopNewSubscribers,
    fixedCostsInPeriod: opts.metrics.fixedCosts,
    rebillCells: opts.rebillCells,
    oneTimeCumulative: opts.oneTimeCumulative,
    currentBlendedCac: blendedCac.blendedCac,
  })

  const fallbackWindow = nattyTrailing7dWindow()
  const trailingInputs = opts.trailing7d ?? {
    totalAdSpend: opts.metrics.adSpend,
    shopifyOrders: opts.metrics.ordersCount,
    shopifyNewCustomers: opts.metrics.newCustomers,
    amazonOrders: opts.amazonOrders ?? 0,
    amazonRevenue: opts.metrics.amazonRevenue,
    channelSpend: opts.channelSpend,
    dateStart: fallbackWindow.start,
    dateEnd: fallbackWindow.end,
    daysPresent: opts.daysPresent,
  }

  const selectedRange =
    opts.dateStart && opts.dateEnd
      ? {
          totalAdSpend: opts.metrics.adSpend,
          shopifyOrders: opts.metrics.ordersCount,
          amazonOrders: opts.amazonOrders ?? 0,
          amazonRevenue: opts.metrics.amazonRevenue,
          amazonAov,
          channelSpend: opts.channelSpend,
          dateStart: opts.dateStart,
          dateEnd: opts.dateEnd,
          daysPresent: opts.daysPresent,
        }
      : null

  const nattyCac = buildNattyCacCard({
    trailing7d: { ...trailingInputs, amazonAov },
    selectedRange,
    target: nattyCacTarget,
    ceiling: nattyCacCeiling,
  })

  const metaAdSpend =
    Number(trailingInputs.channelSpend?.facebook) || 0
  const shopifyNewCustomers =
    trailingInputs.shopifyNewCustomers != null
      ? Number(trailingInputs.shopifyNewCustomers) || 0
      : opts.metrics.newCustomers

  const metaSpendSignal = buildMetaSpendSignalCard({
    metaAdSpend,
    shopifyNewCustomers,
    amazonOrders: trailingInputs.amazonOrders,
    amazonRevenue: trailingInputs.amazonRevenue,
    amazonAov,
    amazonHaloPct: haloPct,
    amazonNewToBrandShare,
    maxMetaCacTarget: cacPayback.targetCac,
    nattyCac: nattyCac.trailing7d.nattyCac,
    nattyTarget: nattyCacTarget,
    nattyCeiling: nattyCacCeiling,
    ncacCutLine: metaNcacCutLine,
    dateStart: trailingInputs.dateStart,
    dateEnd: trailingInputs.dateEnd,
    daysPresent: trailingInputs.daysPresent,
  })

  return {
    blendedCac,
    cacPayback,
    nattyCac,
    metaSpendSignal,
    amazonHaloPct: blendedCac.amazonHaloPct,
  }
}
