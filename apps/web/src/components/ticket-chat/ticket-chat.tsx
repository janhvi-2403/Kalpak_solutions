'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';

export type ChatAuthor = 'CUSTOMER' | 'STAFF' | 'SYSTEM';

export interface ChatMessage {
  id: string;
  at: string;
  author: ChatAuthor;
  authorName: string | null;
  body: string;
  channel: string | null;
}

export interface ChatConversation {
  ticket: {
    ticketNumber: string;
    title: string;
    status: string;
    companyName: string;
    engineerName: string | null;
    customerName: string | null;
  };
  messages: ChatMessage[];
  counterpart: { online: boolean; lastSeenAt: string | null };
  canSend: boolean;
  notice: string | null;
  serverTime: string;
}

/** Poll fast while the chat is on screen, slowly in a background tab. */
const POLL_VISIBLE_MS = 4000;
const POLL_HIDDEN_MS = 20000;
/** Ask for a little overlap so a message saved a moment before the last one is never missed. */
const OVERLAP_MS = 15000;

interface PendingMessage {
  tempId: string;
  body: string;
  failed: boolean;
}

/**
 * Keeps a ticket conversation up to date by polling (works on free hosting where the server may
 * sleep; no sockets to drop). Messages are merged by id, so overlapping polls never duplicate.
 */
