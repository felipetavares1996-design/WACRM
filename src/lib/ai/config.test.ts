import { describe, it, expect, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

// decrypt is identity in tests so we don't depend on real ciphertext.
vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: (v: string) => `plain:${v}`,
}))

import { isMissingColumnError, loadAiConfig } from './config'

function dbReturning(row: Record<string, unknown> | null): SupabaseClient {
  const chain = {
    from: () => chain,
    select: () => chain,
    eq: () => chain,
    maybeSingle: () => Promise.resolve({ data: row, error: null }),
  }
  return chain as unknown as SupabaseClient
}

function dbWithMissingColumnFallback(
  row: Record<string, unknown> | null,
): SupabaseClient {
  let selectCalls = 0
  const buildQueryChain = () => {
    const query = {
      eq: () => query,
      maybeSingle: () => {
        if (selectCalls === 1) {
          return Promise.resolve({
            data: null,
            error: { message: 'column "temperature" does not exist' },
          })
        }
        return Promise.resolve({ data: row, error: null })
      },
    }
    selectCalls += 1
    return query
  }

  const chain = {
    from: () => ({
      select: () => buildQueryChain(),
    }),
  }

  return chain as unknown as SupabaseClient
}

const ROW = {
  provider: 'openai',
  model: 'gpt-x',
  api_key: 'enc-key',
  system_prompt: null,
  is_active: false,
  auto_reply_enabled: false,
  auto_reply_max_per_conversation: 3,
  embeddings_api_key: null,
}

describe('loadAiConfig requireActive', () => {
  it('recognizes missing column errors', () => {
    expect(
      isMissingColumnError({ message: 'column "temperature" does not exist' }),
    ).toBe(true)
  })

  it('retries without advanced columns when the database is missing them', async () => {
    const config = await loadAiConfig(dbWithMissingColumnFallback(ROW), 'acct', {
      requireActive: false,
    })

    expect(config).not.toBeNull()
    expect(config!.provider).toBe('openai')
    expect(config!.temperature).toBe(0.7)
    expect(config!.reasoningMode).toBe('medium')
  })

  it('returns null for an inactive config by default', async () => {
    expect(await loadAiConfig(dbReturning(ROW), 'acct')).toBeNull()
  })

  it('returns the config when requireActive is false (Playground path)', async () => {
    const config = await loadAiConfig(dbReturning(ROW), 'acct', {
      requireActive: false,
    })
    expect(config).not.toBeNull()
    expect(config!.provider).toBe('openai')
    expect(config!.apiKey).toBe('plain:enc-key')
  })

  it('returns null when there is no row', async () => {
    expect(
      await loadAiConfig(dbReturning(null), 'acct', { requireActive: false }),
    ).toBeNull()
  })
})
