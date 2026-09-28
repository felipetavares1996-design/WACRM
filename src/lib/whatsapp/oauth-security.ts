import crypto from 'node:crypto';

export type SignupSelection = {
  wabaId?: string;
  phoneNumberId?: string;
  wabaIds?: string[];
};

export function resolveSignupSelection(selection: SignupSelection): {
  wabaId: string;
  phoneNumberId: string;
} | null {
  const wabaIds = (selection.wabaIds ?? []).filter(Boolean);
  const wabaId = selection.wabaId?.trim();
  const phoneNumberId = selection.phoneNumberId?.trim();

  if (!wabaId || !phoneNumberId) return null;
  if (wabaIds.length > 0 && (wabaIds.length !== 1 || wabaIds[0] !== wabaId)) {
    return null;
  }

  return { wabaId, phoneNumberId };
}

export function isAllowedOAuthOrigin(request: Request): boolean {
  const origin = request.headers.get('origin');
  if (origin) return origin === new URL(request.url).origin;

  const referer = request.headers.get('referer');
  return Boolean(referer && new URL(referer).origin === new URL(request.url).origin);
}

export function isPhoneNumberAvailable(
  existingAccountId: string | null | undefined,
  requestedAccountId: string,
): boolean {
  return !existingAccountId || existingAccountId === requestedAccountId;
}

export function createOAuthState(accountId: string, secret: string): string {
  const nonce = crypto.randomBytes(24).toString('hex');
  const payload = `${accountId}.${nonce}`;
  const signature = crypto.createHmac('sha256', secret).update(payload).digest('hex');
  return `${payload}.${signature}`;
}

export function verifyOAuthState(state: string, accountId: string, secret: string): boolean {
  const parts = state.split('.');
  if (parts.length !== 3 || parts[0] !== accountId) return false;
  const payload = `${parts[0]}.${parts[1]}`;
  const expected = crypto.createHmac('sha256', secret).update(payload).digest('hex');
  return parts[2].length === expected.length && crypto.timingSafeEqual(Buffer.from(parts[2]), Buffer.from(expected));
}