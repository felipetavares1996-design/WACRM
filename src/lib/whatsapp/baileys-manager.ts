import fs from 'node:fs';
import path from 'node:path';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  useMultiFileAuthState,
  type AnyMessageContent,
  type WASocket,
} from '@whiskeysockets/baileys';
import { Boom } from '@hapi/boom';
import pino from 'pino';
import QRCode from 'qrcode';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

import { encrypt } from '@/lib/whatsapp/encryption';
import {
  phoneVariants,
  sanitizePhoneForMeta,
} from '@/lib/whatsapp/phone-utils';
import type { InteractiveMessagePayload } from '@/lib/whatsapp/interactive';
import type { MediaKind } from '@/lib/whatsapp/meta-api';
import type { MessageTemplate } from '@/types';
import {
  processBaileysInboundMessage,
  processBaileysStatusUpdate,
} from './baileys-inbound';

export type BaileysConnectionStatus =
  | 'disconnected'
  | 'connecting'
  | 'qr'
  | 'connected';

export interface BaileysSessionSnapshot {
  status: BaileysConnectionStatus;
  qrDataUrl: string | null;
  phoneNumber: string | null;
  pushName: string | null;
  connectedAt: string | null;
  lastError: string | null;
}

interface BaileysSessionEntry {
  accountId: string;
  ownerUserId: string;
  sock: WASocket | null;
  status: BaileysConnectionStatus;
  qrRaw: string | null;
  qrDataUrl: string | null;
  phoneNumber: string | null;
  pushName: string | null;
  connectedAt: string | null;
  lastError: string | null;
  reconnectAttempts: number;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  manuallyDisconnected: boolean;
}

const SESSIONS_ROOT =
  process.env.WHATSAPP_SESSIONS_DIR?.trim() ||
  path.join(/*turbopackIgnore: true*/ process.cwd(), '.whatsapp-sessions');
const MAX_RECONNECT_ATTEMPTS = 5;

const logger = pino({ level: 'silent' });

declare global {
  var __wacrmBaileysSessions: Map<string, BaileysSessionEntry> | undefined;
}

function getStore(): Map<string, BaileysSessionEntry> {
  if (!globalThis.__wacrmBaileysSessions) {
    globalThis.__wacrmBaileysSessions = new Map();
  }
  return globalThis.__wacrmBaileysSessions;
}

let _adminClient: SupabaseClient | null = null;
function supabaseAdmin(): SupabaseClient {
  if (!_adminClient) {
    _adminClient = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!,
    );
  }
  return _adminClient;
}

function authDirFor(accountId: string): string {
  const safe = accountId.replace(/[^a-zA-Z0-9_-]/g, '');
  return path.join(/*turbopackIgnore: true*/ SESSIONS_ROOT, safe);
}

function hasSavedAuth(accountId: string): boolean {
  try {
    return fs.existsSync(
      /*turbopackIgnore: true*/ path.join(
        /*turbopackIgnore: true*/ authDirFor(accountId),
        'creds.json',
      ),
    );
  } catch {
    return false;
  }
}

function removeSavedAuth(accountId: string): void {
  try {
    const dir = authDirFor(accountId);
    if (fs.existsSync(/*turbopackIgnore: true*/ dir)) {
      fs.rmSync(/*turbopackIgnore: true*/ dir, { recursive: true, force: true });
    }
  } catch (err) {
    console.error('[baileys] failed removing auth dir:', err);
  }
}

function extractPhoneFromJid(jid?: string | null): string | null {
  if (!jid) return null;
  const userPart = jid.split('@')[0]?.split(':')[0] ?? '';
  const digits = userPart.replace(/\D/g, '');
  return digits.length >= 7 ? digits : null;
}

async function resolveOwnerUserId(accountId: string): Promise<string | null> {
  const db = supabaseAdmin();
  const { data: cfg } = await db
    .from('whatsapp_config')
    .select('user_id')
    .eq('account_id', accountId)
    .maybeSingle();
  if (cfg?.user_id) return cfg.user_id as string;

  const { data: acc } = await db
    .from('accounts')
    .select('owner_user_id')
    .eq('id', accountId)
    .maybeSingle();
  return (acc?.owner_user_id as string | undefined) ?? null;
}

