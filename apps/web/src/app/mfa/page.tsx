'use client';

import React, { useState } from 'react';
import { useRouter } from 'next/navigation';
import { apiClient, ApiClientError } from '@/lib/api-client';
import { Button, Input, Alert } from '@/components/ui';
import { Mail, ArrowRight } from 'lucide-react';
import { KalpakLogo } from '@/components/KalpakLogo';
import { getDefaultDashboardForRole, buildTenantSubdomainUrl } from '@/lib/subdomain';

export default function MfaChallengePage() {
  const router = useRouter();
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [isSending, setIsSending] = useState(false);

  const handleResend = async () => {
    setError(null);
    setNotice(null);
    setIsSending(true);
    try {
      const res = await apiClient<{ otpSentTo?: string }>('/auth/mfa/resend', { method: 'POST' });
      setCode('');
      setNotice(`A new code was sent${res.otpSentTo ? ` to ${res.otpSentTo}` : ''}. The earlier code no longer works.`);
    } catch (err) {
      setError(err instanceof ApiClientError ? err.errorResponse.message || 'Could not send a new code.' : 'Could not send a new code.');
    } finally {
      setIsSending(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setIsLoading(true);

    try {
      await apiClient('/auth/mfa/verify', {
        method: 'POST',
        body: JSON.stringify({ code: code.trim() }),
      });

      const me = await apiClient<{
        user: { isSuperAdmin: boolean };
        activeRole?: string | null;
        activeTenant?: { slug: string } | null;
      }>('/auth/me');

      const isSuperAdmin = Boolean(me.user?.isSuperAdmin || me.activeRole === 'SUPER_ADMIN');
      const targetTenantSlug = me.activeTenant?.slug;
      const defaultDest = getDefaultDashboardForRole(me.activeRole, isSuperAdmin, targetTenantSlug);

      if (targetTenantSlug && !defaultDest.startsWith('/super-admin') && me.activeRole !== 'CUSTOMER') {
        window.location.href = buildTenantSubdomainUrl(targetTenantSlug, defaultDest);
      } else {
        window.location.href = defaultDest;
      }
    } catch (err) {
      if (err instanceof ApiClientError) {
        setError(err.errorResponse.message || 'Wrong code. Please try again.');
      } else {
        setError('Network error. Please try again.');
      }
    } finally {
      setIsLoading(false);
    }
  };

  const handleLogout = async () => {
    try {
      await apiClient('/auth/logout', { method: 'POST' });
    } catch {
      // Ignore
    } finally {
      router.push('/login');
    }
  };

  return (
    <main className="min-h-screen flex items-center justify-center p-6 bg-slate-50 selection:bg-orange-500 selection:text-white">
      <div className="w-full max-w-md bg-white p-8 sm:p-10 rounded-2xl border border-slate-200/80 shadow-xl shadow-orange-500/5">
        <div className="mb-6">
          <div className="mb-6">
            <KalpakLogo size="sm" href="/" />
          </div>

          <div className="w-12 h-12 rounded-2xl bg-orange-500/10 text-orange-600 border border-orange-500/20 flex items-center justify-center mb-4">
            <Mail className="w-6 h-6" />
          </div>
          <h1 className="text-2xl font-extrabold text-slate-900 tracking-tight">Check your email</h1>
          <p className="text-sm text-slate-500 mt-1">
            Enter the 6-digit sign-in code we e-mailed you. It works for 10 minutes.
          </p>
        </div>

        {error && (
          <div className="mb-6">
            <Alert variant="error">{error}</Alert>
          </div>
        )}
        {notice && !error && (
          <div className="mb-6">
            <Alert variant="success">{notice}</Alert>
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <Input
              id="mfa-code"
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              label="6-digit code"
              required
              autoFocus
              maxLength={6}
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
              placeholder="123456"
              className="text-center tracking-widest text-2xl font-mono font-bold"
            />
          </div>

          <Button
            type="submit"
            isLoading={isLoading}
            className="w-full h-11 text-sm font-extrabold text-white bg-gradient-to-r from-orange-500 via-amber-500 to-orange-600 hover:from-orange-600 hover:to-amber-700 shadow-lg shadow-orange-500/25 mt-2"
          >
            <span>Verify & Access Workspace</span>
            <ArrowRight className="ml-2 w-4 h-4" />
          </Button>

          <div className="flex items-center justify-between pt-3 text-xs">
            <button
              type="button"
              onClick={() => void handleResend()}
              disabled={isSending}
              className="text-orange-600 hover:text-orange-700 font-bold transition-colors disabled:text-slate-400"
            >
              {isSending ? 'Sending...' : 'Send a new code'}
            </button>

            <button
              type="button"
              onClick={handleLogout}
              className="text-slate-400 hover:text-slate-600 transition-colors"
            >
              Cancel & Sign Out
            </button>
          </div>
        </form>
      </div>
    </main>
  );
}
