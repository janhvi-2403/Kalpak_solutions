'use client';

import React, { useCallback, useEffect, useId, useMemo, useState } from 'react';
import { Check, Copy, Download, Eye, EyeOff, KeyRound, Loader2, ShieldCheck, ShieldOff, Smartphone, X } from 'lucide-react';
import { apiClient, ApiClientError } from '@/lib/api-client';

const errorText = (err: unknown, fallback: string) =>
  err instanceof ApiClientError ? err.errorResponse?.message || fallback : fallback;

type Notice = { ok: boolean; text: string } | null;

function NoticeBar({ notice }: { notice: Notice }) {
  if (!notice) return null;
  return (
    <div
      role={notice.ok ? 'status' : 'alert'}
      className={`flex items-start gap-2 rounded-xl px-3 py-2.5 text-sm ${
        notice.ok ? 'bg-emerald-50 text-emerald-900 ring-1 ring-emerald-200' : 'bg-rose-50 text-rose-900 ring-1 ring-rose-200'
      }`}
    >
      {notice.ok ? <Check className="mt-0.5 h-4 w-4 shrink-0" /> : <X className="mt-0.5 h-4 w-4 shrink-0" />}
      <span>{notice.text}</span>
    </div>
  );
}

/** Password field with a show/hide (eye) button. */
function PasswordInput({
  label,
  value,
  onChange,
  autoComplete,
  hint,
  invalid,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  autoComplete: 'current-password' | 'new-password';
  hint?: React.ReactNode;
  invalid?: boolean;
}) {
  const id = useId();
  const [show, setShow] = useState(false);
  return (
    <div>
      <label htmlFor={id} className="mb-1.5 block text-sm font-medium text-slate-700">
        {label}
      </label>
      <div className="relative">
        <input
          id={id}
          type={show ? 'text' : 'password'}
          autoComplete={autoComplete}
          value={value}
          maxLength={128}
          onChange={(e) => onChange(e.target.value)}
          aria-invalid={invalid || undefined}
          className={`w-full rounded-xl border bg-white py-2.5 pl-3.5 pr-11 text-sm text-slate-900 transition focus:outline-none focus:ring-4 ${
            invalid ? 'border-rose-300 focus:border-rose-400 focus:ring-rose-100' : 'border-slate-300 focus:border-blue-500 focus:ring-blue-100'
          }`}
        />
        <button
          type="button"
          onClick={() => setShow((s) => !s)}
          className="absolute inset-y-0 right-0 flex w-11 items-center justify-center rounded-r-xl text-slate-400 hover:text-slate-700 focus:outline-none focus-visible:text-blue-600"
          aria-label={show ? `Hide ${label.toLowerCase()}` : `Show ${label.toLowerCase()}`}
          aria-pressed={show}
        >
          {show ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
        </button>
      </div>
      {hint && <div className="mt-1.5">{hint}</div>}
    </div>
  );
}

/** Same rules as the server (auth.service passwordProblem). */
function checkPassword(p: string) {
  const kinds = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((r) => r.test(p)).length;
  const rules = [
    { ok: p.length >= 10, text: 'At least 10 characters' },
    { ok: /[a-z]/.test(p) && /[A-Z]/.test(p), text: 'Upper and lower case letters' },
    { ok: /\d/.test(p), text: 'A number' },
    { ok: /[^A-Za-z0-9]/.test(p), text: 'A symbol, e.g. ! @ # -' },
  ];
  const passphrase = p.length >= 16;
  const valid = p.length >= 10 && (kinds >= 3 || passphrase);
  const score = !p ? 0 : !valid ? 1 : p.length >= 14 && kinds >= 4 ? 4 : p.length >= 12 || kinds >= 4 ? 3 : 2;
  return { rules, valid, score, passphrase };
}

const STRENGTH = [
  { label: '', bar: 'bg-slate-200', text: 'text-slate-400' },
  { label: 'Too weak', bar: 'bg-rose-500', text: 'text-rose-600' },
  { label: 'Okay', bar: 'bg-amber-500', text: 'text-amber-600' },
  { label: 'Strong', bar: 'bg-emerald-500', text: 'text-emerald-600' },
  { label: 'Very strong', bar: 'bg-emerald-600', text: 'text-emerald-700' },
];

function CardHeader({ icon, title, subtitle, badge }: { icon: React.ReactNode; title: string; subtitle: string; badge?: React.ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-3 border-b border-slate-100 px-6 py-5">
      <div className="flex items-start gap-3">
        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-blue-50 text-blue-600">{icon}</div>
        <div>
          <h3 className="text-base font-semibold text-slate-900">{title}</h3>
          <p className="mt-0.5 text-sm text-slate-500">{subtitle}</p>
        </div>
      </div>
      {badge}
    </div>
  );
}

/** Change my password (needs the current one; other devices are signed out). */
export function ChangePasswordCard() {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);
  const check = useMemo(() => checkPassword(next), [next]);
  const mismatch = confirm.length > 0 && confirm !== next;
  const canSubmit = current.length > 0 && check.valid && confirm === next && !busy;
  const strength = STRENGTH[check.score]!;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmit) return;
    setBusy(true);
    setNotice(null);
    try {
      const r = await apiClient<{ message: string }>('/auth/change-password', {
        method: 'POST',
        body: JSON.stringify({ currentPassword: current, newPassword: next }),
      });
      setCurrent('');
      setNext('');
      setConfirm('');
      setNotice({ ok: true, text: r.message });
    } catch (err) {
      setNotice({ ok: false, text: errorText(err, 'Could not change the password.') });
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
      <CardHeader icon={<KeyRound className="h-5 w-5" />} title="Password" subtitle="Change the password you use to sign in." />
      <form onSubmit={submit} className="space-y-5 px-6 py-5">
        <PasswordInput label="Current password" value={current} onChange={setCurrent} autoComplete="current-password" />

        <PasswordInput
          label="New password"
          value={next}
          onChange={setNext}
          autoComplete="new-password"
          hint={
            <div className="space-y-2">
              <div className="flex items-center gap-3">
                <div className="flex flex-1 gap-1" aria-hidden>
                  {[1, 2, 3, 4].map((i) => (
                    <span key={i} className={`h-1.5 flex-1 rounded-full transition-colors ${check.score >= i ? strength.bar : 'bg-slate-200'}`} />
                  ))}
                </div>
                <span className={`w-20 text-right text-xs font-medium ${strength.text}`} aria-live="polite">
                  {strength.label}
                </span>
              </div>
              <ul className="grid grid-cols-1 gap-x-4 gap-y-1 sm:grid-cols-2">
                {check.rules.map((r) => (
                  <li key={r.text} className={`flex items-center gap-1.5 text-xs ${r.ok ? 'text-emerald-700' : 'text-slate-500'}`}>
                    {r.ok ? <Check className="h-3.5 w-3.5" /> : <span className="ml-1 mr-0.5 h-1.5 w-1.5 rounded-full bg-slate-300" />}
                    {r.text}
                  </li>
                ))}
              </ul>
              {check.passphrase && !check.rules.every((r) => r.ok) && (
                <p className="text-xs text-emerald-700">Long passphrase: that works too.</p>
              )}
            </div>
          }
        />

        <PasswordInput
          label="Confirm new password"
          value={confirm}
          onChange={setConfirm}
          autoComplete="new-password"
          invalid={mismatch}
          hint={
            mismatch ? (
              <p className="text-xs text-rose-600">Passwords do not match.</p>
            ) : confirm && confirm === next ? (
              <p className="flex items-center gap-1 text-xs text-emerald-700">
                <Check className="h-3.5 w-3.5" /> Passwords match
              </p>
            ) : null
          }
        />

        <NoticeBar notice={notice} />

        <div className="flex items-center justify-between gap-3 border-t border-slate-100 pt-4">
          <p className="text-xs text-slate-500">You will be signed out on your other devices.</p>
          <button
            type="submit"
            disabled={!canSubmit}
            className="inline-flex items-center gap-2 rounded-xl bg-blue-600 px-4 py-2.5 text-sm font-semibold text-white shadow-sm transition hover:bg-blue-700 disabled:cursor-not-allowed disabled:bg-slate-300"
          >
            {busy && <Loader2 className="h-4 w-4 animate-spin" />}
            Update password
          </button>
        </div>
      </form>
    </section>
  );
}

