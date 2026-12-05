import postgres from "postgres"
import { withXactAdvisoryLock, type SqlWithReserve } from "./advisory-lock"
import { pgDateToISO } from "./dates"

// Singleton connection — reused across requests on Railway's long-running server
const globalForSql = globalThis as unknown as { _sql?: ReturnType<typeof postgres> }

function getSql() {
  if (!globalForSql._sql) {
    const url = process.env.DATABASE_URL
    if (!url) throw new Error("DATABASE_URL is not set — add the Railway Postgres plugin")
    globalForSql._sql = postgres(url, { ssl: "prefer", max: 5 })
  }
  return globalForSql._sql
}

let schemaReady = false
/** In-process mutex so concurrent first requests share one migration. */
let schemaPromise: Promise<void> | null = null

/** Advisory lock key for schema migrations (arbitrary stable int4). */
const SCHEMA_ADVISORY_LOCK = 872_014_001

async function ensureSchema() {
  if (schemaReady) return
  if (!schemaPromise) {
    schemaPromise = runSchemaMigration().catch((err) => {
      // Allow a later request to retry after a failed migration attempt.
      schemaPromise = null
      throw err
    })
  }
  await schemaPromise
}

async function runSchemaMigration() {
  const sql = getSql() as unknown as SqlWithReserve
  // Transaction-scoped lock on a reserved connection — auto-releases on
  // commit/rollback (no session unlock pairing that can hit another pool backend).
  await withXactAdvisoryLock(sql, SCHEMA_ADVISORY_LOCK, async (tx) => {
    if (schemaReady) return
    await tx`
      CREATE TABLE IF NOT EXISTS cogs_variants (
        id                  SERIAL PRIMARY KEY,
        variant_key         TEXT UNIQUE NOT NULL,
        variant_name        TEXT NOT NULL,
        shopify_variant_id  TEXT NOT NULL DEFAULT '',
        line_items          JSONB NOT NULL DEFAULT '[]',
        total_cost          NUMERIC(10,4) NOT NULL DEFAULT 0,
        updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `
    // Idempotent migration: add shopify_product_id if the table was created before this column existed
    await tx`
      ALTER TABLE cogs_variants
      ADD COLUMN IF NOT EXISTS shopify_product_id TEXT NOT NULL DEFAULT ''
    `
    await tx`
      CREATE TABLE IF NOT EXISTS fixed_costs (
        id           SERIAL PRIMARY KEY,
        name         TEXT UNIQUE NOT NULL,
        monthly_cost NUMERIC(10,4) NOT NULL DEFAULT 0,
        updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `
    await tx`
      CREATE TABLE IF NOT EXISTS fulfillment_invoices (
        id           SERIAL PRIMARY KEY,
        label        TEXT NOT NULL DEFAULT '',
        period_start DATE NOT NULL,
        period_end   DATE NOT NULL,
        amount       NUMERIC(10,2) NOT NULL DEFAULT 0,
        created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `
    await tx`
      CREATE TABLE IF NOT EXISTS amazon_fee_invoices (
        id           SERIAL PRIMARY KEY,
        label        TEXT NOT NULL DEFAULT '',
        period_start DATE NOT NULL,
        period_end   DATE NOT NULL,
        amount       NUMERIC(10,2) NOT NULL DEFAULT 0,
        created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `
    // Single-row JSON document for subscription plan → free-gift mappings.
    // Editable later via admin API; seeded from data/gift-mappings.json.
    await tx`
      CREATE TABLE IF NOT EXISTS subscription_gift_mappings (
        id         INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
        payload    JSONB NOT NULL DEFAULT '{}',
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `
    // Loop analytics ingest (external assistant POSTs daily MCP snapshots).
    await tx`
      CREATE TABLE IF NOT EXISTS loop_daily_metrics (
        date                  DATE PRIMARY KEY,
        new_subscribers       INT NOT NULL DEFAULT 0,
        reactivated           INT NOT NULL DEFAULT 0,
        resumed               INT NOT NULL DEFAULT 0,
        churned               INT NULL,
        active_subscribers    INT NULL,
        active_subscriptions  INT NULL,
        mrr                   NUMERIC NULL,
        source                TEXT,
        raw                   JSONB,
        updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `
    await tx`
      CREATE TABLE IF NOT EXISTS loop_cohort_retention (
        cohort_start        DATE NOT NULL,
        cohort_granularity  TEXT NOT NULL CHECK (cohort_granularity IN ('day', 'week', 'month')),
        cohort_size         INT NOT NULL DEFAULT 0,
        metric              TEXT NOT NULL,
        value_pct           NUMERIC NOT NULL,
        ltv                 NUMERIC NULL,
        snapshot_date       DATE NOT NULL,
        raw                 JSONB,
        PRIMARY KEY (cohort_start, cohort_granularity, metric, snapshot_date)
      )
    `
    await tx`
      CREATE TABLE IF NOT EXISTS loop_ltv_snapshot (
        snapshot_date           DATE NOT NULL,
        segment                 TEXT NOT NULL,
        customers               INT NOT NULL DEFAULT 0,
        revenue_per_customer    NUMERIC NOT NULL DEFAULT 0,
        raw                     JSONB,
        PRIMARY KEY (snapshot_date, segment)
      )
    `
    // Pacific-day P&L rollups — dashboard ranges sum these instead of live Shopify.
    await tx`
      CREATE TABLE IF NOT EXISTS daily_metrics (
        date                          DATE PRIMARY KEY,
        revenue                       NUMERIC(14,4) NOT NULL DEFAULT 0,
        shopify_revenue               NUMERIC(14,4) NOT NULL DEFAULT 0,
        amazon_revenue                NUMERIC(14,4) NOT NULL DEFAULT 0,
        tiktok_revenue                NUMERIC(14,4) NOT NULL DEFAULT 0,
        cogs                          NUMERIC(14,4) NOT NULL DEFAULT 0,
        shopify_cogs                  NUMERIC(14,4) NOT NULL DEFAULT 0,
        amazon_cogs                   NUMERIC(14,4) NOT NULL DEFAULT 0,
        tiktok_cogs                   NUMERIC(14,4) NOT NULL DEFAULT 0,
        gift_cogs                     NUMERIC(14,4) NOT NULL DEFAULT 0,
        gift_retail_discounted        NUMERIC(14,4) NOT NULL DEFAULT 0,
        ad_spend                      NUMERIC(14,4) NOT NULL DEFAULT 0,
        ad_spend_facebook             NUMERIC(14,4) NOT NULL DEFAULT 0,
        ad_spend_google               NUMERIC(14,4) NOT NULL DEFAULT 0,
        ad_spend_microsoft            NUMERIC(14,4) NOT NULL DEFAULT 0,
        ad_spend_tiktok               NUMERIC(14,4) NOT NULL DEFAULT 0,
        ad_spend_snapchat             NUMERIC(14,4) NOT NULL DEFAULT 0,
        ad_spend_pinterest            NUMERIC(14,4) NOT NULL DEFAULT 0,
        ad_spend_amazon               NUMERIC(14,4) NOT NULL DEFAULT 0,
        gateway_fees                  NUMERIC(14,4) NOT NULL DEFAULT 0,
        shipping_collected            NUMERIC(14,4) NOT NULL DEFAULT 0,
        fulfillment_gross             NUMERIC(14,4) NOT NULL DEFAULT 0,
        shipfusion_fulfillment_cost   NUMERIC(14,4) NOT NULL DEFAULT 0,
        fulfillment_pick_pack         NUMERIC(14,4) NOT NULL DEFAULT 0,
        fulfillment_shipping          NUMERIC(14,4) NOT NULL DEFAULT 0,
        fulfillment_packaging         NUMERIC(14,4) NOT NULL DEFAULT 0,
        fulfillment_insurance         NUMERIC(14,4) NOT NULL DEFAULT 0,
        fulfillment_storage           NUMERIC(14,4) NOT NULL DEFAULT 0,
        fulfillment_other             NUMERIC(14,4) NOT NULL DEFAULT 0,
        fulfillment_source            TEXT,
        amazon_fee_invoice_total      NUMERIC(14,4) NOT NULL DEFAULT 0,
        tiktok_fees                   NUMERIC(14,4) NOT NULL DEFAULT 0,
        contribution_margin           NUMERIC(14,4) NOT NULL DEFAULT 0,
        contribution_profit           NUMERIC(14,4) NOT NULL DEFAULT 0,
        fixed_costs                   NUMERIC(14,4) NOT NULL DEFAULT 0,
        net_profit                    NUMERIC(14,4) NOT NULL DEFAULT 0,
        orders_count                  INT NOT NULL DEFAULT 0,
        new_customers                 INT NOT NULL DEFAULT 0,
        total_customers               INT NOT NULL DEFAULT 0,
        subscription_revenue          NUMERIC(14,4) NOT NULL DEFAULT 0,
        subscription_order_count      INT NOT NULL DEFAULT 0,
        discount_total                NUMERIC(14,4) NOT NULL DEFAULT 0,
        discount_promotional          NUMERIC(14,4) NOT NULL DEFAULT 0,
        discount_subscription         NUMERIC(14,4) NOT NULL DEFAULT 0,
        discount_free_gifts           NUMERIC(14,4) NOT NULL DEFAULT 0,
        discount_other                NUMERIC(14,4) NOT NULL DEFAULT 0,
        ltv                           NUMERIC(14,4) NOT NULL DEFAULT 0,
        attributed_revenue            NUMERIC(14,4) NOT NULL DEFAULT 0,
        amazon_orders                 NUMERIC(14,4) NOT NULL DEFAULT 0,
        status                        TEXT NOT NULL DEFAULT 'complete'
                                      CHECK (status IN ('complete', 'in_progress')),
        source                        TEXT,
        updated_at                    TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `
    // Idempotent: older daily_metrics tables predate amazon_orders (TW amazonOrders).
    await tx`
      ALTER TABLE daily_metrics
      ADD COLUMN IF NOT EXISTS amazon_orders NUMERIC(14,4) NOT NULL DEFAULT 0
    `
    // Single-row Loop Admin API snapshot — page load must not scan subscriptions.
    await tx`
      CREATE TABLE IF NOT EXISTS loop_live_cache (
        id                   INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
        active_subscribers   INT NOT NULL DEFAULT 0,
        subscriber_mrr       NUMERIC(14,4) NOT NULL DEFAULT 0,
        source               TEXT,
        updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `
    // Cached time-to-second-order summary (Shopify scan via daily cron — not page load).
    await tx`
      CREATE TABLE IF NOT EXISTS second_order_stats (
        id              INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
        as_of_date      DATE NOT NULL,
        lookback_days   INT NOT NULL DEFAULT 180,
        payload         JSONB NOT NULL DEFAULT '{}',
        updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `
    // Per-selling-plan rebill retention (order #2…#6+) — daily Loop ingest.
    // cohort_key = 'all' for overall; 'YYYY-MM-01' for start-month cohorts.
    await tx`
      CREATE TABLE IF NOT EXISTS loop_rebill_retention (
        snapshot_date   DATE NOT NULL,
        as_of_date      DATE NOT NULL,
        grace_days      INT NOT NULL DEFAULT 14,
        plan_key        TEXT NOT NULL,
        cohort_key      TEXT NOT NULL DEFAULT 'all',
        order_number    INT NOT NULL CHECK (order_number BETWEEN 2 AND 6),
        eligible        INT NOT NULL DEFAULT 0,
        reached         INT NOT NULL DEFAULT 0,
        source          TEXT,
        raw             JSONB,
        updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (snapshot_date, plan_key, cohort_key, order_number)
      )
    `
    // Single-row admin settings (Amazon halo %, etc.) — same pattern as gift mappings.
    await tx`
      CREATE TABLE IF NOT EXISTS app_settings (
        id         INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
        payload    JSONB NOT NULL DEFAULT '{}',
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `
    schemaReady = true
  })
}

