'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { Bot, CheckCircle2, Loader2, RefreshCw, XCircle } from 'lucide-react';
import { apiClient } from '@/lib/api-client';

interface AiReport {
  configured: boolean;
  enabled: boolean;
  dailyLimitPerCompany: number;
  model: string;
  today: Array<{ tenantId: string; companyName: string; routingCalls: number; chatbotCalls: number; failures: number; limited: number }>;
  last7Days: Array<{ day: string; calls: number; failures: number; limited: number }>;
}

/** Super admin: Kalpak's platform AI (one key for all companies), daily limit and usage. */
export function PlatformAi() {
  const [data, setData] = useState<AiReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [limit, setLimit] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setError(null);
      const r = await apiClient<AiReport>('/platform/ai');
      setData(r);
      setLimit(String(r.dailyLimitPerCompany));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load AI usage');
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const save = async (patch: { enabled?: boolean; dailyLimitPerCompany?: number }) => {
    setBusy(true);
    setMsg(null);
    try {
      const r = await apiClient<AiReport>('/platform/ai', { method: 'PATCH', body: JSON.stringify(patch) });
      setData(r);
      setLimit(String(r.dailyLimitPerCompany));
      setMsg('Saved.');
    } catch (err) {
      setMsg(err instanceof Error ? err.message : 'Could not save');
    } finally {
      setBusy(false);
    }
  };

  if (error) return <p className="text-sm text-red-600">{error}</p>;
  if (!data) {
    return (
      <p className="flex items-center gap-2 text-sm text-slate-500">
        <Loader2 className="w-4 h-4 animate-spin" /> Loading…
      </p>
    );
  }

  const totalToday = data.today.reduce((n, r) => n + r.routingCalls + r.chatbotCalls, 0);

  return (
    <div className="space-y-6">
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
            <CheckCircle2 className="w-4 h-4" /> Platform key is set. Model in use: <code className="text-xs bg-slate-100 px-1.5 py-0.5 rounded">{data.model}</code>
          </p>
        ) : (
          <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900 space-y-1">
            <p className="flex items-center gap-2 font-semibold">
              <XCircle className="w-4 h-4" /> AI is not set up yet
            </p>
            <p className="text-xs">
              Create a free key at aistudio.google.com/apikey, then add it in the Render dashboard on the API service as{' '}
              <code className="bg-white px-1 rounded">AI_GEMINI_API_KEY</code>. Companies need nothing else.
            </p>
          </div>
        )}

        <div className="grid gap-4 sm:grid-cols-2">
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
              <span className="block text-xs text-slate-500">Off: every company works with rules only (routing and chatbot).</span>
            </span>
          </label>
          <div className="text-sm">
            <label htmlFor="ai-limit" className="font-medium text-slate-800">
              AI calls per company per day
            </label>
            <div className="mt-1 flex gap-2">
              <input
                id="ai-limit"
                type="number"
                min={0}
                max={10000}
                value={limit}
                onChange={(e) => setLimit(e.target.value)}
                className="w-28 rounded-lg border border-slate-300 px-2 py-1.5 text-sm"
              />
              <button
                type="button"
                disabled={busy || limit === String(data.dailyLimitPerCompany)}
                onClick={() => void save({ dailyLimitPerCompany: Number(limit) })}
                className="rounded-lg bg-violet-600 px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50"
              >
                Save
              </button>
            </div>
            <p className="text-xs text-slate-500 mt-1">Protects the shared free quota. Over the limit, that company is routed by rules for the rest of the day.</p>
          </div>
        </div>
        {msg && <p className="text-xs text-slate-600">{msg}</p>}
      </div>

      <div className="rounded-2xl border border-slate-200 bg-white p-5 space-y-3">
        <p className="font-bold text-slate-900">Last 7 days</p>
        {data.last7Days.length === 0 ? (
          <p className="text-sm text-slate-500">No AI calls yet.</p>
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs text-slate-500 border-b">
                <th className="py-2">Day</th>
                <th className="py-2">AI calls</th>
                <th className="py-2">Failed</th>
                <th className="py-2">Over limit</th>
              </tr>
            </thead>
            <tbody>
              {data.last7Days.map((d) => (
                <tr key={d.day} className="border-b border-slate-50">
                  <td className="py-2">{d.day}</td>
                  <td className="py-2 font-semibold">{d.calls}</td>
                  <td className="py-2">{d.failures}</td>
                  <td className="py-2">{d.limited}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div className="rounded-2xl border border-slate-200 bg-white p-5 space-y-3">
        <p className="font-bold text-slate-900">Today by company ({totalToday} calls)</p>
        {data.today.length === 0 ? (
          <p className="text-sm text-slate-500">No AI calls today.</p>
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs text-slate-500 border-b">
                <th className="py-2">Company</th>
                <th className="py-2">Ticket routing</th>
                <th className="py-2">Chatbot</th>
                <th className="py-2">Failed</th>
                <th className="py-2">Over limit</th>
              </tr>
            </thead>
            <tbody>
              {data.today.map((r) => (
                <tr key={r.tenantId} className="border-b border-slate-50">
                  <td className="py-2 font-medium">{r.companyName}</td>
                  <td className="py-2">{r.routingCalls}</td>
                  <td className="py-2">{r.chatbotCalls}</td>
                  <td className="py-2">{r.failures}</td>
                  <td className="py-2">{r.limited}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
