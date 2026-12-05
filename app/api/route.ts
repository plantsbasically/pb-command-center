import { NextRequest, NextResponse } from "next/server"
import { getBasicAuthHeader, authHeaders } from "@/lib/auth"
import { todayPacific } from "@/lib/dates"
import { buildContributionHero } from "@/lib/contribution-hero"
import { nattyTrailing7dWindow } from "@/lib/natty-cac"

// Allow up to 90s — live fallback / missing-day compute can still page Shopify
export const maxDuration = 90

// Module-level cache persists across requests on Railway's long-running server
const cache = new Map<string, { data: any; ts: number }>()
const CACHE_TTL_MS = 5 * 60 * 1000 // 5 minutes

function checkAuth(req: NextRequest) {
  const auth = getBasicAuthHeader(req.headers.get("authorization"))
  if (!auth?.valid) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: authHeaders() })
  }
  return null
}

export async function GET(req: NextRequest) {
  const authError = checkAuth(req)
  if (authError) return authError

  try {
    const { searchParams } = new URL(req.url)
    const dateStart = searchParams.get("start") || todayPacific()
    const dateEnd = searchParams.get("end") || dateStart
    const bust = searchParams.get("bust") === "1"
    const live = searchParams.get("live") === "1"

    const cacheKey = `${dateStart}|${dateEnd}`
    const cached = cache.get(cacheKey)
    if (!bust && !live && cached && Date.now() - cached.ts < CACHE_TTL_MS) {
      return NextResponse.json(cached.data)
    }

    const today = todayPacific()

    // Prefer stored daily_metrics rows (near-instant). Fall back to live for gaps.
    // ?live=1 forces the legacy full live path (debug / comparison).
    let responseData: any

    if (live) {
      const { buildMetricsForRange } = await import("@/lib/build-metrics")
      const { getLoopMetricsSummary } = await import("@/lib/loop-metrics")
      const needsSeparateDaily = !(dateStart === today && dateEnd === today)
      const [rangeData, dailyData, loopMetrics, extras, appSettings] = await Promise.all([
        buildMetricsForRange(dateStart, dateEnd),
        needsSeparateDaily ? buildMetricsForRange(today, today) : Promise.resolve(null),
        getLoopMetricsSummary(dateStart, dateEnd),
        loadRetentionExtras(),
        loadAppSettings(),
      ])
      const dailySource = dailyData || rangeData
      const trailing7d = await loadTrailing7dForNatty({ live: true, amazonAov: appSettings.amazonAov })
      const acquisition = await buildAcquisitionForResponse({
        metrics: rangeData.metrics,
        channelSpend: rangeData.twData?.channelSpend,
        attributedRevenue: rangeData.twData?.attributedRevenue,
        amazonOrders: rangeData.twData?.amazonOrders,
        loopMetrics,
        extras,
        amazonHaloPct: appSettings.amazonHaloPct,
        amazonAov: appSettings.amazonAov,
        amazonNewToBrandShare: appSettings.amazonNewToBrandShare,
        nattyCacTarget: appSettings.nattyCacTarget,
        nattyCacCeiling: appSettings.nattyCacCeiling,
        metaNcacCutLine: appSettings.metaNcacCutLine,
        dateStart,
        dateEnd,
        trailing7d,
      })
      responseData = assembleResponse({
        dateStart,
        dateEnd,
        todayISO: today,
        range: {
          metrics: rangeData.metrics,
          twData: rangeData.twData,
          subscriptionRevenue: rangeData.subscriptionRevenue,
          subscriptionOrderCount: rangeData.subscriptionOrderCount,
          giftStats: rangeData.giftStats,
          discountStats: rangeData.discountStats,
          gatewayFees: rangeData.gatewayFees,
          gatewayFeesDaily: rangeData.gatewayFeesDaily,
          gatewayFeesSource: rangeData.gatewayFeesSource,
          fulfillmentSource: rangeData.fulfillmentSource,
          fulfillmentBreakdown: rangeData.fulfillmentBreakdown,
          fulfillmentMeta: rangeData.fulfillmentMeta,
          cogsBreakdown: rangeData.cogsBreakdown,
          variants: rangeData.variants,
          fixedCosts: rangeData.fixedCosts,
          fulfillmentInvoices: rangeData.fulfillmentInvoices,
          giftMappings: rangeData.giftMappings,
          loopData: rangeData.loopData,
          dataSources: rangeData.dataSources,
          _shopifyDebug: rangeData._shopifyDebug,
          ltvCac: rangeData.ltvCac,
        },
        todaySource: {
          date: today,
          metrics: dailySource.metrics,
          giftStats: dailySource.giftStats,
          fulfillmentSource: dailySource.fulfillmentSource,
          fulfillmentBreakdown: dailySource.fulfillmentBreakdown,
        },
        loopMetrics,
        metricsSource: "live",
        ltvCac: rangeData.ltvCac,
        cohortProjection: extras.cohortProjection,
        secondOrder: extras.secondOrder,
        rebillRetention: extras.rebillRetention,
        blendedCacCard: acquisition.blendedCac,
        cacPayback: acquisition.cacPayback,
        nattyCacCard: acquisition.nattyCac,
        metaSpendSignalCard: acquisition.metaSpendSignal,
        appSettings,
      })
    } else {
      const { getMetricsFromDailyStore } = await import("@/lib/daily-metrics")
      const { getLoopMetricsSummary } = await import("@/lib/loop-metrics")
      const [store, loopMetrics, extras, appSettings] = await Promise.all([
        getMetricsFromDailyStore(dateStart, dateEnd, { bust }),
        getLoopMetricsSummary(dateStart, dateEnd),
        loadRetentionExtras(),
        loadAppSettings(),
      ])

      const summed = store.summed
      const dailyRow = store.dailyContributionRow

      // COGS breakdown units are range-specific; when fully from store we show
      // variant list with zero units (edit UI still works). Partial live fallback
      // days don't rebuild a blended breakdown.
      const cogsBreakdown = store.staticMeta.variants.map((v) => ({
        variantKey: v.variantKey,
        variantName: v.variantName,
        totalCost: v.totalCost,
        unitsSold: 0,
        totalCOGS: 0,
      }))

      const apiDatesCovered = summed.fulfillmentDaySources
        .filter((d) => d.source === "shipfusion" || d.source === "mixed")
        .map((d) => d.date)

      const twData = {
        ...summed.twData,
        amazonRevenue: summed.metrics.amazonRevenue,
        amazonOrders: summed.twData.amazonOrders || 0,
        tiktokRevenue: summed.metrics.tiktokRevenue,
        tiktokOrderRevenue: 0,
        tiktokOrders: 0,
        tiktokFees: summed.metrics.tiktokFees,
        twCogs: 0,
        twCustomExpenses: 0,
      }

      const trailing7d = await loadTrailing7dForNatty({
        live: false,
        amazonAov: appSettings.amazonAov,
      })
      const acquisition = await buildAcquisitionForResponse({
        metrics: summed.metrics,
        channelSpend: twData.channelSpend,
        attributedRevenue: twData.attributedRevenue,
        amazonOrders: twData.amazonOrders,
        loopMetrics,
        extras,
        amazonHaloPct: appSettings.amazonHaloPct,
        amazonAov: appSettings.amazonAov,
        amazonNewToBrandShare: appSettings.amazonNewToBrandShare,
        nattyCacTarget: appSettings.nattyCacTarget,
        nattyCacCeiling: appSettings.nattyCacCeiling,
        metaNcacCutLine: appSettings.metaNcacCutLine,
        dateStart,
        dateEnd,
        daysPresent: summed.daysUsed?.length,
        trailing7d,
      })

      responseData = assembleResponse({
        dateStart,
        dateEnd,
        todayISO: today,
        range: {
          metrics: summed.metrics,
          twData,
          subscriptionRevenue: summed.subscriptionRevenue,
          subscriptionOrderCount: summed.subscriptionOrderCount,
          giftStats: summed.giftStats,
          discountStats: summed.discountStats,
          gatewayFees: summed.gatewayFees,
          gatewayFeesDaily: summed.gatewayFeesDaily,
          gatewayFeesSource: summed.gatewayFeesSource,
          fulfillmentSource: summed.fulfillmentSource,
          fulfillmentBreakdown: summed.fulfillmentBreakdown,
          fulfillmentMeta: {
            apiContribution: summed.fulfillmentBreakdown.pickPack +
              summed.fulfillmentBreakdown.shipping +
              summed.fulfillmentBreakdown.packaging +
              summed.fulfillmentBreakdown.insurance +
              summed.fulfillmentBreakdown.other,
            manualContribution: summed.fulfillmentBreakdown.storage,
            shipfusionAuthMode: "cached",
            shipfusionError: null,
            shipfusionInvoiceCount: 0,
            shipfusionTransactionCount: 0,
            apiDatesCovered,
            daysUsed: summed.daysUsed,
            missingDays: summed.missingDays,
            fromStore: summed.fromStore,
          },
          cogsBreakdown,
          variants: store.staticMeta.variants,
          fixedCosts: store.staticMeta.fixedCosts,
          fulfillmentInvoices: store.staticMeta.fulfillmentInvoices,
          giftMappings: store.staticMeta.giftMappings,
          loopData: store.staticMeta.loopData,
          dataSources: {
            metricsSource: summed.fromStore ? "daily_metrics" : "daily_metrics+live_fallback",
            contributionMargin: {
              formula: "revenue − adSpend − realCOGS − netFulfillment − gatewayFees",
              note: "Summed from daily_metrics Pacific rows; ratios from totals. Hero uses range totals.",
            },
            fulfillment: {
              primary: "ShipFusion per-shipment charges (daily_metrics breakdown)",
              net: "fulfillment_gross − shipping_collected → shipfusion_fulfillment_cost",
            },
            discounts: {
              note: "Information-only. Never subtracted from revenue or CM.",
            },
            ltvCac: {
              ltv: "Loop loop_ltv_snapshot customer-weighted subscriber segments (Order1–Order4+); fallback TW uniqueCustomerSales",
              cac: "Shopify-attributable ad spend (blended − Amazon Ads − TikTok ads) ÷ Shopify new customers",
            },
            blendedCac: {
              formula: "Shopify-attributable ad spend ÷ (Shopify new + Amazon halo % × Amazon new)",
              amazonOrders:
                "TW amazonOrders from daily_metrics when present; else Amazon revenue ÷ Amazon AOV (default $66)",
              amazonNew:
                "Amazon orders × amazonNewToBrandShare (default 53% from Amazon Brand Analytics Customer Loyalty Analytics)",
              halo: "Admin setting amazonHaloPct (default 15%)",
            },
            cacPayback: {
              formula: "CM-LTV by horizon from margin×AOV×expected orders; target = D90 − fixed/new",
              note: "Additive card only — does not change CM / Net Profit / Shopify CAC.",
            },
            nattyCac: {
              formula: "All TW blended ad spend ÷ (Shopify orders + Amazon orders)",
              window: "Trailing 7 Pacific days ending yesterday (primary); selected range optional",
              targets: "≤ Natty target (default $46) green; target–ceiling amber; > ceiling (default $54) red",
              note: "Matches Kyle's TW custom Natty CAC. Not new-customer CAC.",
            },
            metaSpendSignal: {
              formula:
                "Meta nCAC = Meta spend ÷ (Shopify new + halo% × NTB% × Amazon orders); SCALE / HOLD / CUT vs Max Meta CAC + Natty bands",
              window: "Trailing 7 Pacific days ending yesterday",
              note: "Display-only. Does not change CM / profit / existing CAC math.",
            },
          },
          _shopifyDebug: null,
          ltvCac: store.ltvCac,
        },
        todaySource: dailyRow
          ? {
              date: dailyRow.date,
              metrics: {
                trueContributionMargin: dailyRow.contributionMargin,
                trueContributionMarginPct:
                  dailyRow.revenue > 0
                    ? (dailyRow.contributionMargin / dailyRow.revenue) * 100
                    : 0,
                contributionProfit: dailyRow.contributionProfit,
                revenue: dailyRow.revenue,
                adSpend: dailyRow.adSpend,
                cogs: dailyRow.cogs,
                gatewayFees: dailyRow.gatewayFees,
                netFulfillmentCost: dailyRow.shipfusionFulfillmentCost,
                fulfillmentInvoiceTotal: dailyRow.fulfillmentGross,
                shippingCollected: dailyRow.shippingCollected,
                shopifyRevenue: dailyRow.shopifyRevenue,
                amazonRevenue: dailyRow.amazonRevenue,
                tiktokRevenue: dailyRow.tiktokRevenue,
                shopifyCOGS: dailyRow.shopifyCogs,
                amazonCOGS: dailyRow.amazonCogs,
                tiktokCOGS: dailyRow.tiktokCogs,
              },
              giftStats: {
                giftCOGS: dailyRow.giftCogs,
                giftRetailDiscounted: dailyRow.giftRetailDiscounted,
              },
              fulfillmentSource: dailyRow.fulfillmentSource,
              fulfillmentBreakdown: {
                pickPack: dailyRow.fulfillmentPickPack,
                shipping: dailyRow.fulfillmentShipping,
                packaging: dailyRow.fulfillmentPackaging,
                insurance: dailyRow.fulfillmentInsurance,
                storage: dailyRow.fulfillmentStorage,
                other: dailyRow.fulfillmentOther,
              },
            }
          : null,
        loopMetrics,
        metricsSource: summed.fromStore ? "daily_metrics" : "daily_metrics+live_fallback",
        fulfillmentCoverage: buildFulfillmentCoverage(summed),
        ltvCac: store.ltvCac,
        cohortProjection: extras.cohortProjection,
        secondOrder: extras.secondOrder,
        rebillRetention: extras.rebillRetention,
        blendedCacCard: acquisition.blendedCac,
        cacPayback: acquisition.cacPayback,
        nattyCacCard: acquisition.nattyCac,
        metaSpendSignalCard: acquisition.metaSpendSignal,
        appSettings,
      })
    }

    cache.set(cacheKey, { data: responseData, ts: Date.now() })
    return NextResponse.json(responseData)
  } catch (err: any) {
    return NextResponse.json(
      { error: err.message || "Internal error" },
      { status: 500 }
    )
  }
}

