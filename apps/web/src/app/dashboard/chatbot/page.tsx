'use client';

import React, { Suspense, useCallback, useEffect, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { PageHeader } from '@/components/ui/page-header';
import { apiClient, ApiClientError } from '@/lib/api-client';
import { UpgradeBadge } from '@/lib/entitlements';

interface SettingsView {
  plan: { chatbot: boolean; aiChatbot: boolean };
  publicUrl: string;
  embedCode: string;
  providers: Array<{ id: string; label: string; defaultModel: string; keyUrl: string }>;
  settings: {
    enabled: boolean;
    botName: string;
    greeting: string;
    accentColor: string;
    allowTicketCreation: boolean;
    instructions: string;
    aiEnabled: boolean;
    aiProvider: string;
    aiModel: string;
    hasAiKey: boolean;
    aiLastError: string | null;
  };
}

interface Article {
  id: string;
  title: string;
  body: string;
  keywords: string[];
  category: string | null;
  productId: string | null;
  isPublished: boolean;
  viewCount: number;
  helpfulCount: number;
  notHelpfulCount: number;
  updatedAt: string;
}

interface Conversation {
  id: string;
  status: string;
  updatedAt: string;
  firstQuestion: string;
  lastQuestion: string | null;
  unanswered: number;
  ticketId: string | null;
  ticketNumber: string | null;
  messages: Array<{ role: 'user' | 'bot'; text: string; at: string }>;
}

const errorText = (err: unknown, fallback: string) =>
  err instanceof ApiClientError ? err.errorResponse?.message || fallback : fallback;

const input = 'mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-500/30';
const label = 'block text-xs font-semibold text-slate-700';

const STATUS_STYLE: Record<string, string> = {
  ANSWERED: 'bg-emerald-100 text-emerald-800',
  UNANSWERED: 'bg-amber-100 text-amber-900',
  TICKET_CREATED: 'bg-blue-100 text-blue-800',
  OPEN: 'bg-slate-100 text-slate-700',
};

// ─────────────────────────────────────────────────────────────────────────────
// Setup
// ─────────────────────────────────────────────────────────────────────────────
function SetupTab() {
  const [view, setView] = useState<SettingsView | null>(null);
  const [form, setForm] = useState<SettingsView['settings'] | null>(null);
  const [aiKey, setAiKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const apply = (v: SettingsView) => {
    setView(v);
    setForm(v.settings);
  };

  useEffect(() => {
    apiClient<SettingsView>('/chatbot/settings').then(apply).catch((err) => setMsg({ ok: false, text: errorText(err, 'Could not load settings.') }));
  }, []);

  if (!view || !form) return <p className="text-sm text-slate-500">{msg?.text ?? 'Loading...'}</p>;

  const save = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const { hasAiKey: _h, aiLastError: _e, ...rest } = form;
      apply(
        await apiClient<SettingsView>('/chatbot/settings', {
          method: 'PUT',
          body: JSON.stringify({ ...rest, ...(aiKey.trim() && { aiApiKey: aiKey.trim() }) }),
        }),
      );
      setAiKey('');
      setMsg({ ok: true, text: 'Saved.' });
    } catch (err) {
      setMsg({ ok: false, text: errorText(err, 'Could not save.') });
    } finally {
      setBusy(false);
    }
  };

  const testAi = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const r = await apiClient<{ ok: boolean; answer?: string; error?: string }>('/chatbot/settings/test-ai', { method: 'POST' });
      setMsg(r.ok ? { ok: true, text: `AI works. Sample answer: “${r.answer}”` } : { ok: false, text: `AI test failed: ${r.error}` });
    } catch (err) {
      setMsg({ ok: false, text: errorText(err, 'AI test failed.') });
    } finally {
      setBusy(false);
    }
  };

  const provider = view.providers.find((p) => p.id === form.aiProvider) ?? view.providers[0];

  if (!view.plan.chatbot && !form.enabled) {
    return (
      <div className="rounded-2xl border border-slate-200 bg-white p-6 text-sm text-slate-700">
        <p className="font-semibold text-slate-900">Customer chatbot</p>
        <p className="mt-1">Answer customer questions 24×7 from your own help articles and raise tickets automatically.</p>
        <div className="mt-3">
          <UpgradeBadge plan="Professional" />
        </div>
      </div>
    );
  }

  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)]">
      <section className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5">
        <label className="flex items-center gap-2 text-sm font-semibold text-slate-900">
          <input type="checkbox" checked={form.enabled} onChange={(e) => setForm({ ...form, enabled: e.target.checked })} className="accent-blue-600" />
          Chatbot is live for customers
        </label>
        <div className="grid gap-4 sm:grid-cols-[1fr_auto]">
          <label className={label}>
            Bot name
            <input className={input} maxLength={60} value={form.botName} onChange={(e) => setForm({ ...form, botName: e.target.value })} />
          </label>
          <label className={label}>
            Colour
            <input type="color" className="mt-1 block h-10 w-16 rounded-lg border border-slate-300" value={form.accentColor} onChange={(e) => setForm({ ...form, accentColor: e.target.value })} />
          </label>
        </div>
        <label className={label}>
          Greeting
          <textarea className={input} rows={2} maxLength={500} value={form.greeting} onChange={(e) => setForm({ ...form, greeting: e.target.value })} />
        </label>
        <label className="flex items-start gap-2 text-sm text-slate-800">
          <input type="checkbox" className="mt-0.5 accent-blue-600" checked={form.allowTicketCreation} onChange={(e) => setForm({ ...form, allowTicketCreation: e.target.checked })} />
          <span>
            Let customers raise tickets from the chat
            <span className="block text-xs text-slate-500">When the bot cannot answer, it offers to raise a ticket (sorted and assigned automatically).</span>
          </span>
        </label>

        <div className="space-y-3 rounded-xl border border-violet-200 bg-violet-50/40 p-4">
          <div className="flex items-center justify-between gap-2">
            <p className="text-sm font-semibold text-slate-900">AI answers (optional)</p>
            {!view.plan.aiChatbot && <UpgradeBadge plan="Enterprise" />}
          </div>
          <p className="text-xs text-slate-600">
            Without AI the bot shows the best matching part of your articles. With AI it writes a short answer from your articles only (it never
            makes things up; if your articles do not cover it, it offers a ticket). Uses your own free API key, so there is no cost to you on the
            free tier.
          </p>
          <fieldset disabled={!view.plan.aiChatbot} className="space-y-3 disabled:opacity-60">
            <label className="flex items-center gap-2 text-sm text-slate-800">
              <input type="checkbox" className="accent-violet-600" checked={form.aiEnabled} onChange={(e) => setForm({ ...form, aiEnabled: e.target.checked })} />
              Use AI to write answers
            </label>
            <div className="grid gap-3 sm:grid-cols-2">
              <label className={label}>
                Provider
                <select className={input} value={form.aiProvider} onChange={(e) => setForm({ ...form, aiProvider: e.target.value, aiModel: '' })}>
                  {view.providers.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.label}
                    </option>
                  ))}
                </select>
              </label>
              <label className={label}>
                Model
                <input className={input} maxLength={80} placeholder={provider?.defaultModel} value={form.aiModel} onChange={(e) => setForm({ ...form, aiModel: e.target.value })} />
              </label>
            </div>
            <label className={label}>
              API key {form.hasAiKey && <span className="font-normal text-emerald-700">(saved; leave empty to keep)</span>}
              <input type="password" autoComplete="off" className={input} maxLength={300} value={aiKey} onChange={(e) => setAiKey(e.target.value)} placeholder="Paste your key" />
            </label>
            {provider && (
              <p className="text-[11px] text-slate-500">
                Get a free key:{' '}
                <a href={provider.keyUrl} target="_blank" rel="noreferrer" className="font-semibold text-violet-700 underline">
                  {provider.keyUrl}
                </a>
              </p>
            )}
            <label className={label}>
              Instructions for the bot (tone, language, rules)
              <textarea
                className={input}
                rows={2}
                maxLength={1000}
                placeholder="e.g. Reply in simple English and Hindi. Always mention our helpline for safety issues."
                value={form.instructions}
                onChange={(e) => setForm({ ...form, instructions: e.target.value })}
              />
            </label>
            {form.aiLastError && <p className="text-xs text-amber-900">Last AI error: {form.aiLastError}</p>}
            {form.hasAiKey && (
              <button type="button" onClick={testAi} disabled={busy} className="rounded-lg border border-violet-600 px-3 py-1.5 text-xs font-semibold text-violet-700 hover:bg-violet-50 disabled:opacity-50">
                Test AI
              </button>
            )}
          </fieldset>
        </div>

        {msg && <p className={`rounded-lg px-3 py-2 text-xs ${msg.ok ? 'bg-emerald-50 text-emerald-900' : 'bg-rose-50 text-rose-800'}`}>{msg.text}</p>}
        <button type="button" onClick={save} disabled={busy} className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-700 disabled:opacity-50">
          {busy ? 'Saving...' : 'Save'}
        </button>
      </section>

      <section className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5">
        <p className="text-sm font-semibold text-slate-900">Share with customers</p>
        <div>
          <p className={label}>Chat page link</p>
          <div className="mt-1 flex gap-2">
            <code className="flex-1 break-all rounded-lg border border-slate-200 bg-slate-50 px-2 py-1.5 text-[11px]">{view.publicUrl}</code>
            <a href={view.publicUrl} target="_blank" rel="noreferrer" className="rounded-lg border border-slate-300 px-2 py-1 text-xs font-semibold text-slate-700 hover:bg-slate-50">
              Open
            </a>
          </div>
          <p className="mt-1 text-[11px] text-slate-500">Put it on your website, emails, invoices or as a QR code on your machines.</p>
        </div>
        <div>
          <p className={label}>Add to your website (paste before &lt;/body&gt;)</p>
          <textarea readOnly rows={5} className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 p-2 font-mono text-[10px] text-slate-700" value={view.embedCode} onFocus={(e) => e.target.select()} />
        </div>
        {!form.enabled && <p className="rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-900">The chatbot is off: switch it on and save to make the link work.</p>}
        <p className="text-xs text-slate-500">
          The bot answers from your <b>Knowledge base</b> articles and product descriptions. Add articles for your common questions, and check
          <b> Conversations → Unanswered</b> each week to see what customers asked that the bot could not answer.
        </p>
      </section>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Knowledge base