/** Shared DB handle after schema is ready — used by loop-metrics ingest helpers. */
export async function getDb() {
  const sql = getSql()
  await ensureSchema()
  return sql
}

export interface COGSVariantRow {
  variantKey: string
  variantName: string
  shopifyVariantId: string
  shopifyProductId: string  // Shopify product ID — required for TW COGS enrichment API
  lineItems: { name: string; cost: number; quantity: number }[]
  totalCost: number
}

export interface FixedCostRow {
  name: string
  monthlyCost: number
}

export async function getCogsVariants(): Promise<COGSVariantRow[]> {
  const sql = getSql()
  await ensureSchema()
  const rows = await sql`SELECT * FROM cogs_variants ORDER BY id`

  // Seed from bundled JSON on first run (empty table)
  if (rows.length === 0) {
    const { readJSON } = await import("./filestore")
    const seed = readJSON<{ variants: COGSVariantRow[] }>("cogs.json")
    if (seed?.variants?.length) {
      await saveCogsVariants(seed.variants)
      return seed.variants
    }
  }

  return rows.map((r) => ({
    variantKey: r.variant_key as string,
    variantName: r.variant_name as string,
    shopifyVariantId: r.shopify_variant_id as string,
    shopifyProductId: (r.shopify_product_id as string) || "",
    lineItems: r.line_items as COGSVariantRow["lineItems"],
    totalCost: Number(r.total_cost),
  }))
}

