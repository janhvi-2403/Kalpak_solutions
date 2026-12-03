'use client';

import React, { Suspense, useCallback, useEffect, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { LifeBuoy, Plus } from 'lucide-react';
import { PageHeader } from '@/components/ui/page-header';
import { apiClient, ApiClientError } from '@/lib/api-client';
import {
  PRIORITY_LABEL,
  PRIORITY_STYLE,
  STATUS_STYLE,
  SupportConversation,
  SupportSummary,
  SupportThread,
  useSupportConversation,
} from '@/features/platform-support/support-thread';

const CATEGORIES = [
  'Technical Issue',
  'Configuration',
  'SLA Issue',
  'Integration',
  'Data/Database Issue',
  'Billing/Subscription',
  'Feature Request',
  'Account Access',
  'Other',
];

const EMPTY_FORM = { subject: '', category: 'Technical Issue', priority: 'P3', message: '' };

/**
 * Help from Kalpak: the company's requests to the Kalpak team, each a conversation.
 * Kalpak replies show up here, as a bell alert and by email.
 */
function SupportContent() {
  const router = useRouter();
  const params = useSearchParams();
  const selectedId = params?.get('request') || null;

  const [requests, setRequests] = useState<SupportSummary[] | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState(EMPTY_FORM);
  const [creating, setCreating] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const refreshList = useCallback(async () => {
    try {
      setRequests(await apiClient<SupportSummary[]>('/platform-support/requests'));
      setListError(null);
    } catch (err) {
      setListError(
        err instanceof ApiClientError && err.statusCode === 403
          ? 'Only company admins can contact Kalpak support. Ask your admin.'
          : 'Could not load your requests.',
      );
    }
  }, []);

  useEffect(() => {
    refreshList();
    const t = setInterval(() => document.visibilityState === 'visible' && refreshList(), 30_000);
    return () => clearInterval(t);
  }, [refreshList]);

  const select = (id: string | null) => router.replace(id ? `/dashboard/support?request=${id}` : '/dashboard/support');

  const load = useCallback(
    (after?: string) =>
      apiClient<SupportConversation>(`/platform-support/requests/${selectedId}`, { params: after ? { after } : undefined }),
    [selectedId],
  );
  const convo = useSupportConversation(selectedId ? load : null);

  const create = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreating(true);
    setFormError(null);
    try {
      const created = await apiClient<SupportConversation>('/platform-support/requests', {
        method: 'POST',
        body: JSON.stringify({ ...form, subject: form.subject.trim(), message: form.message.trim() }),
      });
      setForm(EMPTY_FORM);
      setShowForm(false);
      await refreshList();
      select(created.request.id);
    } catch (err) {
      setFormError(err instanceof ApiClientError ? err.errorResponse.message || 'Could not send.' : 'Could not send.');
    } finally {
      setCreating(false);
    }
  };

  const send = async (message: string) => {
    const next = await apiClient<SupportConversation>(`/platform-support/requests/${selectedId}/messages`, {
      method: 'POST',
      body: JSON.stringify({ message }),
    });
    convo.merge(next, true);
    refreshList();
  };

  const closeRequest = async () => {
    if (!selectedId || !window.confirm('Close this request? You can raise a new one any time.')) return;
    convo.merge(await apiClient<SupportConversation>(`/platform-support/requests/${selectedId}/close`, { method: 'POST' }), true);
    refreshList();
  };

  const current = convo.data?.request;

  return (
    <div>
      <PageHeader
        title="Kalpak Support"
        description="Questions, problems or ideas about Kalpak? Ask our team here. We reply in this conversation and by email."
      >
        <button
          type="button"
          onClick={() => {
            setShowForm(true);
            setFormError(null);
          }}
          className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-700"
        >
          <Plus className="h-4 w-4" /> New request
        </button>
      </PageHeader>

      {showForm && (
        <form onSubmit={create} className="mb-6 space-y-3 rounded-2xl border border-blue-200 bg-blue-50/40 p-4">
          <h2 className="text-sm font-bold text-slate-900">New request to Kalpak</h2>
          <input
            required
            minLength={3}
            maxLength={200}
            value={form.subject}
            onChange={(e) => setForm({ ...form, subject: e.target.value })}
            placeholder="Subject, e.g. Emails to customers are not being sent"
            className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500/30"
            aria-label="Subject"
          />
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="text-xs font-semibold text-slate-700">
              Category
              <select
                value={form.category}
                onChange={(e) => setForm({ ...form, category: e.target.value })}
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
              >
                {CATEGORIES.map((c) => (
                  <option key={c}>{c}</option>
                ))}
              </select>
            </label>
            <label className="text-xs font-semibold text-slate-700">
              How urgent?
              <select
                value={form.priority}
                onChange={(e) => setForm({ ...form, priority: e.target.value })}
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
              >
                {Object.entries(PRIORITY_LABEL).map(([v, l]) => (
                  <option key={v} value={v}>
                    {l}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <textarea
            required
            rows={5}
            maxLength={5000}
            value={form.message}
            onChange={(e) => setForm({ ...form, message: e.target.value })}
            placeholder="What happened, what you expected, and any error message you saw."
            className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500/30"
            aria-label="Message"
          />
          {formError && <p className="text-sm text-rose-700">{formError}</p>}
          <div className="flex gap-2">
            <button
              type="submit"
              disabled={creating}
              className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50"
            >
              {creating ? 'Sending...' : 'Send to Kalpak'}
            </button>
            <button type="button" onClick={() => setShowForm(false)} className="px-3 py-2 text-sm font-semibold text-slate-600">
              Cancel
            </button>
          </div>
        </form>
      )}

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.6fr)]">
        <section aria-label="Your requests" className="overflow-hidden rounded-2xl border border-slate-200 bg-white">
          {listError && <p className="p-4 text-sm text-slate-700">{listError}</p>}
          {!requests && !listError && <p className="p-4 text-sm text-slate-500">Loading...</p>}
          {requests && requests.length === 0 && (
            <div className="p-6 text-center">
              <LifeBuoy className="mx-auto h-8 w-8 text-slate-300" />
              <p className="mt-2 text-sm text-slate-600">No requests yet. Use “New request” to ask the Kalpak team.</p>
            </div>
          )}
          <ul className="divide-y divide-slate-100">
            {requests?.map((r) => (
              <li key={r.id}>
                <button
                  type="button"
                  onClick={() => select(r.id)}
                  className={`block w-full p-3 text-left hover:bg-slate-50 ${selectedId === r.id ? 'bg-blue-50' : ''}`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-[11px] text-slate-500">{r.reference}</span>
                    <span className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${STATUS_STYLE[r.status] ?? ''}`}>{r.statusText}</span>
                  </div>
                  <p className={`mt-0.5 truncate text-sm ${r.unread ? 'font-bold text-slate-900' : 'font-medium text-slate-800'}`}>
                    {r.unread && <span className="mr-1 inline-block h-2 w-2 rounded-full bg-blue-600" aria-label="New reply" />}
                    {r.subject}
                  </p>
                  <p className="mt-0.5 text-[11px] text-slate-500">
                    {r.category} · <span className={`rounded px-1 ${PRIORITY_STYLE[r.priority] ?? ''}`}>{r.priority}</span>
                  </p>
                </button>
              </li>
            ))}
          </ul>
        </section>

        <section aria-label="Conversation" className="flex h-[70vh] min-h-[420px] flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white">
          {!selectedId && <p className="m-auto p-6 text-sm text-slate-500">Select a request to see the conversation.</p>}
          {selectedId && convo.error && <p className="p-4 text-sm text-slate-700">{convo.error}</p>}
          {selectedId && !convo.data && !convo.error && <p className="p-4 text-sm text-slate-500">Loading...</p>}
          {current && convo.data && (
            <>
              <header className="flex flex-wrap items-start justify-between gap-2 border-b border-slate-200 px-4 py-3">
                <div className="min-w-0">
                  <p className="font-mono text-[11px] text-slate-500">
                    {current.reference} · {current.category}
                  </p>
                  <h2 className="truncate text-sm font-bold text-slate-900">{current.subject}</h2>
                  <p className="text-[11px] text-slate-500">
                    {current.firstResponseAt
                      ? 'Kalpak is on it.'
                      : `Kalpak aims to reply within ${current.firstResponseHours} hours for ${current.priority}.`}
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <span className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${STATUS_STYLE[current.status] ?? ''}`}>
                    {current.statusText}
                  </span>
                  {current.status !== 'CLOSED' && (
                    <button type="button" onClick={closeRequest} className="text-[11px] font-semibold text-slate-500 hover:text-slate-800">
                      Close request
                    </button>
                  )}
                </div>
              </header>
              <SupportThread
                viewer="COMPANY"
                conversation={convo.data}
                onSend={send}
                canReply={current.status !== 'CLOSED'}
                replyHint={
                  current.status === 'CLOSED'
                    ? 'This request is closed. Raise a new request if you need more help.'
                    : current.status === 'RESOLVED'
                      ? 'Marked resolved. Reply if it is not fixed and we will reopen it.'
                      : 'Write to the Kalpak team. Ctrl+Enter to send.'
                }
              />
            </>
          )}
        </section>
      </div>
    </div>
  );
}

export default function SupportPage() {
  return (
    <Suspense fallback={<p className="p-6 text-sm text-slate-500">Loading...</p>}>
      <SupportContent />
    </Suspense>
  );
}
