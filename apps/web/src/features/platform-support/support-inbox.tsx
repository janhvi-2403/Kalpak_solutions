'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { apiClient } from '@/lib/api-client';
import {
  PRIORITY_STYLE,
  STATUS_STYLE,
  SupportConversation,
  SupportSummary,
  SupportThread,
  useSupportConversation,
} from './support-thread';

interface InboxResponse {
  counts: Record<string, number>;
  requests: SupportSummary[];
}

const FILTERS: Array<[string, string]> = [
  ['ACTIVE', 'Needs work'],
  ['OPEN', 'Open'],
  ['IN_PROGRESS', 'In progress'],
  ['WAITING_ON_COMPANY', 'Waiting on company'],
  ['RESOLVED', 'Resolved'],
  ['CLOSED', 'Closed'],
  ['', 'All'],
];

const STATUSES: Array<[string, string]> = [
  ['OPEN', 'Open'],
  ['IN_PROGRESS', 'In progress'],
  ['WAITING_ON_COMPANY', 'Waiting on company'],
  ['RESOLVED', 'Resolved'],
  ['CLOSED', 'Closed'],
];

/**
 * Kalpak's support inbox: every company's requests, urgent and longest-waiting first.
 * Reply (company gets a bell alert + email), add internal notes, change status.
 */