export async function saveCogsVariants(variants: COGSVariantRow[]): Promise<void> {
  const sql = getSql()
  await ensureSchema()
  await sql`DELETE FROM cogs_variants`
  for (const v of variants) {
    await sql`
      INSERT INTO cogs_variants (variant_key, variant_name, shopify_variant_id, shopify_product_id, line_items, total_cost, updated_at)
      VALUES (
        ${v.variantKey},
        ${v.variantName},
        ${v.shopifyVariantId || ""},
        ${v.shopifyProductId || ""},
        ${sql.json(v.lineItems)},
        ${v.totalCost},
        NOW()
      )
    `
  }
}

export async function getFixedCosts(): Promise<FixedCostRow[]> {
  const sql = getSql()
  await ensureSchema()
  const rows = await sql`SELECT * FROM fixed_costs ORDER BY id`

  // Seed from bundled JSON on first run (empty table)
  if (rows.length === 0) {
    const { readJSON } = await import("./filestore")
    const seed = readJSON<{ lineItems: FixedCostRow[] }>("fixedcosts.json")
    if (seed?.lineItems?.length) {
      await saveFixedCosts(seed.lineItems)
      return seed.lineItems
    }
  }

  return rows.map((r) => ({
    name: r.name as string,
    monthlyCost: Number(r.monthly_cost),
  }))
}