function buildFulfillmentCoverage(summed: {
  daysUsed: string[]
  missingDays: string[]
  fulfillmentSource: string | null
  fulfillmentBreakdown: {
    pickPack: number
    shipping: number
    packaging: number
    insurance: number
    storage: number
    other: number
  }
  fulfillmentDaySources: { date: string; source: string | null; gross: number }[]
  metrics: { shippingCollected: number; fulfillmentInvoiceTotal: number; netFulfillmentCost: number }
}) {
  const gross =
    summed.fulfillmentBreakdown.pickPack +
    summed.fulfillmentBreakdown.shipping +
    summed.fulfillmentBreakdown.packaging +
    summed.fulfillmentBreakdown.insurance +
    summed.fulfillmentBreakdown.storage +
    summed.fulfillmentBreakdown.other
  const daysWithoutShipFusion = summed.fulfillmentDaySources.filter(
    (d) => d.source === "manual" || d.source == null || d.gross === 0
  ).length
  const hasManualBackup =
    summed.fulfillmentSource === "manual" ||
    summed.fulfillmentSource === "mixed" ||
    summed.fulfillmentDaySources.some((d) => d.source === "manual" || d.source === "mixed")
  const hasShipFusion =
    summed.fulfillmentSource === "shipfusion" ||
    summed.fulfillmentSource === "mixed" ||
    summed.fulfillmentDaySources.some((d) => d.source === "shipfusion" || d.source === "mixed")
  return {
    source: summed.fulfillmentSource,
    gross,
    shippingCollected: summed.metrics.shippingCollected,
    net: summed.metrics.netFulfillmentCost,
    breakdown: summed.fulfillmentBreakdown,
    daysUsed: summed.daysUsed.length,
    missingDays: summed.missingDays,
    daysWithoutShipFusion,
    hasManualBackup,
    hasShipFusion,
    noShipFusionDataYet: gross === 0 && summed.missingDays.length === 0,
  }
}

