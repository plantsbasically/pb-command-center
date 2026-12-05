# Data sources (PB Command Center)

All profit logic lives in this app. **Triple Whale is read-only** — we never change how TW calculates.

## TikTok Shop revenue (bar chart + blended revenue)

| Choice | Detail |
| --- | --- |
| **Primary** | Triple Whale summary metric `tiktokShopsGrossSales` (“TikTok Shop Gross Sales”) |
| **Why** | Parallels Amazon’s `amazonProductItemPrice` (gross product sales). TW has a dedicated TikTok Shop integration with orders, fees, and net sales. |
| **Also captured** | `tiktokShopsSales` (order revenue), `tiktokShopsOrders`, `tiktokShopsFees` |
| **Shopify?** | **Not used for TikTok revenue.** Investigated `source_name` values: `3890849` is the **Shop** app (Shop Cash), not TikTok. No TikTok Shop orders appear in Shopify Admin for this store. A defensive Shopify detector remains for future syncs (`tiktokShopifyRevenue` cross-check; expected ~0). |
| **COGS** | Estimated at the Shopify blended COGS rate (same method as Amazon). |

## Contribution margin (hero)

```
trueContributionMargin = revenue − adSpend − realCOGS − netFulfillment − gatewayFees
```

| Component | Source |
| --- | --- |
| **Revenue** | Shopify order `subtotal_price` (gifts already $0 after discount) + TW Amazon gross sales + TW TikTok Shop gross sales |
| **Ad spend** | TW `blendedAds` |
| **Real COGS** | `cogs_variants` × units sold on Shopify line items, including free-gift lines; gift SKUs with $0 COGS resolve via `cogsAlias` (e.g. `JJ33CP-FREE` → `JJ33CP-SS`). Amazon/TikTok COGS estimated at Shopify rate. |
| **Net fulfillment** | 3PL cost (ShipFusion primary + manual backup) − Shopify shipping collected. Zero when no 3PL cost is available (avoids crediting shipping alone). |
| **Payment gateway fees** | TW `orders_table.payment_gateway_costs` (Shopify platform only, daily via SQL API). Fallback: summary-page `payment_gateway_costs`. See below. |

**Gift distortion fix:** TW treats gift retail as discounts. Here gift retail is **not** revenue; gift **COGS is included**. Digital gifts (app / ebook) stay $0 COGS.

Waterfall `contributionProfit` also subtracts Amazon fees, TikTok Shop fees, net fulfillment, and Shopify payment gateway fees. Amazon/TikTok marketplace fees are **not** double-counted into gateway fees (SQL filters `platform = 'Shopify'`).

## Payment gateway fees (Shopify)

| Choice | Detail |
| --- | --- |
| **Primary** | TW SQL `POST /api/v2/orcabase/api/sql` — `sum(payment_gateway_costs)` from `orders_table` grouped by `event_date` (shop-local / America/Los_Angeles), `platform = Shopify` |
| **Fallback** | TW summary-page metric `payment_gateway_costs` (“Payment Gateway Costs”) |
| **API fields** | `gatewayFees`, `gatewayFeesDaily`, `gatewayFeesSource` (`tw_sql` \| `tw_summary` \| `none`) |
| **Shopify Payments** | Imported **actuals** from Shopify into TW |
| **PayPal / other gateways** | **Estimates** from TW Cost Settings → Gateway Costs (percentage + flat fee) |
| **Not included** | Currency conversion fees; Amazon FBA/referral fees; TikTok Shop fees |

TW does **not** expose a public Cost Settings read API for gateway rates. Confirm PayPal / other non-Shopify-Payments rates in the Triple Whale UI (Cost Settings → Gateway Costs).

Implementation: `lib/gateway-fees.ts`.

## Fulfillment / ShipFusion (primary 3PL cost)

| Choice | Detail |
| --- | --- |
| **Primary** | ShipFusion REST API `https://api.shipfusion.com/v1` |
| **Auth** | Prefer header `X-SHIPFUSION-TOKEN` (confirmed in ShipFusion OpenAPI `securitySchemes`). If that returns 401/403, retry once with `Authorization: Bearer <token>` (portal docs mention Bearer as the newer credential style). Whichever mode succeeds is sticky for the process. |
| **Env** | `SHIPFUSION_API_KEY` (preferred) or `SHIPFUSION_API_TOKEN`. If missing, log and fall back to manual `fulfillment_invoices` only. |
| **List** | `GET /invoices?invoicePeriodStart=YYYYMM&invoicePeriodEnd=YYYYMM` (USD filter) |
| **Detail** | `GET /invoices/{id}?type=shipment` (paginated transactions) |
| **Daily grouping** | Prefer `billingTimestamp` → calendar date in `America/Los_Angeles`; else parse `billingDate` `YYYYMMDD`. |
| **Cache** | Closed months ~7d TTL; ranges that include the current month ~1h. Bounded concurrency (3) on per-invoice fetches. |

