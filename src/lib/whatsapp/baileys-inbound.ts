import {
  downloadMediaMessage,
  type WAMessage,
  type WAMessageUpdate,
  type WASocket,
} from '@whiskeysockets/baileys';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { normalizePhone } from '@/lib/whatsapp/phone-utils';
import { findExistingContact, isUniqueViolation } from '@/lib/contacts/dedupe';
import { runAutomationsForTrigger } from '@/lib/automations/engine';
import { dispatchInboundToFlows } from '@/lib/flows/engine';
import { dispatchInboundToAiReply } from '@/lib/ai/auto-reply';
import { dispatchWebhookEvent } from '@/lib/webhooks/deliver';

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

const MIME_TO_EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'video/mp4': 'mp4',
  'video/3gpp': '3gp',
  'audio/ogg': 'ogg',
  'audio/ogg; codecs=opus': 'ogg',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'application/pdf': 'pdf',
};

function extFromMime(mime?: string | null, fallback = 'bin'): string {
  if (!mime) return fallback;
  const clean = mime.split(';')[0].trim().toLowerCase();
  return MIME_TO_EXT[mime.toLowerCase()] ?? MIME_TO_EXT[clean] ?? clean.split('/')[1] ?? fallback;
}

function extractPhoneFromMessage(msg: WAMessage): string | null {
  const key = msg.key as {
    remoteJid?: string | null;
    remoteJidAlt?: string | null;
    participant?: string | null;
    participantAlt?: string | null;
  };

  const candidates = [key.remoteJid, key.remoteJidAlt].filter(
    (j): j is string => typeof j === 'string' && j.length > 0,
  );

  // Skip groups, broadcasts, newsletters
  if (
    candidates.some(
      (j) =>
        j === 'status@broadcast' ||
        j.endsWith('@g.us') ||
        j.endsWith('@newsletter') ||
        j.endsWith('@broadcast'),
    )
  ) {
    return null;
  }

  // Prefer @s.whatsapp.net over @lid
  const phoneJid =
    candidates.find((j) => j.endsWith('@s.whatsapp.net')) ?? candidates[0];
  if (!phoneJid) return null;

  const userPart = phoneJid.split('@')[0]?.split(':')[0] ?? '';
  const digits = userPart.replace(/\D/g, '');
  if (digits.length < 7) return null;

  return normalizePhone(digits);
}

async function uploadInboundMedia(
  accountId: string,
  msg: WAMessage,
  sock: WASocket,
  mimeType: string | null | undefined,
  fileName?: string | null,
): Promise<string | null> {
  try {
    const buffer = (await downloadMediaMessage(
      msg,
      'buffer',
      {},
      {
        logger: sock.logger,
        reuploadRequest: sock.updateMediaMessage,
      },
    )) as Buffer;

    if (!buffer || buffer.length === 0) return null;

    const ext = fileName?.includes('.')
      ? fileName.split('.').pop()!.toLowerCase()
      : extFromMime(mimeType);
    const safeBase = (fileName ? fileName.replace(/\.[^.]+$/, '') : 'media')
      .replace(/[^a-zA-Z0-9_-]+/g, '_')
      .slice(0, 40) || 'media';
    const storagePath = `account-${accountId}/${Date.now()}-${safeBase}.${ext}`;

    const db = supabaseAdmin();
    const { error: uploadErr } = await db.storage
      .from('chat-media')
      .upload(storagePath, buffer, {
        contentType: mimeType || 'application/octet-stream',
        cacheControl: '3600',
        upsert: false,
      });

    if (uploadErr) {
      console.error('[baileys-inbound] media upload failed:', uploadErr.message);
      return null;
    }

    const { data } = db.storage.from('chat-media').getPublicUrl(storagePath);
    return data.publicUrl;
  } catch (err) {
    console.error(
      '[baileys-inbound] media download failed:',
      err instanceof Error ? err.message : err,
    );
    return null;
  }
}

async function lookupInternalIdByWaId(
  waMessageId: string,
  conversationId: string,
): Promise<string | null> {
  const { data } = await supabaseAdmin()
    .from('messages')
    .select('id')
    .eq('message_id', waMessageId)
    .eq('conversation_id', conversationId)
    .maybeSingle();
  return data?.id ?? null;
}

