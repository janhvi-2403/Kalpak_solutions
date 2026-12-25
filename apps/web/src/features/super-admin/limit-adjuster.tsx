'use client';

import React from 'react';
import { Minus, Plus } from 'lucide-react';

export type LimitKey = 'maxUsers' | 'maxDepartments' | 'maxTicketsMonthly' | 'aiCallsMonthly';
/** Number added to the plan's limit (negative takes away), or UNLIMITED */
export type LimitAdjustments = Partial<Record<LimitKey, number | 'UNLIMITED'>>;
export type PlanLimitValues = Partial<Record<LimitKey, number | null>>;

const ROWS: Array<{ key: LimitKey; label: string; step: number; min: number }> = [
  { key: 'maxUsers', label: 'Staff users', step: 1, min: 1 },
  { key: 'maxDepartments', label: 'Departments', step: 1, min: 1 },
  { key: 'maxTicketsMonthly', label: 'Tickets a month', step: 100, min: 1 },
  { key: 'aiCallsMonthly', label: 'AI calls a month', step: 100, min: 0 },
];

/** What a limit comes to with the change; null = unlimited (same rule as the server) */
export function adjustedLimit(base: number | null | undefined, change: number | 'UNLIMITED' | undefined, min: number): number | null {
  if (base === null || base === undefined || change === 'UNLIMITED') return null;
  if (change === undefined) return base;
  return Math.max(min, base + change);
}

/**
 * The plan's limits with + / – for one company. The change is kept on top of the plan, so a
 * company keeps its extra if the plan changes.
 */
export function LimitAdjuster({
  planLimits,
  adjustments,
  onChange,
  disabled,
}: {
  planLimits: PlanLimitValues;
  adjustments: LimitAdjustments;
  onChange?: (next: LimitAdjustments) => void;
  disabled?: boolean;
}) {
  const set = (key: LimitKey, value: number | 'UNLIMITED' | undefined) => {
    const next = { ...adjustments };
    if (value === undefined || value === 0) delete next[key];
    else next[key] = value;
    onChange?.(next);
  };

  return (
    <ul className="divide-y divide-slate-100 rounded-xl border border-slate-200">
      {ROWS.map(({ key, label, step, min }) => {
        const base = planLimits[key];
        const change = adjustments[key];
        const planUnlimited = base === null || base === undefined;
        const result = adjustedLimit(base, change, min);
        const delta = typeof change === 'number' ? change : 0;
        const atFloor = !planUnlimited && result !== null && result <= min;
        return (
          <li key={key} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
            <div className="min-w-0">
              <p className="text-xs font-semibold text-slate-800">{label}</p>
              <p className="text-[11px] text-slate-500">
                Plan: {planUnlimited ? 'Unlimited' : base}
                {change !== undefined && !planUnlimited && (
                  <span className="ml-1 font-bold text-orange-700">
                    {change === 'UNLIMITED' ? '→ Unlimited' : `${delta > 0 ? '+' : ''}${delta} → ${result}`}
                  </span>
                )}
              </p>
            </div>
            {planUnlimited ? (
              <span className="text-[11px] font-semibold text-slate-400">Unlimited on this plan</span>
            ) : onChange ? (
              <div className="flex items-center gap-2">
                <div className={`inline-flex items-center rounded-lg border border-slate-200 ${change === 'UNLIMITED' ? 'opacity-40' : ''}`}>
                  <button
                    type="button"
                    aria-label={`Fewer ${label}`}
                    disabled={disabled || change === 'UNLIMITED' || atFloor}
                    onClick={() => set(key, Math.max(min - (base as number), delta - step))}
                    className="px-2 py-1 text-slate-600 hover:bg-slate-50 disabled:opacity-40"
                  >
                    <Minus className="h-3 w-3" />
                  </button>
                  <input
                    type="number"
                    aria-label={`Change to ${label}`}
                    disabled={disabled || change === 'UNLIMITED'}
                    value={delta}
                    onChange={(e) => {
                      const n = Math.trunc(Number(e.target.value));
                      if (Number.isFinite(n)) set(key, Math.max(min - (base as number), n));
                    }}
                    className="w-14 border-x border-slate-200 bg-transparent py-1 text-center text-xs font-bold text-slate-800 focus:outline-none"
                  />
                  <button
                    type="button"
                    aria-label={`More ${label}`}
                    disabled={disabled || change === 'UNLIMITED'}
                    onClick={() => set(key, delta + step)}
                    className="px-2 py-1 text-slate-600 hover:bg-slate-50 disabled:opacity-40"
                  >
                    <Plus className="h-3 w-3" />
                  </button>
                </div>
                <label className="inline-flex items-center gap-1 text-[11px] font-semibold text-slate-600">
                  <input
                    type="checkbox"
                    disabled={disabled}
                    checked={change === 'UNLIMITED'}
                    onChange={(e) => set(key, e.target.checked ? 'UNLIMITED' : undefined)}
                    className="h-3.5 w-3.5 accent-orange-600"
                  />
                  Unlimited
                </label>
              </div>
            ) : (
              <span className="text-xs font-black text-slate-900">{result === null ? 'Unlimited' : result}</span>
            )}
          </li>
        );
      })}
    </ul>
  );
}
