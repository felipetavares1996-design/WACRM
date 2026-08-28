import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createClient as createAdminClient } from '@supabase/supabase-js'
import { encrypt } from '@/lib/whatsapp/encryption'
import { subscribeWabaToApp, verifyPhoneNumber } from '@/lib/whatsapp/meta-api'

/**
 * POST /api/whatsapp/oauth
 *
 * Server-side leg of the Meta Embedded Signup (v4) flow.
 * Body: { code: string, waba_id?: string, phone_number_id?: string }
 *
 * Steps: exchange code → token, resolve WABA/phone IDs, subscribe
 * WABA webhooks, encrypt + upsert into whatsapp_config.
 */

const META_API_BASE = 'https://graph.facebook.com/v21.0'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let _adminClient: any = null
function supabaseAdmin() {
  if (!_adminClient) {
    _adminClient = createAdminClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!
    )
  }
  return _adminClient
}

async function resolveAccountId(
  supabase: Awaited<ReturnType<typeof createClient>>,
  userId: string
): Promise<string | null> {
  const { data, error } = await supabase
    .from('profiles')
    .select('account_id')
    .eq('user_id', userId)
    .maybeSingle()
  if (error || !data?.account_id) return null
  return data.account_id as string
}

export async function POST(request: Request) {
  try {
    // ── Auth ───────────────────────────────────────────────────────────────
    const supabase = await createClient()
    const { data: { user }, error: authError } = await supabase.auth.getUser()
    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }
    const accountId = await resolveAccountId(supabase, user.id)
    if (!accountId) {
      return NextResponse.json(
        { error: 'Your profile is not linked to an account.' },
        { status: 403 }
      )
    }

    // ── Parse body ─────────────────────────────────────────────────────────
    const body = await request.json()
    const { code, waba_id: wabaIdFromClient, phone_number_id: phoneIdFromClient } =
      body as { code?: string; waba_id?: string; phone_number_id?: string }
    if (!code) {
      return NextResponse.json({ error: 'code is required' }, { status: 400 })
    }

    const appId = process.env.NEXT_PUBLIC_META_APP_ID
    const appSecret = process.env.META_APP_SECRET
    if (!appId || !appSecret) {
      console.error('[whatsapp/oauth] NEXT_PUBLIC_META_APP_ID or META_APP_SECRET missing')
      return NextResponse.json(
        { error: 'OAuth not configured. Set NEXT_PUBLIC_META_APP_ID and META_APP_SECRET.' },
        { status: 500 }
      )
    }

    // ── Step 1: Exchange code → access token (code has 30 s TTL) ──────────
    const tokenUrl = new URL(`${META_API_BASE}/oauth/access_token`)
    tokenUrl.searchParams.set('client_id', appId)
    tokenUrl.searchParams.set('client_secret', appSecret)
    tokenUrl.searchParams.set('code', code)
    const tokenRes = await fetch(tokenUrl.toString())
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const tokenData: any = await tokenRes.json()
    if (!tokenRes.ok || !tokenData.access_token) {
      const msg = tokenData?.error?.message ?? `Token exchange failed (HTTP ${tokenRes.status})`
      console.error('[whatsapp/oauth] Token exchange failed:', tokenData)
      return NextResponse.json({ error: msg }, { status: 400 })
    }
    const accessToken: string = tokenData.access_token

    return await finishOAuth(supabase, accountId, user.id, accessToken, wabaIdFromClient, phoneIdFromClient)
  } catch (error) {
    console.error('[whatsapp/oauth] Unexpected error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}

// ── Helper: steps 2-8 (resolve IDs, subscribe, persist) ──────────────────────
async function finishOAuth(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  accountId: string,
  userId: string,
  accessToken: string,
  wabaIdFromClient: string | undefined,
  phoneIdFromClient: string | undefined
): Promise<NextResponse> {
  // Resolve WABA ID
  let wabaId: string | undefined = wabaIdFromClient
  if (!wabaId) {
    const wabaRes = await fetch(
      `${META_API_BASE}/me/businesses?fields=whatsapp_business_accounts{id}&access_token=${encodeURIComponent(accessToken)}`
    )
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const wabaData: any = await wabaRes.json()
    wabaId = wabaData?.data?.[0]?.whatsapp_business_accounts?.data?.[0]?.id
  }
  if (!wabaId) {
    return NextResponse.json(
      { error: 'Could not determine WABA ID. Ensure whatsapp_business_management permission is granted.' },
      { status: 400 }
    )
  }

  // Resolve phone_number_id
  let phoneNumberId: string | undefined = phoneIdFromClient
  if (!phoneNumberId) {
    const phonesRes = await fetch(
      `${META_API_BASE}/${wabaId}/phone_numbers?fields=id,display_phone_number,verified_name&access_token=${encodeURIComponent(accessToken)}`
    )
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const phonesData: any = await phonesRes.json()
    phoneNumberId = phonesData?.data?.[0]?.id
  }
  if (!phoneNumberId) {
    return NextResponse.json(
      { error: 'Could not determine Phone Number ID. Register a number under the WABA first.' },
      { status: 400 }
    )
  }

  // Phone display info (non-fatal)
  let phoneInfo: { id: string; display_phone_number?: string; verified_name?: string } =
    { id: phoneNumberId }
  try {
    phoneInfo = await verifyPhoneNumber({ phoneNumberId, accessToken })
  } catch (err) {
    console.warn('[whatsapp/oauth] Phone info (non-fatal):', err)
  }

  // Subscribe WABA webhooks (non-fatal)
  let subscribedAppsAt: string | null = null
  try {
    await subscribeWabaToApp({ wabaId, accessToken })
    subscribedAppsAt = new Date().toISOString()
  } catch (err) {
    console.warn('[whatsapp/oauth] subscribed_apps (non-fatal):', err)
  }

  // Cross-account conflict check via service role
  const { data: conflict } = await supabaseAdmin()
    .from('whatsapp_config')
    .select('account_id')
    .eq('phone_number_id', phoneNumberId)
    .maybeSingle()
  if (conflict && conflict.account_id !== accountId) {
    return NextResponse.json(
      { error: 'This phone number is already connected to another account.' },
      { status: 409 }
    )
  }

  // Existing row for this account?
  const { data: existingRow } = await supabase
    .from('whatsapp_config')
    .select('id')
    .eq('account_id', accountId)
    .maybeSingle()

  const encryptedAccessToken = encrypt(accessToken)
  // Do NOT overwrite verify_token — keep any value set via the seed script
  // or manual form so the Meta webhook verification keeps passing.
  const oauthFields = {
    phone_number_id: phoneNumberId,
    waba_id: wabaId,
    access_token: encryptedAccessToken,
    status: 'connected',
    connected_at: new Date().toISOString(),
    subscribed_apps_at: subscribedAppsAt,
    registered_at: null,
    last_registration_error: null,
    updated_at: new Date().toISOString(),
  }

  if (existingRow) {
    const { error: updateError } = await supabase
      .from('whatsapp_config')
      .update(oauthFields)
      .eq('account_id', accountId)
    if (updateError) {
      console.error('[whatsapp/oauth] Update failed:', updateError)
      return NextResponse.json({ error: 'Failed to save configuration' }, { status: 500 })
    }
  } else {
    const { error: insertError } = await supabase
      .from('whatsapp_config')
      .insert({ account_id: accountId, user_id: userId, ...oauthFields })
    if (insertError) {
      console.error('[whatsapp/oauth] Insert failed:', insertError)
      return NextResponse.json({ error: 'Failed to save configuration' }, { status: 500 })
    }
  }

  return NextResponse.json({
    success: true,
    phone_info: phoneInfo,
    waba_id: wabaId,
    // The "Not registered" banner in the UI prompts the user to add their
    // 2FA PIN in the credentials form and click Save Configuration.
    registration_skipped: true,
  })
}
