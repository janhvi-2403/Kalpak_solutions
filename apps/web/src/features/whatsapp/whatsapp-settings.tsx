'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { apiClient, ApiClientError } from '@/lib/api-client';
import { UpgradeBadge } from '@/lib/entitlements';

interface WhatsAppView {
  planAllows: boolean;
  connected: boolean;
  template: { name: string; category: string; body: string; example: string[] };
  connection: null | {
    id: string;
    phoneNumberId: string;
    businessAccountId: string | null;
    displayPhone: string | null;
    verifiedName: string | null;
    templateName: string;
    templateLanguage: string;
    isActive: boolean;
    lastError: string | null;
    lastInboundAt: string | null;
    webhookUrl: string;
    verifyToken: string;
  };
  last30Days: null | { sent: number; failed: number; received: number };
}

const EMPTY = { phoneNumberId: '', businessAccountId: '', accessToken: '', appSecret: '', templateName: '', templateLanguage: '' };

const errorText = (err: unknown, fallback: string) =>
  err instanceof ApiClientError ? err.errorResponse?.message || fallback : fallback;

/** Stops Enter in these fields from submitting the surrounding settings form. */
const noSubmit = (e: React.KeyboardEvent) => {
  if (e.key === 'Enter') e.preventDefault();
};

function Copyable({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div>
      <p className="text-[11px] font-semibold text-slate-600">{label}</p>
      <div className="mt-0.5 flex items-center gap-2">
        <code className="flex-1 break-all rounded-md border border-slate-200 bg-white px-2 py-1.5 text-[11px] text-slate-800">{value}</code>
        <button
          type="button"
          onClick={() => {
            navigator.clipboard?.writeText(value).then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            });
          }}
          className="rounded-md border border-slate-300 px-2 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-50"
        >
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
    </div>
  );
}

/**
 * Settings → WhatsApp: the company connects its own WhatsApp Business number (Meta Cloud API).
 * Meta bills the company directly for messages; Kalpak adds nothing.
 */
