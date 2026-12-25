'use client';

import React, { useEffect, useState } from 'react';
import { Building2, CalendarClock, Check, Copy, KeyRound, Minus, X } from 'lucide-react';
import { apiClient, ApiClientError } from '@/lib/api-client';
import { LimitAdjuster, type LimitAdjustments } from './limit-adjuster';
import { CustomSetupEditor, EMPTY_CUSTOM_SETUP, type CustomSetup } from './custom-setup-editor';

interface PlanOption {
  code: string;
  name: string;
}

/** Plans the Super Admin can give: every plan except archived ones */
function usePlanOptions() {
  const [plans, setPlans] = useState<PlanOption[]>([]);
  useEffect(() => {
    apiClient<Array<{ id: string; code?: string; name: string; status?: string }>>('/plans/manage')
      .then((list) =>
        setPlans(
          (list || [])
            .filter((p) => String(p.status || '').toUpperCase() !== 'ARCHIVED')
            .map((p) => ({ code: String(p.code || p.id).toUpperCase(), name: p.name })),
        ),
      )
      .catch(() =>
        setPlans([
          { code: 'STARTER', name: 'Starter' },
          { code: 'PROFESSIONAL', name: 'Professional' },
          { code: 'ENTERPRISE', name: 'Enterprise' },
        ]),
      );
  }, []);
  return plans;
}

