export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { resumeAllSavedBaileysSessions } = await import(
      '@/lib/whatsapp/baileys-manager'
    );
    // Fire-and-forget so healthchecks/startup never block on WhatsApp WS handshake
    void resumeAllSavedBaileysSessions();
  }
}

