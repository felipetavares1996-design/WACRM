'use client';

/**
 * WhatsAppEmbeddedSignup
 *
 * Drives the Embedded Signup v4 flow client-side:
 *  1. Loads the FB JS SDK lazily.
 *  2. Registers a window.message listener for session logging
 *     (captures waba_id + phone_number_id from the Meta popup).
 *  3. Calls FB.login() with the configured config_id.
 *  4. POSTs { code, waba_id, phone_number_id } to /api/whatsapp/oauth.
 *  5. Calls onSuccess() so the parent refreshes state.
 *
 * Required env vars (public):
 *   NEXT_PUBLIC_META_APP_ID     — Meta App ID
 *   NEXT_PUBLIC_META_CONFIG_ID  — Facebook Login for Business config ID
 */

import { useEffect, useRef, useState, useCallback } from 'react';
import { toast } from 'sonner';
import { Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';

declare global {
  interface Window {
    FB: {
      init: (opts: Record<string, unknown>) => void;
      login: (cb: (r: FbAuthResponse) => void, opts: Record<string, unknown>) => void;
    };
    fbAsyncInit?: () => void;
  }
}

interface FbAuthResponse {
  status: string;
  authResponse?: { code?: string };
}

export interface EmbeddedSignupResult {
  phone_info: { id: string; display_phone_number?: string; verified_name?: string };
  waba_id: string;
  registration_skipped: boolean;
}

interface MetaSessionMessage {
  type?: string;
  event?: string;
  data?: { phone_number_id?: string; waba_id?: string; waba_ids?: string[] };
}

interface Props {
  onSuccess: (result: EmbeddedSignupResult) => void;
  disabled?: boolean;
}

export function WhatsAppEmbeddedSignup({ onSuccess, disabled }: Props) {
  const [connecting, setConnecting] = useState(false);
  const sessionDataRef = useRef<{ waba_id?: string; phone_number_id?: string; waba_ids?: string[] }>({});
  const appId = process.env.NEXT_PUBLIC_META_APP_ID;
  const configId = process.env.NEXT_PUBLIC_META_CONFIG_ID;

  // Load FB JS SDK once.
  useEffect(() => {
    if (typeof window === 'undefined' || !appId) return;
    if (document.getElementById('facebook-jssdk')) return;
    window.fbAsyncInit = function () {
      window.FB.init({ appId, autoLogAppEvents: true, xfbml: false, version: 'v21.0' });
    };
    const s = document.createElement('script');
    s.id = 'facebook-jssdk';
    s.src = 'https://connect.facebook.net/en_US/sdk.js';
    s.async = true;
    s.defer = true;
    document.body.appendChild(s);
  }, [appId]);

  // Session-logging: captures waba_id + phone_number_id from popup.
  const handleMessage = useCallback((event: MessageEvent) => {
    if (event.origin !== 'https://www.facebook.com' &&
        event.origin !== 'https://web.facebook.com') return;
    try {
      const d: MetaSessionMessage =
        typeof event.data === 'string' ? JSON.parse(event.data) : event.data;
      if (d?.type === 'WA_EMBEDDED_SIGNUP' && d?.event?.startsWith('FINISH')) {
        sessionDataRef.current = { waba_id: d.data?.waba_id, phone_number_id: d.data?.phone_number_id, waba_ids: d.data?.waba_ids };
      }
    } catch { /* ignore non-JSON */ }
  }, []);

  useEffect(() => {
    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, [handleMessage]);

  async function handleClick() {
    if (!window.FB) {
      toast.error('Facebook SDK not loaded yet. Wait a moment and try again.');
      return;
    }
    if (!configId) {
      toast.error('NEXT_PUBLIC_META_CONFIG_ID is not set. Contact your administrator.');
      return;
    }
    setConnecting(true);
    sessionDataRef.current = {};
    const stateResponse = await fetch('/api/whatsapp/oauth', { headers: { 'x-wacrm-oauth': '1' } });
    const { state } = await stateResponse.json() as { state?: string };
    if (!stateResponse.ok || !state) {
      setConnecting(false);
      toast.error('Could not start the Meta authorization session.');
      return;
    }

    window.FB.login(async (response: FbAuthResponse) => {
      if (response.status !== 'connected' || !response.authResponse?.code) {
        setConnecting(false);
        if (response.status !== 'unknown') {
          toast.error('Meta authorisation was not completed. Please try again.');
        }
        return;
      }
      const { code } = response.authResponse;
      const { waba_id, phone_number_id, waba_ids } = sessionDataRef.current;
      try {
        const res = await fetch('/api/whatsapp/oauth', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-wacrm-oauth': '1' },
          body: JSON.stringify({ code, state, waba_id, phone_number_id, waba_ids }),
        });
        const data = await res.json();
        if (!res.ok || !data.success || data.error || data.webhook_status === 'error') {
          toast.error(data.error || 'Connection failed. Please try again.');
          return;
        }
        const name = data.phone_info?.verified_name || data.phone_info?.display_phone_number;
        toast.success(
          name
            ? `Authorization saved: ${name}. Webhook and registration status remain pending.`
            : 'Authorization saved. Webhook and registration status remain pending.',
          { duration: 8000 }
        );
        onSuccess(data as EmbeddedSignupResult);
      } catch (err) {
        console.error('[EmbeddedSignup] failed:', err);
        toast.error('Network error. Please try again.');
      } finally {
        setConnecting(false);
      }
    }, { config_id: configId, response_type: 'code', override_default_response_type: true, extras: { setup: {} } });
  }

  if (!appId || !configId) {
    return (
      <p className="text-xs text-amber-400">
        OAuth not configured — set{' '}
        <code className="font-mono">NEXT_PUBLIC_META_APP_ID</code> and{' '}
        <code className="font-mono">NEXT_PUBLIC_META_CONFIG_ID</code>.
      </p>
    );
  }

  return (
    <Button
      type="button"
      onClick={handleClick}
      disabled={disabled || connecting}
      className="bg-[#1877f2] hover:bg-[#1464d8] text-white font-semibold gap-2 w-full sm:w-auto"
    >
      {connecting ? (
        <><Loader2 className="size-4 animate-spin" />Connecting…</>
      ) : (
        <>
          <svg viewBox="0 0 24 24" fill="currentColor" className="size-4" aria-hidden>
            <path d="M24 12.073C24 5.404 18.627 0 12 0S0 5.404 0 12.073C0 18.1 4.388 23.094 10.125 24v-8.437H7.078v-3.49h3.047v-2.66c0-3.025 1.791-4.697 4.533-4.697 1.313 0 2.686.236 2.686.236v2.971H15.83c-1.491 0-1.956.93-1.956 1.874v2.276h3.328l-.532 3.49h-2.796V24C19.612 23.094 24 18.1 24 12.073z" />
          </svg>
          Connect with Meta
        </>
      )}
    </Button>
  );
}
