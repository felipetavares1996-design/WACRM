import { NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import {
  canManageWhatsApp,
  resolveWhatsAppActor,
} from '@/lib/whatsapp/access';
import {
  disconnectBaileysSession,
  getBaileysSessionStatus,
} from '@/lib/whatsapp/baileys-manager';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/whatsapp/config
 *
 * Returns the live QR Code (Baileys) connection status in the response
 * shape expected by SettingsOverview and other health checks.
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
        {
          connected: false,
          status: 'disconnected',
          reason: 'no_account',
          message: 'Your profile is not linked to an account.',
        },
        { status: 200 },
      );
    }

    const snapshot = await getBaileysSessionStatus(actor.accountId, {
      autoResume: true,
    });

    if (snapshot.status === 'connected') {
      return NextResponse.json({
        connected: true,
        status: 'connected',
        provider: 'baileys',
        phone_info: {
          id: snapshot.phoneNumber ?? 'baileys',
          display_phone_number: snapshot.phoneNumber ?? '',
          verified_name: snapshot.pushName ?? undefined,
        },
        connected_at: snapshot.connectedAt,
      });
    }

    return NextResponse.json(
      {
        connected: false,
        status: snapshot.status,
        provider: 'baileys',
        reason: snapshot.status === 'disconnected' ? 'disconnected' : snapshot.status,
        message:
          snapshot.lastError ??
          'WhatsApp não conectado. Escaneie o QR Code em Configurações → WhatsApp.',
      },
      { status: 200 },
    );
  } catch (error) {
    console.error('Error in WhatsApp config GET:', error);
    return NextResponse.json(
      { connected: false, reason: 'unknown', message: 'Internal server error' },
      { status: 500 },
    );
  }
}

/**
 * DELETE /api/whatsapp/config
 * Disconnects the active QR Code session and removes whatsapp_config row.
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

    await supabase
      .from('whatsapp_config')
      .delete()
      .eq('account_id', actor.accountId);

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('Error in WhatsApp config DELETE:', error);
    return NextResponse.json(
      { error: 'Failed to reset configuration' },
      { status: 500 },
    );
  }
}