function assembleResponse(opts: {
  dateStart: string
  dateEnd: string
  todayISO: string
  range: any
  /** Pacific-today snapshot for optional secondary line — NOT the hero total */
  todaySource: any
  loopMetrics: any
  metricsSource: string
  fulfillmentCoverage?: any
  ltvCac?: any
  cohortProjection?: any
  secondOrder?: any
  rebillRetention?: any
  blendedCacCard?: any
  cacPayback?: any
  nattyCacCard?: any
  metaSpendSignalCard?: any
  appSettings?: {
    amazonHaloPct: number
    amazonAov: number
    amazonNewToBrandShare: number
    nattyCacTarget: number
    nattyCacCeiling: number
    metaNcacCutLine: number
  }
}) {
  const {
    dateStart,
    dateEnd,
    todayISO,
    range,
    todaySource,
    loopMetrics,
    metricsSource,
    fulfillmentCoverage,
    ltvCac,
    cohortProjection,
    secondOrder,
    rebillRetention,
    blendedCacCard,
    cacPayback,
    nattyCacCard,
    metaSpendSignalCard,
    appSettings,
  } = opts

  // Hero must use the selected range totals (summed daily_metrics / live range).
  // Previously dailyContribution was always Pacific today — that was the bug.
  const contributionMargin = buildContributionHero({
    dateStart,
    dateEnd,
    todayISO,
    rangeMetrics: range.metrics,
    giftStats: {
      giftCOGS: range.giftStats?.giftCOGS ?? 0,
      giftRetailDiscounted: range.giftStats?.giftRetailDiscounted ?? 0,
    },
    fulfillmentSource: range.fulfillmentSource,
    fulfillmentBreakdown: range.fulfillmentBreakdown,
    todayMetrics: todaySource?.metrics
      ? {
          trueContributionMargin: todaySource.metrics.trueContributionMargin,
          trueContributionMarginPct: todaySource.metrics.trueContributionMarginPct,
          revenue: todaySource.metrics.revenue,
        }
      : null,
  })

  return {
    ...range,
    loopMetrics,
    metricsSource,
    fulfillmentCoverage: fulfillmentCoverage || null,
    ltvCac: ltvCac || range.ltvCac || null,
    cohortProjection: cohortProjection || null,
    secondOrder: secondOrder || null,
    rebillRetention: rebillRetention || null,
    blendedCacCard: blendedCacCard || null,
    cacPayback: cacPayback || null,
    nattyCacCard: nattyCacCard || null,
    metaSpendSignalCard: metaSpendSignalCard || null,
    appSettings: appSettings || {
      amazonHaloPct: 15,
      amazonAov: 66,
      amazonNewToBrandShare: 0.53,
      nattyCacTarget: 46,
      nattyCacCeiling: 54,
      metaNcacCutLine: 100,
    },
    // Primary hero payload (range). Kept under dailyContribution for UI compat.
    dailyContribution: contributionMargin,
    contributionMargin,
    gatewayFees: range.gatewayFees,
    gatewayFeesDaily: range.gatewayFeesDaily,
    gatewayFeesSource: range.gatewayFeesSource,
    fulfillmentSource: range.fulfillmentSource,
    fulfillmentBreakdown: range.fulfillmentBreakdown,
  }
}