async function findOrCreateContact(
  accountId: string,
  configOwnerUserId: string,
  phone: string,
  name: string,
) {
  const db = supabaseAdmin();
  const existing = await findExistingContact(db, accountId, phone);
  if (existing) {
    if (name && name !== existing.name && existing.name === existing.phone) {
      await db
        .from('contacts')
        .update({ name, updated_at: new Date().toISOString() })
        .eq('id', existing.id);
    }
    return { contact: existing, wasCreated: false };
  }

  const { data: created, error } = await db
    .from('contacts')
    .insert({
      account_id: accountId,
      user_id: configOwnerUserId,
      phone,
      name: name || phone,
    })
    .select()
    .single();

  if (error) {
    if (isUniqueViolation(error)) {
      const raced = await findExistingContact(db, accountId, phone);
      if (raced) return { contact: raced, wasCreated: false };
    }
    console.error('[baileys-inbound] error creating contact:', error.message);
    return null;
  }

  return { contact: created, wasCreated: true };
}

async function findOrCreateConversation(
  accountId: string,
  configOwnerUserId: string,
  contactId: string,
) {
  const db = supabaseAdmin();
  const { data: existingRows, error: findError } = await db
    .from('conversations')
    .select('*')
    .eq('account_id', accountId)
    .eq('contact_id', contactId)
    .order('created_at', { ascending: true })
    .limit(1);

  if (findError) {
    console.error('[baileys-inbound] error finding conversation:', findError.message);
    return null;
  }
  if (existingRows && existingRows.length > 0) {
    return { conversation: existingRows[0], created: false };
  }

  const { data: created, error: createError } = await db
    .from('conversations')
    .insert({
      account_id: accountId,
      user_id: configOwnerUserId,
      contact_id: contactId,
    })
    .select()
    .single();

  if (createError) {
    if (isUniqueViolation(createError)) {
      const { data: raced } = await db
        .from('conversations')
        .select('*')
        .eq('account_id', accountId)
        .eq('contact_id', contactId)
        .order('created_at', { ascending: true })
        .limit(1);
      if (raced && raced.length > 0) {
        return { conversation: raced[0], created: false };
      }
    }
    console.error('[baileys-inbound] error creating conversation:', createError.message);
    return null;
  }

  return { conversation: created, created: true };
}

async function flagBroadcastReplyIfAny(accountId: string, contactId: string) {
  try {
    const db = supabaseAdmin();
    const { data: recs } = await db
      .from('broadcast_recipients')
      .select('id, status, broadcast_id, broadcasts!inner(account_id)')
      .eq('contact_id', contactId)
      .eq('broadcasts.account_id', accountId)
      .in('status', ['sent', 'delivered', 'read'])
      .order('created_at', { ascending: false })
      .limit(1);

    if (!recs || recs.length === 0) return;

    await db
      .from('broadcast_recipients')
      .update({ status: 'replied', replied_at: new Date().toISOString() })
      .eq('id', recs[0].id);
  } catch (err) {
    console.error('[baileys-inbound] flagBroadcastReplyIfAny failed:', err);
  }
}

