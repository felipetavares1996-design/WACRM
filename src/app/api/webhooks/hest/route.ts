import { after, NextRequest, NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { normalizePhone } from '@/lib/whatsapp/phone-utils'
import { sendPurchaseToCapi } from '@/lib/meta/capi'

const CTWA_CLID_CUSTOM_FIELD_ID = '44de2936-04df-40d1-a6cb-3130956fb794'

function supabaseAdmin() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  )
}

export async function POST(request: NextRequest) {
  const expectedToken = process.env.HEST_WEBHOOK_TOKEN
  const providedToken =
    request.headers.get('x-webhook-token') ||
    request.headers.get('X-Webhook-Token')

  if (!expectedToken) {
    return NextResponse.json(
      { error: 'HEST_WEBHOOK_TOKEN is not configured' },
      { status: 500 }
    )
  }

  if (!providedToken || providedToken !== expectedToken) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  }

  const accountId = process.env.HEST_ACCOUNT_ID?.trim()
  if (!accountId) {
    return NextResponse.json(
      { error: 'HEST_ACCOUNT_ID is not configured' },
      { status: 500 }
    )
  }

  let payload: any
  try {
    payload = await request.json()
  } catch {
    return NextResponse.json({ error: 'invalid_json' }, { status: 400 })
  }

  const order = payload?.order ?? {}
  const customer = payload?.customer ?? {}
  const product = payload?.product ?? {}

  const status = String(order?.status ?? '').toLowerCase()
  if (status !== 'paid') {
    return NextResponse.json({ ok: true, ignored: true }, { status: 200 })
  }

  const orderId = String(order?.id ?? '').trim()
  if (!orderId) {
    return NextResponse.json({ error: 'missing_order_id' }, { status: 400 })
  }

  const customerPhone = String(customer?.phone ?? '').trim()
  const customerPhoneNormalized = normalizePhone(customerPhone)

  const supabase = supabaseAdmin()

  let contactId: string | null = null
  let ctwaClid: string | null = null

  if (customerPhoneNormalized) {
    const { data: contactRow, error: contactError } = await supabase
      .from('contacts')
      .select('id')
      .eq('account_id', accountId)
      .eq('phone_normalized', customerPhoneNormalized)
      .maybeSingle()

    if (contactError) {
      console.error('[hest-webhook] contact lookup failed', contactError)
      return NextResponse.json({ error: 'contact_lookup_failed' }, { status: 500 })
    }

    if (contactRow?.id) {
      contactId = contactRow.id

      const { data: customValueRow, error: customValueError } = await supabase
        .from('contact_custom_values')
        .select('value')
        .eq('contact_id', contactRow.id)
        .eq('custom_field_id', CTWA_CLID_CUSTOM_FIELD_ID)
        .maybeSingle()

      if (customValueError) {
        console.error('[hest-webhook] ctwa lookup failed', customValueError)
      } else if (customValueRow?.value) {
        ctwaClid = String(customValueRow.value)
      }
    }
  }

  const amountValue = order?.amount
  const amountToStore =
    amountValue == null || Number.isNaN(Number(amountValue))
      ? null
      : Number(amountValue)

  const saleRow = {
    account_id: accountId,
    order_id: orderId,
    status,
    payment_method: order?.payment_method ?? null,
    amount: amountToStore,
    currency: order?.currency ?? null,
    customer_name: customer?.name ?? null,
    customer_email: customer?.email ?? null,
    customer_phone: customerPhone || null,
    customer_phone_normalized: customerPhoneNormalized || null,
    product_name: product?.name ?? null,
    contact_id: contactId,
    ctwa_clid: ctwaClid,
    raw_payload: payload,
  }

  const { error: upsertError } = await supabase
    .from('sales')
    .upsert(saleRow, { onConflict: 'account_id,order_id' })

  if (upsertError) {
    console.error('[hest-webhook] sales upsert failed', upsertError)
    return NextResponse.json({ error: 'sales_save_failed' }, { status: 500 })
  }

  after(async () => {
    try {
      const firstName = String(customer?.name ?? '').trim().split(/\s+/)[0] || undefined
      const valueInReais = Number(order?.amount) / 100

      await sendPurchaseToCapi({
        orderId,
        value: Number.isFinite(valueInReais) ? valueInReais : 0,
        currency: String(order?.currency ?? 'BRL'),
        email: customer?.email ?? undefined,
        phone: customer?.phone ?? undefined,
        cpf: customer?.document ?? undefined,
        firstName,
        ctwaClid: ctwaClid ?? undefined,
      })
    } catch (e) {
      console.error('[HEST->CAPI] Falha ao enviar Purchase:', e)
    }
  })

  return NextResponse.json(
    {
      ok: true,
      order_id: orderId,
      contact_id: contactId,
      ctwa_clid: ctwaClid,
      inserted_or_updated: true,
    },
    { status: 200 }
  )
}
