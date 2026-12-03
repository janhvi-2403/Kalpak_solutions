'use client';

import React, { Suspense, useEffect, useRef, useState } from 'react';
import { useParams, useSearchParams } from 'next/navigation';
import { apiClient, ApiClientError } from '@/lib/api-client';

interface BotConfig {
  companyName: string;
  botName: string;
  greeting: string;
  accentColor: string;
  allowTicketCreation: boolean;
  suggestions: string[];
  products: Array<{ id: string; name: string }>;
}

interface BotMessage {
  text: string;
  articles?: Array<{ id: string; title: string }>;
  feedbackFor?: string;
  ai?: boolean;
}

interface BotReply {
  sessionKey: string;
  messages: BotMessage[];
  action?: 'OFFER_TICKET' | 'TICKET_FORM' | 'VERIFY_TICKET';
  ticketNumber?: string;
  suggestions?: string[];
  chatUrl?: string | null;
}

type Entry =
  | { id: number; from: 'user'; text: string }
  | { id: number; from: 'bot'; msg: BotMessage; feedbackDone?: boolean; chatUrl?: string | null };

let nextId = 1;
const errorText = (err: unknown, fallback: string) =>
  err instanceof ApiClientError ? err.errorResponse?.message || fallback : fallback;

/**
 * A company's help chat: answers from the company's own help articles, checks ticket status and
 * raises tickets. Works stand-alone (/help/acme) and inside the company website (?embed=1).
 */