async function syncWhatsAppConfigRow(params: {
  accountId: string;
  userId: string;
  status: 'connected' | 'disconnected';
  phoneNumber?: string | null;
}): Promise<void> {
  const { accountId, userId, status, phoneNumber } = params;
  const db = supabaseAdmin();

  const { data: existing } = await db
    .from('whatsapp_config')
    .select('id, phone_number_id')
    .eq('account_id', accountId)
    .maybeSingle();

  const phoneId = phoneNumber
    ? `baileys:${phoneNumber}`
    : (existing?.phone_number_id ?? `baileys:${accountId.slice(0, 8)}`);

  if (existing) {
    const { error } = await db
      .from('whatsapp_config')
      .update({
        phone_number_id: phoneId,
        waba_id: 'baileys',
        access_token: encrypt('baileys-qr-session'),
        status,
        connected_at: status === 'connected' ? new Date().toISOString() : null,
        updated_at: new Date().toISOString(),
      })
      .eq('id', existing.id);
    if (error) {
      console.error('[baileys] failed updating whatsapp_config:', error.message);
    }
    return;
  }

  if (status === 'connected') {
    const { error } = await db.from('whatsapp_config').insert({
      account_id: accountId,
      user_id: userId,
      phone_number_id: phoneId,
      waba_id: 'baileys',
      access_token: encrypt('baileys-qr-session'),
      verify_token: null,
      status: 'connected',
      connected_at: new Date().toISOString(),
    });
    if (error) {
      console.error('[baileys] failed inserting whatsapp_config:', error.message);
    }
  }
}

function toSnapshot(entry?: BaileysSessionEntry): BaileysSessionSnapshot {
  if (!entry) {
    return {
      status: 'disconnected',
      qrDataUrl: null,
      phoneNumber: null,
      pushName: null,
      connectedAt: null,
      lastError: null,
    };
  }
  return {
    status: entry.status,
    qrDataUrl: entry.qrDataUrl,
    phoneNumber: entry.phoneNumber,
    pushName: entry.pushName,
    connectedAt: entry.connectedAt,
    lastError: entry.lastError,
  };
}

function cleanupSocket(entry: BaileysSessionEntry): void {
  if (entry.reconnectTimer) {
    clearTimeout(entry.reconnectTimer);
    entry.reconnectTimer = null;
  }
  if (entry.sock) {
    try {
      entry.sock.ev.removeAllListeners('connection.update');
      entry.sock.ev.removeAllListeners('creds.update');
      entry.sock.ev.removeAllListeners('messages.upsert');
      entry.sock.ev.removeAllListeners('messages.update');
      entry.sock.end(undefined);
    } catch {
      // ignore socket teardown errors
    }
    entry.sock = null;
  }
}