// ─────────────────────────────────────────────────────────────────────────────
const EMPTY_ARTICLE = { title: '', body: '', keywords: '', category: '', productId: '', isPublished: true };

function ArticlesTab({ prefill, onPrefillUsed }: { prefill: string | null; onPrefillUsed: () => void }) {
  const [articles, setArticles] = useState<Article[] | null>(null);
  const [products, setProducts] = useState<Array<{ id: string; name: string }>>([]);
  const [q, setQ] = useState('');
  const [editing, setEditing] = useState<string | 'new' | null>(null);
  const [form, setForm] = useState(EMPTY_ARTICLE);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setArticles(await apiClient<Article[]>('/chatbot/articles', { params: q.trim() ? { q: q.trim() } : undefined }));
    } catch (err) {
      setError(errorText(err, 'Could not load articles.'));
    }
  }, [q]);

  useEffect(() => {
    const t = setTimeout(load, q ? 300 : 0);
    return () => clearTimeout(t);
  }, [load, q]);

  useEffect(() => {
    apiClient<any[]>('/products')
      .then((list) => setProducts((Array.isArray(list) ? list : []).map((p) => ({ id: p.id, name: p.name }))))
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    if (prefill) {
      setForm({ ...EMPTY_ARTICLE, title: prefill.slice(0, 200) });
      setEditing('new');
      onPrefillUsed();
    }
  }, [prefill, onPrefillUsed]);

  const edit = (a: Article) => {
    setForm({ title: a.title, body: a.body, keywords: a.keywords.join(', '), category: a.category ?? '', productId: a.productId ?? '', isPublished: a.isPublished });
    setEditing(a.id);
    setError(null);
  };

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const body = {
      title: form.title.trim(),
      body: form.body.trim(),
      keywords: form.keywords.split(',').map((k) => k.trim()).filter(Boolean),
      category: form.category.trim(),
      productId: form.productId || null,
      isPublished: form.isPublished,
    };
    try {
      await apiClient(editing === 'new' ? '/chatbot/articles' : `/chatbot/articles/${editing}`, {
        method: editing === 'new' ? 'POST' : 'PATCH',
        body: JSON.stringify(body),
      });
      setEditing(null);
      setForm(EMPTY_ARTICLE);
      await load();
    } catch (err) {
      setError(errorText(err, 'Could not save the article.'));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (a: Article) => {
    if (!window.confirm(`Delete "${a.title}"?`)) return;
    await apiClient(`/chatbot/articles/${a.id}`, { method: 'DELETE' }).catch(() => undefined);
    await load();
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search articles..." className="w-64 rounded-lg border border-slate-300 px-3 py-2 text-sm" />
        <button
          type="button"
          onClick={() => {
            setForm(EMPTY_ARTICLE);
            setEditing('new');
            setError(null);
          }}
          className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-700"
        >
          New article
        </button>
      </div>

      {editing && (
        <form onSubmit={save} className="space-y-3 rounded-2xl border border-blue-200 bg-blue-50/40 p-4">
          <label className={label}>
            Question or title *
            <input required minLength={3} maxLength={200} className={input} value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} placeholder="e.g. How to reset the pump controller" />
          </label>
          <label className={label}>
            Answer *
            <textarea required minLength={10} maxLength={20000} rows={7} className={input} value={form.body} onChange={(e) => setForm({ ...form, body: e.target.value })} placeholder="Write the answer as you would explain it to a customer. Use blank lines between steps." />
          </label>
          <div className="grid gap-3 sm:grid-cols-3">
            <label className={label}>
              Keywords (comma separated)
              <input className={input} value={form.keywords} onChange={(e) => setForm({ ...form, keywords: e.target.value })} placeholder="e-04, reset, error" />
            </label>
            <label className={label}>
              Category
              <input className={input} maxLength={80} value={form.category} onChange={(e) => setForm({ ...form, category: e.target.value })} placeholder="Troubleshooting" />
            </label>
            <label className={label}>
              Product
              <select className={input} value={form.productId} onChange={(e) => setForm({ ...form, productId: e.target.value })}>
                <option value="">All products</option>
                {products.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <label className="flex items-center gap-2 text-sm text-slate-800">
            <input type="checkbox" className="accent-blue-600" checked={form.isPublished} onChange={(e) => setForm({ ...form, isPublished: e.target.checked })} />
            Published (the bot can use it)
          </label>
          {error && <p className="text-sm text-rose-700">{error}</p>}
          <div className="flex gap-2">
            <button type="submit" disabled={busy} className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">
              {busy ? 'Saving...' : 'Save article'}
            </button>
            <button type="button" onClick={() => setEditing(null)} className="px-3 py-2 text-sm font-semibold text-slate-600">
              Cancel
            </button>
          </div>
        </form>
      )}

      {!articles && !error && <p className="text-sm text-slate-500">Loading...</p>}
      {articles && articles.length === 0 && (
        <p className="rounded-2xl border border-dashed border-slate-300 bg-white p-6 text-center text-sm text-slate-600">
          No articles yet. Start with your 5–10 most common customer questions.
        </p>
      )}
      <ul className="divide-y divide-slate-100 overflow-hidden rounded-2xl border border-slate-200 bg-white">
        {articles?.map((a) => (
          <li key={a.id} className="flex flex-wrap items-start justify-between gap-3 p-4">
            <div className="min-w-0 flex-1">
              <p className="text-sm font-semibold text-slate-900">
                {a.title} {!a.isPublished && <span className="ml-1 rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-semibold text-slate-600">Draft</span>}
              </p>
              <p className="mt-0.5 line-clamp-2 text-xs text-slate-600">{a.body}</p>
              <p className="mt-1 text-[11px] text-slate-500">
                {a.category && `${a.category} · `}
                {a.viewCount} views · 👍 {a.helpfulCount} · 👎 {a.notHelpfulCount}
                {a.keywords.length > 0 && ` · ${a.keywords.join(', ')}`}
              </p>
            </div>
            <div className="flex gap-3 text-xs font-semibold">
              <button type="button" onClick={() => edit(a)} className="text-blue-700 hover:underline">
                Edit
              </button>
              <button type="button" onClick={() => remove(a)} className="text-rose-600 hover:underline">
                Delete
              </button>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Conversations
// ─────────────────────────────────────────────────────────────────────────────
function ConversationsTab({ onWriteArticle }: { onWriteArticle: (question: string) => void }) {
  const [filter, setFilter] = useState('UNANSWERED');
  const [data, setData] = useState<{ last30Days: Record<string, number>; conversations: Conversation[] } | null>(null);
  const [open, setOpen] = useState<string | null>(null);

  useEffect(() => {
    setData(null);
    apiClient<{ last30Days: Record<string, number>; conversations: Conversation[] }>('/chatbot/conversations', {
      params: filter ? { status: filter } : undefined,
    })
      .then(setData)
      .catch(() => setData({ last30Days: {}, conversations: [] }));
  }, [filter]);

  const s = data?.last30Days;
  return (
    <div className="space-y-4">
      {s && (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          {(
            [
              ['Conversations', s.conversations],
              ['Answered by bot', s.answered],
              ['Not answered', s.unanswered],
              ['Tickets raised', s.ticketsCreated],
            ] as const
          ).map(([l, v]) => (
            <div key={l} className="rounded-xl border border-slate-200 bg-white p-3">
              <p className="text-[11px] text-slate-500">{l} · 30 days</p>
              <p className="text-xl font-bold text-slate-900">{v ?? 0}</p>
            </div>
          ))}
        </div>
      )}
      <div className="flex flex-wrap gap-1">
        {[
          ['UNANSWERED', 'Not answered'],
          ['TICKET_CREATED', 'Ticket raised'],
          ['ANSWERED', 'Answered'],
          ['', 'All'],
        ].map(([v, l]) => (
          <button
            key={v || 'all'}
            type="button"
            onClick={() => setFilter(v!)}
            className={`rounded-full px-3 py-1 text-xs font-semibold ${filter === v ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-700 hover:bg-slate-200'}`}
          >
            {l}
          </button>
        ))}
      </div>
      {!data && <p className="text-sm text-slate-500">Loading...</p>}
      {data && data.conversations.length === 0 && <p className="text-sm text-slate-500">Nothing here yet.</p>}
      <ul className="divide-y divide-slate-100 overflow-hidden rounded-2xl border border-slate-200 bg-white">
        {data?.conversations.map((c) => (
          <li key={c.id} className="p-4">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <button type="button" onClick={() => setOpen(open === c.id ? null : c.id)} className="min-w-0 flex-1 text-left">
                <p className="truncate text-sm font-medium text-slate-900">{c.lastQuestion || c.firstQuestion || '(no question)'}</p>
                <p className="mt-0.5 text-[11px] text-slate-500">
                  {new Date(c.updatedAt).toLocaleString()} · {c.messages.length} messages
                  {c.ticketNumber && ` · ticket ${c.ticketNumber}`}
                </p>
              </button>
              <div className="flex items-center gap-2">
                <span className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${STATUS_STYLE[c.status] ?? ''}`}>{c.status.replace('_', ' ').toLowerCase()}</span>
                {c.status === 'UNANSWERED' && c.lastQuestion && (
                  <button type="button" onClick={() => onWriteArticle(c.lastQuestion!)} className="text-xs font-semibold text-blue-700 hover:underline">
                    Write an article for this
                  </button>
                )}
                {c.ticketId && (
                  <a href={`/dashboard/tickets/${c.ticketId}`} className="text-xs font-semibold text-blue-700 hover:underline">
                    Open ticket
                  </a>
                )}
              </div>
            </div>
            {open === c.id && (
              <div className="mt-3 space-y-1.5 rounded-xl bg-slate-50 p-3">
                {c.messages.map((m, i) => (
                  <p key={i} className={`whitespace-pre-wrap text-xs ${m.role === 'user' ? 'font-semibold text-slate-900' : 'text-slate-600'}`}>
                    {m.role === 'user' ? 'Customer: ' : 'Bot: '}
                    {m.text}
                  </p>
                ))}
              </div>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

function ChatbotContent() {
  const router = useRouter();
  const tab = useSearchParams()?.get('tab') || 'setup';
  const [prefill, setPrefill] = useState<string | null>(null);
  const go = (t: string) => router.replace(`/dashboard/chatbot?tab=${t}`);
  const clearPrefill = useCallback(() => setPrefill(null), []);

  return (
    <div>
      <PageHeader title="Customer Chatbot" description="A help assistant for your customers that answers from your own articles and raises tickets when needed." />
      <div className="mb-5 flex gap-1 border-b border-slate-200">
        {[
          ['setup', 'Setup'],
          ['articles', 'Knowledge base'],
          ['conversations', 'Conversations'],
        ].map(([v, l]) => (
          <button
            key={v}
            type="button"
            onClick={() => go(v!)}
            className={`-mb-px border-b-2 px-4 py-2 text-sm font-semibold ${tab === v ? 'border-blue-600 text-blue-700' : 'border-transparent text-slate-600 hover:text-slate-900'}`}
          >
            {l}
          </button>
        ))}
      </div>
      {tab === 'setup' && <SetupTab />}
      {tab === 'articles' && <ArticlesTab prefill={prefill} onPrefillUsed={clearPrefill} />}
      {tab === 'conversations' && (
        <ConversationsTab
          onWriteArticle={(q) => {
            setPrefill(q);
            go('articles');
          }}
        />
      )}
    </div>
  );
}

export default function ChatbotPage() {
  return (
    <Suspense fallback={<p className="p-6 text-sm text-slate-500">Loading...</p>}>
      <ChatbotContent />
    </Suspense>
  );
}
