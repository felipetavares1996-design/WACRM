'use client';

import { useEffect, useState, useCallback } from 'react';
import { toast } from 'sonner';
import {
  CheckCircle2,
  Loader2,
  LogOut,
  Phone,
  QrCode,
  RefreshCw,
  Smartphone,
  WifiOff,
  AlertTriangle,
} from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useAuth } from '@/hooks/use-auth';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { SettingsPanelHead } from './settings-panel-head';

type QrSessionStatus = 'disconnected' | 'connecting' | 'qr' | 'connected';

interface QrSessionState {
  status: QrSessionStatus;
  connected: boolean;
  qrDataUrl: string | null;
  phoneNumber: string | null;
  pushName: string | null;
  connectedAt: string | null;
  lastError: string | null;
  canManage: boolean;
}

function formatPhone(raw: string | null): string {
  if (!raw) return '—';
  const digits = raw.replace(/\D/g, '');
  if (digits.length === 13 && digits.startsWith('55')) {
    return `+${digits.slice(0, 2)} (${digits.slice(2, 4)}) ${digits.slice(4, 9)}-${digits.slice(9)}`;
  }
  if (digits.length === 12 && digits.startsWith('55')) {
    return `+${digits.slice(0, 2)} (${digits.slice(2, 4)}) ${digits.slice(4, 8)}-${digits.slice(8)}`;
  }
  return `+${digits}`;
}