export async function saveFixedCosts(lineItems: FixedCostRow[]): Promise<void> {
  const sql = getSql()
  await ensureSchema()
  await sql`DELETE FROM fixed_costs`
  for (const item of lineItems) {
    await sql`
      INSERT INTO fixed_costs (name, monthly_cost, updated_at)
      VALUES (${item.name}, ${item.monthlyCost}, NOW())
    `
  }
}

export interface FulfillmentInvoiceRow {
  id: number
  label: string
  periodStart: string  // YYYY-MM-DD
  periodEnd: string    // YYYY-MM-DD
  amount: number
}

export async function getFulfillmentInvoices(): Promise<FulfillmentInvoiceRow[]> {
  const sql = getSql()
  await ensureSchema()
  const rows = await sql`SELECT * FROM fulfillment_invoices ORDER BY period_start DESC`
  return rows.map((r) => ({
    id: Number(r.id),
    label: r.label as string,
    periodStart: pgDateToISO(r.period_start as Date | string),
    periodEnd: pgDateToISO(r.period_end as Date | string),
    amount: Number(r.amount),
  }))
}

export async function addFulfillmentInvoice(invoice: Omit<FulfillmentInvoiceRow, "id">): Promise<FulfillmentInvoiceRow> {
  const sql = getSql()
  await ensureSchema()
  const rows = await sql`
    INSERT INTO fulfillment_invoices (label, period_start, period_end, amount)
    VALUES (${invoice.label}, ${invoice.periodStart}, ${invoice.periodEnd}, ${invoice.amount})
    RETURNING *
  `
  const r = rows[0]
  return {
    id: Number(r.id),
    label: r.label as string,
    periodStart: pgDateToISO(r.period_start as Date | string),
    periodEnd: pgDateToISO(r.period_end as Date | string),
    amount: Number(r.amount),
  }
}

export async function deleteFulfillmentInvoice(id: number): Promise<void> {
  const sql = getSql()
  await ensureSchema()
  await sql`DELETE FROM fulfillment_invoices WHERE id = ${id}`
}

export interface AmazonFeeInvoiceRow {
  id: number
  label: string
  periodStart: string  // YYYY-MM-DD
  periodEnd: string    // YYYY-MM-DD
  amount: number
}

