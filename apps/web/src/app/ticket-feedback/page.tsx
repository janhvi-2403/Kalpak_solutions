'use client';

import React, { Suspense, useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { apiClient } from '@/lib/api-client';

interface FeedbackContext {
  ticketNumber: string;
  title: string;
  companyName: string;
  status: string;
  resolutionSummary: string | null;
  canAnswer: boolean;
  message: string | null;
}

/**
 * Landing page for the "Is your issue fixed?" buttons in resolution emails. Works without
 * logging in. Opening the page changes nothing (email scanners open links automatically);
 * the customer's answer is only sent when they press a button here.
 */
function TicketFeedbackContent() {
  const params = useSearchParams();
  const token = params?.get('token') || '';
  const initialAnswer = params?.get('answer') === 'no' ? 'NOT_FIXED' : 'FIXED';

  const [ctx, setCtx] = useState<FeedbackContext | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [answer, setAnswer] = useState<'FIXED' | 'NOT_FIXED'>(initialAnswer);
  const [message, setMessage] = useState('');
  const [isSending, setIsSending] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);

  useEffect(() => {
    if (!token) {
      setLoadError('This link is incomplete. Please use the button in your email, or reply to the email.');
      return;
    }
    apiClient<FeedbackContext>('/public/ticket-feedback', { params: { token } })
      .then(setCtx)
      .catch((err) => setLoadError(err instanceof Error ? err.message : 'This link is invalid or has expired.'));
  }, [token]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      setIsSending(true);
      setSubmitError(null);
      const res = await apiClient<{ message: string }>('/public/ticket-feedback', {
        method: 'POST',
        body: JSON.stringify({ token, answer, ...(answer === 'NOT_FIXED' && { message: message.trim() }) }),
      });
      setResult(res.message);
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : 'Something went wrong. Please reply to the email instead.');
    } finally {
      setIsSending(false);
    }
  };

  if (loadError) {
    return <p className="text-sm text-slate-700">{loadError}</p>;
  }
  if (!ctx) {
    return <p className="text-sm text-slate-500">Loading your ticket...</p>;
  }

  return (
    <div className="space-y-5">
      <div>
        <p className="text-xs font-semibold uppercase tracking-wider text-slate-500">{ctx.companyName} support</p>
        <h1 className="mt-1 text-lg font-bold text-slate-900">
          {ctx.ticketNumber}: {ctx.title}
        </h1>
      </div>

      {ctx.resolutionSummary && (
        <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-sm text-slate-700">
          <p className="text-[11px] font-bold uppercase tracking-wider text-slate-500 mb-1">What we did</p>
          <p className="whitespace-pre-wrap">{ctx.resolutionSummary}</p>
        </div>
      )}

      {result ? (
        <p role="status" className="rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-sm font-medium text-emerald-800">
          {result}
        </p>
      ) : !ctx.canAnswer ? (
        <p className="text-sm text-slate-700">{ctx.message}</p>
      ) : (
        <form onSubmit={submit} className="space-y-4">
          <fieldset className="space-y-2">
            <legend className="text-sm font-semibold text-slate-900">Is your issue fixed?</legend>
            <label className="flex items-center gap-2 text-sm text-slate-800">
              <input type="radio" name="answer" checked={answer === 'FIXED'} onChange={() => setAnswer('FIXED')} />
              Yes, it&apos;s fixed
            </label>
            <label className="flex items-center gap-2 text-sm text-slate-800">
              <input type="radio" name="answer" checked={answer === 'NOT_FIXED'} onChange={() => setAnswer('NOT_FIXED')} />
              No, it&apos;s still a problem
            </label>
          </fieldset>

          {answer === 'NOT_FIXED' && (
            <div>
              <label htmlFor="still-wrong" className="block text-sm font-medium text-slate-800 mb-1">
                What is still wrong?
              </label>
              <textarea
                id="still-wrong"
                required
                minLength={3}
                maxLength={4000}
                rows={4}
                value={message}
                onChange={(e) => setMessage(e.target.value)}
                className="w-full rounded-lg border border-slate-300 p-3 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500/30"
              />
            </div>
          )}

          {submitError && <p className="text-sm text-rose-700">{submitError}</p>}

          <button
            type="submit"
            disabled={isSending || (answer === 'NOT_FIXED' && message.trim().length < 3)}
            className={`w-full rounded-lg py-2.5 text-sm font-bold text-white disabled:opacity-50 ${
              answer === 'FIXED' ? 'bg-emerald-600 hover:bg-emerald-700' : 'bg-rose-600 hover:bg-rose-700'
            }`}
          >
            {isSending ? 'Sending...' : answer === 'FIXED' ? 'Confirm it is fixed' : 'Reopen my ticket'}
          </button>
        </form>
      )}

      <p className="text-xs text-slate-500">You can also reply to the email you received. Keep the ticket number in the subject.</p>
    </div>
  );
}

export default function TicketFeedbackPage() {
  return (
    <main className="min-h-screen bg-slate-100 flex items-start justify-center px-4 py-12">
      <div className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-6 shadow-sm">
        <Suspense fallback={<p className="text-sm text-slate-500">Loading your ticket...</p>}>
          <TicketFeedbackContent />
        </Suspense>
      </div>
    </main>
  );
}