### Charge classification (per shipment transaction)

| API field | Category |
| --- | --- |
| `services` | `pickPack` |
| `shipping` | `shipping` |
| `packaging` | `packaging` |
| `insurance` | `insurance` |
| `tax` + any residual vs `total` | `other` |
| *(not on shipment invoices)* | `storage` — from manual invoices only |

### Precedence vs manual `fulfillment_invoices`

1. **ShipFusion wins** for `pickPack` / `shipping` / `packaging` / `insurance` / `other` on dates the API returns shipment charges.
2. **Manual storage always added** — labels matching `\bstorage\b` (case-insensitive) are classified as `storage` and included even when the API covers those days (storage is typically billed month-end and may not appear on shipment invoices).
3. **Non-storage manuals** fill only calendar days in the range with **no** ShipFusion coverage (pre-cutover / API gap). Amounts are day-prorated into `other`.
4. **Full manual fallback** when the API key is missing or the range has zero ShipFusion days (legacy Nice Commerce behaviour).

API response includes `fulfillmentSource` (`shipfusion` | `manual` | `mixed`) and `fulfillmentBreakdown` by category.

Net fulfillment for CM remains:

```
netFulfillmentCost = fulfillmentInvoiceTotal > 0
  ? fulfillmentInvoiceTotal − shippingCollected
  : 0
```

### `daily_metrics` (persisted Pacific rollups)

See [DAILY_METRICS.md](./DAILY_METRICS.md). Dashboard date ranges **sum** stored rows (ratios from totals). Includes fulfillment category breakdown + `shipfusion_fulfillment_cost` (net) used in CM and shown as **ShipFusion fulfillment** on the dashboard.

## Subscription → free gift mapping

- Config seed: `data/gift-mappings.json`
- DB table: `subscription_gift_mappings` (single JSON row, editable via admin `updateGiftMappings`)
- Seeded from Shopify 100%-discounted `_bundle_parent` child lines + Notion SOP / CS guide (Oct 2026)
- Statuses: `confirmed` | `inferred` | `todo` — TODOs are for Kyle to confirm

## Discounts (information-only)

`discountStats` is computed from the same Shopify REST orders already paged for revenue (fields: `total_discounts`, `discount_applications`, `discount_codes`, `line_items[].discount_allocations`). **Never subtracted from revenue or used in CM / net profit.**

| Category | How classified |
| --- | --- |
| **Free gifts** | Allocations on gift line items, or apps titled “Free Welcome Gift” |
| **Subscription** | Automatic apps titled `SAVE 25%` / `SAVE 30%` / `SAVE 35%` (Loop selling-plan markdowns on PB) plus subscription-worded titles |
| **Promotional** | `discount_code` apps + other non-gift, non-subscription markdowns on **paid** lines only |

Shopify Analytics **Discounts** typically equals order `total_discounts` and **includes** gift 100%-offs + SAVE% subscription markdowns — that is the distortion the promo split corrects for display.

## Loop analytics pipeline (ingest)

Loop MCP analytics (new subscribers by day, cohort retention, LTV) are only reachable from an external assistant. That assistant runs a daily job (~5 AM PT) and **POSTs** snapshots into this app. The dashboard then reads from Postgres.

### Tables

| Table | Key | Purpose |
| --- | --- | --- |
| `loop_daily_metrics` | `date` | Daily new / reactivated / resumed (+ optional churned, active counts, MRR) |
| `loop_cohort_retention` | `(cohort_start, cohort_granularity, metric, snapshot_date)` | Cohort retention % (+ optional LTV) per snapshot |
| `loop_ltv_snapshot` | `(snapshot_date, segment)` | LTV table rows (customers, revenue/customer) |
| `loop_rebill_retention` | `(snapshot_date, plan_key, cohort_key, order_number)` | Per-plan rebill rates for order #2…#6+ (eligible / reached) |

