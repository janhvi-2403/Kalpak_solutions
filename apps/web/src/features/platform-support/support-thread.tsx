'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';

export interface SupportSummary {
  id: string;
  reference: string;
  subject: string;
  category: string;
  priority: 'P1' | 'P2' | 'P3' | 'P4' | string;
  status: 'OPEN' | 'IN_PROGRESS' | 'WAITING_ON_COMPANY' | 'RESOLVED' | 'CLOSED' | string;
  statusText: string;
  lastMessageAt: string;
  createdAt: string;
  firstResponseAt: string | null;
  firstResponseHours: number;
  firstResponseOverdue: boolean;
  unread: boolean;
  companyName?: string;
}

export interface SupportMessage {
  id: string;
  authorType: 'COMPANY' | 'KALPAK' | 'SYSTEM';
  authorName: string | null;
  body: string;
  isInternal: boolean;
  createdAt: string;
}

export interface SupportConversation {
  request: SupportSummary;
  messages: SupportMessage[];
  serverTime: string;
}

export const PRIORITY_LABEL: Record<string, string> = {
  P1: 'P1 · Critical (system down)',
  P2: 'P2 · High',
  P3: 'P3 · Normal',
  P4: 'P4 · Low / question',
};

export const STATUS_STYLE: Record<string, string> = {
  OPEN: 'bg-blue-100 text-blue-800',
  IN_PROGRESS: 'bg-indigo-100 text-indigo-800',
  WAITING_ON_COMPANY: 'bg-amber-100 text-amber-900',
  RESOLVED: 'bg-emerald-100 text-emerald-800',
  CLOSED: 'bg-slate-100 text-slate-600',
};

export const PRIORITY_STYLE: Record<string, string> = {
  P1: 'bg-rose-100 text-rose-800',
  P2: 'bg-orange-100 text-orange-800',
  P3: 'bg-slate-100 text-slate-700',
  P4: 'bg-slate-50 text-slate-500',
};

const formatTime = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

/**
 * Keeps one support conversation up to date (polls every 5 s while visible) and sends replies.
 * `load(after?)` returns the conversation; messages are merged by id.
 */
export function useSupportConversation(load: ((after?: string) => Promise<SupportConversation>) | null) {
  const [data, setData] = useState<SupportConversation | null>(null);
  const [error, setError] = useState<string | null>(null);
  const lastServerTime = useRef<string | null>(null);

  const merge = useCallback((next: SupportConversation, replace = false) => {
    lastServerTime.current = next.serverTime;
    setData((prev) => {
      if (!prev || replace) return next;
      const byId = new Map(prev.messages.map((m) => [m.id, m]));
      for (const m of next.messages) byId.set(m.id, m);
      return { ...next, messages: [...byId.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt)) };
    });
  }, []);

  useEffect(() => {
    setData(null);
    setError(null);
    lastServerTime.current = null;
    if (!load) return;
    let alive = true;
    load()
      .then((d) => alive && merge(d, true))
      .catch(() => alive && setError('Could not load this request.'));
    const timer = setInterval(() => {
      if (document.visibilityState !== 'visible' || !lastServerTime.current) return;
      // a little overlap so nothing saved at the same moment is missed
      const after = new Date(new Date(lastServerTime.current).getTime() - 10_000).toISOString();
      load(after)
        .then((d) => alive && merge(d))
        .catch(() => undefined);
    }, 5000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [load, merge]);

  return { data, error, merge, setData };
}

/** Message list + reply box shared by the company page and Kalpak's inbox. */
export function SupportThread({
  viewer,
  conversation,
  onSend,
  canReply,
  replyHint,
  extraComposer,
}: {
  viewer: 'COMPANY' | 'KALPAK';
  conversation: SupportConversation;
  onSend: (message: string) => Promise<void>;
  canReply: boolean;
  replyHint?: string;
  /** Extra controls beside the Send button (e.g. Kalpak's "internal note" switch) */
  extraComposer?: React.ReactNode;
}) {
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight });
  }, [conversation.messages.length]);

  const submit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const text = draft.trim();
    if (!text || sending) return;
    setSending(true);
    setSendError(null);
    try {
      await onSend(text);
      setDraft('');
    } catch (err: any) {
      setSendError(err?.errorResponse?.message || err?.message || 'Message not sent. Try again.');
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div ref={listRef} className="flex-1 space-y-3 overflow-y-auto bg-slate-50 p-4" aria-live="polite">
        {conversation.messages.map((m) => {
          if (m.authorType === 'SYSTEM') {
            return (
              <p key={m.id} className="text-center text-[11px] text-slate-500">
                {m.body} · {formatTime(m.createdAt)}
              </p>
            );
          }
          const mine = m.authorType === viewer;
          return (
            <div key={m.id} className={`flex ${mine ? 'justify-end' : 'justify-start'}`}>
              <div className="max-w-[85%]">
                <div
                  className={`whitespace-pre-wrap break-words rounded-2xl px-3 py-2 text-sm ${
                    m.isInternal
                      ? 'border border-dashed border-amber-300 bg-amber-50 text-amber-950'
                      : mine
                        ? 'rounded-br-sm bg-blue-600 text-white'
                        : 'rounded-bl-sm border border-slate-200 bg-white text-slate-900'
                  }`}
                >
                  {m.isInternal && <span className="mb-1 block text-[10px] font-bold uppercase">🔒 Internal note</span>}
                  {m.body}
                </div>
                <p className={`mt-0.5 text-[10px] text-slate-500 ${mine ? 'text-right' : ''}`}>
                  {m.authorName || (m.authorType === 'KALPAK' ? 'Kalpak Support' : 'Company')} · {formatTime(m.createdAt)}
                </p>
              </div>
            </div>
          );
        })}
      </div>
      {canReply ? (
        <form onSubmit={submit} className="border-t border-slate-200 bg-white p-3">
          <label htmlFor={`support-reply-${viewer}`} className="sr-only">
            Reply
          </label>
          <textarea
            id={`support-reply-${viewer}`}
            rows={3}
            maxLength={5000}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) submit();
            }}
            placeholder={replyHint || 'Write a reply. Ctrl+Enter to send.'}
            className="w-full resize-none rounded-lg border border-slate-300 p-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500/30"
          />
          <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">{extraComposer}</div>
            <button
              type="submit"
              disabled={!draft.trim() || sending}
              className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
            >
              {sending ? 'Sending...' : 'Send'}
            </button>
          </div>
          {sendError && <p className="mt-1 text-xs text-rose-700">{sendError}</p>}
        </form>
      ) : (
        <p className="border-t border-slate-200 bg-white px-4 py-3 text-xs text-slate-500">{replyHint}</p>
      )}
    </div>
  );
}