async function openSocketForEntry(entry: BaileysSessionEntry): Promise<void> {
  cleanupSocket(entry);
  entry.manuallyDisconnected = false;
  entry.status = 'connecting';
  entry.lastError = null;

  const authDir = authDirFor(entry.accountId);
  fs.mkdirSync(authDir, { recursive: true });

  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  let version: [number, number, number] | undefined;
  try {
    const latest = await fetchLatestBaileysVersion();
    version = latest.version;
  } catch (err) {
    console.warn(
      '[baileys] fetchLatestBaileysVersion failed, using bundled default:',
      err instanceof Error ? err.message : err,
    );
  }

  const sock = makeWASocket({
    ...(version ? { version } : {}),
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, logger),
    },
    logger,
    browser: Browsers.ubuntu('Chrome'),
    syncFullHistory: false,
    markOnlineOnConnect: false,
    generateHighQualityLinkPreview: false,
  });

  entry.sock = sock;

  sock.ev.on('creds.update', async () => {
    try {
      await saveCreds();
    } catch (err) {
      console.error('[baileys] saveCreds failed:', err);
    }
  });

  sock.ev.on('connection.update', async (update) => {
    // Ignore stale events from a replaced socket
    if (entry.sock !== sock) return;

    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      entry.qrRaw = qr;
      entry.status = 'qr';
      entry.lastError = null;
      try {
        entry.qrDataUrl = await QRCode.toDataURL(qr, {
          width: 300,
          margin: 2,
          color: { dark: '#0f172a', light: '#ffffff' },
        });
      } catch (err) {
        console.error('[baileys] QRCode.toDataURL failed:', err);
      }
    }

    if (connection === 'open') {
      entry.status = 'connected';
      entry.qrRaw = null;
      entry.qrDataUrl = null;
      entry.reconnectAttempts = 0;
      entry.lastError = null;
      entry.connectedAt = new Date().toISOString();
      entry.phoneNumber = extractPhoneFromJid(sock.user?.id);
      entry.pushName = sock.user?.name ?? null;

      void syncWhatsAppConfigRow({
        accountId: entry.accountId,
        userId: entry.ownerUserId,
        status: 'connected',
        phoneNumber: entry.phoneNumber,
      });
    }

    if (connection === 'close') {
      const statusCode = (lastDisconnect?.error as Boom | undefined)?.output
        ?.statusCode;
      const loggedOut = statusCode === DisconnectReason.loggedOut;

      if (entry.manuallyDisconnected || loggedOut) {
        cleanupSocket(entry);
        entry.status = 'disconnected';
        entry.qrRaw = null;
        entry.qrDataUrl = null;
        entry.phoneNumber = null;
        entry.pushName = null;
        entry.connectedAt = null;
        entry.lastError = loggedOut
          ? 'Sessão desconectada pelo celular. Gere um novo QR Code para reconectar.'
          : null;

        if (loggedOut) {
          removeSavedAuth(entry.accountId);
        }

        void syncWhatsAppConfigRow({
          accountId: entry.accountId,
          userId: entry.ownerUserId,
          status: 'disconnected',
        });
        return;
      }

      // Transient disconnect — auto-reconnect with backoff
      if (entry.reconnectAttempts < MAX_RECONNECT_ATTEMPTS) {
        entry.reconnectAttempts += 1;
        entry.status = 'connecting';
        const delayMs = Math.min(2000 * entry.reconnectAttempts, 10000);
        entry.reconnectTimer = setTimeout(() => {
          if (!entry.manuallyDisconnected) {
            void openSocketForEntry(entry).catch((err) => {
              console.error('[baileys] reconnect failed:', err);
              entry.status = 'disconnected';
              entry.lastError =
                err instanceof Error ? err.message : 'Falha ao reconectar';
            });
          }
        }, delayMs);
      } else {
        cleanupSocket(entry);
        entry.status = 'disconnected';
        entry.qrRaw = null;
        entry.qrDataUrl = null;
        entry.lastError =
          'Conexão encerrada. Clique em Conectar WhatsApp para gerar um novo QR Code.';
        void syncWhatsAppConfigRow({
          accountId: entry.accountId,
          userId: entry.ownerUserId,
          status: 'disconnected',
        });
      }
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (entry.sock !== sock) return;
    if (type !== 'notify' && type !== 'append') return;

    for (const msg of messages) {
      try {
        await processBaileysInboundMessage({
          accountId: entry.accountId,
          configOwnerUserId: entry.ownerUserId,
          msg,
          sock,
        });
      } catch (err) {
        console.error('[baileys] error processing inbound message:', err);
      }
    }
  });

  sock.ev.on('messages.update', async (updates) => {
    if (entry.sock !== sock) return;
    for (const upd of updates) {
      try {
        await processBaileysStatusUpdate(entry.accountId, upd);
      } catch (err) {
        console.error('[baileys] error processing status update:', err);
      }
    }
  });
}

/**
 * Return current session snapshot for an account. If a saved session
 * exists on disk after a server restart, automatically resumes it.
 */
export async function getBaileysSessionStatus(
  accountId: string,
  options?: { autoResume?: boolean },
): Promise<BaileysSessionSnapshot> {
  const store = getStore();
  let entry = store.get(accountId);

  if (
    !entry &&
    options?.autoResume !== false &&
    hasSavedAuth(accountId)
  ) {
    const ownerUserId = await resolveOwnerUserId(accountId);
    if (ownerUserId) {
      entry = {
        accountId,
        ownerUserId,
        sock: null,
        status: 'connecting',
        qrRaw: null,
        qrDataUrl: null,
        phoneNumber: null,
        pushName: null,
        connectedAt: null,
        lastError: null,
        reconnectAttempts: 0,
        reconnectTimer: null,
        manuallyDisconnected: false,
      };
      store.set(accountId, entry);
      void openSocketForEntry(entry).catch((err) => {
        console.error('[baileys] autoResume failed:', err);
        if (entry) {
          entry.status = 'disconnected';
          entry.lastError =
            err instanceof Error ? err.message : 'Erro ao retomar sessão';
        }
      });
    }
  }

  return toSnapshot(entry);
}

/**
 * Start a QR Code connection session for an account.
 * Waits briefly (up to 6s) for either a QR code or immediate open so
 * the initial HTTP response usually carries the QR right away.
 */