Schema is created idempotently in `lib/db.ts` `ensureSchema` under a transaction-scoped Postgres advisory lock via pool `sql.begin()` + `pg_advisory_xact_lock` (avoids concurrent `CREATE` races on cold start; the transaction pins one backend).

### Env

| Var | Required | Notes |
| --- | --- | --- |
| `LOOP_INGEST_SECRET` | Yes for ingest | Bearer token for `POST /api/loop-metrics/ingest` and `GET /api/loop-metrics/status`. Requests are rejected if unset. |
| `LOOP_API_KEY` | For live Loop Admin API | Active subscriber count + subscriber MRR (`lib/loop.ts`) |
| `DATABASE_URL` | Yes | Railway Postgres |

### Endpoints

| Method | Path | Auth |
| --- | --- | --- |
| `POST` | `/api/loop-metrics/ingest` | `Authorization: Bearer ${LOOP_INGEST_SECRET}` (excluded from basic-auth middleware) |
| `GET` | `/api/loop-metrics/status` | Same Bearer secret — latest dates + missing daily dates (last 90 days) for backfill |
| `GET` | `/api/loop-metrics?start&end` | Basic auth — daily rows for range + latest cohort/LTV snapshots |
| `GET` | `/api` | Basic auth — optional additive `loopMetrics` summary (`sum` of new/reactivated/resumed in range); includes `ltvCac` meta (see below) |

### LTV:CAC (dashboard)

| Piece | Source |
| --- | --- |
| **LTV** | Customer-weighted mean of Loop `loop_ltv_snapshot` **subscriber** segments (`Order1Subscriber` … `Order4AndMoreSubscriber`) from the latest snapshot. Fallback: Triple Whale `uniqueCustomerSales`. |
| **CAC** | Shopify-attributable ad spend ÷ Shopify new customers. Attributable spend = blended ads − Amazon Ads − TikTok ads (no reliable new-customer counts for those channels). |
| **Target** | `TARGET_LTV_CAC = 3.0` (green at/above). Warning/red below `LTV_CAC_WARNING = 1.5`. |
| **CM** | Unchanged — contribution margin still uses **full blended** ad spend. |

API response includes `ltvCac` (`explainTooltip`, `ltvHint`, `cacHint`, snapshot date, segments). See `lib/ltv-cac.ts`.

### Blended CAC (Amazon halo)

Additive card only — does **not** change CM / Net Profit / Shopify CAC.

| Piece | Source |
| --- | --- |
| **Amazon orders** | TW `amazonOrders` stored per day in `daily_metrics.amazon_orders` when refreshed. Older rows (0) fall back to Amazon revenue ÷ **Amazon AOV** (admin setting, default **$66** ≈ 90-day Amazon AOV). |
| **Amazon new** | Orders × **new-to-brand share** (admin setting, default **53%** from Amazon Brand Analytics → Customer Loyalty Analytics). |
| **Halo** | Admin `amazonHaloPct` (default 15%; existing saved value is never reset) of Amazon new credited to Meta / Shopify-attributable spend. |
| **Formula** | Shopify-attributable ad spend ÷ (Shopify new + halo × Amazon new). |

Shopify new customers (denominator for Shopify CAC / blended) are unique buyers whose Shopify `customer.created_at` falls in the Pacific range among non-voided/non-refunded orders — **not** Triple Whale’s “new customer orders” metric (see PR notes when comparing the two).

### Natty CAC (total-spend / per-order)

Kyle’s Triple Whale custom metric. Additive card only — does **not** change CM.

| Piece | Source |
| --- | --- |
| **Formula** | All TW blended ad spend ÷ (Shopify orders + Amazon orders) — **every** order, not new customers |
| **Primary window** | Trailing **7 Pacific days ending yesterday** (shown even when the dashboard range differs) |
| **Targets** | ≤ **Natty target** (default **$46**) green; target–ceiling amber; **> ceiling** (default **$54**) red — editable in Amazon / CAC settings |
| **Amazon orders** | `daily_metrics.amazon_orders` when present; else Amazon revenue ÷ Amazon AOV |
| **Spend channels** | Blended total includes Meta / Google / Amazon Ads / TikTok / others TW reports; channel lines already stored on daily_metrics |

### Meta Spend Signal (SCALE / HOLD / CUT)

Display-only decision card at the top of the CAC section. Does **not** change CM / profit / existing CAC math.