export async function processBaileysInboundMessage(params: {
  accountId: string;
  configOwnerUserId: string;
  msg: WAMessage;
  sock: WASocket;
}): Promise<void> {
  const { accountId, configOwnerUserId, msg, sock } = params;

  // Ignore outgoing echoes and protocol/empty frames
  if (!msg.message || msg.key.fromMe) return;

  const senderPhone = extractPhoneFromMessage(msg);
  if (!senderPhone) return;

  // Unwrap ephemeral / viewOnce containers if present
  const rawContent =
    msg.message.ephemeralMessage?.message ??
    msg.message.viewOnceMessage?.message ??
    msg.message.viewOnceMessageV2?.message ??
    msg.message;

  if (!rawContent) return;

  // Ignore pure protocol / senderKey / history sync frames
  if (
    rawContent.protocolMessage ||
    rawContent.senderKeyDistributionMessage ||
    rawContent.messageContextInfo && Object.keys(rawContent).length === 1
  ) {
    return;
  }

  const waMessageId = msg.key.id || `baileys-${Date.now()}`;
  const pushName = msg.pushName?.trim() || senderPhone;

  const contactOutcome = await findOrCreateContact(
    accountId,
    configOwnerUserId,
    senderPhone,
    pushName,
  );
  if (!contactOutcome) return;
  const contactRecord = contactOutcome.contact;

  const convResult = await findOrCreateConversation(
    accountId,
    configOwnerUserId,
    contactRecord.id,
  );
  if (!convResult) return;
  const conversation = convResult.conversation;

  if (convResult.created) {
    await dispatchWebhookEvent(supabaseAdmin(), accountId, 'conversation.created', {
      conversation_id: conversation.id,
      contact_id: contactRecord.id,
    });
  }

  // Handle inbound reactions
  if (rawContent.reactionMessage) {
    const reaction = rawContent.reactionMessage;
    const targetWaId = reaction.key?.id;
    if (!targetWaId) return;

    const targetInternalId = await lookupInternalIdByWaId(
      targetWaId,
      conversation.id,
    );
    if (!targetInternalId) return;

    const emoji = reaction.text ?? '';
    const db = supabaseAdmin();
    if (!emoji) {
      await db
        .from('message_reactions')
        .delete()
        .eq('message_id', targetInternalId)
        .eq('actor_type', 'customer')
        .eq('actor_id', contactRecord.id);
    } else {
      await db.from('message_reactions').upsert(
        {
          message_id: targetInternalId,
          conversation_id: conversation.id,
          actor_type: 'customer',
          actor_id: contactRecord.id,
          emoji,
        },
        { onConflict: 'message_id,actor_type,actor_id' },
      );
    }
    return;
  }

  // Deduplicate by message_id in this conversation
  const existingInternalId = await lookupInternalIdByWaId(
    waMessageId,
    conversation.id,
  );
  if (existingInternalId) return;

  // Parse content
  let contentType:
    | 'text'
    | 'image'
    | 'document'
    | 'audio'
    | 'video'
    | 'location' = 'text';
  let contentText: string | null = null;
  let mediaUrl: string | null = null;
  let quotedWaId: string | null = null;

  if (rawContent.conversation) {
    contentType = 'text';
    contentText = rawContent.conversation;
  } else if (rawContent.extendedTextMessage) {
    contentType = 'text';
    contentText = rawContent.extendedTextMessage.text ?? null;
    quotedWaId = rawContent.extendedTextMessage.contextInfo?.stanzaId ?? null;
  } else if (rawContent.imageMessage) {
    contentType = 'image';
    contentText = rawContent.imageMessage.caption ?? null;
    quotedWaId = rawContent.imageMessage.contextInfo?.stanzaId ?? null;
    mediaUrl = await uploadInboundMedia(
      accountId,
      msg,
      sock,
      rawContent.imageMessage.mimetype,
    );
  } else if (rawContent.videoMessage) {
    contentType = 'video';
    contentText = rawContent.videoMessage.caption ?? null;
    quotedWaId = rawContent.videoMessage.contextInfo?.stanzaId ?? null;
    mediaUrl = await uploadInboundMedia(
      accountId,
      msg,
      sock,
      rawContent.videoMessage.mimetype,
    );
  } else if (rawContent.audioMessage) {
    contentType = 'audio';
    quotedWaId = rawContent.audioMessage.contextInfo?.stanzaId ?? null;
    mediaUrl = await uploadInboundMedia(
      accountId,
      msg,
      sock,
      rawContent.audioMessage.mimetype,
    );
  } else if (rawContent.documentMessage) {
    contentType = 'document';
    contentText =
      rawContent.documentMessage.caption ||
      rawContent.documentMessage.fileName ||
      null;
    quotedWaId = rawContent.documentMessage.contextInfo?.stanzaId ?? null;
    mediaUrl = await uploadInboundMedia(
      accountId,
      msg,
      sock,
      rawContent.documentMessage.mimetype,
      rawContent.documentMessage.fileName,
    );
  } else if (rawContent.stickerMessage) {
    contentType = 'image';
    quotedWaId = rawContent.stickerMessage.contextInfo?.stanzaId ?? null;
    mediaUrl = await uploadInboundMedia(
      accountId,
      msg,
      sock,
      rawContent.stickerMessage.mimetype ?? 'image/webp',
    );
  } else if (rawContent.locationMessage) {
    contentType = 'location';
    const loc = rawContent.locationMessage;
    const parts = [loc.name, loc.address].filter(Boolean);
    contentText =
      parts.length > 0
        ? parts.join(' - ')
        : `${loc.degreesLatitude}, ${loc.degreesLongitude}`;
  } else {
    // Unknown non-renderable message payload — skip silently
    return;
  }

  let replyToInternalId: string | null = null;
  if (quotedWaId) {
    replyToInternalId = await lookupInternalIdByWaId(quotedWaId, conversation.id);
  }

  const db = supabaseAdmin();
  const { count: priorCustomerMsgCount } = await db
    .from('messages')
    .select('id', { count: 'exact', head: true })
    .eq('conversation_id', conversation.id)
    .eq('sender_type', 'customer');
  const isFirstInboundMessage = (priorCustomerMsgCount ?? 0) === 0;

  const tsSeconds =
    typeof msg.messageTimestamp === 'number'
      ? msg.messageTimestamp
      : Number(msg.messageTimestamp ?? 0);
  const createdAtIso =
    tsSeconds > 0
      ? new Date(tsSeconds * 1000).toISOString()
      : new Date().toISOString();

  const { error: msgError } = await db.from('messages').insert({
    conversation_id: conversation.id,
    sender_type: 'customer',
    content_type: contentType,
    content_text: contentText,
    media_url: mediaUrl,
    message_id: waMessageId,
    status: 'delivered',
    created_at: createdAtIso,
    reply_to_message_id: replyToInternalId,
  });

  if (msgError) {
    console.error('[baileys-inbound] error inserting message:', msgError.message);
    return;
  }

  await db
    .from('conversations')
    .update({
      last_message_text: contentText || `[${contentType}]`,
      last_message_at: new Date().toISOString(),
      unread_count: (conversation.unread_count || 0) + 1,
      updated_at: new Date().toISOString(),
    })
    .eq('id', conversation.id);

  await flagBroadcastReplyIfAny(accountId, contactRecord.id);

  const inboundText = contentText ?? '';

  const flowResult = await dispatchInboundToFlows({
    accountId,
    userId: configOwnerUserId,
    contactId: contactRecord.id,
    conversationId: conversation.id,
    message: {
      kind: 'text',
      text: inboundText,
      meta_message_id: waMessageId,
    },
    isFirstInboundMessage,
  });
  const flowConsumed = flowResult.consumed;

  const automationTriggers: (
    | 'new_contact_created'
    | 'first_inbound_message'
    | 'new_message_received'
    | 'keyword_match'
  )[] = [];
  if (!flowConsumed) {
    automationTriggers.push('new_message_received', 'keyword_match');
  }
  if (contactOutcome.wasCreated) automationTriggers.unshift('new_contact_created');
  if (isFirstInboundMessage) automationTriggers.unshift('first_inbound_message');

  for (const triggerType of automationTriggers) {
    runAutomationsForTrigger({
      accountId,
      triggerType,
      contactId: contactRecord.id,
      context: {
        message_text: inboundText,
        conversation_id: conversation.id,
      },
    }).catch((err) => console.error('[automations] dispatch failed:', err));
  }

  if (!flowConsumed && inboundText.trim()) {
    await dispatchInboundToAiReply({
      accountId,
      conversationId: conversation.id,
      contactId: contactRecord.id,
      configOwnerUserId,
    });
  }

  await dispatchWebhookEvent(db, accountId, 'message.received', {
    conversation_id: conversation.id,
    contact_id: contactRecord.id,
    whatsapp_message_id: waMessageId,
    content_type: contentType,
    text: contentText,
  });
}