export async function startBaileysSession(
  accountId: string,
  userId: string,
): Promise<BaileysSessionSnapshot> {
  const store = getStore();
  let entry = store.get(accountId);

  if (entry && entry.status === 'connected' && entry.sock) {
    return toSnapshot(entry);
  }

  if (entry) {
    cleanupSocket(entry);
  } else {
    entry = {
      accountId,
      ownerUserId: userId,
      sock: null,
      status: 'connecting',
      qrRaw: null,
      qrDataUrl: null,
      phoneNumber: null,
      pushName: null,
      connectedAt: null,
      lastError: null,
      reconnectAttempts: 0,
      reconnectTimer: null,
      manuallyDisconnected: false,
    };
    store.set(accountId, entry);
  }

  entry.ownerUserId = userId;
  entry.reconnectAttempts = 0;

  await openSocketForEntry(entry);

  // Wait up to 6 seconds for QR or connected state
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    if (
      entry.status === 'qr' && entry.qrDataUrl ||
      entry.status === 'connected' ||
      entry.status === 'disconnected'
    ) {
      break;
    }
    await new Promise((r) => setTimeout(r, 250));
  }

  return toSnapshot(entry);
}

/**
 * Scan the persisted sessions directory on server startup and resume any
 * previously authenticated WhatsApp accounts automatically.
 */
export async function resumeAllSavedBaileysSessions(): Promise<void> {
  try {
    if (!fs.existsSync(/*turbopackIgnore: true*/ SESSIONS_ROOT)) return;
    const dirs = fs.readdirSync(/*turbopackIgnore: true*/ SESSIONS_ROOT, {
      withFileTypes: true,
    });
    for (const dirent of dirs) {
      if (!dirent.isDirectory()) continue;
      const accountId = dirent.name;
      if (!hasSavedAuth(accountId)) continue;
      void getBaileysSessionStatus(accountId, { autoResume: true }).catch(
        (err) => {
          console.error(
            `[baileys] startup resume failed for account ${accountId}:`,
            err,
          );
        },
      );
    }
  } catch (err) {
    console.error('[baileys] resumeAllSavedBaileysSessions failed:', err);
  }
}

/**
 * Disconnect and clear auth credentials for an account.
 */
export async function disconnectBaileysSession(
  accountId: string,
  userId?: string,
): Promise<void> {
  const store = getStore();
  const entry = store.get(accountId);

  if (entry) {
    entry.manuallyDisconnected = true;
    const sock = entry.sock;
    if (sock && entry.status === 'connected') {
      try {
        await sock.logout();
      } catch {
        // ignore if already closed
      }
    }
    cleanupSocket(entry);
    store.delete(accountId);
  }

  removeSavedAuth(accountId);

  const ownerUserId = userId ?? (await resolveOwnerUserId(accountId));
  if (ownerUserId) {
    await syncWhatsAppConfigRow({
      accountId,
      userId: ownerUserId,
      status: 'disconnected',
    });
  }
}

/**
 * Ensure we have an active, connected socket for `accountId`.
 * If a saved auth session exists on disk, gives it a short window to come online.
 */
