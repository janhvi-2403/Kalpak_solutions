'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, ArrowRightLeft, Loader2, Sparkles, UserCheck } from 'lucide-react';
import { apiClient } from '@/lib/api-client';

interface Suggestions {
  department: { id: string; name: string | null } | null;
  routing: { method: string | null; methodLabel: string | null; confidence: number | null };
  holdReason: string | null;
  technicians: Array<{ userId: string; name: string; reason: string; openTickets: number; previous: boolean }>;
  otherDepartments: Array<{ id: string; name: string; confidence: number; reason: string }>;
  ai: { id: string; name: string; reason: string; language: string | null; provider: string } | null;
}

interface Props {
  ticketId: string;
  /** Current assignee and department: suggestions reload when they change */
  assignedToUserId?: string | null;
  departmentId?: string | null;
  disabled?: boolean;
  onChanged: () => Promise<void> | void;
}

const confidenceStyle = (c: number) =>
  c >= 80 ? 'bg-emerald-100 text-emerald-800' : c >= 60 ? 'bg-amber-100 text-amber-800' : 'bg-red-100 text-red-800';

/**
 * "Smart suggestions" for heads and admins: the best technicians for this ticket and other likely
 * departments (rules and AI), each with its reason and a one-click action. Suggestions only —
 * nothing changes until a person clicks.
 */
