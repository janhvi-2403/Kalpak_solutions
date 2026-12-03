'use client';

import React, { useState } from 'react';
import { apiClient } from '@/lib/api-client';

interface AutomationSummary {
  acceptReminders: number;
  autoReassigned: number;
  queueReminders: number;
  queueAutoAssigned: number;
  escalated: number;
  autoClosed: number;
  emailsSent: number;
}

/**
 * Explains the automatic follow-ups and lets the client admin run them immediately
 * (they normally run every 5 minutes in the background).
 */
export function AutomationRunPanel() {
  const [isRunning, setIsRunning] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const run = async () => {
    try {
      setIsRunning(true);
      setError(null);
      setResult(null);
      const s = await apiClient<AutomationSummary>('/tickets/automation/run', { method: 'POST' });
      const parts = [
        s.autoReassigned && `${s.autoReassigned} reassigned (not accepted in time)`,
        s.acceptReminders && `${s.acceptReminders} accept reminders`,
        s.queueAutoAssigned && `${s.queueAutoAssigned} queue tickets assigned`,
        s.queueReminders && `${s.queueReminders} queue reminders`,
        s.escalated && `${s.escalated} overdue escalations`,
        s.autoClosed && `${s.autoClosed} auto-closed`,
      ].filter(Boolean);
      setResult(parts.length ? `${parts.join(', ')}. ${s.emailsSent} summary email(s) sent.` : 'Nothing needed attention right now.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not run the checks');
    } finally {
      setIsRunning(false);
    }
  };

  return (
    <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs text-slate-700 space-y-2">
      <p className="font-semibold text-slate-900">Automatic follow-ups (checked every 5 minutes)</p>
      <ul className="list-disc pl-4 space-y-0.5">
        <li>Not accepted in time: auto modes move it to the next free employee; otherwise the department head is alerted.</li>
        <li>Unassigned tickets: auto modes retry assignment; manual mode reminds the department head, then daily.</li>
        <li>Past the deadline: the assignee is told, the department head after 1 more day, admins after 2 days. Paused while waiting for the customer.</li>
        <li>Resolved with no customer reply: closed after the days above, and the customer can reply to reopen.</li>
      </ul>
      <div className="flex flex-wrap items-center gap-3 pt-1">
        <button
          type="button"
          onClick={run}
          disabled={isRunning}
          className="rounded-md border border-slate-300 bg-white px-3 py-1.5 font-semibold text-slate-800 hover:bg-slate-100 disabled:opacity-50"
        >
          {isRunning ? 'Checking...' : 'Run checks now'}
        </button>
        {result && <span role="status" className="text-emerald-700">{result}</span>}
        {error && <span className="text-rose-700">{error}</span>}
      </div>
    </div>
  );
}
