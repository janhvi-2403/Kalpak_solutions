'use client';

import React from 'react';
import { AlertTriangle, Building2, Check, Clock, Layers, Minus, Sparkles, Users } from 'lucide-react';
import type { Entitlements } from '@/lib/entitlements';

interface Metric {
  used: number;
  allowed: number;
}

const limitText = (n: number | null | undefined) => (n === null || n === undefined || n >= 9999 ? 'Unlimited' : n.toLocaleString('en-IN'));

const dateText = (iso: string | null | undefined) =>
  iso ? new Date(iso).toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric' }) : 'Not set';

/**
 * Subscription page of a custom company: set up by Kalpak with its own features and limits, so
 * there is nothing to buy. Shows the setup, how much is used and until when it runs.
 */
export function CustomSetupView({
  ent,
  endsAt,
  isExpired,
  usage,
}: {
  ent: Entitlements;
  endsAt: string | null;
  isExpired: boolean;
  usage: { employees?: Metric; departments?: Metric; tickets?: Metric };
}) {
  const daysLeft = endsAt ? Math.ceil((new Date(endsAt).getTime() - Date.now()) / 86_400_000) : null;
  const ending = daysLeft !== null && daysLeft <= 7 && daysLeft > 0;
  const rows: Array<{ label: string; icon: React.ReactNode; used?: number; allowed: number | null | undefined }> = [
    { label: 'Staff users', icon: <Users className="h-4 w-4" />, used: usage.employees?.used, allowed: ent.limits?.maxUsers },
    { label: 'Departments', icon: <Building2 className="h-4 w-4" />, used: usage.departments?.used, allowed: ent.limits?.maxDepartments },
    { label: 'Tickets this month', icon: <Layers className="h-4 w-4" />, used: usage.tickets?.used, allowed: ent.limits?.maxTicketsMonthly },
    { label: 'AI calls a month', icon: <Sparkles className="h-4 w-4" />, allowed: ent.limits?.aiCallsMonthly },
  ];

  return (
    <div className="mx-auto max-w-5xl space-y-6 pb-16">
      <div className="rounded-3xl border border-slate-800 bg-gradient-to-r from-slate-900 to-orange-950 p-7 text-white">
        <span className="text-[11px] font-black uppercase tracking-wider text-orange-300">Your company&apos;s setup</span>
        <h1 className="mt-1 text-2xl font-black">Custom setup by Kalpak</h1>
        <p className="mt-2 flex items-center gap-2 text-sm text-slate-200">
          <Clock className="h-4 w-4" />
          {isExpired ? `Ended on ${dateText(endsAt)}` : `Valid until ${dateText(endsAt)}`}
          {daysLeft !== null && daysLeft > 0 && !isExpired && <span className="text-slate-400">({daysLeft} days left)</span>}
        </p>
        <p className="mt-3 text-xs text-slate-300">
          Kalpak chose these features and limits for your company. To add a feature, raise a limit or extend the date, contact Kalpak.
        </p>
      </div>

      {(isExpired || ending) && (
        <div className={`flex items-start gap-3 rounded-2xl border px-4 py-3 text-sm ${isExpired ? 'border-rose-200 bg-rose-50 text-rose-900' : 'border-amber-200 bg-amber-50 text-amber-900'}`}>
          <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0" />
          <span>
            {isExpired
              ? 'Your access has ended. The account is read-only and customers cannot raise new requests. Contact Kalpak to extend it; all your data is kept.'
              : `Your access ends in ${daysLeft} day${daysLeft === 1 ? '' : 's'}. Contact Kalpak to extend it.`}
          </span>
        </div>
      )}

      <div className="grid gap-6 md:grid-cols-2">
        <section className="rounded-3xl border border-slate-200 bg-white p-6">
          <h2 className="mb-4 text-sm font-black uppercase tracking-wider text-slate-700">Limits</h2>
          <ul className="space-y-3">
            {rows.map((r) => {
              const unlimited = r.allowed === null || r.allowed === undefined || r.allowed >= 9999;
              const pct = !unlimited && r.used !== undefined && r.allowed ? Math.min(100, Math.round((r.used / r.allowed) * 100)) : 0;
              return (
                <li key={r.label}>
                  <div className="flex items-center justify-between text-sm">
                    <span className="flex items-center gap-2 font-semibold text-slate-700">
                      <span className="text-slate-400">{r.icon}</span>
                      {r.label}
                    </span>
                    <span className="font-black text-slate-900">
                      {r.used !== undefined ? `${r.used.toLocaleString('en-IN')} / ` : ''}
                      {limitText(r.allowed)}
                    </span>
                  </div>
                  {!unlimited && r.used !== undefined && (
                    <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-slate-100">
                      <div className={`h-full rounded-full ${pct >= 100 ? 'bg-rose-500' : pct >= 80 ? 'bg-amber-500' : 'bg-emerald-500'}`} style={{ width: `${pct}%` }} />
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </section>

        <section className="rounded-3xl border border-slate-200 bg-white p-6">
          <h2 className="mb-1 text-sm font-black uppercase tracking-wider text-slate-700">Features</h2>
          <p className="mb-3 text-xs text-slate-500">Tickets, departments, customers, the customer portal and e-mail tickets are always included.</p>
          <ul className="space-y-2">
            {ent.catalog.map((f) => (
              <li key={f.key} className="flex items-center gap-2 text-sm">
                {f.enabled ? <Check className="h-4 w-4 shrink-0 text-emerald-600" /> : <Minus className="h-4 w-4 shrink-0 text-slate-300" />}
                <span className={f.enabled ? 'text-slate-800' : 'text-slate-400'}>{f.label}</span>
              </li>
            ))}
          </ul>
        </section>
      </div>
    </div>
  );
}