export function WhatsAppConfig() {
  const t = useTranslations('Settings.whatsapp');
  const { loading: authLoading, profileLoading } = useAuth();

  const [loading, setLoading] = useState(true);
  const [starting, setStarting] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [session, setSession] = useState<QrSessionState>({
    status: 'disconnected',
    connected: false,
    qrDataUrl: null,
    phoneNumber: null,
    pushName: null,
    connectedAt: null,
    lastError: null,
    canManage: true,
  });

  const fetchStatus = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const res = await fetch('/api/whatsapp/qr', { cache: 'no-store' });
      const data = await res.json();
      if (!res.ok) {
        if (!silent) toast.error(data.error || t('qrLoadError'));
        return;
      }
      setSession({
        status: data.status ?? 'disconnected',
        connected: Boolean(data.connected),
        qrDataUrl: data.qrDataUrl ?? null,
        phoneNumber: data.phoneNumber ?? null,
        pushName: data.pushName ?? null,
        connectedAt: data.connectedAt ?? null,
        lastError: data.lastError ?? null,
        canManage: data.canManage !== false,
      });
    } catch {
      if (!silent) toast.error(t('qrLoadError'));
    } finally {
      if (!silent) setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    if (authLoading || profileLoading) return;
    void fetchStatus(false);
  }, [authLoading, profileLoading, fetchStatus]);

  // Poll every 2s while waiting for QR scan or connecting, and every 10s while connected
  useEffect(() => {
    if (loading) return;
    if (session.status === 'disconnected') return;

    const intervalMs = session.status === 'connected' ? 10000 : 2000;
    const timer = setInterval(() => {
      void fetchStatus(true);
    }, intervalMs);

    return () => clearInterval(timer);
  }, [loading, session.status, fetchStatus]);

  const handleConnect = async () => {
    setStarting(true);
    try {
      const res = await fetch('/api/whatsapp/qr', { method: 'POST' });
      const data = await res.json();
      if (!res.ok) {
        toast.error(data.error || t('qrStartError'));
        return;
      }
      setSession({
        status: data.status ?? 'connecting',
        connected: Boolean(data.connected),
        qrDataUrl: data.qrDataUrl ?? null,
        phoneNumber: data.phoneNumber ?? null,
        pushName: data.pushName ?? null,
        connectedAt: data.connectedAt ?? null,
        lastError: data.lastError ?? null,
        canManage: data.canManage !== false,
      });
      if (data.connected) {
        toast.success(t('qrConnectedToast'));
      }
    } catch {
      toast.error(t('qrStartError'));
    } finally {
      setStarting(false);
    }
  };

  const handleDisconnect = async () => {
    setDisconnecting(true);
    try {
      const res = await fetch('/api/whatsapp/qr', { method: 'DELETE' });
      const data = await res.json();
      if (!res.ok) {
        toast.error(data.error || t('qrDisconnectError'));
        return;
      }
      setSession((prev) => ({
        ...prev,
        status: 'disconnected',
        connected: false,
        qrDataUrl: null,
        phoneNumber: null,
        pushName: null,
        connectedAt: null,
        lastError: null,
      }));
      toast.success(t('qrDisconnectedToast'));
    } catch {
      toast.error(t('qrDisconnectError'));
    } finally {
      setDisconnecting(false);
    }
  };

  if (loading) {
    return (
      <div className="space-y-6">
        <SettingsPanelHead
          title={t('title')}
          description={t('qrDescription')}
        />
        <div className="flex items-center justify-center py-12">
          <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <SettingsPanelHead
        title={t('title')}
        description={t('qrDescription')}
      />

      {session.lastError && (
        <Alert className="border-amber-500/40 bg-amber-500/10 text-amber-300">
          <AlertTriangle className="h-4 w-4 text-amber-400" />
          <AlertTitle>{t('qrWarningTitle')}</AlertTitle>
          <AlertDescription className="text-amber-200/90">
            {session.lastError}
          </AlertDescription>
        </Alert>
      )}

      {/* Main QR Code Connection Card */}
      <Card className="border-border bg-card">
        <CardHeader className="flex flex-row items-center justify-between gap-4">
          <div className="space-y-1">
            <CardTitle className="flex items-center gap-2 text-base text-foreground">
              <QrCode className="h-5 w-5 text-primary" />
              {t('qrCardTitle')}
            </CardTitle>
            <CardDescription className="text-muted-foreground">
              {t('qrCardDesc')}
            </CardDescription>
          </div>

          <div
            className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium ${
              session.status === 'connected'
                ? 'bg-emerald-500/15 text-emerald-400'
                : session.status === 'qr' || session.status === 'connecting'
                  ? 'bg-amber-500/15 text-amber-400'
                  : 'bg-muted text-muted-foreground'
            }`}
          >
            {session.status === 'connected' ? (
              <>
                <CheckCircle2 className="h-3.5 w-3.5" />
                {t('qrStatusConnected')}
              </>
            ) : session.status === 'qr' ? (
              <>
                <QrCode className="h-3.5 w-3.5" />
                {t('qrStatusWaitingScan')}
              </>
            ) : session.status === 'connecting' ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                {t('qrStatusConnecting')}
              </>
            ) : (
              <>
                <WifiOff className="h-3.5 w-3.5" />
                {t('notConnected')}
              </>
            )}
          </div>
        </CardHeader>

        <CardContent>
          {/* State 1: Connected */}
          {session.status === 'connected' && (
            <div className="space-y-5">
              <div className="flex flex-col gap-4 rounded-xl border border-emerald-500/30 bg-emerald-500/5 p-5 sm:flex-row sm:items-center sm:justify-between">
                <div className="flex items-center gap-4">
                  <div className="flex h-12 w-12 items-center justify-center rounded-full bg-emerald-500/15 text-emerald-400">
                    <Phone className="h-5 w-5" />
                  </div>
                  <div className="space-y-0.5">
                    <p className="text-sm font-semibold text-foreground">
                      {session.pushName || t('qrConnectedDevice')}
                    </p>
                    <p className="font-mono text-sm text-emerald-400">
                      {formatPhone(session.phoneNumber)}
                    </p>
                    {session.connectedAt && (
                      <p className="text-xs text-muted-foreground">
                        {t('qrConnectedSince', {
                          date: new Date(session.connectedAt).toLocaleString(),
                        })}
                      </p>
                    )}
                  </div>
                </div>

                {session.canManage && (
                  <Button
                    type="button"
                    variant="outline"
                    onClick={handleDisconnect}
                    disabled={disconnecting}
                    className="border-destructive/40 text-destructive hover:bg-destructive/10 hover:text-destructive"
                  >
                    {disconnecting ? (
                      <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                    ) : (
                      <LogOut className="mr-2 h-4 w-4" />
                    )}
                    {disconnecting ? t('qrDisconnecting') : t('qrDisconnect')}
                  </Button>
                )}
              </div>
            </div>
          )}

          {/* State 2: Waiting for QR Code scan */}
          {session.status === 'qr' && (
            <div className="grid gap-6 md:grid-cols-[auto_1fr] md:items-center">
              <div className="flex flex-col items-center justify-center rounded-xl border border-border bg-white p-4 shadow-sm">
                {session.qrDataUrl ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img
                    src={session.qrDataUrl}
                    alt="WhatsApp QR Code"
                    className="h-64 w-64 rounded-md"
                  />
                ) : (
                  <div className="flex h-64 w-64 items-center justify-center">
                    <Loader2 className="h-8 w-8 animate-spin text-slate-500" />
                  </div>
                )}
              </div>

              <div className="space-y-4">
                <div className="space-y-1">
                  <h3 className="flex items-center gap-2 text-sm font-semibold text-foreground">
                    <Smartphone className="h-4 w-4 text-primary" />
                    {t('qrInstructionsTitle')}
                  </h3>
                  <ol className="list-inside list-decimal space-y-2 text-sm text-muted-foreground">
                    <li>{t('qrStep1')}</li>
                    <li>{t('qrStep2')}</li>
                    <li>{t('qrStep3')}</li>
                    <li>{t('qrStep4')}</li>
                  </ol>
                </div>

                <p className="text-xs text-muted-foreground">
                  {t('qrAutoRefreshHint')}
                </p>

                {session.canManage && (
                  <div className="flex flex-wrap gap-2 pt-1">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={handleConnect}
                      disabled={starting}
                    >
                      <RefreshCw
                        className={`mr-2 h-3.5 w-3.5 ${starting ? 'animate-spin' : ''}`}
                      />
                      {t('qrRegenerate')}
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={handleDisconnect}
                      disabled={disconnecting}
                      className="text-muted-foreground hover:text-foreground"
                    >
                      {t('qrCancel')}
                    </Button>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* State 3: Connecting */}
          {session.status === 'connecting' && (
            <div className="flex flex-col items-center justify-center gap-3 py-10 text-center">
              <Loader2 className="h-8 w-8 animate-spin text-primary" />
              <div className="space-y-1">
                <p className="text-sm font-medium text-foreground">
                  {t('qrGeneratingTitle')}
                </p>
                <p className="text-xs text-muted-foreground">
                  {t('qrGeneratingDesc')}
                </p>
              </div>
              {session.canManage && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={handleDisconnect}
                  disabled={disconnecting}
                  className="mt-2"
                >
                  {t('qrCancel')}
                </Button>
              )}
            </div>
          )}

          {/* State 4: Disconnected */}
          {session.status === 'disconnected' && (
            <div className="flex flex-col items-center justify-center gap-4 rounded-xl border border-dashed border-border bg-muted/20 px-6 py-10 text-center">
              <div className="flex h-14 w-14 items-center justify-center rounded-full bg-primary/10 text-primary">
                <QrCode className="h-7 w-7" />
              </div>
              <div className="max-w-md space-y-1">
                <p className="text-base font-medium text-foreground">
                  {t('qrDisconnectedTitle')}
                </p>
                <p className="text-sm text-muted-foreground">
                  {t('qrDisconnectedDesc')}
                </p>
              </div>

              {session.canManage ? (
                <Button
                  type="button"
                  onClick={handleConnect}
                  disabled={starting}
                  className="mt-1 bg-primary text-primary-foreground hover:bg-primary/90"
                >
                  {starting ? (
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  ) : (
                    <QrCode className="mr-2 h-4 w-4" />
                  )}
                  {starting ? t('qrGeneratingBtn') : t('qrConnectBtn')}
                </Button>
              ) : (
                <p className="text-xs text-muted-foreground">
                  {t('qrAdminOnlyHint')}
                </p>
              )}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