async function requireConnectedSocket(accountId: string): Promise<WASocket> {
  const store = getStore();
  let entry = store.get(accountId);

  if (!entry && hasSavedAuth(accountId)) {
    await getBaileysSessionStatus(accountId, { autoResume: true });
    entry = store.get(accountId);
  }

  if (entry && entry.status === 'connecting') {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && entry.status === 'connecting') {
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  if (!entry || entry.status !== 'connected' || !entry.sock) {
    throw new Error(
      'WhatsApp não está conectado. Acesse Configurações → WhatsApp e escaneie o QR Code.',
    );
  }

  return entry.sock;
}

async function resolveTargetJid(sock: WASocket, rawPhone: string): Promise<string> {
  const sanitized = sanitizePhoneForMeta(rawPhone);
  const candidates = phoneVariants(sanitized);

  for (const digits of candidates) {
    try {
      const results = await sock.onWhatsApp(digits);
      const hit = results?.find((r) => r.exists && r.jid);
      if (hit?.jid) return hit.jid;
    } catch {
      // fall through to direct JID
    }
  }

  return `${sanitized}@s.whatsapp.net`;
}

// ============================================================
// Outbound send helpers (used by Inbox, Flows, Automations, Broadcasts)
// ============================================================

export async function sendBaileysText(
  accountId: string,
  args: { to: string; text: string; quotedMessageId?: string },
): Promise<{ messageId: string }> {
  const sock = await requireConnectedSocket(accountId);
  const jid = await resolveTargetJid(sock, args.to);

  const sent = await sock.sendMessage(jid, { text: args.text });
  return { messageId: sent?.key?.id ?? `baileys-${Date.now()}` };
}

export async function sendBaileysMedia(
  accountId: string,
  args: {
    to: string;
    kind: MediaKind;
    url: string;
    caption?: string;
    filename?: string;
  },
): Promise<{ messageId: string }> {
  const sock = await requireConnectedSocket(accountId);
  const jid = await resolveTargetJid(sock, args.to);

  let content: AnyMessageContent;
  switch (args.kind) {
    case 'image':
      content = { image: { url: args.url }, caption: args.caption || undefined };
      break;
    case 'video':
      content = { video: { url: args.url }, caption: args.caption || undefined };
      break;
    case 'audio':
      content = {
        audio: { url: args.url },
        mimetype: 'audio/ogg; codecs=opus',
        ptt: true,
      };
      break;
    case 'document':
      content = {
        document: { url: args.url },
        mimetype: 'application/octet-stream',
        fileName: args.filename || 'document',
        caption: args.caption || undefined,
      };
      break;
  }

  const sent = await sock.sendMessage(jid, content);
  return { messageId: sent?.key?.id ?? `baileys-${Date.now()}` };
}

export async function sendBaileysInteractive(
  accountId: string,
  args: { to: string; payload: InteractiveMessagePayload },
): Promise<{ messageId: string }> {
  const { payload } = args;
  const lines: string[] = [];
  if (payload.header) lines.push(`*${payload.header}*`, '');
  lines.push(payload.body);

  if (payload.kind === 'buttons' && payload.buttons.length > 0) {
    lines.push('');
    payload.buttons.forEach((b, i) => {
      lines.push(`${i + 1}. ${b.title}`);
    });
  } else if (payload.kind === 'list' && payload.sections.length > 0) {
    let idx = 1;
    for (const sec of payload.sections) {
      if (sec.title) lines.push('', `*${sec.title}*`);
      for (const row of sec.rows) {
        lines.push(
          `${idx}. ${row.title}${row.description ? ` — ${row.description}` : ''}`,
        );
        idx += 1;
      }
    }
  }

  if (payload.footer) lines.push('', `_${payload.footer}_`);

  return sendBaileysText(accountId, {
    to: args.to,
    text: lines.join('\n'),
  });
}

function interpolateTemplateVars(text: string, vars: string[]): string {
  return text.replace(/\{\{(\d+)\}\}/g, (_match, numStr) => {
    const idx = Number(numStr) - 1;
    return vars[idx] !== undefined ? vars[idx] : _match;
  });
}

export async function sendBaileysTemplate(
  accountId: string,
  args: {
    to: string;
    templateName: string;
    templateRow?: MessageTemplate | null;
    params?: string[];
    messageParams?: unknown;
  },
): Promise<{ messageId: string }> {
  const structured = (args.messageParams ?? {}) as {
    body?: string[];
    headerText?: string;
    headerMediaUrl?: string;
  };
  const bodyVars =
    Array.isArray(structured.body) && structured.body.length > 0
      ? structured.body
      : args.params ?? [];

  const template = args.templateRow;
  const parts: string[] = [];

  if (template?.header_type === 'text' && template.header_content) {
    const hdr = structured.headerText
      ? template.header_content.replace('{{1}}', structured.headerText)
      : template.header_content;
    parts.push(`*${hdr}*`, '');
  }

  const bodyText = template?.body_text
    ? interpolateTemplateVars(template.body_text, bodyVars)
    : bodyVars.length > 0
      ? `${args.templateName}: ${bodyVars.join(' ')}`
      : args.templateName;

  parts.push(bodyText);

  if (template?.footer_text) {
    parts.push('', `_${template.footer_text}_`);
  }

  const fullText = parts.join('\n');

  // If template has media header, send as media + caption
  const mediaUrl =
    structured.headerMediaUrl ||
    (template?.header_type &&
    ['image', 'video', 'document'].includes(template.header_type)
      ? template.header_content
      : null);

  if (
    mediaUrl &&
    template?.header_type &&
    ['image', 'video', 'document'].includes(template.header_type) &&
    /^https?:\/\//i.test(mediaUrl)
  ) {
    return sendBaileysMedia(accountId, {
      to: args.to,
      kind: template.header_type as MediaKind,
      url: mediaUrl,
      caption: fullText,
    });
  }

  return sendBaileysText(accountId, {
    to: args.to,
    text: fullText,
  });
}

export async function sendBaileysReaction(
  accountId: string,
  args: { to: string; targetMessageId: string; emoji: string; fromMe?: boolean },
): Promise<void> {
  const sock = await requireConnectedSocket(accountId);
  const jid = await resolveTargetJid(sock, args.to);

  await sock.sendMessage(jid, {
    react: {
      text: args.emoji,
      key: {
        remoteJid: jid,
        id: args.targetMessageId,
        fromMe: args.fromMe ?? false,
      },
    },
  });
}