/** yyyy-mm-dd, n days from today */
function dayFromToday(days: number): string {
  const d = new Date(Date.now() + days * 86_400_000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function slugFrom(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
}

function errorText(err: unknown, fallback: string): string {
  if (err instanceof ApiClientError) {
    const m = err.errorResponse?.message as unknown;
    return Array.isArray(m) ? m.join(', ') : (m as string) || fallback;
  }
  return fallback;
}

interface PlanPreview {
  code: string;
  name: string;
  limits: { maxUsers: number | null; maxDepartments: number | null; maxTicketsMonthly: number | null; aiCallsMonthly?: number | null };
  features: Array<{ key: string; label: string; included: boolean }>;
}

const limitText = (n: number | null | undefined) => (n === null || n === undefined ? 'Unlimited' : String(n));

/**
 * What the chosen plan includes: its limits and every feature. With onChange, each feature can be
 * switched on or off for this company only (anything not switched follows the plan).
 */
export function PlanFeaturesPicker({
  planCode,
  overrides,
  onChange,
  limitAdjustments,
  onLimitsChange,
}: {
  planCode: string;
  overrides?: Record<string, boolean>;
  onChange?: (next: Record<string, boolean>) => void;
  limitAdjustments?: LimitAdjustments;
  onLimitsChange?: (next: LimitAdjustments) => void;
}) {
  const [preview, setPreview] = useState<PlanPreview | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!planCode) return;
    let live = true;
    setPreview(null);
    setError(null);
    apiClient<PlanPreview>(`/tenants/plan-features/${encodeURIComponent(planCode)}`)
      .then((p) => live && setPreview(p))
      .catch(() => live && setError('Could not load what this plan includes.'));
    return () => {
      live = false;
    };
  }, [planCode]);

  if (error) return <p className="text-[11px] text-rose-700">{error}</p>;
  if (!preview) return <p className="text-[11px] text-slate-500">Loading plan features...</p>;

  const editable = Boolean(onChange);
  const changed = Object.keys(overrides ?? {}).length + Object.keys(limitAdjustments ?? {}).length;

  return (
    <div className="space-y-2 rounded-2xl border border-slate-200 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-black text-slate-800">{preview.name} includes</span>
        {editable && changed > 0 && (
          <button
            type="button"
            onClick={() => {
              onChange?.({});
              onLimitsChange?.({});
            }}
            className="text-[11px] font-bold text-orange-600 hover:underline"
          >
            Reset to plan ({changed} changed)
          </button>
        )}
      </div>
      {onLimitsChange ? (
        <LimitAdjuster planLimits={preview.limits} adjustments={limitAdjustments ?? {}} onChange={onLimitsChange} />
      ) : (
        <div className="grid grid-cols-4 gap-2 text-center">
          {(
            [
              ['Users', preview.limits.maxUsers],
              ['Departments', preview.limits.maxDepartments],
              ['Tickets / month', preview.limits.maxTicketsMonthly],
              ['AI calls / month', preview.limits.aiCallsMonthly],
            ] as const
          ).map(([label, n]) => (
            <div key={label} className="rounded-xl bg-slate-50 px-2 py-1.5">
              <p className="text-sm font-black text-slate-900">{limitText(n)}</p>
              <p className="text-[10px] text-slate-500">{label}</p>
            </div>
          ))}
        </div>
      )}
      <ul className="divide-y divide-slate-100">
        {preview.features.map((f) => {
          const override = overrides?.[f.key];
          const on = override ?? f.included;
          const isChanged = override !== undefined && override !== f.included;
          const toggle = () => {
            if (!onChange) return;
            const next = { ...(overrides ?? {}) };
            if (!on === f.included) delete next[f.key];
            else next[f.key] = !on;
            onChange(next);
          };
          return (
            <li key={f.key} className="flex items-center justify-between gap-3 py-1.5">
              <span className="flex min-w-0 items-center gap-2">
                {on ? <Check className="h-3.5 w-3.5 shrink-0 text-emerald-600" /> : <Minus className="h-3.5 w-3.5 shrink-0 text-slate-300" />}
                <span className={on ? 'text-slate-800' : 'text-slate-400'}>{f.label}</span>
                {isChanged && (
                  <span className="shrink-0 rounded-md bg-orange-50 px-1.5 py-0.5 text-[10px] font-bold text-orange-700">
                    {on ? 'Added' : 'Removed'}
                  </span>
                )}
              </span>
              {editable && (
                <button
                  type="button"
                  role="switch"
                  aria-checked={on}
                  aria-label={f.label}
                  onClick={toggle}
                  className={`relative h-5 w-9 shrink-0 rounded-full transition-colors ${on ? 'bg-emerald-500' : 'bg-slate-300'}`}
                >
                  <span className={`absolute top-0.5 h-4 w-4 rounded-full bg-white shadow transition-all ${on ? 'left-[18px]' : 'left-0.5'}`} />
                </button>
              )}
            </li>
          );
        })}
      </ul>
      {editable && (
        <p className="text-[11px] text-slate-500">
          Use + / – to give more or fewer users, departments, tickets or AI calls, and the switches to give or remove a feature, for this
          company only. Everything else follows the plan.
        </p>
      )}
    </div>
  );
}

const field = 'w-full px-3 py-2 rounded-xl bg-slate-50 border border-slate-200 text-xs focus:bg-white focus:outline-none focus:border-orange-500';

function Shell({ title, kicker, icon, onClose, children }: { title: string; kicker: string; icon: React.ReactNode; onClose: () => void; children: React.ReactNode }) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-sm" onClick={onClose} />
      <div className="relative w-full max-w-lg max-h-[92vh] overflow-y-auto rounded-3xl bg-white p-6 shadow-2xl">
        <div className="mb-4 flex items-start justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-2xl bg-orange-50 text-orange-600">{icon}</div>
            <div>
              <span className="text-[11px] font-black uppercase text-orange-600">{kicker}</span>
              <h3 className="text-lg font-black text-slate-900">{title}</h3>
            </div>
          </div>
          <button type="button" onClick={onClose} className="rounded-xl p-1.5 text-slate-400 hover:bg-slate-100">
            <X className="h-4 w-4" />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

