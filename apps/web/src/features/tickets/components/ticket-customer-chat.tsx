'use client';

import React, { useCallback, useEffect, useRef } from 'react';
import { MessageCircle } from 'lucide-react';
import { apiClient } from '@/lib/api-client';
import { ChatConversation, PresenceDot, TicketChatThread, useTicketChat } from '@/components/ticket-chat/ticket-chat';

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
  const chat = useTicketChat(load, send);
  const c = chat.conversation;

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
        placeholder="Message the customer. They see it live, or get it by email if they are away."
      />
    </div>
  );
}
