import { NextResponse } from 'next/server'
import { cookies } from 'next/headers'
import { createClient } from '@/lib/supabase/server'
import { createClient as createAdminClient } from '@supabase/supabase-js'
import { encrypt } from '@/lib/whatsapp/encryption'
import { subscribeWabaToApp, verifyPhoneNumber } from '@/lib/whatsapp/meta-api'
import { createOAuthState, isAllowedOAuthOrigin, isPhoneNumberAvailable, resolveSignupSelection, verifyOAuthState } from '@/lib/whatsapp/oauth-security'
import { canManageWhatsApp, resolveWhatsAppActor } from '@/lib/whatsapp/access'

/**
 * GET/POST /api/whatsapp/oauth
 *
 * Server-side leg of the Meta Embedded Signup (v4) flow.
 * GET  — authenticate + authorise → issue CSRF state cookie
 * POST — verify state, exchange code → token, validate assets, persist.
 *
 * Security: requires admin role; state is HMAC-bound to tenant;
 * cookie is consumed on first use; assets validated server-side.
 * No tokens/codes/secrets are written to logs.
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
  const actor = await resolveWhatsAppActor(supabase, user.id)
  if (!actor) return NextResponse.json({ error: 'Your profile is not linked to an account.' }, { status: 403 })
  if (!canManageWhatsApp(actor)) return NextResponse.json({ error: 'Administrator permission required.' }, { status: 403 })
  const state = createOAuthState(actor.accountId, secret)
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


export async function POST(request: Request) {
  try {
    // ── Auth ───────────────────────────────────────────────────────────────
    const supabase = await createClient()
    const { data: { user }, error: authError } = await supabase.auth.getUser()
    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }
    const actor = await resolveWhatsAppActor(supabase, user.id)
    if (!actor) {
      return NextResponse.json(
        { error: 'Your profile is not linked to an account.' },
        { status: 403 }
      )
    }
    if (!canManageWhatsApp(actor)) {
      return NextResponse.json({ error: 'Administrator permission required.' }, { status: 403 })
    }
    const accountId = actor.accountId
    const userId = user.id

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

    // ── Pre-flight: DB conflict checks BEFORE touching Meta ───────────────
    // This ensures we never exchange a code or subscribe a WABA when the
    // outcome is already determined to be a conflict. Preserves existing
    // connections and avoids wasting the 30 s code TTL.
    const { data: existingConfig } = await supabase
      .from('whatsapp_config')
      .select('id, phone_number_id, registered_at')
      .eq('account_id', accountId)
      .maybeSingle()

    if (existingConfig && existingConfig.phone_number_id !== selection.phoneNumberId) {
      return NextResponse.json(
        { error: 'This account already has a WhatsApp number connected. Disconnect it before choosing another.' },
        { status: 409 }
      )
    }

    const { data: phoneConflict } = await supabaseAdmin()
      .from('whatsapp_config')
      .select('account_id')
      .eq('phone_number_id', selection.phoneNumberId)
      .maybeSingle()
    if (!isPhoneNumberAvailable(phoneConflict?.account_id, accountId)) {
      return NextResponse.json(
        { error: 'This phone number is already connected to another account.' },
        { status: 409 }
      )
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
      // Do NOT log the code — it's a secret credential.
      console.error('[whatsapp/oauth] Token exchange failed (status:', tokenRes.status, ')')
      return NextResponse.json({ error: msg }, { status: 400 })
    }
    const accessToken: string = tokenData.access_token

    const response = await finishOAuth(supabase, accountId, userId, accessToken, selection.wabaId, selection.phoneNumberId, existingConfig)
    response.cookies.delete(OAUTH_STATE_COOKIE)
    return response
  } catch (error) {
    console.error('[whatsapp/oauth] Unexpected error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}

// ── Helper: Meta API steps + persist ─────────────────────────────────────────
// Pre-flight conflict checks are performed in POST before calling this.
// `preCheckedExistingRow` is the config row fetched during pre-flight.
async function finishOAuth(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  accountId: string,
  userId: string,
  accessToken: string,
  wabaId: string,
  phoneNumberId: string,
  preCheckedExistingRow: { id: string; phone_number_id: string; registered_at: string | null } | null
): Promise<NextResponse> {
  const existingRow = preCheckedExistingRow

  // ── Step 2: Validate WABA ownership server-side ───────────────────────
  const phonesRes = await fetch(`${META_API_BASE}/${wabaId}/phone_numbers?fields=id,display_phone_number,verified_name`, { headers: { Authorization: `Bearer ${accessToken}` } })
  const phonesData: { data?: Array<{ id: string; display_phone_number?: string; verified_name?: string }> } = await phonesRes.json()
  const selectedPhone = phonesData.data?.find((phone) => phone.id === phoneNumberId)
  if (!phonesRes.ok || !selectedPhone) {
    return NextResponse.json({ error: 'The selected WABA or phone number is not authorized for this session' }, { status: 403 })
  }

  // ── Step 3: Verify phone metadata (fatal) ────────────────────────────
  let phoneInfo: { id: string; display_phone_number?: string; verified_name?: string } = selectedPhone
  try {
    phoneInfo = await verifyPhoneNumber({ phoneNumberId, accessToken })
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Phone verification failed'
    console.warn('[whatsapp/oauth] Phone verification failed:', message)
    return NextResponse.json({ error: 'The selected phone number could not be verified by Meta.' }, { status: 502 })
  }

  // ── Step 4: Subscribe WABA to app webhooks (fatal) ───────────────────
  let subscribedAppsAt: string | null = null
  try {
    await subscribeWabaToApp({ wabaId, accessToken })
    subscribedAppsAt = new Date().toISOString()
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Webhook subscription failed'
    console.warn('[whatsapp/oauth] subscribed_apps failed:', message)
    return NextResponse.json({ error: 'Meta did not accept the webhook subscription. Try again later.' }, { status: 502 })
  }

  // ── Step 5: Persist ──────────────────────────────────────────────────
  const encryptedAccessToken = encrypt(accessToken)
  // Do NOT overwrite verify_token — keep any value set via the seed script
  // or manual form so the Meta webhook verification keeps passing.
  // Preserve registered_at so UI does not regress after a re-auth.
  const oauthFields = {
    phone_number_id: phoneNumberId,
    waba_id: wabaId,
    access_token: encryptedAccessToken,
    status: existingRow?.registered_at ? 'connected' : 'disconnected',
    connected_at: existingRow?.registered_at ? new Date().toISOString() : null,
    subscribed_apps_at: subscribedAppsAt,
    registered_at: existingRow?.registered_at ?? null,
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
    authorization_status: 'authorized',
    webhook_status: 'subscribed',
    registration_status: existingRow?.registered_at ? 'registered' : 'pending',
    operational: Boolean(existingRow?.registered_at),
  })
}
