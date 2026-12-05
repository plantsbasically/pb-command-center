/**
 * Assemble Blended CAC + CAC payback + Natty CAC payloads for the dashboard API.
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
  amazonHaloPct: number
}> {
  let haloPct = opts.amazonHaloPct
  let amazonAov = opts.amazonAov
  let amazonNewToBrandShare = opts.amazonNewToBrandShare
  if (haloPct == null || amazonAov == null || amazonNewToBrandShare == null) {
    try {
      const { getAppSettings } = await import("./db")
      const settings = await getAppSettings()
      if (haloPct == null) haloPct = settings.amazonHaloPct
      if (amazonAov == null) amazonAov = settings.amazonAov
      if (amazonNewToBrandShare == null) amazonNewToBrandShare = settings.amazonNewToBrandShare
    } catch {
      if (haloPct == null) haloPct = 15
      if (amazonAov == null) amazonAov = 66
      if (amazonNewToBrandShare == null) amazonNewToBrandShare = 0.53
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
  })

  return {
    blendedCac,
    cacPayback,
    nattyCac,
    amazonHaloPct: blendedCac.amazonHaloPct,
  }
}