export function WhatsAppSettings({ planName }: { planName?: string }) {
  const [view, setView] = useState<WhatsAppView | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState(EMPTY);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [testPhone, setTestPhone] = useState('');

  const load = useCallback(async () => {
    try {
      setView(await apiClient<WhatsAppView>('/whatsapp'));
      setLoadError(null);
    } catch (err) {
      setLoadError(errorText(err, 'Could not load WhatsApp settings.'));
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setMessage(null);
    try {
      await fn();
    } catch (err) {
      setMessage({ ok: false, text: errorText(err, 'Something went wrong.') });
    } finally {
      setBusy(false);
    }
  };

  const save = () =>
    run(async () => {
      const body: Record<string, string> = { phoneNumberId: form.phoneNumberId.trim() };
      for (const k of ['businessAccountId', 'accessToken', 'appSecret', 'templateName', 'templateLanguage'] as const) {
        if (form[k].trim()) body[k] = form[k].trim();
      }
      setView(await apiClient<WhatsAppView>('/whatsapp', { method: 'PUT', body: JSON.stringify(body) }));
      setEditing(false);
      setForm(EMPTY);
      setMessage({ ok: true, text: 'Saved. Meta accepted the number and token. Now set up the webhook (step 3).' });
    });

  const startEdit = () => {
    const c = view?.connection;
    setForm({
      ...EMPTY,
      phoneNumberId: c?.phoneNumberId ?? '',
      businessAccountId: c?.businessAccountId ?? '',
      templateName: c?.templateName ?? '',
      templateLanguage: c?.templateLanguage ?? '',
    });
    setEditing(true);
    setMessage(null);
  };

  if (loadError) return <p className="text-xs text-rose-700">{loadError}</p>;
  if (!view) return <p className="text-xs text-slate-500">Loading WhatsApp settings...</p>;

  if (!view.planAllows && !view.connected) {
    return (
      <div className="rounded-xl border border-slate-200 bg-slate-50 p-4 text-sm text-slate-700">
        <p className="font-semibold text-slate-900">WhatsApp</p>
        <p className="mt-1 text-xs">
          Send ticket updates on WhatsApp and let customers raise and follow tickets by WhatsApp message.
        </p>
        <div className="mt-2">
          <UpgradeBadge plan={planName || 'Enterprise'} />
        </div>
      </div>
    );
  }

  const c = view.connection;
  const showForm = editing || !c;

  return (
    <div className="space-y-4 rounded-xl border border-emerald-200 bg-emerald-50/30 p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <p className="text-sm font-semibold text-slate-900">WhatsApp Business</p>
          <p className="text-xs text-slate-600">
            Use your own WhatsApp Business number. Meta bills your company directly (about ₹0.12 per update message in India;
            replies while a customer is chatting are free up to 1,000 a month).
          </p>
        </div>
        {c && (
          <span
            className={`rounded-full px-2.5 py-1 text-[11px] font-semibold ${
              !c.isActive ? 'bg-slate-200 text-slate-700' : c.lastError ? 'bg-amber-100 text-amber-900' : 'bg-emerald-100 text-emerald-800'
            }`}
          >
            {!c.isActive ? 'Paused' : c.lastError ? 'Connected · last send failed' : 'Connected'}
          </span>
        )}
      </div>

      {message && (
        <p className={`rounded-lg px-3 py-2 text-xs ${message.ok ? 'bg-emerald-100 text-emerald-900' : 'bg-rose-50 text-rose-800'}`}>{message.text}</p>
      )}

      {c && !c.isActive && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-300 bg-amber-50 px-4 py-3">
          <p className="text-sm text-amber-900">
            WhatsApp is <strong>paused</strong>: no messages are sent, customers get email instead.
          </p>
          <button
            type="button"
            disabled={busy}
            onClick={() =>
              run(async () => {
                const v = await apiClient<WhatsAppView>('/whatsapp', { method: 'PATCH', body: JSON.stringify({ isActive: true }) });
                setView(v);
                setMessage(
                  v.connection?.isActive
                    ? { ok: true, text: 'WhatsApp is on again.' }
                    : { ok: false, text: 'The server did not switch WhatsApp on. Please refresh the page and try again.' },
                );
              })
            }
            className="rounded-lg bg-emerald-600 px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-700 disabled:bg-slate-300"
          >
            {busy ? 'Turning on…' : 'Turn WhatsApp on'}
          </button>
        </div>
      )}

      {c && !editing && (
        <div className="grid gap-2 text-xs text-slate-700 sm:grid-cols-2">
          <p>
            <span className="text-slate-500">Number:</span> {c.displayPhone || '—'} {c.verifiedName ? `(${c.verifiedName})` : ''}
          </p>
          <p>
            <span className="text-slate-500">Template:</span> {c.templateName} · {c.templateLanguage}
          </p>
          {view.last30Days && (
            <p className="sm:col-span-2">
              <span className="text-slate-500">Last 30 days:</span> {view.last30Days.sent} sent · {view.last30Days.received} received
              {view.last30Days.failed ? ` · ${view.last30Days.failed} failed (email was sent instead)` : ''}
            </p>
          )}
          {c.lastError && <p className="sm:col-span-2 text-amber-900">Last error from Meta: {c.lastError}</p>}
        </div>
      )}

      {c && !editing && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-blue-200 bg-blue-50 px-4 py-3">
          <p className="text-sm text-blue-900">
            Message template <strong>{c.templateName}</strong> ({c.templateLanguage}): let Kalpak check it in Meta, fix the language, or
            create it for you.
          </p>
          <button
            type="button"
            disabled={busy}
            onClick={() =>
              run(async () => {
                const r = await apiClient<{ status: string; message: string; view: WhatsAppView }>('/whatsapp/template', { method: 'POST' });
                setView(r.view);
                setMessage({ ok: r.status !== 'REJECTED', text: r.message });
              })
            }
            className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-700 disabled:bg-slate-300"
          >
            {busy ? 'Checking…' : 'Set up template for me'}
          </button>
        </div>
      )}

      {/* Step 1: template */}
      <details className="rounded-lg border border-slate-200 bg-white p-3" open={!c}>
        <summary className="cursor-pointer text-xs font-semibold text-slate-800">Step 1 · Create the message template in Meta</summary>
        <div className="mt-2 space-y-2 text-xs text-slate-700">
          <p>
            In <b>WhatsApp Manager → Message templates → Create template</b>: category <b>{view.template.category}</b>, name{' '}
            <b>{view.template.name}</b>, language <b>English</b>, and this body. Meta usually approves it within minutes.
          </p>
          <Copyable label="Template body" value={view.template.body} />
          <p className="text-[11px] text-slate-500">Sample values for Meta: {view.template.example.join(' · ')}</p>
        </div>
      </details>

      {/* Step 2: connect */}
      {showForm ? (
        <div className="space-y-3 rounded-lg border border-slate-200 bg-white p-3">
          <p className="text-xs font-semibold text-slate-800">Step 2 · Connect your number</p>
          <p className="text-[11px] text-slate-500">
            From developers.facebook.com → your app → WhatsApp → API Setup (Phone number ID), App settings → Basic (App secret), and a
            permanent access token from Business Settings → System users. These are stored encrypted.
          </p>
          <div className="grid gap-3 sm:grid-cols-2">
            {(
              [
                ['phoneNumberId', 'Phone number ID *', 'e.g. 109876543210987', 'text'],
                ['businessAccountId', 'WhatsApp Business Account ID', 'optional', 'text'],
                ['accessToken', c ? 'Access token (leave empty to keep)' : 'Access token *', 'EAA...', 'password'],
                ['appSecret', c ? 'App secret (leave empty to keep)' : 'App secret *', '32 characters', 'password'],
                ['templateName', 'Template name', view.template.name, 'text'],
                ['templateLanguage', 'Template language', 'en', 'text'],
              ] as const
            ).map(([key, label, placeholder, type]) => (
              <label key={key} className="text-[11px] font-semibold text-slate-700">
                {label}
                <input
                  type={type}
                  autoComplete="off"
                  value={form[key]}
                  onKeyDown={noSubmit}
                  onChange={(e) => setForm({ ...form, [key]: e.target.value })}
                  placeholder={placeholder}
                  className="mt-1 w-full rounded-lg border border-slate-300 px-2.5 py-1.5 text-xs font-normal text-slate-900"
                />
              </label>
            ))}
          </div>
          <div className="flex gap-2">
            <button
              type="button"
              disabled={busy || !form.phoneNumberId.trim() || (!c && (!form.accessToken.trim() || !form.appSecret.trim()))}
              onClick={save}
              className="rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
            >
              {busy ? 'Checking with Meta...' : c ? 'Save changes' : 'Connect WhatsApp'}
            </button>
            {c && (
              <button type="button" onClick={() => setEditing(false)} className="px-2 text-xs font-semibold text-slate-600">
                Cancel
              </button>
            )}
          </div>
        </div>
      ) : (
        <button type="button" onClick={startEdit} className="text-xs font-semibold text-emerald-700 hover:underline">
          Change number or keys
        </button>
      )}

      {/* Step 3: webhook */}
      {c && (
        <details className="rounded-lg border border-slate-200 bg-white p-3" open={!c.lastInboundAt}>
          <summary className="cursor-pointer text-xs font-semibold text-slate-800">
            Step 3 · Receive customer messages (webhook){c.lastInboundAt ? ' ✓' : ''}
          </summary>
          <div className="mt-2 space-y-2 text-xs text-slate-700">
            <p>
              In your Meta app → <b>WhatsApp → Configuration → Webhook → Edit</b>, paste these two values, click <b>Verify and save</b>, then
              subscribe to the <b>messages</b> field.
            </p>
            <Copyable label="Callback URL" value={c.webhookUrl} />
            <Copyable label="Verify token" value={c.verifyToken} />
            <p className="text-[11px] text-slate-500">
              {c.lastInboundAt
                ? `Last customer message received ${new Date(c.lastInboundAt).toLocaleString()}.`
                : 'Send a WhatsApp message to your business number to check: it becomes a ticket.'}
            </p>
          </div>
        </details>
      )}

      {/* Step 4: test + controls */}
      {c && (
        <div className="space-y-2 rounded-lg border border-slate-200 bg-white p-3">
          <p className="text-xs font-semibold text-slate-800">Step 4 · Send a test message</p>
          <div className="flex flex-wrap gap-2">
            <input
              value={testPhone}
              onKeyDown={noSubmit}
              onChange={(e) => setTestPhone(e.target.value)}
              placeholder="+91 98765 43210"
              className="w-48 rounded-lg border border-slate-300 px-2.5 py-1.5 text-xs text-slate-900"
              aria-label="Phone number for the test"
            />
            <button
              type="button"
              disabled={busy || testPhone.trim().length < 8}
              onClick={() =>
                run(async () => {
                  const r = await apiClient<{ ok: boolean; error?: string; hint?: string; connectionWorks?: boolean }>('/whatsapp/test', {
                    method: 'POST',
                    body: JSON.stringify({ phone: testPhone.trim() }),
                  });
                  setMessage(
                    r.ok
                      ? { ok: true, text: r.hint || 'Sent.' }
                      : r.connectionWorks
                      ? { ok: true, text: r.hint || 'Connection works.' }
                      : { ok: false, text: r.hint ? r.hint : `Meta said: ${r.error}` },
                  );
                  await load();
                })
              }
              className="rounded-lg border border-emerald-600 px-3 py-1.5 text-xs font-semibold text-emerald-700 hover:bg-emerald-50 disabled:opacity-50"
            >
              Send test
            </button>
          </div>
          <div className="flex flex-wrap gap-3 pt-1">
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                run(async () => {
                  setView(await apiClient<WhatsAppView>('/whatsapp', { method: 'PATCH', body: JSON.stringify({ isActive: !c.isActive }) }));
                })
              }
              className="text-xs font-semibold text-slate-600 hover:text-slate-900"
            >
              {c.isActive ? 'Pause WhatsApp' : 'Resume WhatsApp'}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                if (!window.confirm('Disconnect WhatsApp? Updates will go by email again.')) return;
                run(async () => {
                  setView(await apiClient<WhatsAppView>('/whatsapp', { method: 'DELETE' }));
                });
              }}
              className="text-xs font-semibold text-rose-600 hover:text-rose-800"
            >
              Disconnect
            </button>
          </div>
        </div>
      )}

      <p className="text-[11px] text-slate-500">
        Choose “WhatsApp Only” or “Both” above to send updates on WhatsApp. Customers who message you on WhatsApp always get replies
        there. If a WhatsApp message fails, the update is emailed instead.
      </p>
    </div>
  );
}
