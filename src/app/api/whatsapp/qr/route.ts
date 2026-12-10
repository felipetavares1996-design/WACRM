import { NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import {
  canManageWhatsApp,
  resolveWhatsAppActor,
} from '@/lib/whatsapp/access';
import {
  disconnectBaileysSession,
  getBaileysSessionStatus,
  startBaileysSession,
} from '@/lib/whatsapp/baileys-manager';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/whatsapp/qr
 * Returns the live Baileys session status and QR Code data URL (if waiting for scan).
 */
export async function GET() {
  try {
    const supabase = await createClient();
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser();

    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const actor = await resolveWhatsAppActor(supabase, user.id);
    if (!actor) {
      return NextResponse.json(
        { error: 'Your profile is not linked to an account.' },
        { status: 403 },
      );
    }

    const snapshot = await getBaileysSessionStatus(actor.accountId, {
      autoResume: true,
    });

    return NextResponse.json({
      ...snapshot,
      connected: snapshot.status === 'connected',
      canManage: canManageWhatsApp(actor),
    });
  } catch (err) {
    console.error('[whatsapp/qr GET] error:', err);
    return NextResponse.json(
      { error: 'Failed to load WhatsApp QR status' },
      { status: 500 },
    );
  }
}

/**
 * POST /api/whatsapp/qr
 * Starts a Baileys QR Code connection session for the caller's account.
 */
export async function POST() {
  try {
    const supabase = await createClient();
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser();

    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const actor = await resolveWhatsAppActor(supabase, user.id);
    if (!actor) {
      return NextResponse.json(
        { error: 'Your profile is not linked to an account.' },
        { status: 403 },
      );
    }
    if (!canManageWhatsApp(actor)) {
      return NextResponse.json(
        { error: 'Administrator permission required.' },
        { status: 403 },
      );
    }

    const snapshot = await startBaileysSession(actor.accountId, user.id);

    return NextResponse.json({
      ...snapshot,
      connected: snapshot.status === 'connected',
      canManage: true,
    });
  } catch (err) {
    console.error('[whatsapp/qr POST] error:', err);
    const message =
      err instanceof Error ? err.message : 'Failed to start WhatsApp session';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

/**
 * DELETE /api/whatsapp/qr
 * Logs out and clears the Baileys WhatsApp session for the caller's account.
 */
export async function DELETE() {
  try {
    const supabase = await createClient();
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser();

    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const actor = await resolveWhatsAppActor(supabase, user.id);
    if (!actor) {
      return NextResponse.json(
        { error: 'Your profile is not linked to an account.' },
        { status: 403 },
      );
    }
    if (!canManageWhatsApp(actor)) {
      return NextResponse.json(
        { error: 'Administrator permission required.' },
        { status: 403 },
      );
    }

    await disconnectBaileysSession(actor.accountId, user.id);

    return NextResponse.json({
      status: 'disconnected',
      connected: false,
      qrDataUrl: null,
      phoneNumber: null,
      pushName: null,
      connectedAt: null,
      lastError: null,
    });
  } catch (err) {
    console.error('[whatsapp/qr DELETE] error:', err);
    return NextResponse.json(
      { error: 'Failed to disconnect WhatsApp session' },
      { status: 500 },
    );
  }
}

