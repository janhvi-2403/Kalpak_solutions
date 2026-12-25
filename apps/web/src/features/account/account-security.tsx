'use client';

import React, { useId, useMemo, useState } from 'react';
import { Check, Eye, EyeOff, KeyRound, Loader2, ShieldCheck, X } from 'lucide-react';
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

/** Sign-in protection: a 6-digit code e-mailed at every sign-in (nothing to set up). */
export function TwoFactorCard() {
  return (
    <section className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
      <CardHeader
        icon={<ShieldCheck className="h-5 w-5" />}
        title="Sign-in code by email"
        subtitle="A 6-digit code is e-mailed to you after your password."
        badge={
          <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-50 px-2.5 py-1 text-xs font-semibold text-emerald-700 ring-1 ring-emerald-200">
            <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
            Always on
          </span>
        }
      />
      <div className="space-y-3 px-6 py-5 text-sm text-slate-600">
        <p>
          Every time you sign in, Kalpak e-mails a 6-digit code to your account email. The code works for 10 minutes and only once.
        </p>
        <p>Even if someone learns your password, they cannot sign in without your email inbox.</p>
      </div>
    </section>
  );
}

/** "My account": password and sign-in code side by side. */
export function AccountSecurity() {
  return (
    <div className="mx-auto grid max-w-6xl items-start gap-6 lg:grid-cols-2">
      <ChangePasswordCard />
      <TwoFactorCard />
    </div>
  );
}
