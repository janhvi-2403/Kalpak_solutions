'use client';

import React, { useEffect, useState } from 'react';
import { Dialog } from '@/components/ui/dialog';
import { apiClient, ApiClientError } from '@/lib/api-client';
import type { Entitlements, FeatureKey } from '@/lib/entitlements';
import { LimitAdjuster, type LimitAdjustments } from './limit-adjuster';
import { CustomSetupEditor, type CustomSetup } from './custom-setup-editor';

const SOURCE_TEXT: Record<Entitlements['source'], string> = {
  SUBSCRIPTION: 'from their paid subscription',
  GRACE: 'from their paid plan, which has ended (renewal days running)',
  TRIAL: 'trial: every feature is on',
  EXPIRED: 'trial or plan ended without payment: account paused (admin read-only)',
  NONE: 'no plan bought: account paused (admin read-only)',
};

/**
 * Super admin: what one company can use, and switches to turn single features on or off for
 * that company only (e.g. give WhatsApp to a Professional customer as a trial).
 */
export function CompanyFeaturesDialog({
  tenant,
  onClose,
}: {
  tenant: { id: string; name: string } | null;
  onClose: () => void;
}) {
  const [data, setData] = useState<Entitlements | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<FeatureKey | null>(null);
  const [limitDraft, setLimitDraft] = useState<LimitAdjustments>({});
  const [savingLimits, setSavingLimits] = useState(false);
  const [limitsSaved, setLimitsSaved] = useState(false);
  // Custom company: the whole setup (ticks + actual limits) is edited and saved together
  const [customDraft, setCustomDraft] = useState<CustomSetup | null>(null);
  const [customSaved, setCustomSaved] = useState<string | null>(null);

  useEffect(() => {
    if (!tenant) return;
    setData(null);
    setError(null);
    apiClient<Entitlements>(`/tenants/${tenant.id}/features`)
      .then((d) => {
        setData(d);
        setLimitDraft(d.limitAdjustments ?? {});
        setCustomDraft(d.custom ? setupOf(d) : null);
        setCustomSaved(null);
      })
      .catch(() => setError('Could not load this company’s features.'));
  }, [tenant]);

  const setOverride = async (key: FeatureKey, value: boolean | null) => {
    if (!tenant) return;
    setBusyKey(key);
    setError(null);
    try {
      setData(
        await apiClient<Entitlements>(`/tenants/${tenant.id}/features`, {
          method: 'PATCH',
          body: JSON.stringify({ overrides: { [key]: value } }),
        }),
      );
    } catch (err) {
      setError(err instanceof ApiClientError ? err.errorResponse.message : 'Could not save.');
    } finally {
      setBusyKey(null);
    }
  };

  const saveCustom = async () => {
    if (!tenant || !customDraft) return;
    setSavingLimits(true);
    setError(null);
    try {
      const res = await apiClient<{ message: string }>(`/tenants/${tenant.id}/custom-setup`, {
        method: 'PUT',
        body: JSON.stringify(customDraft),
      });
      const next = await apiClient<Entitlements>(`/tenants/${tenant.id}/features`);
      setData(next);
      setCustomDraft(setupOf(next));
      setCustomSaved(res.message || 'Saved.');
    } catch (err) {
      setError(err instanceof ApiClientError ? String(err.errorResponse.message) : 'Could not save.');
    } finally {
      setSavingLimits(false);
    }
  };

  const savedLimits = JSON.stringify(data?.limitAdjustments ?? {});
  const limitsDirty = JSON.stringify(limitDraft) !== savedLimits;

  const saveLimits = async () => {
    if (!tenant || !data) return;
    setSavingLimits(true);
    setError(null);
    // Every limit is sent: a removed change goes as null (follow the plan)
    const body: Record<string, number | 'UNLIMITED' | null> = {};
    for (const k of ['maxUsers', 'maxDepartments', 'maxTicketsMonthly', 'aiCallsMonthly'] as const) body[k] = limitDraft[k] ?? null;
    try {
      const next = await apiClient<Entitlements>(`/tenants/${tenant.id}/features`, {
        method: 'PATCH',
        body: JSON.stringify({ limitAdjustments: body }),
      });
      setData(next);
      setLimitDraft(next.limitAdjustments ?? {});
      setLimitsSaved(true);
      setTimeout(() => setLimitsSaved(false), 2000);
    } catch (err) {
      setError(err instanceof ApiClientError ? err.errorResponse.message : 'Could not save the limits.');
    } finally {
      setSavingLimits(false);
    }
  };

  return (
    <Dialog
      open={Boolean(tenant)}
      onClose={onClose}
      title={tenant ? `Features for ${tenant.name}` : ''}
      description="Follow the plan, or give this company more or fewer limits and features."
    >
      {error && <p className="mb-3 text-sm text-rose-700">{error}</p>}
      {!data && !error && <p className="text-sm text-slate-500">Loading...</p>}
      {data?.custom && customDraft && (
        <div className="space-y-3">
          <p className="rounded-xl bg-slate-50 p-3 text-xs text-slate-600">
            Custom setup by Kalpak: this company gets exactly what is ticked here, with these limits. Saving applies it right away.
          </p>
          <CustomSetupEditor
            value={customDraft}
            onChange={(v) => {
              setCustomDraft(v);
              setCustomSaved(null);
            }}
            disabled={savingLimits}
          />
          <div className="flex items-center justify-end gap-2 border-t border-slate-100 pt-3">
            {customSaved && <span className="text-[11px] font-semibold text-emerald-700">{customSaved}</span>}
            <button
              type="button"
              disabled={savingLimits || JSON.stringify(customDraft) === JSON.stringify(setupOf(data))}
              onClick={saveCustom}
              className="rounded-lg bg-orange-600 px-4 py-2 text-xs font-bold text-white hover:bg-orange-500 disabled:opacity-40"
            >
              {savingLimits ? 'Saving...' : 'Save setup'}
            </button>
          </div>
        </div>
      )}
      {data && !data.custom && (
        <div className="space-y-3">
          <p className="text-xs text-slate-600">
            Plan: <strong>{data.planName}</strong> ({SOURCE_TEXT[data.source]})
          </p>
          {data.planLimits && (
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <p className="text-xs font-black text-slate-800">Limits</p>
                {Object.keys(limitDraft).length > 0 && (
                  <button type="button" onClick={() => setLimitDraft({})} className="text-[11px] font-bold text-orange-600 hover:underline">
                    Back to plan limits
                  </button>
                )}
              </div>
              <LimitAdjuster planLimits={data.planLimits} adjustments={limitDraft} onChange={setLimitDraft} disabled={savingLimits} />
              <div className="flex items-center justify-end gap-2">
                {limitsSaved && <span className="text-[11px] font-semibold text-emerald-700">Saved</span>}
                {limitsDirty && (
                  <button
                    type="button"
                    onClick={() => setLimitDraft(data.limitAdjustments ?? {})}
                    className="rounded-lg bg-slate-100 px-3 py-1.5 text-[11px] font-bold text-slate-700 hover:bg-slate-200"
                  >
                    Undo
                  </button>
                )}
                <button
                  type="button"
                  disabled={!limitsDirty || savingLimits}
                  onClick={saveLimits}
                  className="rounded-lg bg-orange-600 px-3 py-1.5 text-[11px] font-bold text-white hover:bg-orange-500 disabled:opacity-40"
                >
                  {savingLimits ? 'Saving...' : 'Save limits'}
                </button>
              </div>
            </div>
          )}
          <p className="text-xs font-black text-slate-800">Features</p>
          <ul className="divide-y divide-slate-100 rounded-xl border border-slate-200">
            {data.catalog.map((f) => {
              const mode = data.overrides[f.key] === undefined ? 'PLAN' : data.overrides[f.key] ? 'ON' : 'OFF';
              return (
                <li key={f.key} className="flex items-center justify-between gap-3 px-3 py-2.5">
                  <div className="min-w-0">
                    <p className="text-sm font-semibold text-slate-800">{f.label}</p>
                    <p className="text-[11px] text-slate-500">
                      {f.minPlanName}+ · now {f.enabled ? 'on' : 'off'}
                      {f.overridden && ' (override)'}
                    </p>
                  </div>
                  <div className="inline-flex shrink-0 rounded-lg border border-slate-200 p-0.5 text-[11px] font-semibold" role="group" aria-label={f.label}>
                    {(
                      [
                        ['PLAN', 'Plan', null],
                        ['ON', 'On', true],
                        ['OFF', 'Off', false],
                      ] as const
                    ).map(([m, label, value]) => (
                      <button
                        key={m}
                        type="button"
                        disabled={busyKey === f.key}
                        aria-pressed={mode === m}
                        onClick={() => mode !== m && setOverride(f.key, value)}
                        className={`rounded-md px-2.5 py-1 ${
                          mode === m
                            ? m === 'ON'
                              ? 'bg-emerald-100 text-emerald-800'
                              : m === 'OFF'
                                ? 'bg-rose-100 text-rose-800'
                                : 'bg-slate-200 text-slate-800'
                            : 'text-slate-500 hover:bg-slate-50'
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </li>
              );
            })}
          </ul>
          <p className="text-[11px] text-slate-500">Feature switches apply immediately. Limit changes apply when you press Save limits.</p>
        </div>
      )}
    </Dialog>
  );
}

/** A custom company's setup as the editor shows it, from what the server says it has */
function setupOf(e: Entitlements): CustomSetup {
  const l = e.limits ?? e.planLimits;
  return {
    features: Object.fromEntries(e.catalog.map((f) => [f.key, f.enabled])),
    limits: {
      maxUsers: l?.maxUsers ?? null,
      maxDepartments: l?.maxDepartments ?? null,
      maxTicketsMonthly: l?.maxTicketsMonthly ?? null,
      aiCallsMonthly: l?.aiCallsMonthly ?? null,
    },
  };
}
