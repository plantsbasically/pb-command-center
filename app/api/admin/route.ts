import { NextRequest, NextResponse } from "next/server"
import { getBasicAuthHeader, authHeaders } from "@/lib/auth"
import { getCogsVariants, saveCogsVariants, getFixedCosts, saveFixedCosts, addFulfillmentInvoice, deleteFulfillmentInvoice, getFulfillmentInvoices, addAmazonFeeInvoice, deleteAmazonFeeInvoice, getAmazonFeeInvoices, getGiftMappings, saveGiftMappings, getAppSettings, saveAppSettings } from "@/lib/db"

function checkAuth(req: NextRequest) {
  const auth = getBasicAuthHeader(req.headers.get("authorization"))
  if (!auth?.valid) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: authHeaders() })
  }
  return null
}

// GET — fetch all active Shopify product variants for COGS sync
export async function GET(req: NextRequest) {
  const authError = checkAuth(req)
  if (authError) return authError

  try {
    const { fetchProducts } = await import("@/lib/shopify")
    const products = await fetchProducts()
    return NextResponse.json({ ok: true, products })
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 })
  }
}

export async function PUT(req: NextRequest) {
  const authError = checkAuth(req)
  if (authError) return authError

  try {
    const body = await req.json()
    const { action, data } = body

    if (action === "updateCOGS") {
      const variants = data.variants.map((v: any) => ({
        ...v,
        totalCost: v.totalCost ?? v.lineItems.reduce((s: number, i: any) => s + i.cost * i.quantity, 0),
      }))
      await saveCogsVariants(variants)
      const updated = await getCogsVariants()
      return NextResponse.json({ ok: true, data: { variants: updated } })
    }

    // Explicit TW COGS push — only triggered by the "Push to Triple Whale" button.
    // Only pushes variants with totalCost > 0 so existing TW costs are never zeroed out.
    if (action === "pushCOGSToTW") {
      const { getCogsVariants: fetchVariants } = await import("@/lib/db")
      const { pushCOGSToTW } = await import("@/lib/triplewhale")
      const variants = await fetchVariants()
      const twSync = await pushCOGSToTW(variants.filter(v => v.totalCost > 0))
      return NextResponse.json({ ok: true, twSync })
    }

    if (action === "updateFixedCosts") {
      await saveFixedCosts(data.lineItems)
      const updated = await getFixedCosts()
      return NextResponse.json({ ok: true, data: updated })
    }

    if (action === "addFulfillmentInvoice") {
      const invoice = await addFulfillmentInvoice(data)
      const all = await getFulfillmentInvoices()
      return NextResponse.json({ ok: true, invoice, all })
    }

    if (action === "deleteFulfillmentInvoice") {
      await deleteFulfillmentInvoice(data.id)
      const all = await getFulfillmentInvoices()
      return NextResponse.json({ ok: true, all })
    }

    if (action === "addAmazonFeeInvoice") {
      const invoice = await addAmazonFeeInvoice(data)
      const all = await getAmazonFeeInvoices()
      return NextResponse.json({ ok: true, invoice, all })
    }

    if (action === "deleteAmazonFeeInvoice") {
      await deleteAmazonFeeInvoice(data.id)
      const all = await getAmazonFeeInvoices()
      return NextResponse.json({ ok: true, all })
    }

    if (action === "getGiftMappings") {
      const mappings = await getGiftMappings()
      return NextResponse.json({ ok: true, data: mappings })
    }

    if (action === "updateGiftMappings") {
      const saved = await saveGiftMappings({
        giftSkus: data.giftSkus || [],
        plans: data.plans || [],
      })
      return NextResponse.json({ ok: true, data: saved })
    }

    if (action === "getAppSettings") {
      const settings = await getAppSettings()
      return NextResponse.json({ ok: true, data: settings })
    }

    if (action === "updateAppSettings") {
      // Only forward defined fields — omit keys so saveAppSettings keeps
      // any already-saved halo / AOV / NTB / signal thresholds
      // (e.g. Kyle's live 15% halo).
      const patch: {
        amazonHaloPct?: number
        amazonAov?: number
        amazonNewToBrandShare?: number
        nattyCacTarget?: number
        nattyCacCeiling?: number
        metaNcacCutLine?: number
      } = {}
      if (data.amazonHaloPct != null) patch.amazonHaloPct = data.amazonHaloPct
      if (data.amazonAov != null) patch.amazonAov = data.amazonAov
      if (data.amazonNewToBrandShare != null) {
        patch.amazonNewToBrandShare = data.amazonNewToBrandShare
      }
      if (data.nattyCacTarget != null) patch.nattyCacTarget = data.nattyCacTarget
      if (data.nattyCacCeiling != null) patch.nattyCacCeiling = data.nattyCacCeiling
      if (data.metaNcacCutLine != null) patch.metaNcacCutLine = data.metaNcacCutLine
      const saved = await saveAppSettings(patch)
      return NextResponse.json({ ok: true, data: saved })
    }

    return NextResponse.json({ error: "Unknown action" }, { status: 400 })
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 })
  }
}
