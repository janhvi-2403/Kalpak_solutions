'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { apiClient, ApiClientError } from '@/lib/api-client';

const errorText = (err: unknown, fallback: string) =>
  err instanceof ApiClientError ? err.errorResponse?.message || fallback : fallback;

const input = 'mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-500/30';
const label = 'block text-xs font-semibold text-slate-700';

/** Change my password (needs the current one; other devices are signed out). */
export function ChangePasswordCard() {
  const [form, setForm] = useState({ current: '', next: '', confirm: '' });
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (form.next !== form.confirm) {
      setMsg({ ok: false, text: 'The new passwords do not match.' });
      return;
    }
    setBusy(true);
    setMsg(null);
    try {
      const r = await apiClient<{ message: string }>('/auth/change-password', {
        method: 'POST',
        body: JSON.stringify({ currentPassword: form.current, newPassword: form.next }),
      });
      setForm({ current: '', next: '', confirm: '' });
      setMsg({ ok: true, text: r.message });
    } catch (err) {
      setMsg({ ok: false, text: errorText(err, 'Could not change the password.') });
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} className="space-y-3 rounded-2xl border border-slate-200 bg-white p-5">
      <div>
        <p className="text-sm font-bold text-slate-900">Change password</p>
        <p className="text-xs text-slate-500">At least 10 characters with upper and lower case letters, numbers and a symbol, or a long passphrase.</p>
      </div>
      <label className={label}>
        Current password
        <input type="password" autoComplete="current-password" required className={input} value={form.current} onChange={(e) => setForm({ ...form, current: e.target.value })} />
      </label>
      <label className={label}>
        New password
        <input type="password" autoComplete="new-password" required minLength={10} maxLength={128} className={input} value={form.next} onChange={(e) => setForm({ ...form, next: e.target.value })} />
      </label>
      <label className={label}>
        Repeat new password
        <input type="password" autoComplete="new-password" required minLength={10} maxLength={128} className={input} value={form.confirm} onChange={(e) => setForm({ ...form, confirm: e.target.value })} />
      </label>
      {msg && <p className={`rounded-lg px-3 py-2 text-xs ${msg.ok ? 'bg-emerald-50 text-emerald-900' : 'bg-rose-50 text-rose-800'}`}>{msg.text}</p>}
      <button type="submit" disabled={busy} className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-700 disabled:opacity-50">
        {busy ? 'Saving...' : 'Change password'}
      </button>
    </form>
  );
}

interface MfaSetup {
  secret: string;
  qrCode: string;
  backupCodes: string[];
}

