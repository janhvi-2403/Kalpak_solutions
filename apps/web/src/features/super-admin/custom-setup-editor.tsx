'use client';

import React, { useEffect, useState } from 'react';
import { apiClient } from '@/lib/api-client';

export type CustomLimitKey = 'maxUsers' | 'maxDepartments' | 'maxTicketsMonthly' | 'aiCallsMonthly';

/** A custom company's setup: every feature ticked or not, and actual limits (null = unlimited) */
export interface CustomSetup {
  features: Record<string, boolean>;
  limits: Record<CustomLimitKey, number | null>;
}

/** Starting point for a new custom company: no extra features, small sensible limits */
export const EMPTY_CUSTOM_SETUP: CustomSetup = {
  features: {},
  limits: { maxUsers: 10, maxDepartments: 3, maxTicketsMonthly: null, aiCallsMonthly: 0 },
};

const LIMIT_ROWS: Array<{ key: CustomLimitKey; label: string; min: number; hint?: string }> = [
  { key: 'maxUsers', label: 'Staff users', min: 1, hint: 'Admins, heads and engineers' },
  { key: 'maxDepartments', label: 'Departments', min: 1 },
  { key: 'maxTicketsMonthly', label: 'Tickets a month', min: 1 },
  { key: 'aiCallsMonthly', label: 'AI calls a month', min: 0, hint: '0 = no AI. Also tick the AI features.' },
];

/** Number put in when "Unlimited" is unticked */
const FINITE_DEFAULT: Record<CustomLimitKey, number> = { maxUsers: 10, maxDepartments: 3, maxTicketsMonthly: 1000, aiCallsMonthly: 500 };

interface CatalogItem {
  key: string;
  label: string;
}

let catalogCache: Promise<CatalogItem[]> | null = null;
function loadCatalog() {
  if (!catalogCache) {
    catalogCache = apiClient<CatalogItem[]>('/tenants/feature-catalog').catch((e) => {
      catalogCache = null;
      throw e;
    });
  }
  return catalogCache;
}

const field = 'w-24 px-2 py-1.5 rounded-lg bg-slate-50 border border-slate-200 text-xs text-right font-bold focus:bg-white focus:outline-none focus:border-orange-500 disabled:opacity-40';

/**
 * Tick the features a custom company gets and type its limits. No plan: what is ticked here is
 * exactly what the company can use.
 */
export function CustomSetupEditor({ value, onChange, disabled }: { value: CustomSetup; onChange: (next: CustomSetup) => void; disabled?: boolean }) {
  const [catalog, setCatalog] = useState<CatalogItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    loadCatalog()
      .then(setCatalog)
      .catch(() => setError('Could not load the feature list.'));
  }, []);

  const setFeature = (key: string, on: boolean) => onChange({ ...value, features: { ...value.features, [key]: on } });
  const setAll = (on: boolean) => onChange({ ...value, features: Object.fromEntries((catalog ?? []).map((f) => [f.key, on])) });
  const setLimit = (key: CustomLimitKey, n: number | null) => onChange({ ...value, limits: { ...value.limits, [key]: n } });
  const ticked = (catalog ?? []).filter((f) => value.features[f.key]).length;

  return (
    <div className="space-y-4">
      <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-[11px] font-black uppercase tracking-wider text-slate-500">
            Features {catalog && `(${ticked} of ${catalog.length})`}
          </span>
          <span className="flex gap-3 text-[11px] font-bold">
            <button type="button" disabled={disabled} onClick={() => setAll(true)} className="text-orange-600 hover:underline disabled:opacity-40">
              Tick all
            </button>
            <button type="button" disabled={disabled} onClick={() => setAll(false)} className="text-slate-500 hover:underline disabled:opacity-40">
              Clear all
            </button>
          </span>
        </div>
        <p className="text-[11px] text-slate-500">Always included: tickets, departments, customers, the customer portal and e-mail tickets.</p>
        {error && <p className="text-[11px] text-rose-700">{error}</p>}
        {!catalog && !error && <p className="text-[11px] text-slate-500">Loading features...</p>}
        {catalog && (
          <ul className="grid gap-1 rounded-xl border border-slate-200 p-2 sm:grid-cols-2">
            {catalog.map((f) => (
              <li key={f.key}>
                <label className="flex cursor-pointer items-start gap-2 rounded-lg px-2 py-1.5 text-xs hover:bg-slate-50">
                  <input
                    type="checkbox"
                    disabled={disabled}
                    checked={Boolean(value.features[f.key])}
                    onChange={(e) => setFeature(f.key, e.target.checked)}
                    className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-orange-600"
                  />
                  <span className={value.features[f.key] ? 'font-semibold text-slate-800' : 'text-slate-600'}>{f.label}</span>
                </label>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="space-y-2">
        <span className="text-[11px] font-black uppercase tracking-wider text-slate-500">Limits</span>
        <ul className="divide-y divide-slate-100 rounded-xl border border-slate-200">
          {LIMIT_ROWS.map(({ key, label, min, hint }) => {
            const n = value.limits[key];
            const unlimited = n === null;
            return (
              <li key={key} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                <div>
                  <p className="text-xs font-semibold text-slate-800">{label}</p>
                  {hint && <p className="text-[10px] text-slate-500">{hint}</p>}
                </div>
                <div className="flex items-center gap-3">
                  <input
                    type="number"
                    aria-label={label}
                    min={min}
                    step={1}
                    disabled={disabled || unlimited}
                    value={unlimited ? '' : n}
                    placeholder={unlimited ? '∞' : ''}
                    onChange={(e) => {
                      const v = Math.trunc(Number(e.target.value));
                      setLimit(key, Number.isFinite(v) ? Math.max(min, v) : min);
                    }}
                    className={field}
                  />
                  <label className="inline-flex items-center gap-1 text-[11px] font-semibold text-slate-600">
                    <input
                      type="checkbox"
                      disabled={disabled}
                      checked={unlimited}
                      onChange={(e) => setLimit(key, e.target.checked ? null : FINITE_DEFAULT[key])}
                      className="h-3.5 w-3.5 accent-orange-600"
                    />
                    Unlimited
                  </label>
                </div>
              </li>
            );
          })}
        </ul>
      </div>
    </div>
  );
}