export function AssignmentSuggestionsPanel({ ticketId, assignedToUserId, departmentId, disabled, onChanged }: Props) {
  const [data, setData] = useState<Suggestions | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  const load = useCallback(async () => {
    try {
      setError(null);
      setData(await apiClient<Suggestions>(`/tickets/${ticketId}/suggestions`));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load suggestions');
    }
  }, [ticketId]);

  useEffect(() => {
    void load();
  }, [load, assignedToUserId, departmentId]);

  const assign = async (userId: string, name: string, reason: string) => {
    setBusy(`u:${userId}`);
    setMessage(null);
    try {
      await apiClient(`/tickets/${ticketId}/assign`, {
        method: 'PATCH',
        body: JSON.stringify({ assignedToUserId: userId, note: `Suggested: ${reason}` }),
      });
      setMessage({ ok: true, text: `Assigned to ${name}.` });
      await onChanged();
    } catch (err) {
      setMessage({ ok: false, text: err instanceof Error ? err.message : 'Could not assign' });
    } finally {
      setBusy(null);
    }
  };

  const move = async (id: string, name: string, reason: string) => {
    setBusy(`d:${id}`);
    setMessage(null);
    try {
      await apiClient(`/tickets/${ticketId}/triage`, {
        method: 'PATCH',
        body: JSON.stringify({ departmentId: id, reason: `Suggested: ${reason}`.slice(0, 500) }),
      });
      setMessage({ ok: true, text: `Moved to ${name}.` });
      await onChanged();
    } catch (err) {
      setMessage({ ok: false, text: err instanceof Error ? err.message : 'Could not move' });
    } finally {
      setBusy(null);
    }
  };

  if (error) return <p className="text-xs text-red-600">{error}</p>;
  if (!data) {
    return (
      <div className="flex items-center gap-2 text-xs text-slate-400">
        <Loader2 className="w-3 h-3 animate-spin" /> Loading suggestions…
      </div>
    );
  }
  const nothing = !data.holdReason && data.technicians.length === 0 && data.otherDepartments.length === 0 && !data.ai;
  if (nothing && data.routing.confidence === null) return null;

  return (
    <div className="rounded-xl border border-indigo-100 bg-indigo-50/30 p-4 space-y-3 text-sm">
      <div className="flex items-center gap-2">
        <Sparkles className="w-4 h-4 text-indigo-600" />
        <p className="font-bold text-slate-900">Smart suggestions</p>
      </div>

      {data.holdReason && !assignedToUserId && (
        <div className="flex items-start gap-2 p-2.5 rounded-lg bg-amber-50 border border-amber-200 text-xs text-amber-900">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>{data.holdReason}</span>
        </div>
      )}

      {data.department && data.routing.confidence !== null && (
        <p className="text-xs text-slate-600">
          Routed to <strong>{data.department.name}</strong>{' '}
          <span className={`font-bold px-1.5 py-0.5 rounded ${confidenceStyle(data.routing.confidence)}`}>{data.routing.confidence}% sure</span>
          {data.routing.methodLabel && <span className="text-slate-500"> · {data.routing.methodLabel}</span>}
        </p>
      )}

      {data.technicians.length > 0 && (
        <div className="space-y-1.5">
          <p className="text-[11px] font-semibold uppercase text-slate-500">
            {assignedToUserId ? 'Others who could take it' : 'Best technicians'}
          </p>
          {data.technicians.map((t) => (
            <div key={t.userId} className="flex items-center justify-between gap-2 rounded-lg bg-white border border-slate-200 px-3 py-2">
              <div className="min-w-0">
                <p className="font-semibold text-slate-900 truncate">{t.name}</p>
                <p className="text-[11px] text-slate-500 truncate">{t.reason}</p>
              </div>
              <button
                type="button"
                disabled={disabled || busy !== null}
                onClick={() => void assign(t.userId, t.name, t.reason)}
                className="shrink-0 inline-flex items-center gap-1 text-xs font-semibold px-2.5 py-1.5 rounded-lg bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-50"
              >
                {busy === `u:${t.userId}` ? <Loader2 className="w-3 h-3 animate-spin" /> : <UserCheck className="w-3 h-3" />}
                {assignedToUserId ? 'Reassign' : 'Assign'}
              </button>
            </div>
          ))}
        </div>
      )}

      {(data.ai || data.otherDepartments.length > 0) && (
        <div className="space-y-1.5">
          <p className="text-[11px] font-semibold uppercase text-slate-500">Could also belong to</p>
          {data.ai && (
            <DeptRow
              name={data.ai.name}
              badge={`AI · ${data.ai.provider}${data.ai.language ? ` · ${data.ai.language}` : ''}`}
              reason={data.ai.reason}
              busy={busy === `d:${data.ai.id}`}
              disabled={disabled || busy !== null}
              onMove={() => void move(data.ai!.id, data.ai!.name, `AI: ${data.ai!.reason}`)}
            />
          )}
          {data.otherDepartments
            .filter((d) => d.id !== data.ai?.id)
            .map((d) => (
              <DeptRow
                key={d.id}
                name={d.name}
                badge={`${d.confidence}%`}
                reason={d.reason}
                busy={busy === `d:${d.id}`}
                disabled={disabled || busy !== null}
                onMove={() => void move(d.id, d.name, d.reason)}
              />
            ))}
        </div>
      )}

      {data.technicians.length === 0 && data.department && !assignedToUserId && (
        <p className="text-xs text-slate-500">No technician in this department is available and under their open-ticket limit right now.</p>
      )}

      {message && <p className={`text-xs ${message.ok ? 'text-emerald-700' : 'text-red-600'}`}>{message.text}</p>}
    </div>
  );
}

function DeptRow(p: { name: string; badge: string; reason: string; busy: boolean; disabled?: boolean; onMove: () => void }) {
  return (
    <div className="flex items-center justify-between gap-2 rounded-lg bg-white border border-slate-200 px-3 py-2">
      <div className="min-w-0">
        <p className="font-semibold text-slate-900 truncate">
          {p.name} <span className="text-[10px] font-bold text-slate-500 ml-1">{p.badge}</span>
        </p>
        <p className="text-[11px] text-slate-500 truncate">{p.reason}</p>
      </div>
      <button
        type="button"
        disabled={p.disabled}
        onClick={p.onMove}
        className="shrink-0 inline-flex items-center gap-1 text-xs font-semibold px-2.5 py-1.5 rounded-lg border border-slate-300 text-slate-700 hover:bg-slate-50 disabled:opacity-50"
      >
        {p.busy ? <Loader2 className="w-3 h-3 animate-spin" /> : <ArrowRightLeft className="w-3 h-3" />}
        Move
      </button>
    </div>
  );
}