export async function getAmazonFeeInvoices(): Promise<AmazonFeeInvoiceRow[]> {
  const sql = getSql()
  await ensureSchema()
  const rows = await sql`SELECT * FROM amazon_fee_invoices ORDER BY period_start DESC`
  return rows.map((r) => ({
    id: Number(r.id),
    label: r.label as string,
    periodStart: pgDateToISO(r.period_start as Date | string),
    periodEnd: pgDateToISO(r.period_end as Date | string),
    amount: Number(r.amount),
  }))
}

export async function addAmazonFeeInvoice(invoice: Omit<AmazonFeeInvoiceRow, "id">): Promise<AmazonFeeInvoiceRow> {
  const sql = getSql()
  await ensureSchema()
  const rows = await sql`
    INSERT INTO amazon_fee_invoices (label, period_start, period_end, amount)
    VALUES (${invoice.label}, ${invoice.periodStart}, ${invoice.periodEnd}, ${invoice.amount})
    RETURNING *
  `
  const r = rows[0]
  return {
    id: Number(r.id),
    label: r.label as string,
    periodStart: pgDateToISO(r.period_start as Date | string),
    periodEnd: pgDateToISO(r.period_end as Date | string),
    amount: Number(r.amount),
  }
}

export async function deleteAmazonFeeInvoice(id: number): Promise<void> {
  const sql = getSql()
  await ensureSchema()
  await sql`DELETE FROM amazon_fee_invoices WHERE id = ${id}`
}

export async function getGiftMappings(): Promise<import("./gift-mapping").GiftMappingsData> {
  const sql = getSql()
  await ensureSchema()
  const rows = await sql`SELECT payload FROM subscription_gift_mappings WHERE id = 1`
  if (rows.length === 0) {
    const { readJSON } = await import("./filestore")
    const seed = readJSON<import("./gift-mapping").GiftMappingsData & { _meta?: unknown }>("gift-mappings.json")
    const payload = {
      giftSkus: seed?.giftSkus || [],
      plans: seed?.plans || [],
    }
    await saveGiftMappings(payload)
    return payload
  }
  const payload = rows[0].payload as import("./gift-mapping").GiftMappingsData
  return {
    giftSkus: payload.giftSkus || [],
    plans: payload.plans || [],
  }
}

export async function saveGiftMappings(
  data: import("./gift-mapping").GiftMappingsData
): Promise<import("./gift-mapping").GiftMappingsData> {
  const sql = getSql()
  await ensureSchema()
  const payload = { giftSkus: data.giftSkus || [], plans: data.plans || [] }
  // postgres JSONValue is stricter than our domain types — serialize via JSON round-trip
  const jsonPayload = JSON.parse(JSON.stringify(payload)) as Parameters<typeof sql.json>[0]
  await sql`
    INSERT INTO subscription_gift_mappings (id, payload, updated_at)
    VALUES (1, ${sql.json(jsonPayload)}, NOW())
    ON CONFLICT (id) DO UPDATE SET payload = EXCLUDED.payload, updated_at = NOW()
  `
  return payload
}

export interface AppSettings {
  /** Share of Amazon new customers credited to Meta (0–100). */
  amazonHaloPct: number
  /** Amazon AOV used when TW amazonOrders is missing (revenue ÷ AOV). */
  amazonAov: number
  /** Fraction 0–1 of Amazon orders that are new-to-brand (Brand Analytics CLA). */
  amazonNewToBrandShare: number
  /** Natty CAC green target (default $46). */
  nattyCacTarget: number
  /** Natty CAC hard ceiling / CUT band (default $54). */
  nattyCacCeiling: number
  /** Meta nCAC CUT line (default $100). */
  metaNcacCutLine: number
}

/**
 * Keep defaults in sync with lib/blended-cac / lib/meta-spend-signal
 * (avoid static import for strip-types tests).
 * DEFAULT_AMAZON_HALO_PCT=15, DEFAULT_AMAZON_AOV=66, DEFAULT_AMAZON_NEW_TO_BRAND_SHARE=0.53
 * Natty target/ceiling $46/$54, Meta nCAC cut $100.
 *
 * get/save never overwrite an existing saved amazonHaloPct (or other fields) with
 * the default — only missing/invalid values fall back.
 */