function HelpChat() {
  const slug = String(useParams()?.slug ?? '').toLowerCase();
  const embed = useSearchParams()?.get('embed') === '1';
  const base = `/public/chatbot/${encodeURIComponent(slug)}`;
  const storageKey = `kalpak_bot_session:${slug}`;

  const [config, setConfig] = useState<BotConfig | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [action, setAction] = useState<BotReply['action'] | null>(null);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [article, setArticle] = useState<{ title: string; body: string } | null>(null);
  const [ticketForm, setTicketForm] = useState({ name: '', email: '', phone: '', productId: '', description: '' });
  const [statusForm, setStatusForm] = useState({ ticketNumber: '', contact: '' });
  const listRef = useRef<HTMLDivElement>(null);
  const sessionKey = () => (typeof window !== 'undefined' ? sessionStorage.getItem(storageKey) || undefined : undefined);

  useEffect(() => {
    apiClient<BotConfig>(base)
      .then((c) => {
        setConfig(c);
        setSuggestions(c.suggestions);
        setEntries([{ id: nextId++, from: 'bot', msg: { text: c.greeting } }]);
        document.title = `${c.botName} · ${c.companyName}`;
      })
      .catch((err) => setLoadError(errorText(err, 'This help chat is not available.')));
  }, [base]);

  useEffect(() => {
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight, behavior: 'smooth' });
  }, [entries, action]);

  const accept = (r: BotReply) => {
    if (r.sessionKey) sessionStorage.setItem(storageKey, r.sessionKey);
    setEntries((prev) => [...prev, ...r.messages.map((m, i) => ({ id: nextId++, from: 'bot' as const, msg: m, chatUrl: i === r.messages.length - 1 ? r.chatUrl : undefined }))]);
    setAction(r.action ?? null);
    if (r.suggestions) setSuggestions(r.suggestions);
    if (r.action === 'VERIFY_TICKET' && r.ticketNumber) setStatusForm((f) => ({ ...f, ticketNumber: r.ticketNumber! }));
  };

  const call = async (path: string, body: Record<string, unknown>) => {
    setBusy(true);
    setError(null);
    try {
      accept(await apiClient<BotReply>(`${base}${path}`, { method: 'POST', body: JSON.stringify({ ...body, sessionKey: sessionKey() }) }));
      return true;
    } catch (err) {
      setError(errorText(err, 'Something went wrong. Please try again.'));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const ask = async (text: string) => {
    const t = text.trim();
    if (!t || busy) return;
    setDraft('');
    setSuggestions([]);
    setAction(null);
    setEntries((prev) => [...prev, { id: nextId++, from: 'user', text: t }]);
    await call('/message', { message: t });
  };

  const openTicketForm = () => {
    const asked = entries.filter((e): e is Extract<Entry, { from: 'user' }> => e.from === 'user').map((e) => e.text);
    setTicketForm((f) => ({ ...f, description: f.description || asked.slice(-3).join('\n') }));
    setAction('TICKET_FORM');
  };

  const openArticle = async (id: string) => {
    try {
      setArticle(await apiClient<{ title: string; body: string }>(`${base}/articles/${id}`));
    } catch {
      setError('Could not open the article.');
    }
  };

  const feedback = async (entryId: number, articleId: string, helpful: boolean) => {
    setEntries((prev) => prev.map((e) => (e.id === entryId ? { ...e, feedbackDone: true } : e)));
    await call('/feedback', { articleId, helpful });
  };

  const accent = config?.accentColor || '#2563eb';

  if (loadError) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-slate-50 p-6">
        <p className="text-sm text-slate-600">{loadError}</p>
      </main>
    );
  }
  if (!config) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-slate-50">
        <p className="text-sm text-slate-500">Loading...</p>
      </main>
    );
  }

  const input = 'w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:outline-none focus:ring-2 focus:ring-slate-300';

  return (
    <main className={embed ? 'h-screen bg-white' : 'flex min-h-screen items-center justify-center bg-slate-100 p-0 sm:p-6'}>
      <div className={`flex flex-col overflow-hidden bg-white ${embed ? 'h-full' : 'h-screen w-full sm:h-[85vh] sm:max-w-lg sm:rounded-2xl sm:shadow-xl'}`}>
        <header className="flex items-center gap-3 px-4 py-3 text-white" style={{ backgroundColor: accent }}>
          <div className="flex h-9 w-9 items-center justify-center rounded-full bg-white/20 text-lg" aria-hidden>
            💬
          </div>
          <div className="min-w-0">
            <p className="truncate text-sm font-bold">{config.botName}</p>
            <p className="truncate text-[11px] opacity-90">{config.companyName} support</p>
          </div>
        </header>

        <div ref={listRef} className="flex-1 space-y-3 overflow-y-auto bg-slate-50 p-4" aria-live="polite">
          {entries.map((e) =>
            e.from === 'user' ? (
              <div key={e.id} className="flex justify-end">
                <p className="max-w-[85%] whitespace-pre-wrap break-words rounded-2xl rounded-br-sm px-3 py-2 text-sm text-white" style={{ backgroundColor: accent }}>
                  {e.text}
                </p>
              </div>
            ) : (
              <div key={e.id} className="flex justify-start">
                <div className="max-w-[90%] space-y-2 rounded-2xl rounded-bl-sm border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900">
                  <p className="whitespace-pre-wrap break-words">{e.msg.text}</p>
                  {e.msg.articles && e.msg.articles.length > 0 && (
                    <div className="flex flex-col gap-1">
                      {e.msg.articles.map((a) => (
                        <button key={a.id} type="button" onClick={() => openArticle(a.id)} className="text-left text-xs font-semibold underline" style={{ color: accent }}>
                          📄 {a.title}
                        </button>
                      ))}
                    </div>
                  )}
                  {e.chatUrl && (
                    <a href={e.chatUrl} target="_blank" rel="noreferrer" className="inline-block rounded-lg px-3 py-1.5 text-xs font-semibold text-white" style={{ backgroundColor: accent }}>
                      Open my ticket chat
                    </a>
                  )}
                  {e.msg.feedbackFor && !e.feedbackDone && (
                    <div className="flex items-center gap-2 border-t border-slate-100 pt-2 text-xs text-slate-600">
                      Did this help?
                      <button type="button" onClick={() => feedback(e.id, e.msg.feedbackFor!, true)} className="rounded-full border border-slate-300 px-2 py-0.5 hover:bg-slate-50">
                        👍 Yes
                      </button>
                      <button type="button" onClick={() => feedback(e.id, e.msg.feedbackFor!, false)} className="rounded-full border border-slate-300 px-2 py-0.5 hover:bg-slate-50">
                        👎 No
                      </button>
                    </div>
                  )}
                  {e.msg.ai && <p className="text-[10px] text-slate-400">AI answer based on our help articles</p>}
                </div>
              </div>
            ),
          )}

          {suggestions.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {suggestions.map((s) => (
                <button key={s} type="button" onClick={() => ask(s)} className="rounded-full border bg-white px-3 py-1 text-xs hover:bg-slate-50" style={{ borderColor: accent, color: accent }}>
                  {s}
                </button>
              ))}
            </div>
          )}

          {action === 'OFFER_TICKET' && config.allowTicketCreation && (
            <div className="flex gap-2">
              <button type="button" onClick={openTicketForm} className="rounded-lg px-3 py-1.5 text-xs font-semibold text-white" style={{ backgroundColor: accent }}>
                Yes, raise a ticket
              </button>
              <button type="button" onClick={() => setAction(null)} className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700">
                No, thanks
              </button>
            </div>
          )}

          {action === 'TICKET_FORM' && config.allowTicketCreation && (
            <form
              onSubmit={async (ev) => {
                ev.preventDefault();
                const ok = await call('/ticket', {
                  name: ticketForm.name.trim(),
                  ...(ticketForm.email.trim() && { email: ticketForm.email.trim() }),
                  ...(ticketForm.phone.trim() && { phone: ticketForm.phone.trim() }),
                  ...(ticketForm.productId && { productId: ticketForm.productId }),
                  description: ticketForm.description.trim(),
                });
                if (ok) setTicketForm({ name: '', email: '', phone: '', productId: '', description: '' });
              }}
              className="space-y-2 rounded-2xl border border-slate-200 bg-white p-3"
            >
              <p className="text-xs font-bold text-slate-800">Raise a support ticket</p>
              <input required minLength={2} maxLength={100} placeholder="Your name *" className={input} value={ticketForm.name} onChange={(e) => setTicketForm({ ...ticketForm, name: e.target.value })} />
              <input type="email" maxLength={255} placeholder="Email" className={input} value={ticketForm.email} onChange={(e) => setTicketForm({ ...ticketForm, email: e.target.value })} />
              <input type="tel" maxLength={30} placeholder="Mobile (with country code)" className={input} value={ticketForm.phone} onChange={(e) => setTicketForm({ ...ticketForm, phone: e.target.value })} />
              {config.products.length > 0 && (
                <select className={input} value={ticketForm.productId} onChange={(e) => setTicketForm({ ...ticketForm, productId: e.target.value })} aria-label="Product">
                  <option value="">Which product? (optional)</option>
                  {config.products.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              )}
              <textarea required minLength={10} maxLength={5000} rows={3} placeholder="Describe the problem *" className={input} value={ticketForm.description} onChange={(e) => setTicketForm({ ...ticketForm, description: e.target.value })} />
              <p className="text-[11px] text-slate-500">Give an email or mobile number so we can update you.</p>
              <div className="flex gap-2">
                <button type="submit" disabled={busy || (!ticketForm.email.trim() && !ticketForm.phone.trim())} className="rounded-lg px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50" style={{ backgroundColor: accent }}>
                  {busy ? 'Sending...' : 'Raise ticket'}
                </button>
                <button type="button" onClick={() => setAction(null)} className="px-2 text-xs font-semibold text-slate-600">
                  Cancel
                </button>
              </div>
            </form>
          )}

          {action === 'VERIFY_TICKET' && (
            <form
              onSubmit={async (ev) => {
                ev.preventDefault();
                await call('/status', { ticketNumber: statusForm.ticketNumber.trim(), contact: statusForm.contact.trim() });
              }}
              className="space-y-2 rounded-2xl border border-slate-200 bg-white p-3"
            >
              <p className="text-xs font-bold text-slate-800">Check ticket status</p>
              <input required minLength={5} maxLength={40} placeholder="Ticket number, e.g. ACM-2026-0042" className={input} value={statusForm.ticketNumber} onChange={(e) => setStatusForm({ ...statusForm, ticketNumber: e.target.value })} />
              <input required minLength={5} maxLength={255} placeholder="Email or mobile used on the ticket" className={input} value={statusForm.contact} onChange={(e) => setStatusForm({ ...statusForm, contact: e.target.value })} />
              <div className="flex gap-2">
                <button type="submit" disabled={busy} className="rounded-lg px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50" style={{ backgroundColor: accent }}>
                  Check status
                </button>
                <button type="button" onClick={() => setAction(null)} className="px-2 text-xs font-semibold text-slate-600">
                  Cancel
                </button>
              </div>
            </form>
          )}

          {busy && <p className="text-xs text-slate-400">{config.botName} is typing…</p>}
        </div>

        {error && <p className="border-t border-rose-100 bg-rose-50 px-4 py-2 text-xs text-rose-700">{error}</p>}

        <form
          onSubmit={(ev) => {
            ev.preventDefault();
            ask(draft);
          }}
          className="flex items-end gap-2 border-t border-slate-200 bg-white p-3"
        >
          <label htmlFor="bot-input" className="sr-only">
            Your question
          </label>
          <textarea
            id="bot-input"
            rows={1}
            maxLength={1000}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                ask(draft);
              }
            }}
            placeholder="Type your question..."
            className="max-h-28 flex-1 resize-none rounded-xl border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:outline-none focus:ring-2 focus:ring-slate-300"
          />
          <button type="submit" disabled={busy || !draft.trim()} className="rounded-xl px-4 py-2 text-sm font-semibold text-white disabled:opacity-50" style={{ backgroundColor: accent }}>
            Send
          </button>
        </form>
        <div className="flex items-center justify-between bg-white px-4 pb-2 text-[10px] text-slate-400">
          {config.allowTicketCreation ? (
            <button type="button" onClick={openTicketForm} className="hover:text-slate-700">
              Raise a ticket
            </button>
          ) : (
            <span />
          )}
          <button type="button" onClick={() => setAction('VERIFY_TICKET')} className="hover:text-slate-700">
            Check ticket status
          </button>
          <span>Powered by Kalpak</span>
        </div>
      </div>

      {article && (
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 sm:items-center" role="dialog" aria-modal="true" aria-label={article.title} onClick={() => setArticle(null)}>
          <div className="max-h-[80vh] w-full overflow-y-auto rounded-t-2xl bg-white p-5 sm:max-w-lg sm:rounded-2xl" onClick={(e) => e.stopPropagation()}>
            <div className="mb-3 flex items-start justify-between gap-3">
              <h2 className="text-base font-bold text-slate-900">{article.title}</h2>
              <button type="button" onClick={() => setArticle(null)} className="text-sm font-semibold text-slate-500" aria-label="Close">
                ✕
              </button>
            </div>
            <p className="whitespace-pre-wrap text-sm leading-relaxed text-slate-800">{article.body}</p>
          </div>
        </div>
      )}
    </main>
  );
}

export default function HelpPage() {
  return (
    <Suspense fallback={<p className="p-6 text-sm text-slate-500">Loading...</p>}>
      <HelpChat />
    </Suspense>
  );
}
