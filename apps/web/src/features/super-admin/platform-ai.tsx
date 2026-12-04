'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { Bot, CheckCircle2, Loader2, Pencil, RefreshCw, XCircle } from 'lucide-react';
import { apiClient } from '@/lib/api-client';

interface CompanyRow {
  tenantId: string;
  companyName: string;
  planName: string | null;
  allowance: number | null;
  custom: boolean;
  routingCalls: number;
  chatbotCalls: number;
  calls: number;
  today: number;
  failures: number;
  limited: number;
  inputTokens: number;
  outputTokens: number;
  cost: number;
}

interface AiReport {
  configured: boolean;
  enabled: boolean;
  dailyLimitPerCompany: number;
  inputPricePerMillion: number;
  outputPricePerMillion: number;
  model: string;
  month: string;
  resetsOn: string;
  total: { calls: number; inputTokens: number; outputTokens: number; cost: number };
  companies: CompanyRow[];
  last7Days: Array<{ day: string; calls: number; failures: number; limited: number; cost: number }>;
}

const n = (v: number) => v.toLocaleString('en-IN');
const rupees = (v: number) => `₹${v.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const tokens = (v: number) => (v >= 1_000_000 ? `${(v / 1_000_000).toFixed(2)}M` : v >= 1000 ? `${(v / 1000).toFixed(1)}K` : String(v));
const monthName = (key: string) => new Date(`${key}-01T00:00:00Z`).toLocaleDateString('en-IN', { month: 'long', year: 'numeric', timeZone: 'UTC' });

/** Super admin: Kalpak's platform AI — on/off, fair-use limit, prices, allowance and usage per company. */
export function PlatformAi() {
  const [data, setData] = useState<AiReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState({ daily: '', inPrice: '', outPrice: '' });
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ tenantId: string; value: string } | null>(null);

  const apply = (r: AiReport) => {
    setData(r);
    setForm({ daily: String(r.dailyLimitPerCompany), inPrice: String(r.inputPricePerMillion), outPrice: String(r.outputPricePerMillion) });
  };

  const load = useCallback(async () => {
    try {
      setError(null);
      apply(await apiClient<AiReport>('/platform/ai'));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load AI usage');
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const run = async (fn: () => Promise<AiReport>) => {
    setBusy(true);
    setMsg(null);
    try {
      apply(await fn());
      setMsg('Saved.');
      return true;
    } catch (err) {
      setMsg(err instanceof Error ? err.message : 'Could not save');
      return false;
    } finally {
      setBusy(false);
    }
  };

  const save = (patch: Record<string, unknown>) =>
    run(() => apiClient<AiReport>('/platform/ai', { method: 'PATCH', body: JSON.stringify(patch) }));

  const saveAllowance = async (tenantId: string, value: number | null) => {
    const ok = await run(() =>
      apiClient<AiReport>(`/platform/ai/companies/${tenantId}`, { method: 'PATCH', body: JSON.stringify({ monthlyAllowance: value }) }),
    );
    if (ok) setEditing(null);
  };

  if (error) return <p className="text-sm text-red-600">{error}</p>;
  if (!data) {
    return (
      <p className="flex items-center gap-2 text-sm text-slate-500">
        <Loader2 className="w-4 h-4 animate-spin" /> Loading…
      </p>
    );
  }

  const settingsChanged =
    form.daily !== String(data.dailyLimitPerCompany) ||
    form.inPrice !== String(data.inputPricePerMillion) ||
    form.outPrice !== String(data.outputPricePerMillion);
  const freeTier = data.inputPricePerMillion === 0 && data.outputPricePerMillion === 0;

  return (
    <div className="space-y-6">
      {/* Status and settings */}
      <div className="rounded-2xl border border-slate-200 bg-white p-5 space-y-4">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Bot className="w-5 h-5 text-violet-600" />
            <p className="font-bold text-slate-900">Kalpak AI</p>
          </div>
          <button type="button" onClick={() => void load()} className="text-xs text-slate-500 flex items-center gap-1 hover:text-slate-800">
            <RefreshCw className="w-3 h-3" /> Refresh
          </button>
        </div>

        {data.configured ? (
          <p className="flex items-center gap-2 text-sm text-emerald-700">
            <CheckCircle2 className="w-4 h-4" /> Platform key is set. Model in use:{' '}
            <code className="text-xs bg-slate-100 px-1.5 py-0.5 rounded">{data.model}</code>
          </p>
        ) : (
          <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900 space-y-1">
            <p className="flex items-center gap-2 font-semibold">
              <XCircle className="w-4 h-4" /> AI is not set up yet
            </p>
            <p className="text-xs">
              Create a key at aistudio.google.com/apikey, then add it in the Render dashboard on the API service as{' '}
              <code className="bg-white px-1 rounded">AI_GEMINI_API_KEY</code>. Companies need nothing else.
            </p>
          </div>
        )}

        <label className="flex items-start gap-2 text-sm text-slate-800">
          <input
            type="checkbox"
            className="mt-0.5 accent-violet-600"
            checked={data.enabled}
            disabled={busy}
            onChange={(e) => void save({ enabled: e.target.checked })}
          />
          <span>
            <span className="font-medium">AI on for all companies</span>
            <span className="block text-xs text-slate-500">Off: every company works with rules and articles only.</span>
          </span>
        </label>

        <div className="grid gap-4 sm:grid-cols-3 text-sm">
          <div>
            <label htmlFor="ai-daily" className="font-medium text-slate-800">
              Fair use: AI calls per company per day
            </label>
            <input
              id="ai-daily"
              type="number"
              min={0}
              max={10000}
              value={form.daily}
              onChange={(e) => setForm({ ...form, daily: e.target.value })}
              className="mt-1 w-full rounded-lg border border-slate-300 px-2 py-1.5"
            />
            <p className="text-xs text-slate-500 mt-1">Stops one company using the shared quota in a day. Monthly allowances come from plans.</p>
          </div>
          <div>
            <label htmlFor="ai-in" className="font-medium text-slate-800">
              ₹ per 1M input tokens
            </label>
            <input
              id="ai-in"
              type="number"
              min={0}
              step="0.01"
              value={form.inPrice}
              onChange={(e) => setForm({ ...form, inPrice: e.target.value })}
              className="mt-1 w-full rounded-lg border border-slate-300 px-2 py-1.5"
            />
          </div>
          <div>
            <label htmlFor="ai-out" className="font-medium text-slate-800">
              ₹ per 1M output tokens
            </label>
            <input
              id="ai-out"
              type="number"
              min={0}
              step="0.01"
              value={form.outPrice}
              onChange={(e) => setForm({ ...form, outPrice: e.target.value })}
              className="mt-1 w-full rounded-lg border border-slate-300 px-2 py-1.5"
            />
            <p className="text-xs text-slate-500 mt-1">From Google&apos;s Gemini price list. Leave 0 on the free tier.</p>
          </div>
        </div>
        <div className="flex items-center gap-3">
          <button
            type="button"
            disabled={busy || !settingsChanged}
            onClick={() =>
              void save({
                dailyLimitPerCompany: Number(form.daily) || 0,
                inputPricePerMillion: Number(form.inPrice) || 0,
                outputPricePerMillion: Number(form.outPrice) || 0,
              })
            }
            className="rounded-lg bg-violet-600 px-4 py-1.5 text-xs font-semibold text-white disabled:opacity-50"
          >
            Save
          </button>
          {msg && <p className="text-xs text-slate-600">{msg}</p>}
        </div>
      </div>

      {/* Month summary */}
      <div className="grid gap-4 sm:grid-cols-3">
        <div className="rounded-2xl border border-slate-200 bg-white p-4">
          <p className="text-xs text-slate-500">AI calls in {monthName(data.month)}</p>
          <p className="text-2xl font-bold text-slate-900">{n(data.total.calls)}</p>
        </div>
        <div className="rounded-2xl border border-slate-200 bg-white p-4">
          <p className="text-xs text-slate-500">Tokens (input / output)</p>
          <p className="text-2xl font-bold text-slate-900">
            {tokens(data.total.inputTokens)} / {tokens(data.total.outputTokens)}
          </p>
        </div>
        <div className="rounded-2xl border border-slate-200 bg-white p-4">
          <p className="text-xs text-slate-500">{freeTier ? 'Cost (free tier)' : 'Estimated cost this month'}</p>
          <p className="text-2xl font-bold text-slate-900">{rupees(data.total.cost)}</p>
        </div>
      </div>

      {/* Per company */}
      <div className="rounded-2xl border border-slate-200 bg-white p-5 space-y-3">
        <div>
          <p className="font-bold text-slate-900">Companies this month</p>
          <p className="text-xs text-slate-500">
            Allowance comes from the company&apos;s plan (set it under Plans). Edit it here to give one company more or less. Allowances start
            again on {new Date(`${data.resetsOn}T00:00:00Z`).toLocaleDateString('en-IN', { day: 'numeric', month: 'long', timeZone: 'UTC' })}.
          </p>
        </div>
        {data.companies.length === 0 ? (
          <p className="text-sm text-slate-500">No AI calls this month yet.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs text-slate-500 border-b">
                  <th className="py-2 pr-3">Company</th>
                  <th className="py-2 pr-3">Used / allowance</th>
                  <th className="py-2 pr-3">Routing</th>
                  <th className="py-2 pr-3">Chatbot</th>
                  <th className="py-2 pr-3">Today</th>
                  <th className="py-2 pr-3">Failed</th>
                  <th className="py-2 pr-3">Refused</th>
                  <th className="py-2 pr-3">Tokens</th>
                  <th className="py-2">Cost</th>
                </tr>
              </thead>
              <tbody>
                {data.companies.map((r) => {
                  const pct = r.allowance ? Math.min(100, Math.round((r.calls / r.allowance) * 100)) : 0;
                  const isEditing = editing?.tenantId === r.tenantId;
                  return (
                    <tr key={r.tenantId} className="border-b border-slate-50 align-top">
                      <td className="py-2 pr-3">
                        <p className="font-medium text-slate-900">{r.companyName}</p>
                        <p className="text-xs text-slate-500">{r.planName ?? '—'}</p>
                      </td>
                      <td className="py-2 pr-3 min-w-[190px]">
                        {isEditing ? (
                          <div className="flex flex-wrap items-center gap-1">
                            <input
                              type="number"
                              min={0}
                              autoFocus
                              value={editing.value}
                              onChange={(e) => setEditing({ tenantId: r.tenantId, value: e.target.value })}
                              className="w-24 rounded border border-slate-300 px-1.5 py-0.5 text-xs"
                            />
                            <button
                              type="button"
                              disabled={busy || editing.value === ''}
                              onClick={() => void saveAllowance(r.tenantId, Math.max(0, Math.floor(Number(editing.value) || 0)))}
                              className="rounded bg-violet-600 px-2 py-0.5 text-[11px] font-semibold text-white disabled:opacity-50"
                            >
                              Save
                            </button>
                            {r.custom && (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => void saveAllowance(r.tenantId, null)}
                                className="rounded border border-slate-300 px-2 py-0.5 text-[11px]"
                              >
                                Use plan&apos;s
                              </button>
                            )}
                            <button type="button" onClick={() => setEditing(null)} className="px-1 text-[11px] text-slate-500">
                              Cancel
                            </button>
                          </div>
                        ) : (
                          <>
                            <div className="flex items-center gap-1.5">
                              <span className="font-mono font-semibold">
                                {n(r.calls)} / {r.allowance === null ? '∞' : n(r.allowance)}
                              </span>
                              {r.custom && <span className="rounded bg-violet-100 px-1.5 text-[10px] font-semibold text-violet-700">custom</span>}
                              <button
                                type="button"
                                title="Change this company's allowance"
                                onClick={() => setEditing({ tenantId: r.tenantId, value: r.allowance === null ? '' : String(r.allowance) })}
                                className="text-slate-400 hover:text-violet-600"
                              >
                                <Pencil className="w-3 h-3" />
                              </button>
                            </div>
                            {r.allowance !== null && r.allowance > 0 && (
                              <div className="mt-1 h-1 w-full rounded-full bg-slate-100 overflow-hidden">
                                <div
                                  className={`h-full ${pct >= 100 ? 'bg-red-500' : pct >= 80 ? 'bg-amber-500' : 'bg-violet-600'}`}
                                  style={{ width: `${Math.max(2, pct)}%` }}
                                />
                              </div>
                            )}
                          </>
                        )}
                      </td>
                      <td className="py-2 pr-3">{n(r.routingCalls)}</td>
                      <td className="py-2 pr-3">{n(r.chatbotCalls)}</td>
                      <td className="py-2 pr-3">{n(r.today)}</td>
                      <td className="py-2 pr-3">{n(r.failures)}</td>
                      <td className="py-2 pr-3">{n(r.limited)}</td>
                      <td className="py-2 pr-3 text-xs text-slate-600">
                        {tokens(r.inputTokens)} / {tokens(r.outputTokens)}
                      </td>
                      <td className="py-2 font-medium">{rupees(r.cost)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        <p className="text-[11px] text-slate-400">
          Refused = calls not made because the company&apos;s allowance or daily limit was used up (it carried on with rules).
        </p>
      </div>

      {/* Last 7 days */}
      <div className="rounded-2xl border border-slate-200 bg-white p-5 space-y-3">
        <p className="font-bold text-slate-900">Last 7 days (all companies)</p>
        {data.last7Days.length === 0 ? (
          <p className="text-sm text-slate-500">No AI calls yet.</p>
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs text-slate-500 border-b">
                <th className="py-2">Day</th>
                <th className="py-2">AI calls</th>
                <th className="py-2">Failed</th>
                <th className="py-2">Refused</th>
                <th className="py-2">Cost</th>
              </tr>
            </thead>
            <tbody>
              {data.last7Days.map((d) => (
                <tr key={d.day} className="border-b border-slate-50">
                  <td className="py-2">{d.day}</td>
                  <td className="py-2 font-semibold">{n(d.calls)}</td>
                  <td className="py-2">{n(d.failures)}</td>
                  <td className="py-2">{n(d.limited)}</td>
                  <td className="py-2">{rupees(d.cost)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