| Piece | Source |
| --- | --- |
| **Meta nCAC** | Meta (Facebook) ad spend ÷ (Shopify new customers + halo% × NTB% × Amazon orders) on trailing **7 Pacific days ending yesterday** |
| **Halo credit** | Same admin halo + NTB settings as Blended CAC (default 15% × 53% ≈ **8%** of Amazon orders) |
| **SCALE** | Meta nCAC ≤ Max Meta CAC target **and** Natty CAC ≤ Natty target |
| **CUT** | Meta nCAC > nCAC cut line (default **$100**) **or** Natty CAC > Natty ceiling |
| **HOLD** | Otherwise; **Not enough data** when inputs are missing |

### Cohort retention + projection (dashboard)

`GET /api` also returns `cohortProjection` built from the latest `loop_cohort_retention` monthly snapshot (`lib/cohort-projection.ts` / `lib/cohort-dashboard.ts`):

- Observed cells: `day_30` / `day_60` / `day_90` (and order metrics when present).
- Projected cells: `day_120`…`day_360` (and missing later days on young cohorts), styled dashed in the UI.
- Decay: average `day60/day30` and `day90/day60` across mature cohorts; forward months multiply by that blended step. Active ≈ size × retention%; revenue ≈ active × Loop subscriber $/customer.
- Does **not** change CM.

### Per-plan rebill retention (dashboard)

`GET /api` also returns `rebillRetention` from the latest `loop_rebill_retention` snapshot (`lib/rebill-retention.ts`):

- Why: day-based cohorts hide 8-/12-week rebill behavior (no rebill by D30) as plan mix shifts.
- UI: toggle **Rebill by plan** inside the Cohort retention card → plan pills (4-/8-/12-week) → Overall or By start month. Each cell shows % and `n=` eligible.
- Eligibility for order #N: `start + (N−1)×interval_days + grace ≤ as_of` (default grace 14d). Intervals: 4-week=30d, 8-week=60d, 12-week=90d. Exclude Migration imports. Order #1 = checkout (not shown); order 6 = 6+.
- Prefer posting **pre-aggregated `cells`** from the daily Loop MCP subscriptions export. Optionally post `subscriptions` and the app computes cells with the same math (unit-tested).
- Empty state until ingest — never fabricate numbers. Does **not** change CM.

### Time to second order (dashboard)

Cached in `second_order_stats` (not computed on page load):

| Piece | Detail |
| --- | --- |
| Refresh | `POST/GET /api/second-order/refresh` — Bearer `SECOND_ORDER_CRON_SECRET` or `DAILY_METRICS_CRON_SECRET`. Default **202 async** background job (poll `?status=1`); `?sync=1` awaits. |
| Source | Shopify via `fetchOrdersWindowed` (15-day chunks, UTC `Z` `created_at_min/max` via `encodeURIComponent`, Link-header pagination per chunk, 500ms page delay, 429/THROTTLED exponential backoff). Progress callbacks must not close over the fetch result (TDZ). |
| Window | First orders in last N Pacific days (`SHOPIFY_SECOND_ORDER_LOOKBACK_DAYS`, default 180). Payload stores `coveredFrom`/`coveredTo`/`ordersFetched`. |
| Rates | 30/60/90% use **eligible** denominator (first order ≥ N days before as-of) |
| Output | Histogram buckets, cumulative repeat %, median days; subscriber vs one-time split via source/tags heuristics |

### Example ingest payload

```json
{
  "daily": [
    {
      "date": "2026-11-19",
      "newSubscribers": 42,
      "reactivated": 5,
      "resumed": 3,
      "churned": 8,
      "activeSubscribers": 11000,
      "activeSubscriptions": 11683,
      "mrr": 588000,
      "source": "loop-mcp"
    }
  ],
  "cohorts": [
    {
      "cohortStart": "2026-09-01",
      "cohortGranularity": "month",
      "cohortSize": 320,
      "metric": "day_30",
      "valuePct": 71.25,
      "ltv": 148.5,
      "snapshotDate": "2026-11-19"
    },
    {
      "cohortStart": "2026-09-01",
      "cohortGranularity": "month",
      "cohortSize": 320,
      "metric": "order_2",
      "valuePct": 55.0,
      "snapshotDate": "2026-11-19"
    }
  ],
  "ltv": [
    {
      "snapshotDate": "2026-11-19",
      "segment": "all_subscribers",
      "customers": 15000,
      "revenuePerCustomer": 210.4
    }
  ],
  "rebillRetention": {
    "snapshotDate": "2026-11-28",
    "asOfDate": "2026-11-28",
    "graceDays": 14,
    "source": "loop-mcp-subscriptions-export",
    "cells": [
      {
        "planKey": "4_week",
        "cohortKey": "all",
        "orderNumber": 2,
        "eligible": 8647,
        "reached": 6780
      },
      {
        "planKey": "4_week",
        "cohortKey": "2026-01-01",
        "orderNumber": 2,
        "eligible": 1651,
        "reached": 1321
      },
      {
        "planKey": "8_week",
        "cohortKey": "all",
        "orderNumber": 2,
        "eligible": 5891,
        "reached": 4159
      },
      {
        "planKey": "12_week",
        "cohortKey": "all",
        "orderNumber": 2,
        "eligible": 3338,
        "reached": 2206
      }
    ]
  }
}
```

