'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CannedReplyPicker, CannedValues } from '@/features/tickets/components/canned-reply-picker';

export type ChatAuthor = 'CUSTOMER' | 'STAFF' | 'SYSTEM';

export interface ChatMessage {
  id: string;
  at: string;
  author: ChatAuthor;
  authorName: string | null;
  body: string;
  channel: string | null;
  attachments?: ChatAttachment[];
}

export interface ChatAttachment {
  id: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  isImage: boolean;
}

/** Same limits as the server (checked there too); here only to give instant feedback. */
export const CHAT_FILE_MAX_BYTES = 5 * 1024 * 1024;
export const CHAT_FILE_EXTENSIONS = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'pdf', 'docx', 'xlsx', 'doc', 'xls', 'txt', 'log', 'csv'];

export function checkChatFile(file: File): string | null {
  const ext = file.name.includes('.') ? file.name.split('.').pop()!.toLowerCase() : '';
  if (!CHAT_FILE_EXTENSIONS.includes(ext)) return `This file type is not allowed. Allowed: ${CHAT_FILE_EXTENSIONS.join(', ')}`;
  if (file.size > CHAT_FILE_MAX_BYTES) return 'Files can be at most 5 MB';
  if (file.size === 0) return 'This file is empty';
  return null;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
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
  counterpart: { online: boolean; lastSeenAt: string | null; typing?: boolean };
  canSend: boolean;
  notice: string | null;
  serverTime: string;
  /** Customer view, first load only: token for the "My requests" page */
  historyToken?: string;
}

/** Poll fast while the chat is on screen, slowly in a background tab. */
const POLL_VISIBLE_MS = 4000;
const POLL_HIDDEN_MS = 20000;
/** How often a "typing" signal is sent while composing (the server shows it for 7 s). */
const TYPING_PING_MS = 3000;
/** Ask for a little overlap so a message saved a moment before the last one is never missed. */
const OVERLAP_MS = 15000;

interface PendingMessage {
  tempId: string;
  body: string;
  file?: File;
  failed: boolean;
}

/**
 * Keeps a ticket conversation up to date by polling (works on free hosting where the server may
 * sleep; no sockets to drop). Messages are merged by id, so overlapping polls never duplicate.
 */