export function SupportInbox({ initialRequestId }: { initialRequestId?: string | null }) {
  const [filter, setFilter] = useState('ACTIVE');
  const [search, setSearch] = useState('');
  const [inbox, setInbox] = useState<InboxResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(initialRequestId ?? null);
  const [internal, setInternal] = useState(false);
  const [replyStatus, setReplyStatus] = useState('');

  const refresh = useCallback(async () => {
    try {
      setInbox(
        await apiClient<InboxResponse>('/platform-support/admin/requests', {
          params: { ...(filter && { status: filter }), ...(search.trim() && { q: search.trim() }) },
        }),
      );
      setError(null);
    } catch {
      setError('Could not load the support inbox.');
    }
  }, [filter, search]);

  useEffect(() => {
    const t = setTimeout(refresh, search ? 300 : 0);
    const i = setInterval(() => document.visibilityState === 'visible' && refresh(), 30_000);
    return () => {
      clearTimeout(t);
      clearInterval(i);
    };
  }, [refresh, search]);

  const load = useCallback(
    (after?: string) =>
      apiClient<SupportConversation>(`/platform-support/admin/requests/${selectedId}`, { params: after ? { after } : undefined }),
    [selectedId],
  );
  const convo = useSupportConversation(selectedId ? load : null);
  const current = convo.data?.request;

  const send = async (message: string) => {
    const next = await apiClient<SupportConversation>(`/platform-support/admin/requests/${selectedId}/messages`, {
      method: 'POST',
      body: JSON.stringify({ message, internal, ...(replyStatus && { status: replyStatus }) }),
    });
    convo.merge(next, true);
    setReplyStatus('');
    refresh();
  };

  const setStatus = async (status: string) => {
    if (!selectedId) return;
    convo.merge(
      await apiClient<SupportConversation>(`/platform-support/admin/requests/${selectedId}/status`, {
        method: 'PATCH',
        body: JSON.stringify({ status }),
      }),
      true,
    );
    refresh();
  };

  return (
    <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(0,1.5fr)]">
      <section className="overflow-hidden rounded-2xl border border-slate-200 bg-white" aria-label="Support requests">
        <div className="space-y-2 border-b border-slate-100 p-3">
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search reference, subject or company..."
            className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900"
          />
          <div className="flex flex-wrap gap-1">
            {FILTERS.map(([value, label]) => {
              const count =
                value === 'ACTIVE'
                  ? ['OPEN', 'IN_PROGRESS', 'WAITING_ON_COMPANY'].reduce((n, s) => n + (inbox?.counts[s] ?? 0), 0)
                  : value
                    ? inbox?.counts[value]
                    : undefined;
              return (
                <button
                  key={value || 'all'}
                  type="button"
                  onClick={() => setFilter(value)}
                  className={`rounded-full px-2.5 py-1 text-[11px] font-semibold ${
                    filter === value ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                  }`}
                >
                  {label}
                  {count ? ` (${count})` : ''}
                </button>
              );
            })}
          </div>
        </div>
        {error && <p className="p-4 text-sm text-rose-700">{error}</p>}
        {!inbox && !error && <p className="p-4 text-sm text-slate-500">Loading...</p>}
        {inbox && inbox.requests.length === 0 && <p className="p-4 text-sm text-slate-500">Nothing here.</p>}
        <ul className="max-h-[70vh] divide-y divide-slate-100 overflow-y-auto">
          {inbox?.requests.map((r) => (
            <li key={r.id}>
              <button
                type="button"
                onClick={() => setSelectedId(r.id)}
                className={`block w-full p-3 text-left hover:bg-slate-50 ${selectedId === r.id ? 'bg-orange-50' : ''}`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] text-slate-500">
                    <span className="font-mono">{r.reference}</span> · {r.companyName}
                  </span>
                  <span className={`rounded px-1.5 py-0.5 text-[10px] font-bold ${PRIORITY_STYLE[r.priority] ?? ''}`}>{r.priority}</span>
                </div>
                <p className={`mt-0.5 truncate text-sm ${r.unread ? 'font-bold text-slate-900' : 'text-slate-800'}`}>
                  {r.unread && <span className="mr-1 inline-block h-2 w-2 rounded-full bg-orange-500" aria-label="New message" />}
                  {r.subject}
                </p>
                <p className="mt-0.5 flex flex-wrap items-center gap-2 text-[11px] text-slate-500">
                  <span className={`rounded-full px-2 py-0.5 font-semibold ${STATUS_STYLE[r.status] ?? ''}`}>{r.statusText}</span>
                  {r.category}
                  {r.firstResponseOverdue && <span className="font-semibold text-rose-600">First reply overdue</span>}
                </p>
              </button>
            </li>
          ))}
        </ul>
      </section>

      <section className="flex h-[75vh] min-h-[440px] flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white" aria-label="Conversation">
        {!selectedId && <p className="m-auto text-sm text-slate-500">Select a request.</p>}
        {selectedId && !convo.data && !convo.error && <p className="p-4 text-sm text-slate-500">Loading...</p>}
        {convo.error && <p className="p-4 text-sm text-rose-700">{convo.error}</p>}
        {current && convo.data && (
          <>
            <header className="flex flex-wrap items-start justify-between gap-2 border-b border-slate-200 px-4 py-3">
              <div className="min-w-0">
                <p className="text-[11px] text-slate-500">
                  <span className="font-mono">{current.reference}</span> · {current.companyName} · {current.category}
                </p>
                <h2 className="truncate text-sm font-bold text-slate-900">{current.subject}</h2>
                <p className="text-[11px] text-slate-500">
                  {current.firstResponseAt
                    ? `First reply sent ${new Date(current.firstResponseAt).toLocaleString()}`
                    : `First reply target: ${current.firstResponseHours} h (${current.priority})`}
                </p>
              </div>
              <label className="text-[11px] font-semibold text-slate-600">
                Status{' '}
                <select
                  value={current.status}
                  onChange={(e) => setStatus(e.target.value)}
                  className="ml-1 rounded-md border border-slate-300 px-2 py-1 text-xs text-slate-900"
                >
                  {STATUSES.map(([v, l]) => (
                    <option key={v} value={v}>
                      {l}
                    </option>
                  ))}
                </select>
              </label>
            </header>
            <SupportThread
              viewer="KALPAK"
              conversation={convo.data}
              onSend={send}
              canReply
              replyHint={internal ? 'Internal note for the Kalpak team (the company never sees it)' : 'Reply to the company (bell alert + email). Ctrl+Enter to send.'}
              extraComposer={
                <>
                  <label className="inline-flex items-center gap-1.5 text-xs text-slate-700">
                    <input type="checkbox" checked={internal} onChange={(e) => setInternal(e.target.checked)} />
                    🔒 Internal note
                  </label>
                  {!internal && (
                    <select
                      value={replyStatus}
                      onChange={(e) => setReplyStatus(e.target.value)}
                      className="rounded-md border border-slate-300 px-2 py-1 text-xs text-slate-900"
                      aria-label="Status after reply"
                    >
                      <option value="">Keep status</option>
                      <option value="WAITING_ON_COMPANY">…and wait for company</option>
                      <option value="RESOLVED">…and mark resolved</option>
                    </select>
                  )}
                </>
              }
            />
          </>
        )}
      </section>
    </div>
  );
}
