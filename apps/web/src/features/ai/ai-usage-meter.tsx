'use client';

import React, { useEffect, useState } from 'react';
import { Sparkles } from 'lucide-react';
import { apiClient } from '@/lib/api-client';

export interface CompanyAiUsage {
  available: boolean;
  reason: string | null;
  ownKey: boolean;
  planName: string | null;
  allowance: number | null;
  custom: boolean;
  usedThisMonth: number;
  remaining: number | null;
  percent: number;
  resetsOn: string;
  usedToday: number;
  dailyLimit: number;
}

const n = (v: number) => v.toLocaleString('en-IN');
const day = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-IN', { day: 'numeric', month: 'long', timeZone: 'UTC' });

/** "AI used this month: 340 / 1,000" for company admins, shared by Settings and the Chatbot page. */
export function AiUsageMeter({ className = '' }: { className?: string }) {
  const [u, setU] = useState<CompanyAiUsage | null>(null);

  useEffect(() => {
    apiClient<CompanyAiUsage>('/ai/usage')
      .then(setU)
      .catch(() => setU(null));
  }, []);

  if (!u || u.ownKey) return null;

  if (u.allowance === 0) {
    return (
      <p className={`text-xs text-slate-600 ${className}`}>
        AI is not included in your {u.planName ?? 'current'} plan. Upgrade under Subscription to use it.
      </p>
    );
  }

  const bar = u.percent >= 100 ? 'bg-red-500' : u.percent >= 80 ? 'bg-amber-500' : 'bg-violet-600';
  return (
    <div className={`rounded-lg border border-violet-100 bg-white p-3 space-y-2 ${className}`}>
      <div className="flex items-center justify-between text-xs">
        <span className="flex items-center gap-1.5 font-semibold text-slate-800">
          <Sparkles className="w-3.5 h-3.5 text-violet-600" /> AI used this month
        </span>
        <span className="font-mono font-semibold text-slate-900">
          {n(u.usedThisMonth)} / {u.allowance === null ? 'Unlimited' : n(u.allowance)}
        </span>
      </div>
      {u.allowance !== null && (
        <div className="h-1.5 w-full rounded-full bg-slate-100 overflow-hidden">
          <div className={`h-full ${bar}`} style={{ width: `${Math.max(2, u.percent)}%` }} />
        </div>
      )}
      <p className="text-[11px] text-slate-500">
        {u.reason
          ? `${u.reason}. Kalpak carries on without AI (rules and articles)${u.allowance !== null ? ` until ${day(u.resetsOn)}` : ''}.`
          : u.allowance === null
            ? `Included in your plan${u.custom ? ' (set by Kalpak for your company)' : ''}.`
            : `${n(u.remaining ?? 0)} left${u.custom ? ' (allowance set by Kalpak for your company)' : ` in your ${u.planName ?? ''} plan`}. Starts again on ${day(u.resetsOn)}.`}
        {u.allowance !== null && u.percent >= 80 && u.percent < 100 && ' Upgrade under Subscription for more.'}
      </p>
    </div>
  );
}
