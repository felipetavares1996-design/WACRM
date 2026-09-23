import { NextResponse } from 'next/server'
import { cookies } from 'next/headers'
import { createClient } from '@/lib/supabase/server'
import { createClient as createAdminClient } from '@supabase/supabase-js'
import { encrypt } from '@/lib/whatsapp/encryption'
import { subscribeWabaToApp, verifyPhoneNumber } from '@/lib/whatsapp/meta-api'
import { createOAuthState, isAllowedOAuthOrigin, isPhoneNumberAvailable, resolveSignupSelection, verifyOAuthState } from '@/lib/whatsapp/oauth-security'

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
const OAUTH_STATE_COOKIE = 'wacrm_whatsapp_oauth_state'

export async function GET(request: Request) {
  const supabase = await createClient()
  const { data: { user }, error } = await supabase.auth.getUser()
  if (error || !user || !isAllowedOAuthOrigin(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const secret = process.env.ENCRYPTION_KEY
  if (!secret) return NextResponse.json({ error: 'OAuth is not configured' }, { status: 500 })
  const accountId = await resolveAccountId(supabase, user.id)
  if (!accountId) return NextResponse.json({ error: 'Your profile is not linked to an account.' }, { status: 403 })
  const state = createOAuthState(accountId, secret)
  const response = NextResponse.json({ state })
  response.cookies.set(OAUTH_STATE_COOKIE, state, {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/api/whatsapp/oauth',
    maxAge: 600,
  })
  return response
}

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
    if (!isAllowedOAuthOrigin(request) || request.headers.get('x-wacrm-oauth') !== '1') {
      return NextResponse.json({ error: 'Invalid OAuth request origin' }, { status: 403 })
    }

    const cookieStore = await cookies()
    const expectedState = cookieStore.get(OAUTH_STATE_COOKIE)?.value
    const body = await request.json()
    const { code, state, waba_id: wabaIdFromClient, phone_number_id: phoneIdFromClient, waba_ids: wabaIdsFromClient } = body as {
      code?: string; state?: string; waba_id?: string; phone_number_id?: string; waba_ids?: string[]
    }
    const encryptionKey = process.env.ENCRYPTION_KEY
    if (!expectedState || !state || !encryptionKey || expectedState !== state || !verifyOAuthState(state, accountId, encryptionKey)) {
      return NextResponse.json({ error: 'Invalid or expired OAuth state' }, { status: 403 })
    }
    const selection = resolveSignupSelection({ wabaId: wabaIdFromClient, phoneNumberId: phoneIdFromClient, wabaIds: wabaIdsFromClient })
    if (!code) {
      return NextResponse.json({ error: 'code is required' }, { status: 400 })
    }
    if (!selection) {
      return NextResponse.json({ error: 'Select exactly one WABA and phone number' }, { status: 400 })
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
    const tokenData: { access_token?: string; error?: { message?: string } } = await tokenRes.json()
    if (!tokenRes.ok || !tokenData.access_token) {
      const msg = tokenData.error?.message ?? `Token exchange failed (HTTP ${tokenRes.status})`
      console.error('[whatsapp/oauth] Token exchange failed:', msg)
      return NextResponse.json({ error: msg }, { status: 400 })
    }
    const accessToken: string = tokenData.access_token

    const response = await finishOAuth(supabase, accountId, user.id, accessToken, selection.wabaId, selection.phoneNumberId)
    response.cookies.delete(OAUTH_STATE_COOKIE)
    return response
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
  wabaId: string,
  phoneNumberId: string
): Promise<NextResponse> {
  const phonesRes = await fetch(`${META_API_BASE}/${wabaId}/phone_numbers?fields=id,display_phone_number,verified_name`, { headers: { Authorization: `Bearer ${accessToken}` } })
  const phonesData: { data?: Array<{ id: string; display_phone_number?: string; verified_name?: string }> } = await phonesRes.json()
  const selectedPhone = phonesData.data?.find((phone) => phone.id === phoneNumberId)
  if (!phonesRes.ok || !selectedPhone) {
    return NextResponse.json({ error: 'The selected WABA or phone number is not authorized for this session' }, { status: 403 })
  }

  // Phone display info (non-fatal)
  let phoneInfo: { id: string; display_phone_number?: string; verified_name?: string } = selectedPhone
  try {
    phoneInfo = await verifyPhoneNumber({ phoneNumberId, accessToken })
  } catch (err) {
    console.warn('[whatsapp/oauth] Phone info (non-fatal):', err)
  }

  // Subscribe WABA webhooks. A failed subscription is recoverable, but the
  // tenant must remain non-operational until it succeeds.
  let subscribedAppsAt: string | null = null
  let subscriptionError: string | null = null
  try {
    await subscribeWabaToApp({ wabaId, accessToken })
    subscribedAppsAt = new Date().toISOString()
  } catch (err) {
    subscriptionError = err instanceof Error ? err.message : 'Webhook subscription failed'
    console.warn('[whatsapp/oauth] subscribed_apps failed:', subscriptionError)
  }

  // Cross-account conflict check via service role
  const { data: conflict } = await supabaseAdmin()
    .from('whatsapp_config')
    .select('account_id')
    .eq('phone_number_id', phoneNumberId)
    .maybeSingle()
  if (!isPhoneNumberAvailable(conflict?.account_id, accountId)) {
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
    status: subscriptionError ? 'disconnected' : 'connected',
    connected_at: subscriptionError ? null : new Date().toISOString(),
    subscribed_apps_at: subscribedAppsAt,
    registered_at: null,
    last_registration_error: subscriptionError,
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
    authorization_status: 'authorized',
    webhook_status: subscriptionError ? 'error' : 'subscribed',
    registration_status: 'pending',
    operational: false,
    error: subscriptionError,
  })
}
