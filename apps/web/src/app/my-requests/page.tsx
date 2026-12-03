'use client';

import React, { Suspense, useEffect, useState } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { apiClient, ApiClientError } from '@/lib/api-client';

interface HistoryTicket {
  ticketNumber: string;
  title: string;
  status: string;
  priority: string;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
  engineerName: string | null;
  lastReplyAt: string | null;
  satisfactionScore: number | null;
  chatToken: string;
}

interface HistoryResponse {
  companyName: string;
  customerName: string;
  openCount: number;
  tickets: HistoryTicket[];
}

const STATUS: Record<string, { label: string; className: string }> = {
  OPEN: { label: 'Received', className: 'bg-slate-100 text-slate-700' },
  ASSIGNED: { label: 'Engineer assigned', className: 'bg-indigo-100 text-indigo-800' },
  IN_PROGRESS: { label: 'In progress', className: 'bg-blue-100 text-blue-800' },
  AWAITING_CUSTOMER: { label: 'Waiting for your reply', className: 'bg-amber-100 text-amber-900' },
  RESOLVED: { label: 'Resolved', className: 'bg-emerald-100 text-emerald-800' },
  CLOSED: { label: 'Closed', className: 'bg-slate-100 text-slate-500' },
  CANCELLED: { label: 'Cancelled', className: 'bg-slate-100 text-slate-500' },
};
const OPEN = ['OPEN', 'ASSIGNED', 'IN_PROGRESS', 'AWAITING_CUSTOMER'];

const formatDate = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });

/**
 * "My requests": every ticket of the customer behind the link in their emails. No login.
 * Open requests first; each opens its live chat.
 */
function MyRequestsContent() {
  const token = useSearchParams()?.get('token') || '';
  const [data, setData] = useState<HistoryResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showClosed, setShowClosed] = useState(false);

  useEffect(() => {
    if (!token) return;
    apiClient<HistoryResponse>('/public/my-requests', { params: { token } })
      .then((d) => {
        setData(d);
        document.title = `Your requests · ${d.companyName} support`;
      })
      .catch((err) =>
        setError(err instanceof ApiClientError ? err.errorResponse.message : 'Could not load your requests. Please try again.'),
      );
  }, [token]);

  if (!token) {
    return <p className="p-6 text-sm text-slate-700">This link is incomplete. Please use the link in one of our emails.</p>;
  }
  if (error) return <p className="p-6 text-sm text-slate-700">{error}</p>;
  if (!data) return <p className="p-6 text-sm text-slate-500">Loading your requests...</p>;

  const open = data.tickets.filter((t) => OPEN.includes(t.status));
  const done = data.tickets.filter((t) => !OPEN.includes(t.status));

  return (
    <>
      <header className="border-b border-slate-200 px-5 py-4">
        <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">{data.companyName} support</p>
        <h1 className="text-lg font-bold text-slate-900">Your requests</h1>
        <p className="text-xs text-slate-600">
          {data.customerName} · {data.openCount} open · {data.tickets.length} in total
        </p>
      </header>

      <section className="px-5 py-4">
        <h2 className="mb-2 text-xs font-bold uppercase tracking-wider text-slate-600">Open ({open.length})</h2>
        {open.length === 0 ? (
          <p className="rounded-xl border border-dashed border-slate-300 p-4 text-sm text-slate-500">
            Nothing open right now. To raise a new request, just send us an email.
          </p>
        ) : (
          <TicketList tickets={open} />
        )}
      </section>

      {done.length > 0 && (
        <section className="border-t border-slate-100 px-5 py-4">
          <button
            type="button"
            onClick={() => setShowClosed((v) => !v)}
            className="text-xs font-bold uppercase tracking-wider text-slate-600 hover:text-slate-900"
            aria-expanded={showClosed}
          >
            {showClosed ? '▾' : '▸'} Resolved and closed ({done.length})
          </button>
          {showClosed && (
            <div className="mt-2">
              <TicketList tickets={done} />
            </div>
          )}
        </section>
      )}

      <p className="border-t border-slate-100 px-5 py-3 text-[11px] text-slate-500">
        Keep this link private: anyone with it can see these requests. It comes in every email we send you.
      </p>
    </>
  );
}

function TicketList({ tickets }: { tickets: HistoryTicket[] }) {
  return (
    <ul className="divide-y divide-slate-100 overflow-hidden rounded-xl border border-slate-200">
      {tickets.map((t) => {
        const status = STATUS[t.status] ?? { label: t.status, className: 'bg-slate-100 text-slate-700' };
        return (
          <li key={t.ticketNumber}>
            <Link
              href={`/ticket-chat?token=${encodeURIComponent(t.chatToken)}`}
              className="flex items-start justify-between gap-3 p-4 hover:bg-slate-50"
            >
              <div className="min-w-0">
                <p className="truncate text-sm font-semibold text-slate-900">
                  <span className="font-mono text-xs text-slate-500">{t.ticketNumber}</span> {t.title}
                </p>
                <p className="mt-0.5 text-[11px] text-slate-500">
                  Raised {formatDate(t.createdAt)}
                  {t.engineerName && ` · ${t.engineerName}`}
                  {t.lastReplyAt && ` · last reply ${formatDate(t.lastReplyAt)}`}
                  {t.satisfactionScore && ` · you rated ${t.satisfactionScore}/5`}
                </p>
              </div>
              <div className="flex shrink-0 flex-col items-end gap-1">
                <span className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${status.className}`}>{status.label}</span>
                <span className="text-[11px] font-semibold text-blue-700">Open chat →</span>
              </div>
            </Link>
          </li>
        );
      })}
    </ul>
  );
}

export default function MyRequestsPage() {
  return (
    <main className="min-h-screen bg-slate-100 flex items-start justify-center px-2 py-4 sm:py-10">
      <div className="w-full max-w-2xl overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
        <Suspense fallback={<p className="p-6 text-sm text-slate-500">Loading your requests...</p>}>
          <MyRequestsContent />
        </Suspense>
      </div>
    </main>
  );
}