export function useTicketChat(
  load: (after?: string) => Promise<ChatConversation>,
  send: (message: string) => Promise<{ message?: string | null } | unknown>,
) {
  const [conversation, setConversation] = useState<ChatConversation | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [pending, setPending] = useState<PendingMessage[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [connectionLost, setConnectionLost] = useState(false);
  const [info, setInfo] = useState<string | null>(null);
  const lastAtRef = useRef<string | null>(null);
  const loadRef = useRef(load);
  loadRef.current = load;

  const refresh = useCallback(async (full = false) => {
    const after =
      !full && lastAtRef.current ? new Date(new Date(lastAtRef.current).getTime() - OVERLAP_MS).toISOString() : undefined;
    try {
      const data = await loadRef.current(after);
      setConversation(data);
      setMessages((prev) => {
        const byId = new Map((full ? [] : prev).map((m) => [m.id, m]));
        for (const m of data.messages) byId.set(m.id, m);
        const merged = Array.from(byId.values()).sort((a, b) => a.at.localeCompare(b.at));
        const last = merged[merged.length - 1];
        if (last) lastAtRef.current = last.at;
        return merged;
      });
      setLoadError(null);
      setConnectionLost(false);
    } catch (err) {
      if (!lastAtRef.current) {
        setLoadError(err instanceof Error ? err.message : 'Could not load the conversation.');
      } else {
        setConnectionLost(true);
      }
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async (full: boolean) => {
      await refresh(full);
      if (cancelled) return;
      const hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
      timer = setTimeout(() => tick(false), hidden ? POLL_HIDDEN_MS : POLL_VISIBLE_MS);
    };
    tick(true);
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        if (timer) clearTimeout(timer);
        tick(false);
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [refresh]);

  const sendMessage = useCallback(
    async (body: string, retryOf?: string) => {
      const tempId = retryOf ?? `pending-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      setPending((p) =>
        retryOf ? p.map((m) => (m.tempId === retryOf ? { ...m, failed: false } : m)) : [...p, { tempId, body, failed: false }],
      );
      try {
        const res = (await send(body)) as { message?: string | null } | undefined;
        if (res && typeof res === 'object' && res.message) setInfo(res.message);
        await refresh(false);
        setPending((p) => p.filter((m) => m.tempId !== tempId));
      } catch (err) {
        setPending((p) => p.map((m) => (m.tempId === tempId ? { ...m, failed: true } : m)));
        throw err;
      }
    },
    [send, refresh],
  );

  const discardPending = useCallback((tempId: string) => {
    setPending((p) => p.filter((m) => m.tempId !== tempId));
  }, []);

  return { conversation, messages, pending, loadError, connectionLost, info, sendMessage, discardPending };
}

function formatTime(iso: string): string {
  const d = new Date(iso);
  const today = new Date();
  const sameDay = d.toDateString() === today.toDateString();
  return sameDay
    ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

const CHANNEL_LABEL: Record<string, string> = { EMAIL: 'via email', PORTAL: 'via portal', CHAT: '', DASHBOARD: 'via email' };

/**
 * The message list + composer, shared by the customer chat page and the staff ticket panel.
 * `viewer` decides which side is "me" (right-aligned bubbles and read receipts).
 */
export function TicketChatThread({
  viewer,
  chat,
  heightClass = 'h-[60vh]',
  placeholder,
}: {
  viewer: 'CUSTOMER' | 'STAFF';
  chat: ReturnType<typeof useTicketChat>;
  heightClass?: string;
  placeholder?: string;
}) {
  const { conversation, messages, pending, loadError, connectionLost, info, sendMessage, discardPending } = chat;
  const [draft, setDraft] = useState('');
  const [sendError, setSendError] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);

  const counterpartSeenAt = conversation?.counterpart.lastSeenAt ?? null;
  const lastMineId = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i]!.author === viewer) return messages[i]!.id;
    }
    return null;
  }, [messages, viewer]);

  useEffect(() => {
    const el = listRef.current;
    if (el && stickToBottom.current) el.scrollTop = el.scrollHeight;
  }, [messages.length, pending.length]);

  const onScroll = () => {
    const el = listRef.current;
    if (el) stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  };

  const submit = async () => {
    const body = draft.trim();
    if (!body) return;
    setDraft('');
    setSendError(null);
    stickToBottom.current = true;
    try {
      await sendMessage(body);
    } catch (err) {
      setSendError(err instanceof Error ? err.message : 'Message not sent.');
    }
  };

  if (loadError) {
    return <p className="p-4 text-sm text-slate-700">{loadError}</p>;
  }
  if (!conversation) {
    return <p className="p-4 text-sm text-slate-500">Loading conversation...</p>;
  }

  return (
    <div className="flex flex-col">
      {connectionLost && (
        <p className="bg-amber-50 px-3 py-1.5 text-[11px] text-amber-800">Connection lost. Reconnecting...</p>
      )}
      <div
        ref={listRef}
        onScroll={onScroll}
        className={`${heightClass} overflow-y-auto bg-slate-50 px-3 py-4 space-y-3`}
        aria-live="polite"
      >
        {messages.map((m) => {
          if (m.author === 'SYSTEM') {
            return (
              <div key={m.id} className="flex justify-center">
                <p className="max-w-[85%] rounded-full bg-slate-200/70 px-3 py-1 text-center text-[11px] text-slate-600 whitespace-pre-wrap">
                  {m.body} · {formatTime(m.at)}
                </p>
              </div>
            );
          }
          const mine = m.author === viewer;
          const name = mine ? 'You' : m.authorName || (m.author === 'STAFF' ? 'Support' : 'Customer');
          const channel = m.channel ? CHANNEL_LABEL[m.channel] ?? '' : '';
          const seen = mine && m.id === lastMineId && counterpartSeenAt && counterpartSeenAt >= m.at;
          return (
            <div key={m.id} className={`flex ${mine ? 'justify-end' : 'justify-start'}`}>
              <div className="max-w-[80%]">
                <p className={`mb-0.5 text-[10px] text-slate-500 ${mine ? 'text-right' : ''}`}>
                  {name} · {formatTime(m.at)}
                  {channel && ` · ${channel}`}
                </p>
                <div
                  className={`rounded-2xl px-3 py-2 text-sm whitespace-pre-wrap break-words ${
                    mine ? 'bg-blue-600 text-white rounded-br-sm' : 'bg-white text-slate-900 border border-slate-200 rounded-bl-sm'
                  }`}
                >
                  {m.body}
                </div>
                {mine && m.id === lastMineId && (
                  <p className="mt-0.5 text-right text-[10px] text-slate-500">{seen ? 'Seen' : 'Delivered'}</p>
                )}
              </div>
            </div>
          );
        })}

        {pending.map((p) => (
          <div key={p.tempId} className="flex justify-end">
            <div className="max-w-[80%]">
              <div className={`rounded-2xl rounded-br-sm px-3 py-2 text-sm whitespace-pre-wrap break-words text-white ${p.failed ? 'bg-rose-500' : 'bg-blue-400'}`}>
                {p.body}
              </div>
              <p className="mt-0.5 text-right text-[10px] text-slate-500">
                {p.failed ? (
                  <>
                    Not sent.{' '}
                    <button type="button" className="underline" onClick={() => sendMessage(p.body, p.tempId).catch(() => undefined)}>
                      Retry
                    </button>{' '}
                    <button type="button" className="underline" onClick={() => discardPending(p.tempId)}>
                      Discard
                    </button>
                  </>
                ) : (
                  'Sending...'
                )}
              </p>
            </div>
          </div>
        ))}
      </div>

      {(info || conversation.notice) && (
        <p className="border-t border-slate-200 bg-blue-50 px-3 py-2 text-xs text-blue-900">{info || conversation.notice}</p>
      )}

      {conversation.canSend ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
          className="flex items-end gap-2 border-t border-slate-200 bg-white p-2"
        >
          <label htmlFor={`chat-input-${viewer}`} className="sr-only">
            Message
          </label>
          <textarea
            id={`chat-input-${viewer}`}
            rows={2}
            maxLength={4000}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                submit();
              }
            }}
            placeholder={placeholder || 'Type a message. Enter to send, Shift+Enter for a new line.'}
            className="flex-1 resize-none rounded-lg border border-slate-300 p-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500/30"
          />
          <button
            type="submit"
            disabled={!draft.trim()}
            className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
          >
            Send
          </button>
        </form>
      ) : null}
      {sendError && <p className="bg-rose-50 px-3 py-1.5 text-xs text-rose-700">{sendError}</p>}
    </div>
  );
}

export function PresenceDot({ online, label }: { online: boolean; label: string }) {
  return (
    <span className="inline-flex items-center gap-1.5 text-[11px] text-slate-600">
      <span className={`h-2 w-2 rounded-full ${online ? 'bg-emerald-500' : 'bg-slate-300'}`} aria-hidden="true" />
      {label}
    </span>
  );
}