/** Super Admin adds a custom company: its own features and limits until a date, Client Admin invited by e-mail. */
export function AddCompanyDialog({ onClose, onCreated }: { onClose: () => void; onCreated: () => void }) {
  const [form, setForm] = useState({
    companyName: '',
    slug: '',
    ticketPrefix: '',
    adminName: '',
    adminEmail: '',
    adminPhone: '',
    accessUntil: dayFromToday(365),
  });
  const [setup, setSetup] = useState<CustomSetup>(EMPTY_CUSTOM_SETUP);
  const [slugTouched, setSlugTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<{ message: string; inviteUrl?: string; emailDelivered: boolean } | null>(null);
  const [copied, setCopied] = useState(false);

  const set = (k: keyof typeof form, v: string) =>
    setForm((f) => ({ ...f, [k]: v, ...(k === 'companyName' && !slugTouched ? { slug: slugFrom(v) } : {}) }));

  const prefixPreview = (form.ticketPrefix.trim() || form.companyName.replace(/[^A-Za-z]/g, '').slice(0, 3) || 'TKT').toUpperCase();

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await apiClient<{ message: string; invitation: { inviteUrl?: string; emailDelivered: boolean } }>('/tenants/managed', {
        method: 'POST',
        body: JSON.stringify({
          companyName: form.companyName.trim(),
          slug: form.slug.trim() || undefined,
          ticketPrefix: form.ticketPrefix.trim() || undefined,
          adminName: form.adminName.trim(),
          adminEmail: form.adminEmail.trim(),
          adminPhone: form.adminPhone.trim() || undefined,
          accessUntil: form.accessUntil,
          features: setup.features,
          limits: setup.limits,
        }),
      });
      setResult({ message: res.message, inviteUrl: res.invitation?.inviteUrl, emailDelivered: Boolean(res.invitation?.emailDelivered) });
      onCreated();
    } catch (err) {
      setError(errorText(err, 'Could not add the company. Please try again.'));
    } finally {
      setBusy(false);
    }
  };

  if (result) {
    return (
      <Shell title="Company added" kicker="Custom setup by Kalpak" icon={<Check className="h-5 w-5" />} onClose={onClose}>
        <div className="space-y-4 text-xs">
          <p className={`rounded-xl border p-3 font-semibold ${result.emailDelivered ? 'border-emerald-200 bg-emerald-50 text-emerald-900' : 'border-amber-200 bg-amber-50 text-amber-900'}`}>
            {result.message}
          </p>
          {result.inviteUrl && (
            <div className="space-y-1">
              <label className="font-bold text-slate-700">Invite link (works for 7 days)</label>
              <div className="flex items-center gap-2">
                <input readOnly value={result.inviteUrl} className={`${field} font-mono`} onFocus={(e) => e.target.select()} />
                <button
                  type="button"
                  onClick={() => {
                    navigator.clipboard?.writeText(result.inviteUrl!).then(() => {
                      setCopied(true);
                      setTimeout(() => setCopied(false), 1500);
                    });
                  }}
                  className="inline-flex shrink-0 items-center gap-1 rounded-xl bg-slate-100 px-3 py-2 font-bold text-slate-700 hover:bg-slate-200"
                >
                  {copied ? <Check className="h-3.5 w-3.5 text-emerald-600" /> : <Copy className="h-3.5 w-3.5" />}
                  {copied ? 'Copied' : 'Copy'}
                </button>
              </div>
              <p className="text-[11px] text-slate-500">The Client Admin opens this link, sets a password, then signs in with a code e-mailed to them.</p>
            </div>
          )}
          <div className="flex justify-end border-t border-slate-100 pt-3">
            <button type="button" onClick={onClose} className="rounded-xl bg-orange-600 px-4 py-2 font-bold text-white hover:bg-orange-500">
              Done
            </button>
          </div>
        </div>
      </Shell>
    );
  }

  return (
    <Shell title="Add a company" kicker="Custom setup by Kalpak" icon={<Building2 className="h-5 w-5" />} onClose={onClose}>
      <form onSubmit={submit} className="space-y-3.5 text-xs">
        <p className="rounded-xl bg-slate-50 p-3 text-slate-600">
          No plan and no online payment: you tick exactly the features this company gets and set its limits, until the date you choose.
          Its Client Admin gets an invite e-mail. When the date passes, the company is paused until you extend it.
        </p>

        <div className="space-y-1">
          <label className="font-bold text-slate-700">Company name</label>
          <input className={field} value={form.companyName} onChange={(e) => set('companyName', e.target.value)} placeholder="Infosys" required minLength={2} maxLength={150} />
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div className="space-y-1">
            <label className="font-bold text-slate-700">Web address name</label>
            <input
              className={`${field} font-mono`}
              value={form.slug}
              onChange={(e) => {
                setSlugTouched(true);
                set('slug', e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, ''));
              }}
              placeholder="infosys"
              required
              minLength={3}
              maxLength={60}
            />
          </div>
          <div className="space-y-1">
            <label className="font-bold text-slate-700">Ticket prefix (optional)</label>
            <input
              className={`${field} font-mono uppercase`}
              value={form.ticketPrefix}
              onChange={(e) => set('ticketPrefix', e.target.value.replace(/[^A-Za-z]/g, '').slice(0, 6))}
              placeholder={prefixPreview}
            />
            <p className="text-[11px] text-slate-500">Tickets: {prefixPreview}-{new Date().getFullYear()}-0001</p>
          </div>
        </div>

        <div className="border-t border-slate-100 pt-3 font-black uppercase tracking-wider text-[11px] text-slate-500">Client Admin</div>
        <div className="grid grid-cols-2 gap-3">
          <div className="space-y-1">
            <label className="font-bold text-slate-700">Full name</label>
            <input className={field} value={form.adminName} onChange={(e) => set('adminName', e.target.value)} required minLength={2} maxLength={150} />
          </div>
          <div className="space-y-1">
            <label className="font-bold text-slate-700">Phone (optional)</label>
            <input className={field} value={form.adminPhone} onChange={(e) => set('adminPhone', e.target.value)} maxLength={30} />
          </div>
        </div>
        <div className="space-y-1">
          <label className="font-bold text-slate-700">Email (the invite is sent here)</label>
          <input type="email" className={field} value={form.adminEmail} onChange={(e) => set('adminEmail', e.target.value)} required />
        </div>

        <div className="border-t border-slate-100 pt-3 font-black uppercase tracking-wider text-[11px] text-slate-500">Access</div>
        <div className="space-y-1">
          <label className="font-bold text-slate-700">Access until</label>
          <input type="date" className={field} value={form.accessUntil} min={dayFromToday(1)} max={dayFromToday(5 * 365)} onChange={(e) => set('accessUntil', e.target.value)} required />
          <p className="text-[11px] text-slate-500">Starts today. You can extend it later with the calendar button.</p>
        </div>

        <div className="border-t border-slate-100 pt-3" />
        <CustomSetupEditor value={setup} onChange={setSetup} disabled={busy} />

        {error && <p className="rounded-xl border border-rose-200 bg-rose-50 p-3 font-semibold text-rose-800">{error}</p>}

        <div className="flex items-center justify-end gap-2 border-t border-slate-100 pt-3">
          <button type="button" onClick={onClose} className="rounded-xl bg-slate-100 px-4 py-2 font-bold text-slate-700 hover:bg-slate-200">
            Cancel
          </button>
          <button type="submit" disabled={busy} className="rounded-xl bg-orange-600 px-4 py-2 font-bold text-white shadow-md hover:bg-orange-500 disabled:opacity-60">
            {busy ? 'Adding...' : 'Add company & invite admin'}
          </button>
        </div>
      </form>
    </Shell>
  );
}

