/**
 * Assemble Blended CAC + CAC payback payloads for the dashboard API.
 * Additive only — does not mutate contribution-margin fields.
 */

import { computeBlendedCac, type BlendedCacResult } from "./blended-cac"
import {
  computeCacPayback,
  type CacPaybackResult,
  type RebillRetentionCellLite,
  type SecondOrderCumPoint,
} from "./cac-payback"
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
}): Promise<{ blendedCac: BlendedCacResult; cacPayback: CacPaybackResult; amazonHaloPct: number }> {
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
      if (haloPct == null) haloPct = 20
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

  return { blendedCac, cacPayback, amazonHaloPct: blendedCac.amazonHaloPct }
}
