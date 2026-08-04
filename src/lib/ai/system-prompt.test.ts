import { describe, expect, it } from 'vitest'
import { sanitizeSystemPrompt } from './system-prompt'

describe('sanitizeSystemPrompt', () => {
  it('normalizes curly quotes, dashes, and removes non-latin1 characters', () => {
    const input = 'Olá “mundo” — teste ’com’ emoji 😀 e aspas “curtas”'

    expect(sanitizeSystemPrompt(input)).toBe('Ola "mundo" - teste \'com\' emoji  e aspas "curtas"')
  })

  it('returns null for empty values', () => {
    expect(sanitizeSystemPrompt('   ')).toBeNull()
    expect(sanitizeSystemPrompt('')).toBeNull()
  })
})
