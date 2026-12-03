'use client';

import React, { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { apiClient, apiUrl } from '@/lib/api-client';
import { ChatConversation, PresenceDot, TicketChatThread, useTicketChat } from '@/components/ticket-chat/ticket-chat';

const STATUS_LABEL: Record<string, string> = {
  OPEN: 'Received',
  ASSIGNED: 'Engineer assigned',
  IN_PROGRESS: 'In progress',
  AWAITING_CUSTOMER: 'Waiting for your reply',
  RESOLVED: 'Resolved',
  CLOSED: 'Closed',
  CANCELLED: 'Cancelled',
};

/**
 * Customer chat for one ticket, opened from "Chat with our support team" in any ticket email.
 * No login: the signed token in the link identifies the ticket and the customer.
 */
function TicketChatContent() {
  const params = useSearchParams();
  const token = params?.get('token') || '';

  const load = useCallback(
    (after?: string) =>
      apiClient<ChatConversation>('/public/ticket-chat', { params: { token, ...(after && { after }) } }),
    [token],
  );
  const send = useCallback(
    (message: string) =>
      apiClient<{ action: string; message: string | null }>('/public/ticket-chat/messages', {
        method: 'POST',
        body: JSON.stringify({ token, message }),
      }),
    [token],
  );
  const sendFile = useCallback(
    (file: File, message: string) => {
      const form = new FormData();
      form.append('token', token);
      if (message) form.append('message', message);
      form.append('file', file);
      return apiClient<{ message: string | null }>('/public/ticket-chat/attachments', { method: 'POST', body: form });
    },
    [token],
  );
  // Files open straight from the API; the link only works for this ticket's conversation
  const loadAttachment = useCallback(
    async (attachmentId: string) => apiUrl(`/public/ticket-chat/attachments/${attachmentId}`, { token }),
    [token],
  );
  const chat = useTicketChat(load, send, sendFile);
  const c = chat.conversation;

  // Kept from the first load (later polls do not repeat it)
  const [historyToken, setHistoryToken] = useState<string | null>(null);
  useEffect(() => {
    if (c?.historyToken) setHistoryToken(c.historyToken);
  }, [c?.historyToken]);

  // New-message hint in the browser tab while the customer is in another tab
  const seenCount = useRef(0);
  useEffect(() => {
    const fromSupport = chat.messages.filter((m) => m.author === 'STAFF').length;
    if (typeof document === 'undefined' || !c) return;
    const base = `${c.ticket.ticketNumber} · ${c.ticket.companyName} support`;
    if (document.visibilityState === 'visible') {
      seenCount.current = fromSupport;
      document.title = base;
    } else if (fromSupport > seenCount.current) {
      document.title = `(${fromSupport - seenCount.current}) New message · ${base}`;
    }
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        seenCount.current = fromSupport;
        document.title = base;
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [chat.messages, c]);

  if (!token) {
    return <p className="p-6 text-sm text-slate-700">This link is incomplete. Please use the button in your email, or reply to the email.</p>;
  }

  return (
    <>
      <header className="border-b border-slate-200 px-4 py-3">
        {c ? (
          <>
            <div className="flex items-center justify-between gap-2">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">{c.ticket.companyName} support</p>
              {historyToken && (
                <Link
                  href={`/my-requests?token=${encodeURIComponent(historyToken)}`}
                  className="text-[11px] font-semibold text-blue-700 hover:text-blue-900"
                >
                  All my requests →
                </Link>
              )}
            </div>
            <h1 className="text-base font-bold text-slate-900">
              {c.ticket.ticketNumber}: {c.ticket.title}
            </h1>
            <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1">
              <span className="text-[11px] text-slate-600">Status: {STATUS_LABEL[c.ticket.status] || c.ticket.status}</span>
              <PresenceDot
                online={c.counterpart.online}
                label={
                  c.ticket.engineerName
                    ? `${c.ticket.engineerName} ${c.counterpart.online ? 'is online' : 'is away (we will email you their reply)'}`
                    : c.counterpart.online
                      ? 'Support team is online'
                      : 'An engineer will reply soon'
                }
              />
            </div>
          </>
        ) : (
          <h1 className="text-base font-bold text-slate-900">Support chat</h1>
        )}
      </header>
      <TicketChatThread
        viewer="CUSTOMER"
        chat={chat}
        heightClass="h-[calc(100vh-15rem)] min-h-[320px]"
        loadAttachment={loadAttachment}
        onTyping={() => {
          apiClient('/public/ticket-chat/typing', { method: 'POST', body: JSON.stringify({ token }) }).catch(() => undefined);
        }}
        placeholder="Type a message, or attach a photo of the problem. Enter to send."
      />
      <p className="px-4 py-2 text-[11px] text-slate-500">
        You can also reply to any of our emails. Everything ends up in this same conversation.
      </p>
    </>
  );
}

export default function TicketChatPage() {
  return (
    <main className="min-h-screen bg-slate-100 flex items-start justify-center px-2 py-4 sm:py-10">
      <div className="w-full max-w-2xl overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
        <Suspense fallback={<p className="p-6 text-sm text-slate-500">Loading conversation...</p>}>
          <TicketChatContent />
        </Suspense>
      </div>
    </main>
  );
}