const DEFAULT_APP_SETTINGS: AppSettings = {
  amazonHaloPct: 15,
  amazonAov: 66,
  amazonNewToBrandShare: 0.53,
  nattyCacTarget: 46,
  nattyCacCeiling: 54,
  metaNcacCutLine: 100,
}

function normalizeAppSettings(raw: Partial<AppSettings> | null | undefined): AppSettings {
  const pct = Number(raw?.amazonHaloPct)
  const aov = Number(raw?.amazonAov)
  const ntb = Number(raw?.amazonNewToBrandShare)
  const ntbFraction = Number.isFinite(ntb) ? (ntb > 1 ? ntb / 100 : ntb) : NaN
  const nattyTarget = Number(raw?.nattyCacTarget)
  const nattyCeiling = Number(raw?.nattyCacCeiling)
  const ncacCut = Number(raw?.metaNcacCutLine)
  return {
    amazonHaloPct: Number.isFinite(pct)
      ? Math.min(100, Math.max(0, pct))
      : DEFAULT_APP_SETTINGS.amazonHaloPct,
    amazonAov:
      Number.isFinite(aov) && aov > 0 ? aov : DEFAULT_APP_SETTINGS.amazonAov,
    amazonNewToBrandShare: Number.isFinite(ntbFraction)
      ? Math.min(1, Math.max(0, ntbFraction))
      : DEFAULT_APP_SETTINGS.amazonNewToBrandShare,
    nattyCacTarget:
      Number.isFinite(nattyTarget) && nattyTarget > 0
        ? nattyTarget
        : DEFAULT_APP_SETTINGS.nattyCacTarget,
    nattyCacCeiling:
      Number.isFinite(nattyCeiling) && nattyCeiling > 0
        ? nattyCeiling
        : DEFAULT_APP_SETTINGS.nattyCacCeiling,
    metaNcacCutLine:
      Number.isFinite(ncacCut) && ncacCut > 0
        ? ncacCut
        : DEFAULT_APP_SETTINGS.metaNcacCutLine,
  }
}

/** Drop undefined/null keys so a partial update cannot wipe a saved halo (or other fields). */
function definedSettingsPatch(
  data: Partial<AppSettings>
): Partial<AppSettings> {
  const patch: Partial<AppSettings> = {}
  if (data.amazonHaloPct != null) patch.amazonHaloPct = data.amazonHaloPct
  if (data.amazonAov != null) patch.amazonAov = data.amazonAov
  if (data.amazonNewToBrandShare != null) {
    patch.amazonNewToBrandShare = data.amazonNewToBrandShare
  }
  if (data.nattyCacTarget != null) patch.nattyCacTarget = data.nattyCacTarget
  if (data.nattyCacCeiling != null) patch.nattyCacCeiling = data.nattyCacCeiling
  if (data.metaNcacCutLine != null) patch.metaNcacCutLine = data.metaNcacCutLine
  return patch
}

export async function getAppSettings(): Promise<AppSettings> {
  const sql = getSql()
  await ensureSchema()
  const rows = await sql`SELECT payload FROM app_settings WHERE id = 1`
  if (rows.length === 0) {
    await saveAppSettings(DEFAULT_APP_SETTINGS)
    return { ...DEFAULT_APP_SETTINGS }
  }
  // Existing row wins: Kyle's saved halo (e.g. 15) is kept; only fill missing AOV/NTB.
  return normalizeAppSettings(rows[0].payload as Partial<AppSettings>)
}

export async function saveAppSettings(
  data: Partial<AppSettings>
): Promise<AppSettings> {
  const sql = getSql()
  await ensureSchema()
  const current = await (async () => {
    const rows = await sql`SELECT payload FROM app_settings WHERE id = 1`
    if (rows.length === 0) return { ...DEFAULT_APP_SETTINGS }
    return normalizeAppSettings(rows[0].payload as Partial<AppSettings>)
  })()
  const payload = normalizeAppSettings({ ...current, ...definedSettingsPatch(data) })
  const jsonPayload = JSON.parse(JSON.stringify(payload)) as Parameters<typeof sql.json>[0]
  await sql`
    INSERT INTO app_settings (id, payload, updated_at)
    VALUES (1, ${sql.json(jsonPayload)}, NOW())
    ON CONFLICT (id) DO UPDATE SET payload = EXCLUDED.payload, updated_at = NOW()
  `
  return payload
}