const BAILEYS_STATUS_MAP: Record<number, 'sent' | 'delivered' | 'read'> = {
  2: 'sent',
  3: 'delivered',
  4: 'read',
};

export async function processBaileysStatusUpdate(
  accountId: string,
  update: WAMessageUpdate,
): Promise<void> {
  const waMessageId = update.key.id;
  const rawStatus = update.update.status;
  if (!waMessageId || typeof rawStatus !== 'number') return;

  const mapped = BAILEYS_STATUS_MAP[rawStatus];
  if (!mapped) return;

  const db = supabaseAdmin();
  await db
    .from('messages')
    .update({ status: mapped })
    .eq('message_id', waMessageId);

  const tsIso = new Date().toISOString();
  const { data: recipient } = await db
    .from('broadcast_recipients')
    .select('id, status')
    .eq('whatsapp_message_id', waMessageId)
    .maybeSingle();

  if (recipient) {
    const order = ['pending', 'sent', 'delivered', 'read', 'replied'];
    if (order.indexOf(mapped) > order.indexOf(recipient.status)) {
      const patch: Record<string, unknown> = { status: mapped };
      if (mapped === 'delivered') patch.delivered_at = tsIso;
      if (mapped === 'read') patch.read_at = tsIso;
      await db
        .from('broadcast_recipients')
        .update(patch)
        .eq('id', recipient.id);
    }
  }

  const { data: msgRow } = await db
    .from('messages')
    .select('conversation_id')
    .eq('message_id', waMessageId)
    .limit(1)
    .maybeSingle();

  if (msgRow?.conversation_id) {
    await dispatchWebhookEvent(db, accountId, 'message.status_updated', {
      whatsapp_message_id: waMessageId,
      conversation_id: msgRow.conversation_id,
      status: mapped,
    });
  }
}

