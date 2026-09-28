import { describe, expect, it } from 'vitest';
import { createOAuthState, isAllowedOAuthOrigin, isPhoneNumberAvailable, resolveSignupSelection, verifyOAuthState } from './oauth-security';

describe('resolveSignupSelection', () => {
  it('requires an explicit WABA and phone selection', () => {
    expect(resolveSignupSelection({})).toBeNull();
    expect(resolveSignupSelection({ wabaId: 'waba' })).toBeNull();
    expect(resolveSignupSelection({ phoneNumberId: 'phone' })).toBeNull();
  });

  it('rejects ambiguous or mismatched WABA arrays', () => {
    expect(resolveSignupSelection({ wabaId: 'waba', phoneNumberId: 'phone', wabaIds: ['a', 'b'] })).toBeNull();
    expect(resolveSignupSelection({ wabaId: 'waba', phoneNumberId: 'phone', wabaIds: ['other'] })).toBeNull();
  });

  it('accepts the single WABA selected by Embedded Signup', () => {
    expect(resolveSignupSelection({ wabaId: 'waba', phoneNumberId: 'phone', wabaIds: ['waba'] })).toEqual({ wabaId: 'waba', phoneNumberId: 'phone' });
  });
});

describe('OAuth tenant protections', () => {
  it('rejects a phone already owned by another tenant', () => {
    expect(isPhoneNumberAvailable('account-a', 'account-b')).toBe(false);
    expect(isPhoneNumberAvailable('account-a', 'account-a')).toBe(true);
    expect(isPhoneNumberAvailable(null, 'account-a')).toBe(true);
  });

  it('only accepts same-origin OAuth requests', () => {
    expect(isAllowedOAuthOrigin(new Request('https://crm.example/api/whatsapp/oauth', {
      headers: { origin: 'https://crm.example' },
    }))).toBe(true);
    expect(isAllowedOAuthOrigin(new Request('https://crm.example/api/whatsapp/oauth', {
      headers: { origin: 'https://attacker.example' },
    }))).toBe(false);
  });

  it('binds OAuth state to the initiating tenant', () => {
    const state = createOAuthState('account-a', 'test-secret');
    expect(verifyOAuthState(state, 'account-a', 'test-secret')).toBe(true);
    expect(verifyOAuthState(state, 'account-b', 'test-secret')).toBe(false);
    expect(verifyOAuthState(state, 'account-a', 'wrong-secret')).toBe(false);
  });
});