export function useTicketChat(
  load: (after?: string) => Promise<ChatConversation>,
  send: (message: string) => Promise<{ message?: string | null } | unknown>,
  sendFile?: (file: File, message: string) => Promise<{ message?: string | null } | unknown>,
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
    async (body: string, retryOf?: string, file?: File) => {
      const tempId = retryOf ?? `pending-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      setPending((p) =>
        retryOf ? p.map((m) => (m.tempId === retryOf ? { ...m, failed: false } : m)) : [...p, { tempId, body, file, failed: false }],
      );
      try {
        const res = (file && sendFile ? await sendFile(file, body) : await send(body)) as { message?: string | null } | undefined;
        if (res && typeof res === 'object' && res.message) setInfo(res.message);
        await refresh(false);
        setPending((p) => p.filter((m) => m.tempId !== tempId));
      } catch (err) {
        setPending((p) => p.map((m) => (m.tempId === tempId ? { ...m, failed: true } : m)));
        throw err;
      }
    },
    [send, sendFile, refresh],
  );

  const discardPending = useCallback((tempId: string) => {
    setPending((p) => p.filter((m) => m.tempId !== tempId));
  }, []);

  return {
    conversation,
    messages,
    pending,
    loadError,
    connectionLost,
    info,
    sendMessage,
    discardPending,
    canSendFiles: Boolean(sendFile),
  };
}

function formatTime(iso: string): string {
  const d = new Date(iso);
  const today = new Date();
  const sameDay = d.toDateString() === today.toDateString();
  return sameDay
    ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

const CHANNEL_LABEL: Record<string, string> = { EMAIL: 'via email', PORTAL: 'via portal', CHAT: '', DASHBOARD: 'via email', WHATSAPP: 'via WhatsApp' };

/**
 * The message list + composer, shared by the customer chat page and the staff ticket panel.
 * `viewer` decides which side is "me" (right-aligned bubbles and read receipts).
 */
export function TicketChatThread({
  viewer,
  chat,
  heightClass = 'h-[60vh]',
  placeholder,
  loadAttachment,
  cannedValues,
  onTyping,
}: {
  /** Called (at most every few seconds) while the user types, for the "is typing" hint */
  onTyping?: () => void;
  viewer: 'CUSTOMER' | 'STAFF';
  /** Staff only: enables saved replies, with the values for their placeholders */
  cannedValues?: CannedValues;
  chat: ReturnType<typeof useTicketChat>;
  heightClass?: string;
  placeholder?: string;
  /** Returns a URL the browser can open for an attachment (direct link or downloaded blob) */
  loadAttachment?: (attachmentId: string) => Promise<string>;
}) {
  const { conversation, messages, pending, loadError, connectionLost, info, sendMessage, discardPending, canSendFiles } = chat;
  const [draft, setDraft] = useState('');
  const [file, setFile] = useState<File | null>(null);
  // Typing "/" at the start opens saved replies (staff), until Esc
  const [slashDismissed, setSlashDismissed] = useState(false);
  const slashQuery =
    cannedValues && !slashDismissed && draft.startsWith('/') && !draft.includes('\n') ? draft.slice(1) : null;
  useEffect(() => {
    if (!draft.startsWith('/')) setSlashDismissed(false);
  }, [draft]);
  const lastTypingSent = useRef(0);
  const changeDraft = (value: string) => {
    setDraft(value);
    if (onTyping && value.trim() && !value.startsWith('/') && Date.now() - lastTypingSent.current > TYPING_PING_MS) {
      lastTypingSent.current = Date.now();
      onTyping();
    }
  };
  const fileInputRef = useRef<HTMLInputElement>(null);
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

  const pickFile = (picked: File | undefined) => {
    if (!picked) return;
    const problem = checkChatFile(picked);
    if (problem) {
      setSendError(problem);
      return;
    }
    setSendError(null);
    setFile(picked);
  };

  const submit = async () => {
    const body = draft.trim();
    if (!body && !file) return;
    const toSend = file;
    setDraft('');
    setFile(null);
    if (fileInputRef.current) fileInputRef.current.value = '';
    setSendError(null);
    stickToBottom.current = true;
    try {
      await sendMessage(body, undefined, toSend ?? undefined);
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
                {(() => {
                  const files = m.attachments ?? [];
                  const text = files.length
                    ? m.body
                        .split('\n')
                        .filter((line) => !files.some((f) => line.trim() === `📎 ${f.fileName}`))
                        .join('\n')
                        .trim()
                    : m.body;
                  return (
                    <>
                      {text && (
                        <div
                          className={`rounded-2xl px-3 py-2 text-sm whitespace-pre-wrap break-words ${
                            mine ? 'bg-blue-600 text-white rounded-br-sm' : 'bg-white text-slate-900 border border-slate-200 rounded-bl-sm'
                          }`}
                        >
                          {text}
                        </div>
                      )}
                      {files.length > 0 && (
                        <div className={`mt-1 flex flex-col gap-1 ${mine ? 'items-end' : 'items-start'}`}>
                          {files.map((f) => (
                            <ChatAttachmentView key={f.id} attachment={f} load={loadAttachment} />
                          ))}
                        </div>
                      )}
                    </>
                  );
                })()}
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
                {p.body || (p.file ? `📎 ${p.file.name}` : '')}
                {p.body && p.file && <span className="block text-[11px] opacity-90">📎 {p.file.name}</span>}
              </div>
              <p className="mt-0.5 text-right text-[10px] text-slate-500">
                {p.failed ? (
                  <>
                    Not sent.{' '}
                    <button type="button" className="underline" onClick={() => sendMessage(p.body, p.tempId, p.file).catch(() => undefined)}>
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

        {conversation.counterpart.typing && (
          <div className="flex justify-start" aria-live="polite">
            <p className="rounded-2xl bg-slate-100 px-3 py-1.5 text-xs italic text-slate-600">
              {viewer === 'CUSTOMER'
                ? `${conversation.ticket.engineerName || 'Support'} is typing…`
                : `${conversation.ticket.customerName || 'Customer'} is typing…`}
            </p>
          </div>
        )}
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
          className="flex flex-wrap items-end gap-2 border-t border-slate-200 bg-white p-2"
        >
          {file && (
            <div className="flex w-full items-center justify-between rounded-md bg-slate-100 px-2 py-1 text-xs text-slate-700">
              <span className="truncate">
                📎 {file.name} ({formatSize(file.size)})
              </span>
              <button
                type="button"
                onClick={() => {
                  setFile(null);
                  if (fileInputRef.current) fileInputRef.current.value = '';
                }}
                className="ml-2 font-semibold text-slate-500 hover:text-slate-800"
                aria-label="Remove file"
              >
                ✕
              </button>
            </div>
          )}
          {canSendFiles && (
            <>
              <input
                ref={fileInputRef}
                type="file"
                className="hidden"
                accept={CHAT_FILE_EXTENSIONS.map((e) => `.${e}`).join(',')}
                onChange={(e) => pickFile(e.target.files?.[0])}
              />
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-700 hover:bg-slate-50"
                aria-label="Attach a file"
                title="Attach a photo or file (max 5 MB)"
              >
                📎
              </button>
            </>
          )}
          {cannedValues && (
            <CannedReplyPicker
              values={cannedValues}
              currentText={draft}
              slashQuery={slashQuery}
              onSlashClose={() => setSlashDismissed(true)}
              onInsert={(text, replaceSlash) =>
                setDraft((d) => (replaceSlash || !d.trim() ? text : `${d.trimEnd()}\n${text}`))
              }
            />
          )}
          <label htmlFor={`chat-input-${viewer}`} className="sr-only">
            Message
          </label>
          <textarea
            id={`chat-input-${viewer}`}
            rows={2}
            maxLength={4000}
            value={draft}
            onChange={(e) => changeDraft(e.target.value)}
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
            disabled={!draft.trim() && !file}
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

/** Shows an image attachment as a thumbnail (click for full size) and other files as a download. */
function ChatAttachmentView({ attachment, load }: { attachment: ChatAttachment; load?: (id: string) => Promise<string> }) {
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!attachment.isImage || !load) return;
    let alive = true;
    load(attachment.id)
      .then((u) => alive && setUrl(u))
      .catch(() => alive && setFailed(true));
    return () => {
      alive = false;
    };
  }, [attachment.id, attachment.isImage, load]);

  const open = async () => {
    if (!load) return;
    try {
      const href = url ?? (await load(attachment.id));
      const a = document.createElement('a');
      a.href = href;
      a.rel = 'noopener';
      if (attachment.isImage) a.target = '_blank';
      else a.download = attachment.fileName;
      document.body.appendChild(a);
      a.click();
      a.remove();
    } catch {
      setFailed(true);
    }
  };

  if (attachment.isImage && url) {
    return (
      <button type="button" onClick={open} className="block overflow-hidden rounded-lg border border-slate-200 bg-white" title={attachment.fileName}>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={url} alt={attachment.fileName} className="max-h-48 max-w-[240px] object-contain" />
      </button>
    );
  }
  return (
    <button
      type="button"
      onClick={open}
      className="inline-flex max-w-[260px] items-center gap-2 rounded-lg border border-slate-200 bg-white px-3 py-2 text-left text-xs text-slate-800 hover:bg-slate-50"
    >
      <span aria-hidden="true">{attachment.isImage ? '🖼️' : '📄'}</span>
      <span className="truncate">{attachment.fileName}</span>
      <span className="shrink-0 text-slate-500">{failed ? 'unavailable' : formatSize(attachment.sizeBytes)}</span>
    </button>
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