#### `rebillRetention` shape (daily job)

| Field | Required | Notes |
| --- | --- | --- |
| `snapshotDate` | yes | `YYYY-MM-DD` — ingest snapshot day |
| `asOfDate` | yes | Eligibility cutoff (usually today / export day) |
| `graceDays` | no | Default `14` |
| `source` | no | e.g. `loop-mcp-subscriptions-export` |
| `cells` | preferred | Pre-aggregated rates (see below) |
| `subscriptions` | alt | Raw rows; app computes `cells` if `cells` omitted/empty |

**`cells[]`** (one row per plan × cohort × order):

| Field | Type | Notes |
| --- | --- | --- |
| `planKey` | `4_week` \| `8_week` \| `12_week` \| `other` | Map Loop `4 WEEK` / `8 WEEK` / `12 WEEK`; other intervals optional |
| `cohortKey` | `all` \| `YYYY-MM-01` | `all` = overall; month = start-month cohort |
| `orderNumber` | `2`…`6` | `6` means orders completed ≥ 6 |
| `eligible` | int ≥ 0 | Denominator after eligibility + non-migrated filter |
| `reached` | int ≥ 0 | Count with `ordersCompleted ≥ orderNumber` (≤ eligible) |

**How the daily job should build cells** (Loop MCP `subscriptions` report export):

1. Exclude rows where `Created by` = `Migration`.
2. Bucket `Delivery interval`: `4 WEEK`→`4_week` (30d), `8 WEEK`→`8_week` (60d), `12 WEEK`→`12_week` (90d).
3. For each plan × (`all` + each start month) × order N∈{2,3,4,5,6}: count eligible if `Created at + (N-1)×interval_days + 14 ≤ asOfDate`; `reached` if `Orders completed to date ≥ N`.
4. POST under `rebillRetention` with the existing Bearer `LOOP_INGEST_SECRET`. Posting a non-empty `cells` array **replaces** that `snapshotDate`'s rows.

Optional raw alternative (`subscriptions[]`): `{ createdAt, ordersCompleted, intervalCount, intervalUnit }` or `{ createdAt, ordersCompleted, deliveryInterval }` plus optional `migrated` / `createdBy`.

Snake_case aliases (`new_subscribers`, `cohort_start`, `plan_key`, …) are accepted. Upserts are idempotent on primary keys. Response: `{ "ok": true, "upserted": { "daily": N, "cohorts": N, "ltv": N, "rebillRetention": N } }`.

### Subscriber MRR (`lib/loop.ts`)

Live MRR is computed by paging `GET /subscription/?status=ACTIVE` (`pageSize=100`, **2 req / 3 s**) and summing each subscription’s `totalLineItemDiscountedPrice` normalized to monthly:

| `billingPolicy.interval` | Formula |
| --- | --- |
| `MONTH` (default if missing) | `price / intervalCount` |
| `YEAR` | `price / (12 × intervalCount)` |
| `WEEK` | `price × (30/7) / intervalCount` |
| `DAY` | `price × 30 / intervalCount` |

`deliveryPrice` is **excluded**. Prepaid contracts still use `billingPolicy` normalization; Loop’s own Active MRR uses line-level MRR excluding `isOneTimeAdded` lines, so ours may differ slightly from Loop’s reference (~$588K with ~11,683 active subscriptions). Result cached **1 hour**; **401/auth failures** cache zeros for ~**5 minutes** only so a fixed `LOOP_API_KEY` takes effect quickly.