/** Cohort projection + rebill retention + cached second-order — never live Shopify on page load. */
async function loadRetentionExtras() {
  const [{ getCohortProjectionForDashboard }, { getSecondOrderStats }, { getLatestRebillRetention }] =
    await Promise.all([
      import("@/lib/cohort-dashboard"),
      import("@/lib/second-order"),
      import("@/lib/loop-metrics"),
    ])
  const [cohortProjection, secondOrder, rebillRetention] = await Promise.all([
    getCohortProjectionForDashboard().catch(() => null),
    getSecondOrderStats().catch(() => null),
    getLatestRebillRetention().catch(() => null),
  ])
  return { cohortProjection, secondOrder, rebillRetention }
}

async function loadAppSettings() {
  try {
    const { getAppSettings } = await import("@/lib/db")
    return await getAppSettings()
  } catch {
    return {
      amazonHaloPct: 15,
      amazonAov: 66,
      amazonNewToBrandShare: 0.53,
      nattyCacTarget: 46,
      nattyCacCeiling: 54,
      metaNcacCutLine: 100,
    }
  }
}

async function loadTrailing7dForNatty(opts: {
  live: boolean
  amazonAov: number
}): Promise<{
  totalAdSpend: number
  shopifyOrders: number
  shopifyNewCustomers: number
  amazonOrders: number
  amazonRevenue: number
  channelSpend: any
  dateStart: string
  dateEnd: string
  daysPresent: number
} | null> {
  const window = nattyTrailing7dWindow()
  try {
    if (opts.live) {
      const { buildMetricsForRange } = await import("@/lib/build-metrics")
      const built = await buildMetricsForRange(window.start, window.end)
      return {
        totalAdSpend: built.metrics.adSpend,
        shopifyOrders: built.metrics.ordersCount,
        shopifyNewCustomers: built.metrics.newCustomers,
        amazonOrders: built.twData?.amazonOrders || 0,
        amazonRevenue: built.metrics.amazonRevenue,
        channelSpend: built.twData?.channelSpend || {},
        dateStart: window.start,
        dateEnd: window.end,
        daysPresent: 7,
      }
    }
    const { getDailyMetricsRange, sumDailyMetricsRows } = await import("@/lib/daily-metrics")
    const rows = await getDailyMetricsRange(window.start, window.end)
    const summed = sumDailyMetricsRows(rows, { start: window.start, end: window.end })
    return {
      totalAdSpend: summed.metrics.adSpend,
      shopifyOrders: summed.metrics.ordersCount,
      shopifyNewCustomers: summed.metrics.newCustomers,
      amazonOrders: summed.twData.amazonOrders || 0,
      amazonRevenue: summed.metrics.amazonRevenue,
      channelSpend: summed.twData.channelSpend,
      dateStart: window.start,
      dateEnd: window.end,
      daysPresent: summed.daysUsed.length,
    }
  } catch (err: any) {
    console.warn("Natty CAC trailing-7d load failed:", err?.message || err)
    return null
  }
}