/** Two-factor authentication with an authenticator app (Google Authenticator, Microsoft Authenticator...). */
export function TwoFactorCard() {
  const [status, setStatus] = useState<{ mfaEnabled: boolean; backupCodesRemaining: number } | null>(null);
  const [setup, setSetup] = useState<MfaSetup | null>(null);
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [disabling, setDisabling] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const load = useCallback(async () => {
    try {
      setStatus(await apiClient<{ mfaEnabled: boolean; backupCodesRemaining: number }>('/auth/mfa/status'));
    } catch {
      setStatus({ mfaEnabled: false, backupCodesRemaining: 0 });
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setMsg(null);
    try {
      await fn();
    } catch (err) {
      setMsg({ ok: false, text: errorText(err, 'Something went wrong.') });
    } finally {
      setBusy(false);
    }
  };

  if (!status) return <p className="text-sm text-slate-500">Loading 2FA status...</p>;

  return (
    <div className="space-y-3 rounded-2xl border border-slate-200 bg-white p-5">
      <div className="flex items-start justify-between gap-2">
        <div>
          <p className="text-sm font-bold text-slate-900">Two-factor authentication (2FA)</p>
          <p className="text-xs text-slate-500">After your password, sign-in also asks for a 6-digit code from an authenticator app on your phone.</p>
        </div>
        <span className={`rounded-full px-2.5 py-1 text-[11px] font-semibold ${status.mfaEnabled ? 'bg-emerald-100 text-emerald-800' : 'bg-amber-100 text-amber-900'}`}>
          {status.mfaEnabled ? 'On' : 'Off'}
        </span>
      </div>

      {msg && <p className={`rounded-lg px-3 py-2 text-xs ${msg.ok ? 'bg-emerald-50 text-emerald-900' : 'bg-rose-50 text-rose-800'}`}>{msg.text}</p>}

      {!status.mfaEnabled && !setup && (
        <button
          type="button"
          disabled={busy}
          onClick={() =>
            run(async () => {
              setSetup(await apiClient<MfaSetup>('/auth/mfa/setup', { method: 'POST' }));
              setCode('');
            })
          }
          className="rounded-lg bg-emerald-600 px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
        >
          Turn on 2FA
        </button>
      )}

      {setup && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            run(async () => {
              await apiClient('/auth/mfa/enable', { method: 'POST', body: JSON.stringify({ code: code.trim() }) });
              setSetup(null);
              setMsg({ ok: true, text: '2FA is on. Keep your backup codes somewhere safe.' });
              await load();
            });
          }}
          className="space-y-3"
        >
          <ol className="list-decimal space-y-1 pl-5 text-xs text-slate-700">
            <li>Open Google Authenticator or Microsoft Authenticator and scan this QR code.</li>
            <li>Save the backup codes below (each works once if you lose your phone).</li>
            <li>Type the 6-digit code shown in the app.</li>
          </ol>
          <div className="flex flex-wrap items-start gap-4">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={setup.qrCode} alt="QR code for your authenticator app" className="h-40 w-40 rounded-lg border border-slate-200" />
            <div className="min-w-0 flex-1 space-y-2">
              <p className="text-[11px] text-slate-500">
                Can&apos;t scan? Enter this key: <code className="break-all rounded bg-slate-100 px-1">{setup.secret}</code>
              </p>
              <div className="grid grid-cols-2 gap-1 rounded-lg bg-slate-50 p-2 font-mono text-[11px] text-slate-800">
                {setup.backupCodes.map((c) => (
                  <span key={c}>{c}</span>
                ))}
              </div>
            </div>
          </div>
          <div className="flex flex-wrap items-end gap-2">
            <label className={label}>
              6-digit code
              <input
                inputMode="numeric"
                pattern="\d{6}"
                maxLength={6}
                required
                className={`${input} w-32 tracking-widest`}
                value={code}
                onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
              />
            </label>
            <button type="submit" disabled={busy || code.length !== 6} className="rounded-lg bg-emerald-600 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">
              Confirm and turn on
            </button>
            <button type="button" onClick={() => setSetup(null)} className="px-2 py-2 text-sm font-semibold text-slate-600">
              Cancel
            </button>
          </div>
        </form>
      )}

      {status.mfaEnabled && (
        <>
          <p className="text-xs text-slate-600">Backup codes left: {status.backupCodesRemaining}</p>
          {!disabling ? (
            <button type="button" onClick={() => setDisabling(true)} className="text-xs font-semibold text-rose-600 hover:underline">
              Turn off 2FA
            </button>
          ) : (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                run(async () => {
                  await apiClient('/auth/mfa/disable', { method: 'POST', body: JSON.stringify({ password }) });
                  setPassword('');
                  setDisabling(false);
                  setMsg({ ok: true, text: '2FA is off.' });
                  await load();
                });
              }}
              className="flex flex-wrap items-end gap-2"
            >
              <label className={label}>
                Your password
                <input type="password" autoComplete="current-password" required className={input} value={password} onChange={(e) => setPassword(e.target.value)} />
              </label>
              <button type="submit" disabled={busy || !password} className="rounded-lg bg-rose-600 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">
                Turn off
              </button>
              <button type="button" onClick={() => setDisabling(false)} className="px-2 py-2 text-sm font-semibold text-slate-600">
                Cancel
              </button>
            </form>
          )}
        </>
      )}
    </div>
  );
}

/** Both cards side by side: "My account" security. */
export function AccountSecurity() {
  return (
    <div className="grid gap-6 lg:grid-cols-2">
      <ChangePasswordCard />
      <TwoFactorCard />
    </div>
  );
}