interface MfaSetup {
  secret: string;
  qrCode: string;
  backupCodes: string[];
}

function StepTitle({ n, children }: { n: number; children: React.ReactNode }) {
  return (
    <p className="flex items-center gap-2 text-sm font-semibold text-slate-900">
      <span className="flex h-6 w-6 items-center justify-center rounded-full bg-blue-600 text-xs font-bold text-white">{n}</span>
      {children}
    </p>
  );
}

/** Two-factor authentication with an authenticator app. */
export function TwoFactorCard() {
  const [status, setStatus] = useState<{ mfaEnabled: boolean; backupCodesRemaining: number } | null>(null);
  const [setup, setSetup] = useState<MfaSetup | null>(null);
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [disabling, setDisabling] = useState(false);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState<'codes' | 'key' | null>(null);
  const [savedCodes, setSavedCodes] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);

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
    setNotice(null);
    try {
      await fn();
    } catch (err) {
      setNotice({ ok: false, text: errorText(err, 'Something went wrong. Please try again.') });
    } finally {
      setBusy(false);
    }
  };

  const copy = (text: string, what: 'codes' | 'key') => {
    const done = () => {
      setCopied(what);
      if (what === 'codes') setSavedCodes(true);
      setTimeout(() => setCopied(null), 1500);
    };
    // Some browsers block the clipboard; the user can still tick the box below.
    if (navigator.clipboard) navigator.clipboard.writeText(text).then(done, () => undefined);
  };

  const download = (codes: string[]) => {
    const blob = new Blob(
      [`Kalpak backup codes\nEach code can be used once if you lose your phone.\n\n${codes.join('\n')}\n`],
      { type: 'text/plain' },
    );
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'kalpak-backup-codes.txt';
    a.click();
    URL.revokeObjectURL(url);
    setSavedCodes(true);
  };

  const badge = status ? (
    <span
      className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2.5 py-1 text-xs font-semibold ${
        status.mfaEnabled ? 'bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200' : 'bg-amber-50 text-amber-800 ring-1 ring-amber-200'
      }`}
    >
      <span className={`h-1.5 w-1.5 rounded-full ${status.mfaEnabled ? 'bg-emerald-500' : 'bg-amber-500'}`} />
      {status.mfaEnabled ? 'On' : 'Off'}
    </span>
  ) : null;

  return (
    <section className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
      <CardHeader
        icon={<ShieldCheck className="h-5 w-5" />}
        title="Two-factor authentication"
        subtitle="A 6-digit code from your phone is asked after your password."
        badge={badge}
      />
      <div className="space-y-5 px-6 py-5">
        {!status && (
          <p className="flex items-center gap-2 text-sm text-slate-500">
            <Loader2 className="h-4 w-4 animate-spin" /> Loading...
          </p>
        )}

        {/* Off: explain + start */}
        {status && !status.mfaEnabled && !setup && (
          <div className="space-y-4">
            <div className="flex items-start gap-3 rounded-xl bg-slate-50 p-4">
              <Smartphone className="mt-0.5 h-5 w-5 shrink-0 text-slate-500" />
              <p className="text-sm text-slate-600">
                Even if someone learns your password, they cannot sign in without your phone. You need an authenticator app such as Google
                Authenticator or Microsoft Authenticator (free).
              </p>
            </div>
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                run(async () => {
                  setSetup(await apiClient<MfaSetup>('/auth/mfa/setup', { method: 'POST' }));
                  setCode('');
                  setSavedCodes(false);
                })
              }
              className="inline-flex items-center gap-2 rounded-xl bg-blue-600 px-4 py-2.5 text-sm font-semibold text-white shadow-sm hover:bg-blue-700 disabled:bg-slate-300"
            >
              {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <ShieldCheck className="h-4 w-4" />}
              Set up 2FA
            </button>
          </div>
        )}

        {/* Setup steps */}
        {setup && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              run(async () => {
                await apiClient('/auth/mfa/enable', { method: 'POST', body: JSON.stringify({ code }) });
                setSetup(null);
                setNotice({ ok: true, text: 'Two-factor authentication is on. You will be asked for a code at your next sign-in.' });
                await load();
              });
            }}
            className="space-y-6"
          >
            <div className="space-y-3">
              <StepTitle n={1}>Scan the QR code with your authenticator app</StepTitle>
              <div className="flex flex-col items-start gap-4 sm:flex-row">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={setup.qrCode} alt="QR code for your authenticator app" className="h-40 w-40 shrink-0 rounded-xl border border-slate-200 p-1.5" />
                <div className="min-w-0 space-y-2 text-sm text-slate-600">
                  <p>Open the app, tap “+” and choose “Scan a QR code”.</p>
                  <p className="text-xs text-slate-500">Can&apos;t scan? Enter this key in the app instead:</p>
                  <div className="flex items-center gap-2">
                    <code className="min-w-0 flex-1 break-all rounded-lg bg-slate-100 px-2.5 py-1.5 font-mono text-xs text-slate-800">{setup.secret}</code>
                    <button
                      type="button"
                      onClick={() => copy(setup.secret, 'key')}
                      className="rounded-lg p-2 text-slate-500 hover:bg-slate-100 hover:text-slate-800"
                      aria-label="Copy key"
                    >
                      {copied === 'key' ? <Check className="h-4 w-4 text-emerald-600" /> : <Copy className="h-4 w-4" />}
                    </button>
                  </div>
                </div>
              </div>
            </div>

            <div className="space-y-3">
              <StepTitle n={2}>Save your backup codes</StepTitle>
              <p className="text-sm text-slate-600">If you lose your phone, each code lets you sign in once. Keep them somewhere safe.</p>
              <div className="grid grid-cols-2 gap-2 rounded-xl border border-slate-200 bg-slate-50 p-3 sm:grid-cols-4">
                {setup.backupCodes.map((c) => (
                  <code key={c} className="rounded-md bg-white px-2 py-1 text-center font-mono text-xs text-slate-800 ring-1 ring-slate-200">
                    {c}
                  </code>
                ))}
              </div>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => copy(setup.backupCodes.join('\n'), 'codes')}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                >
                  {copied === 'codes' ? <Check className="h-3.5 w-3.5 text-emerald-600" /> : <Copy className="h-3.5 w-3.5" />}
                  {copied === 'codes' ? 'Copied' : 'Copy'}
                </button>
                <button
                  type="button"
                  onClick={() => download(setup.backupCodes)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                >
                  <Download className="h-3.5 w-3.5" /> Download
                </button>
              </div>
              <label
                className={`flex cursor-pointer items-center gap-2.5 rounded-xl border px-3 py-2.5 text-sm transition ${
                  savedCodes ? 'border-emerald-200 bg-emerald-50 text-emerald-900' : 'border-amber-300 bg-amber-50 text-amber-900'
                }`}
              >
                <input
                  type="checkbox"
                  checked={savedCodes}
                  onChange={(e) => setSavedCodes(e.target.checked)}
                  className="h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                />
                I have saved my backup codes somewhere safe
              </label>
            </div>

            <div className="space-y-3">
              <StepTitle n={3}>Enter the 6-digit code from the app</StepTitle>
              <input
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                value={code}
                onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
                placeholder="000000"
                aria-label="6-digit code"
                className="w-44 rounded-xl border border-slate-300 px-3 py-2.5 text-center font-mono text-xl tracking-[0.5em] text-slate-900 focus:border-blue-500 focus:outline-none focus:ring-4 focus:ring-blue-100"
              />
              {code.length === 6 && !savedCodes && (
                <p className="text-xs font-medium text-amber-700">Tick “I have saved my backup codes” in step 2 to continue.</p>
              )}
            </div>

            <NoticeBar notice={notice} />

            <div className="flex items-center justify-end gap-2 border-t border-slate-100 pt-4">
              <button type="button" onClick={() => setSetup(null)} className="rounded-xl px-4 py-2.5 text-sm font-semibold text-slate-600 hover:bg-slate-100">
                Cancel
              </button>
              <button
                type="submit"
                disabled={busy || code.length !== 6 || !savedCodes}
                className="inline-flex items-center gap-2 rounded-xl bg-blue-600 px-4 py-2.5 text-sm font-semibold text-white shadow-sm hover:bg-blue-700 disabled:cursor-not-allowed disabled:bg-slate-300"
              >
                {busy && <Loader2 className="h-4 w-4 animate-spin" />}
                Turn on 2FA
              </button>
            </div>
          </form>
        )}

        {/* On */}
        {status?.mfaEnabled && (
          <div className="space-y-4">
            <div className="grid grid-cols-2 gap-3">
              <div className="rounded-xl bg-slate-50 p-3">
                <p className="text-xs text-slate-500">Method</p>
                <p className="mt-0.5 text-sm font-medium text-slate-900">Authenticator app</p>
              </div>
              <div className="rounded-xl bg-slate-50 p-3">
                <p className="text-xs text-slate-500">Backup codes left</p>
                <p className={`mt-0.5 text-sm font-medium ${status.backupCodesRemaining <= 2 ? 'text-amber-700' : 'text-slate-900'}`}>
                  {status.backupCodesRemaining}
                </p>
              </div>
            </div>

            {!disabling ? (
              <button
                type="button"
                onClick={() => {
                  setDisabling(true);
                  setNotice(null);
                }}
                className="inline-flex items-center gap-1.5 text-sm font-medium text-rose-600 hover:text-rose-700"
              >
                <ShieldOff className="h-4 w-4" /> Turn off 2FA
              </button>
            ) : (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  run(async () => {
                    await apiClient('/auth/mfa/disable', { method: 'POST', body: JSON.stringify({ password }) });
                    setPassword('');
                    setDisabling(false);
                    setNotice({ ok: true, text: 'Two-factor authentication is off.' });
                    await load();
                  });
                }}
                className="space-y-3 rounded-xl border border-rose-200 bg-rose-50/50 p-4"
              >
                <p className="text-sm text-rose-900">Your account will be protected by the password only. Confirm with your password.</p>
                <PasswordInput label="Password" value={password} onChange={setPassword} autoComplete="current-password" />
                <div className="flex justify-end gap-2">
                  <button type="button" onClick={() => setDisabling(false)} className="rounded-xl px-4 py-2 text-sm font-semibold text-slate-600 hover:bg-white">
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={busy || !password}
                    className="inline-flex items-center gap-2 rounded-xl bg-rose-600 px-4 py-2 text-sm font-semibold text-white hover:bg-rose-700 disabled:bg-slate-300"
                  >
                    {busy && <Loader2 className="h-4 w-4 animate-spin" />}
                    Turn off
                  </button>
                </div>
              </form>
            )}
          </div>
        )}

        {!setup && <NoticeBar notice={notice} />}
      </div>
    </section>
  );
}

/** "My account": password and 2FA side by side. */
export function AccountSecurity() {
  return (
    <div className="mx-auto grid max-w-6xl items-start gap-6 lg:grid-cols-2">
      <ChangePasswordCard />
      <TwoFactorCard />
    </div>
  );
}
