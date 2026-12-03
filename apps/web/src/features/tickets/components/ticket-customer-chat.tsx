'use client';

import React, { useCallback, useEffect, useRef } from 'react';
import { MessageCircle } from 'lucide-react';
import { apiClient, apiFileUrl } from '@/lib/api-client';
import { useAuth } from '@/lib/auth-context';
import { ChatConversation, PresenceDot, TicketChatThread, useTicketChat } from '@/components/ticket-chat/ticket-chat';

/** Staff files need the login, so they are downloaded once and kept as local URLs. */
const staffFileCache = new Map<string, Promise<string>>();
export function loadStaffAttachment(ticketId: string, attachmentId: string): Promise<string> {
  const key = `${ticketId}:${attachmentId}`;
  let url = staffFileCache.get(key);
  if (!url) {
    url = apiFileUrl(`/tickets/${ticketId}/attachments/${attachmentId}`);
    url.catch(() => staffFileCache.delete(key));
    staffFileCache.set(key, url);
  }
  return url;
}

/**
 * Staff side of the live chat with the customer. Same conversation the customer sees from the
 * link in their emails; email and portal replies show up here too. Internal notes are never
 * part of it.
 */
export function TicketCustomerChat({
  ticketId,
  onActivity,
}: {
  ticketId: string;
  /** Called after a send, or when the customer writes (the ticket status may have changed) */
  onActivity?: () => void;
}) {
  const load = useCallback(
    (after?: string) => apiClient<ChatConversation>(`/tickets/${ticketId}/chat`, { params: after ? { after } : undefined }),
    [ticketId],
  );
  const send = useCallback(
    async (message: string) => {
      const res = await apiClient(`/tickets/${ticketId}/chat`, { method: 'POST', body: JSON.stringify({ message }) });
      onActivity?.();
      return res;
    },
    [ticketId, onActivity],
  );
  const sendFile = useCallback(
    async (file: File, message: string) => {
      const form = new FormData();
      if (message) form.append('message', message);
      form.append('visibility', 'PUBLIC');
      form.append('channel', 'CHAT');
      form.append('file', file);
      const res = await apiClient(`/tickets/${ticketId}/attachments`, { method: 'POST', body: form });
      onActivity?.();
      return res;
    },
    [ticketId, onActivity],
  );
  const loadAttachment = useCallback((attachmentId: string) => loadStaffAttachment(ticketId, attachmentId), [ticketId]);
  const chat = useTicketChat(load, send, sendFile);
  const c = chat.conversation;
  const { user, activeTenant } = useAuth();
  const cannedValues = {
    customer_name: c?.ticket.customerName,
    ticket_number: c?.ticket.ticketNumber,
    ticket_title: c?.ticket.title,
    agent_name: user?.fullName,
    company_name: activeTenant?.name ?? c?.ticket.companyName,
  };

  // When a new customer message arrives, let the page refresh status/timeline
  const customerCount = chat.messages.filter((m) => m.author === 'CUSTOMER').length;
  const prevCount = useRef<number | null>(null);
  useEffect(() => {
    if (prevCount.current !== null && customerCount > prevCount.current) onActivity?.();
    prevCount.current = customerCount;
  }, [customerCount, onActivity]);

  return (
    <div className="bg-white rounded-2xl border border-slate-200/80 shadow-sm overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 px-4 py-3">
        <div className="flex items-center gap-2 text-xs font-bold text-slate-700 uppercase tracking-wider">
          <MessageCircle className="w-4 h-4 text-blue-600" />
          <span>Chat with customer</span>
        </div>
        {c && (
          <PresenceDot
            online={c.counterpart.online}
            label={`${c.ticket.customerName || 'Customer'} ${c.counterpart.online ? 'is viewing the chat' : 'is offline (replies are emailed)'}`}
          />
        )}
      </div>
      <TicketChatThread
        viewer="STAFF"
        chat={chat}
        heightClass="h-80"
        placeholder="Message the customer (type / for saved replies). They see it live, or get it by email if away."
        loadAttachment={loadAttachment}
        cannedValues={cannedValues}
        onTyping={() => {
          apiClient(`/tickets/${ticketId}/chat/typing`, { method: 'POST' }).catch(() => undefined);
        }}
      />
    </div>
  );
}