async function buildAcquisitionForResponse(opts: {
  metrics: any
  channelSpend: any
  attributedRevenue?: number
  amazonOrders?: number
  loopMetrics: any
  extras: { secondOrder: any; rebillRetention: any }
  amazonHaloPct: number
  amazonAov: number
  amazonNewToBrandShare: number
  nattyCacTarget: number
  nattyCacCeiling: number
  metaNcacCutLine: number
  dateStart?: string
  dateEnd?: string
  daysPresent?: number
  trailing7d?: {
    totalAdSpend: number
    shopifyOrders: number
    shopifyNewCustomers?: number
    amazonOrders: number
    amazonRevenue: number
    channelSpend?: any
    dateStart: string
    dateEnd: string
    daysPresent?: number
  } | null
}) {
  const { buildAcquisitionCards } = await import("@/lib/acquisition-cards")
  return buildAcquisitionCards({
    metrics: opts.metrics,
    channelSpend: opts.channelSpend || {},
    attributedRevenue: opts.attributedRevenue,
    amazonOrders: opts.amazonOrders ?? 0,
    loopNewSubscribers: opts.loopMetrics?.newSubscribers ?? null,
    rebillCells: opts.extras.rebillRetention?.cells ?? null,
    oneTimeCumulative: opts.extras.secondOrder?.oneTime?.cumulative ?? null,
    amazonHaloPct: opts.amazonHaloPct,
    amazonAov: opts.amazonAov,
    amazonNewToBrandShare: opts.amazonNewToBrandShare,
    nattyCacTarget: opts.nattyCacTarget,
    nattyCacCeiling: opts.nattyCacCeiling,
    metaNcacCutLine: opts.metaNcacCutLine,
    dateStart: opts.dateStart,
    dateEnd: opts.dateEnd,
    daysPresent: opts.daysPresent,
    trailing7d: opts.trailing7d,
  })
}