/** Give or extend manual access for an existing company: plan and last day, no payment. */
export function ManualAccessDialog({
  company,
  onClose,
  onSaved,
}: {
  company: { id: string; name: string; planCode?: string; planExpiry?: string; accessType?: string };
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  const plans = usePlanOptions();
  const currentEnd = company.planExpiry && /^\d{4}-\d{2}-\d{2}$/.test(company.planExpiry) ? company.planExpiry : '';
  const isCustom = company.accessType === 'CUSTOM' || String(company.planCode || '').toUpperCase().startsWith('CUSTOM-');
  // A custom company keeps its own setup; only the date changes, unless it is put on a plan
  const [toPlan, setToPlan] = useState(false);
  const [plan, setPlan] = useState(isCustom ? 'PROFESSIONAL' : (company.planCode || 'PROFESSIONAL').toUpperCase());
  const [until, setUntil] = useState(currentEnd && currentEnd > dayFromToday(0) ? currentEnd : dayFromToday(365));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await apiClient<{ message: string }>(`/tenants/${company.id}/subscription`, {
        method: 'PATCH',
        body: JSON.stringify({
          plan: isCustom && !toPlan ? String(company.planCode).toUpperCase() : plan,
          status: 'ACTIVE',
          endsAt: `${until}T23:59:59+05:30`,
          manual: true,
        }),
      });
      onSaved(res.message || `Access saved for ${company.name}.`);
    } catch (err) {
      setError(errorText(err, 'Could not save access. Please try again.'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Shell title={company.name} kicker={isCustom ? 'Custom setup by Kalpak' : 'Manual access (given by Kalpak)'} icon={<CalendarClock className="h-5 w-5" />} onClose={onClose}>
      <form onSubmit={save} className="space-y-3.5 text-xs">
        <p className="rounded-xl bg-slate-50 p-3 text-slate-600">
          {isCustom && !toPlan
            ? 'Custom company: change how long its access lasts. Its features and limits stay as set (change them with the Features button).'
            : company.accessType === 'MANUAL'
            ? 'This company has manual access. Change its plan or extend its last day here.'
            : 'Give this company a plan until a date without online payment. This replaces its current plan.'}
        </p>
        <div className="grid grid-cols-2 gap-3">
          {(!isCustom || toPlan) && (
          <div className="space-y-1">
              <label className="font-bold text-slate-700">Plan</label>
              <select className={field} value={plan} onChange={(e) => setPlan(e.target.value)} required>
                {plans.map((p) => (
                  <option key={p.code} value={p.code}>
                    {p.name}
                  </option>
                ))}
              </select>
            </div>
          )}
          <div className="space-y-1">
            <label className="font-bold text-slate-700">Access until</label>
            <input type="date" className={field} value={until} min={dayFromToday(1)} max={dayFromToday(5 * 365)} onChange={(e) => setUntil(e.target.value)} required />
          </div>
        </div>
        {isCustom && (
          <label className="flex items-start gap-2 text-[11px] text-slate-600">
            <input type="checkbox" checked={toPlan} onChange={(e) => setToPlan(e.target.checked)} className="mt-0.5 h-3.5 w-3.5 accent-orange-600" />
            Put this company on a normal plan instead (its custom setup stops)
          </label>
        )}
        {(!isCustom || toPlan) && <PlanFeaturesPicker planCode={plan} />}
        {!isCustom && <p className="text-[11px] text-slate-500">Features and limits changed for this company only stay as they are (an extra +10 users stays +10 on the new plan); change them with
          the Features button.</p>}
        <p className="flex items-start gap-1.5 text-[11px] text-slate-500">
          <KeyRound className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          To stop access before this date, use Suspend on the company row.
        </p>
        {error && <p className="rounded-xl border border-rose-200 bg-rose-50 p-3 font-semibold text-rose-800">{error}</p>}
        <div className="flex items-center justify-end gap-2 border-t border-slate-100 pt-3">
          <button type="button" onClick={onClose} className="rounded-xl bg-slate-100 px-4 py-2 font-bold text-slate-700 hover:bg-slate-200">
            Cancel
          </button>
          <button type="submit" disabled={busy} className="rounded-xl bg-orange-600 px-4 py-2 font-bold text-white shadow-md hover:bg-orange-500 disabled:opacity-60">
            {busy ? 'Saving...' : 'Save access'}
          </button>
        </div>
      </form>
    </Shell>
  );
}
