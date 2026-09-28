/**
 * Integration tests for GET/POST /api/whatsapp/oauth
 *
 * Covers the security requirements from the onboarding spec:
 *   - Unauthenticated / non-admin requests are rejected before any Meta call.
 *   - State absent, tampered, cross-tenant → 403, no Meta call.
 *   - Cross-tenant phone conflicts → 409, no Meta call.
 *   - WABA/phone not in authorisation → 403.
 *   - Token exchange failure → 400.
 *   - Webhook subscription failure → 502.
 *   - Visual status is consistent with DB registration state.
 *   - Existing registered connection is preserved on re-auth of same number.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createOAuthState, verifyOAuthState } from '@/lib/whatsapp/oauth-security'

// ── Fixtures ──────────────────────────────────────────────────────────────────
const ACCOUNT_ID = 'acct-123'
const USER_ID = 'user-abc'
const WABA_ID = 'waba-456'
const PHONE_ID = 'phone-789'
const ACCESS_TOKEN = 'meta-access-token-test'
const VALID_CODE = 'meta-code-xyz'
const ENCRYPTION_KEY = process.env.ENCRYPTION_KEY!

// ── State shared between tests ────────────────────────────────────────────────
const metaCalls: string[] = []
let mockUser: { id: string } | null = { id: USER_ID }
let mockProfileRow: { account_id: string; account_role: string } | null = {
  account_id: ACCOUNT_ID,
  account_role: 'owner',
}
let mockExistingConfig: { id: string; phone_number_id: string; registered_at: string | null } | null = null
let mockAdminConflict: { account_id: string } | null = null
let tokenExchangeOk = true
let phoneListHasPhone = true
let verifyPhoneFails = false
let subscribeWabaFails = false
let cookieStore: Map<string, string> = new Map()

// ── Module mocks ──────────────────────────────────────────────────────────────

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    auth: {
      getUser: vi.fn(async () => ({
        data: { user: mockUser },
        error: mockUser ? null : new Error('no session'),
      })),
    },
    from: vi.fn((table: string) => {
      if (table === 'profiles') {
        return {
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          maybeSingle: vi.fn(async () => ({ data: mockProfileRow, error: null })),
        }
      }
      if (table === 'whatsapp_config') {
        return {
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          maybeSingle: vi.fn(async () => ({ data: mockExistingConfig, error: null })),
          update: vi.fn(() => ({ eq: vi.fn(async () => ({ error: null })) })),
          insert: vi.fn(async () => ({ error: null })),
        }
      }
      return {
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        maybeSingle: vi.fn(async () => ({ data: null, error: null })),
      }
    }),
  })),
}))

vi.mock('@supabase/supabase-js', () => ({
  createClient: vi.fn(() => ({
    from: vi.fn((table: string) => {
      if (table === 'whatsapp_config') {
        return {
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          maybeSingle: vi.fn(async () => ({ data: mockAdminConflict, error: null })),
        }
      }
      return {
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        maybeSingle: vi.fn(async () => ({ data: null, error: null })),
      }
    }),
  })),
}))

vi.mock('next/headers', () => ({
  cookies: vi.fn(async () => ({
    get: (name: string) => {
      const val = cookieStore.get(name)
      return val ? { value: val } : undefined
    },
  })),
}))

vi.mock('@/lib/whatsapp/meta-api', () => ({
  verifyPhoneNumber: vi.fn(async ({ phoneNumberId }: { phoneNumberId: string }) => {
    metaCalls.push('verifyPhone')
    if (verifyPhoneFails) throw new Error('Meta: phone not found')
    return { id: phoneNumberId, display_phone_number: '+1 555', verified_name: 'TestBiz' }
  }),
  subscribeWabaToApp: vi.fn(async () => {
    metaCalls.push('subscribeWaba')
    if (subscribeWabaFails) throw new Error('Meta: subscription failed')
  }),
}))

vi.mock('@/lib/whatsapp/encryption', () => ({
  encrypt: vi.fn((t: string) => `enc:${t}`),
  decrypt: vi.fn((t: string) => t.replace('enc:', '')),
}))

// ── Fetch mock ────────────────────────────────────────────────────────────────

function setupFetch() {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  global.fetch = vi.fn(async (url: any) => {
    const u = (url as string | URL).toString()
    if (u.includes('/oauth/access_token')) {
      metaCalls.push('tokenExchange')
      if (!tokenExchangeOk) {
        return { ok: false, status: 400, json: async () => ({ error: { message: 'Invalid verification code' } }) } as Response
      }
      return { ok: true, status: 200, json: async () => ({ access_token: ACCESS_TOKEN }) } as Response
    }
    if (u.includes('/phone_numbers')) {
      metaCalls.push('phoneList')
      const phones = phoneListHasPhone
        ? [{ id: PHONE_ID, display_phone_number: '+1 555', verified_name: 'TestBiz' }]
        : []
      return { ok: true, status: 200, json: async () => ({ data: phones }) } as Response
    }
    return { ok: false, status: 404, json: async () => ({}) } as Response
  })
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function get(headers: Record<string, string> = {}) {
  return new Request('https://crm.example/api/whatsapp/oauth', {
    method: 'GET',
    headers: { origin: 'https://crm.example', ...headers },
  })
}

function post(body: object, extraHeaders: Record<string, string> = {}) {
  return new Request('https://crm.example/api/whatsapp/oauth', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', origin: 'https://crm.example', 'x-wacrm-oauth': '1', ...extraHeaders },
    body: JSON.stringify(body),
  })
}

function validState() { return createOAuthState(ACCOUNT_ID, ENCRYPTION_KEY) }
function putState(s: string) { cookieStore.set('wacrm_whatsapp_oauth_state', s) }

function resetDefaults() {
  metaCalls.length = 0
  cookieStore = new Map()
  mockUser = { id: USER_ID }
  mockProfileRow = { account_id: ACCOUNT_ID, account_role: 'owner' }
  mockExistingConfig = null
  mockAdminConflict = null
  tokenExchangeOk = true
  phoneListHasPhone = true
  verifyPhoneFails = false
  subscribeWabaFails = false
  setupFetch()
}

// ── GET tests ─────────────────────────────────────────────────────────────────

describe('GET /api/whatsapp/oauth', () => {
  beforeEach(resetDefaults)

  it('401 for unauthenticated — no Meta call', async () => {
    mockUser = null
    const { GET } = await import('./route')
    const res = await GET(get())
    expect(res.status).toBe(401)
    expect(metaCalls).toHaveLength(0)
  })

  it('403 for agent role — no Meta call', async () => {
    mockProfileRow = { account_id: ACCOUNT_ID, account_role: 'agent' }
    const { GET } = await import('./route')
    const res = await GET(get())
    expect(res.status).toBe(403)
    expect(metaCalls).toHaveLength(0)
  })

  it('403 for viewer role — no Meta call', async () => {
    mockProfileRow = { account_id: ACCOUNT_ID, account_role: 'viewer' }
    const { GET } = await import('./route')
    const res = await GET(get())
    expect(res.status).toBe(403)
    expect(metaCalls).toHaveLength(0)
  })

  it('issues state bound to tenant for owner, no Meta call', async () => {
    const { GET } = await import('./route')
    const res = await GET(get())
    expect(res.status).toBe(200)
    const body = await res.json() as { state?: string }
    expect(body.state).toBeTruthy()
    expect(verifyOAuthState(body.state!, ACCOUNT_ID, ENCRYPTION_KEY)).toBe(true)
    expect(verifyOAuthState(body.state!, 'other-account', ENCRYPTION_KEY)).toBe(false)
    expect(metaCalls).toHaveLength(0)
  })

  it('401 for cross-origin GET — no Meta call', async () => {
    const { GET } = await import('./route')
    const res = await GET(get({ origin: 'https://attacker.example' }))
    expect(res.status).toBe(401)
    expect(metaCalls).toHaveLength(0)
  })
})

// ── POST tests ────────────────────────────────────────────────────────────────

describe('POST /api/whatsapp/oauth', () => {
  beforeEach(resetDefaults)

  it('401 for unauthenticated — no Meta call', async () => {
    mockUser = null
    const state = validState(); putState(state)
    const { POST } = await import('./route')
    const res = await POST(post({ code: VALID_CODE, state, waba_id: WABA_ID, phone_number_id: PHONE_ID }))
    expect(res.status).toBe(401)
    expect(metaCalls).toHaveLength(0)
  })

  it('403 for agent role — no Meta call', async () => {
    mockProfileRow = { account_id: ACCOUNT_ID, account_role: 'agent' }
    const state = validState(); putState(state)
    const { POST } = await import('./route')
    const res = await POST(post({ code: VALID_CODE, state, waba_id: WABA_ID, phone_number_id: PHONE_ID }))
    expect(res.status).toBe(403)
    expect(metaCalls).toHaveLength(0)
  })

  it('403 when state cookie is absent (replay / no prior GET)', async () => {
    const state = validState() // NOT put in cookie
    const { POST } = await import('./route')
    const res = await POST(post({ code: VALID_CODE, state, waba_id: WABA_ID, phone_number_id: PHONE_ID }))
    expect(res.status).toBe(403)
    expect(metaCalls).toHaveLength(0)
  })

  it('403 when state HMAC is tampered', async () => {
    const state = validState(); putState(state)
    const parts = state.split('.')
    parts[2] = parts[2].replace(/.$/, parts[2].endsWith('a') ? 'b' : 'a')
    const { POST } = await import('./route')
    const res = await POST(post({ code: VALID_CODE, state: parts.join('.'), waba_id: WABA_ID, phone_number_id: PHONE_ID }))
    expect(res.status).toBe(403)
    expect(metaCalls).toHaveLength(0)
  })

  it('403 when state belongs to different tenant (cross-tenant swap)', async () => {
    const stateB = createOAuthState('account-B', ENCRYPTION_KEY)
    putState(stateB) // stored for account-B
    const { POST } = await import('./route')
    // Actor is ACCOUNT_ID (account-A) — verifyOAuthState will fail
    const res = await POST(post({ code: VALID_CODE, state: stateB, waba_id: WABA_ID, phone_number_id: PHONE_ID }))
    expect(res.status).toBe(403)
    expect(metaCalls).toHaveLength(0)
  })

  it('403 on missing x-wacrm-oauth header (CSRF guard)', async () => {
    const state = validState(); putState(state)
    const { POST } = await import('./route')
    const req = new Request('https://crm.example/api/whatsapp/oauth', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', origin: 'https://crm.example' },
      body: JSON.stringify({ code: VALID_CODE, state, waba_id: WABA_ID, phone_number_id: PHONE_ID }),
    })
    const res = await POST(req)
    expect(res.status).toBe(403)
    expect(metaCalls).toHaveLength(0)
  })

  it('400 when code is missing', async () => {
    const state = validState(); putState(state)
    const { POST } = await import('./route')
    const res = await POST(post({ state, waba_id: WABA_ID, phone_number_id: PHONE_ID }))
    expect(res.status).toBe(400)
    expect(metaCalls).toHaveLength(0)
  })

  it('400 when phone_number_id is missing', async () => {
    const state = validState(); putState(state)
    const { POST } = await import('./route')
    const res = await POST(post({ code: VALID_CODE, state, waba_id: WABA_ID }))
    expect(res.status).toBe(400)
    expect(metaCalls).toHaveLength(0)
  })

  it('400 when waba_ids is ambiguous (multiple WABAs selected)', async () => {
    const state = validState(); putState(state)
    const { POST } = await import('./route')
    const res = await POST(post({ code: VALID_CODE, state, waba_id: WABA_ID, phone_number_id: PHONE_ID, waba_ids: [WABA_ID, 'waba-other'] }))
    expect(res.status).toBe(400)
    expect(metaCalls).toHaveLength(0)
  })

  it('409 when account already has different number — no Meta call', async () => {
    mockExistingConfig = { id: 'cfg-1', phone_number_id: 'phone-OTHER', registered_at: null }
    const state = validState(); putState(state)
    const { POST } = await import('./route')
    const res = await POST(post({ code: VALID_CODE, state, waba_id: WABA_ID, phone_number_id: PHONE_ID }))
    expect(res.status).toBe(409)
    expect(metaCalls).toHaveLength(0)
  })

  it('409 when phone claimed by another tenant — no Meta call', async () => {
    mockAdminConflict = { account_id: 'other-account' }
    const state = validState(); putState(state)
    const { POST } = await import('./route')
    const res = await POST(post({ code: VALID_CODE, state, waba_id: WABA_ID, phone_number_id: PHONE_ID }))
    expect(res.status).toBe(409)
    expect(metaCalls).toHaveLength(0)
  })

  it('400 when Meta token exchange fails', async () => {
    tokenExchangeOk = false
    const state = validState(); putState(state)
    const { POST } = await import('./route')
    const res = await POST(post({ code: VALID_CODE, state, waba_id: WABA_ID, phone_number_id: PHONE_ID }))
    expect(res.status).toBe(400)
    expect(metaCalls).toContain('tokenExchange')
    expect(metaCalls).not.toContain('subscribeWaba')
  })

  it('403 when phone not in WABA authorisation', async () => {
    phoneListHasPhone = false
    const state = validState(); putState(state)
    const { POST } = await import('./route')
    const res = await POST(post({ code: VALID_CODE, state, waba_id: WABA_ID, phone_number_id: PHONE_ID }))
    expect(res.status).toBe(403)
    expect(metaCalls).toContain('phoneList')
    expect(metaCalls).not.toContain('subscribeWaba')
  })

  it('502 when phone verification fails', async () => {
    verifyPhoneFails = true
    const state = validState(); putState(state)
    const { POST } = await import('./route')
    const res = await POST(post({ code: VALID_CODE, state, waba_id: WABA_ID, phone_number_id: PHONE_ID }))
    expect(res.status).toBe(502)
    expect(metaCalls).toContain('verifyPhone')
    expect(metaCalls).not.toContain('subscribeWaba')
  })

  it('502 when webhook subscription fails', async () => {
    subscribeWabaFails = true
    const state = validState(); putState(state)
    const { POST } = await import('./route')
    const res = await POST(post({ code: VALID_CODE, state, waba_id: WABA_ID, phone_number_id: PHONE_ID }))
    expect(res.status).toBe(502)
    expect(metaCalls).toContain('subscribeWaba')
  })

  it('200 pending status on first successful connection', async () => {
    const state = validState(); putState(state)
    const { POST } = await import('./route')
    const res = await POST(post({ code: VALID_CODE, state, waba_id: WABA_ID, phone_number_id: PHONE_ID, waba_ids: [WABA_ID] }))
    expect(res.status).toBe(200)
    const body = await res.json() as Record<string, unknown>
    expect(body.success).toBe(true)
    expect(body.webhook_status).toBe('subscribed')
    expect(body.registration_status).toBe('pending')
    expect(body.operational).toBe(false)
    expect(metaCalls).toContain('tokenExchange')
    expect(metaCalls).toContain('phoneList')
    expect(metaCalls).toContain('verifyPhone')
    expect(metaCalls).toContain('subscribeWaba')
  })

  it('200 registered status when re-authing same number', async () => {
    mockExistingConfig = { id: 'cfg-1', phone_number_id: PHONE_ID, registered_at: '2026-01-01T00:00:00Z' }
    const state = validState(); putState(state)
    const { POST } = await import('./route')
    const res = await POST(post({ code: VALID_CODE, state, waba_id: WABA_ID, phone_number_id: PHONE_ID }))
    expect(res.status).toBe(200)
    const body = await res.json() as Record<string, unknown>
    expect(body.registration_status).toBe('registered')
    expect(body.operational).toBe(true)
  })
})

