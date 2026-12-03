'use client';

import React, { Suspense, useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { apiClient } from '@/lib/api-client';

interface RatingContext {
  ticketNumber: string;
  title: string;
  companyName: string;
  engineerName: string | null;
  currentScore: number | null;
  currentComment: string | null;
}

const OPTIONS = [
  { score: 1, label: 'Very poor', face: '😞' },
  { score: 2, label: 'Poor', face: '🙁' },
  { score: 3, label: 'Okay', face: '😐' },
  { score: 4, label: 'Good', face: '🙂' },
  { score: 5, label: 'Excellent', face: '😄' },
];

/**
 * "How did we do?" page behind the rating buttons in the ticket-closed email. No login.
 * Opening it saves nothing (email scanners open links); the rating is sent on Submit.
 */
function TicketRatingContent() {
  const params = useSearchParams();
  const token = params?.get('token') || '';
  const fromLink = Number(params?.get('score'));

  const [ctx, setCtx] = useState<RatingContext | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [score, setScore] = useState<number | null>(fromLink >= 1 && fromLink <= 5 ? fromLink : null);
  const [comment, setComment] = useState('');
  const [isSending, setIsSending] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);

  useEffect(() => {
    if (!token) {
      setLoadError('This link is incomplete. Please use the buttons in your email.');
      return;
    }
    apiClient<RatingContext>('/public/ticket-rating', { params: { token } })
      .then((data) => {
        setCtx(data);
        if (data.currentComment) setComment(data.currentComment);
        setScore((s) => s ?? data.currentScore);
      })
      .catch((err) => setLoadError(err instanceof Error ? err.message : 'This link is invalid or has expired.'));
  }, [token]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!score) return;
    try {
      setIsSending(true);
      setSubmitError(null);
      const res = await apiClient<{ message: string }>('/public/ticket-rating', {
        method: 'POST',
        body: JSON.stringify({ token, score, ...(comment.trim() && { comment: comment.trim() }) }),
      });
      setResult(res.message);
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : 'Could not save your rating. Please try again.');
    } finally {
      setIsSending(false);
    }
  };

  if (loadError) return <p className="text-sm text-slate-700">{loadError}</p>;
  if (!ctx) return <p className="text-sm text-slate-500">Loading...</p>;

  return (
    <div className="space-y-5">
      <div>
        <p className="text-xs font-semibold uppercase tracking-wider text-slate-500">{ctx.companyName} support</p>
        <h1 className="mt-1 text-lg font-bold text-slate-900">How did we do?</h1>
        <p className="text-sm text-slate-600">
          {ctx.ticketNumber}: {ctx.title}
          {ctx.engineerName && <> · handled by {ctx.engineerName}</>}
        </p>
      </div>

      {result ? (
        <p role="status" className="rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-sm font-medium text-emerald-800">
          {result}
        </p>
      ) : (
        <form onSubmit={submit} className="space-y-4">
          <fieldset>
            <legend className="sr-only">Your rating</legend>
            <div className="grid grid-cols-5 gap-2">
              {OPTIONS.map((o) => (
                <label
                  key={o.score}
                  className={`flex cursor-pointer flex-col items-center rounded-lg border p-2 text-center text-xs transition-colors ${
                    score === o.score ? 'border-blue-600 bg-blue-50 text-blue-900 ring-2 ring-blue-500/30' : 'border-slate-200 text-slate-700 hover:bg-slate-50'
                  }`}
                >
                  <input type="radio" name="score" value={o.score} checked={score === o.score} onChange={() => setScore(o.score)} className="sr-only" />
                  <span className="text-2xl" aria-hidden="true">
                    {o.face}
                  </span>
                  <span className="mt-1 font-semibold">{o.score}</span>
                  <span>{o.label}</span>
                </label>
              ))}
            </div>
          </fieldset>

          <div>
            <label htmlFor="rating-comment" className="block text-sm font-medium text-slate-800 mb-1">
              Anything you want to tell us? (optional)
            </label>
            <textarea
              id="rating-comment"
              rows={3}
              maxLength={2000}
              value={comment}
              onChange={(e) => setComment(e.target.value)}
              className="w-full rounded-lg border border-slate-300 p-3 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500/30"
            />
          </div>

          {submitError && <p className="text-sm text-rose-700">{submitError}</p>}

          <button
            type="submit"
            disabled={!score || isSending}
            className="w-full rounded-lg bg-blue-600 py-2.5 text-sm font-bold text-white hover:bg-blue-700 disabled:opacity-50"
          >
            {isSending ? 'Sending...' : ctx.currentScore ? 'Update my rating' : 'Send rating'}
          </button>
        </form>
      )}
    </div>
  );
}

export default function TicketRatingPage() {
  return (
    <main className="min-h-screen bg-slate-100 flex items-start justify-center px-4 py-12">
      <div className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-6 shadow-sm">
        <Suspense fallback={<p className="text-sm text-slate-500">Loading...</p>}>
          <TicketRatingContent />
        </Suspense>
      </div>
    </main>
  );
}
