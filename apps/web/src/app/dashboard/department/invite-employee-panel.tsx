'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { apiClient } from '@/lib/api-client';

interface PendingInvitation {
  id: string;
  email: string;
  fullName: string | null;
  phone: string | null;
  expiresAt: string;
  isExpired: boolean;
  invitedBy: string;
  createdAt: string;
}

interface InviteResponse {
  message: string;
  invitation: { emailDelivered: boolean; inviteUrl: string };
}

/**
 * Lets a department head invite support employees straight into their department.
 * The employee accepts the emailed link, sets a password and lands in this department,
 * so auto-assignment and the department queue include them immediately.
 */
export function InviteEmployeePanel({ departmentId, departmentName }: { departmentId: string; departmentName?: string }) {
  const [pending, setPending] = useState<PendingInvitation[]>([]);
  const [isOpen, setIsOpen] = useState(false);
  const [form, setForm] = useState({ fullName: '', email: '', phone: '', designation: '' });
  const [isSending, setIsSending] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; text: string; link?: string } | null>(null);

  const loadPending = useCallback(async () => {
    if (!departmentId) return;
    try {
      const list = await apiClient<PendingInvitation[]>('/tenants/team-invitations', { params: { departmentId } });
      setPending(Array.isArray(list) ? list : []);
    } catch {
      setPending([]);
    }
  }, [departmentId]);

  useEffect(() => {
    loadPending();
  }, [loadPending]);

  const sendInvite = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      setIsSending(true);
      setFeedback(null);
      const res = await apiClient<InviteResponse>('/tenants/team-invitations', {
        method: 'POST',
        body: JSON.stringify({
          departmentId,
          fullName: form.fullName.trim(),
          email: form.email.trim(),
          phone: form.phone.trim() || undefined,
          designation: form.designation.trim() || undefined,
        }),
      });
      setFeedback({
        type: res.invitation.emailDelivered ? 'success' : 'error',
        text: res.invitation.emailDelivered
          ? `Invitation emailed to ${form.email.trim()}. They will join ${departmentName || 'your department'} after accepting.`
          : `Invitation created, but the email could not be sent. Share this link with them directly:`,
        link: res.invitation.emailDelivered ? undefined : res.invitation.inviteUrl,
      });
      setForm({ fullName: '', email: '', phone: '', designation: '' });
      setIsOpen(false);
      await loadPending();
    } catch (err) {
      setFeedback({ type: 'error', text: err instanceof Error ? err.message : 'Could not send the invitation' });
    } finally {
      setIsSending(false);
    }
  };

  const resend = async (inv: PendingInvitation) => {
    try {
      setBusyId(inv.id);
      await apiClient(`/tenants/team-invitations/${inv.id}/resend`, { method: 'POST' });
      setFeedback({ type: 'success', text: `Invitation re-sent to ${inv.email} (valid for 7 more days).` });
      await loadPending();
    } catch (err) {
      setFeedback({ type: 'error', text: err instanceof Error ? err.message : 'Could not resend' });
    } finally {
      setBusyId(null);
    }
  };

  const cancel = async (inv: PendingInvitation) => {
    if (!window.confirm(`Cancel the invitation for ${inv.email}? The link in their email will stop working.`)) return;
    try {
      setBusyId(inv.id);
      await apiClient(`/tenants/team-invitations/${inv.id}`, { method: 'DELETE' });
      setFeedback({ type: 'success', text: `Invitation for ${inv.email} cancelled.` });
      await loadPending();
    } catch (err) {
      setFeedback({ type: 'error', text: err instanceof Error ? err.message : 'Could not cancel' });
    } finally {
      setBusyId(null);
    }
  };

  const input =
    'w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:outline-none focus:ring-2 focus:ring-orange-500/30 focus:border-orange-500';

  return (
    <div className="bg-white p-5 rounded-2xl border border-slate-200 shadow-xs space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-bold text-slate-900">Invite employees</h3>
          <p className="text-xs text-slate-500 mt-0.5">
            Invited employees join {departmentName || 'this department'} as Support Employees and start receiving its
            tickets.
          </p>
        </div>
        <button
          type="button"
          onClick={() => setIsOpen((v) => !v)}
          className="px-3 py-2 rounded-lg bg-orange-600 hover:bg-orange-700 text-white text-xs font-bold"
        >
          {isOpen ? 'Close' : '+ Invite employee'}
        </button>
      </div>

      {feedback && (
        <div
          role="status"
          className={`text-xs rounded-lg px-3 py-2 border ${
            feedback.type === 'success'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
              : 'bg-amber-50 border-amber-200 text-amber-900'
          }`}
        >
          {feedback.text}
          {feedback.link && (
            <div className="mt-1 flex items-center gap-2">
              <code className="truncate bg-white border border-amber-200 rounded px-2 py-0.5">{feedback.link}</code>
              <button
                type="button"
                onClick={() => navigator.clipboard?.writeText(feedback.link!)}
                className="shrink-0 font-bold underline"
              >
                Copy
              </button>
            </div>
          )}
        </div>
      )}

      {isOpen && (
        <form onSubmit={sendInvite} className="grid grid-cols-1 sm:grid-cols-2 gap-3 border-t border-slate-100 pt-4">
          <div>
            <label htmlFor="inv-name" className="block text-[11px] font-semibold text-slate-700 mb-1">Full name</label>
            <input id="inv-name" required minLength={2} maxLength={150} className={input}
              value={form.fullName} onChange={(e) => setForm((f) => ({ ...f, fullName: e.target.value }))} />
          </div>
          <div>
            <label htmlFor="inv-email" className="block text-[11px] font-semibold text-slate-700 mb-1">Work email</label>
            <input id="inv-email" type="email" required className={input}
              value={form.email} onChange={(e) => setForm((f) => ({ ...f, email: e.target.value }))} />
          </div>
          <div>
            <label htmlFor="inv-phone" className="block text-[11px] font-semibold text-slate-700 mb-1">Phone (optional)</label>
            <input id="inv-phone" maxLength={30} className={input}
              value={form.phone} onChange={(e) => setForm((f) => ({ ...f, phone: e.target.value }))} />
          </div>
          <div>
            <label htmlFor="inv-desig" className="block text-[11px] font-semibold text-slate-700 mb-1">Designation (optional)</label>
            <input id="inv-desig" maxLength={100} placeholder="e.g. Field Technician" className={input}
              value={form.designation} onChange={(e) => setForm((f) => ({ ...f, designation: e.target.value }))} />
          </div>
          <div className="sm:col-span-2 flex justify-end">
            <button type="submit" disabled={isSending}
              className="px-4 py-2 rounded-lg bg-orange-600 hover:bg-orange-700 disabled:opacity-60 text-white text-xs font-bold">
              {isSending ? 'Sending...' : 'Send invitation'}
            </button>
          </div>
        </form>
      )}

      {pending.length > 0 && (
        <div className="border-t border-slate-100 pt-3">
          <div className="text-[11px] font-bold uppercase tracking-wider text-slate-500 mb-2">
            Pending invitations ({pending.length})
          </div>
          <ul className="divide-y divide-slate-100">
            {pending.map((inv) => (
              <li key={inv.id} className="py-2 flex items-center justify-between gap-3 text-xs">
                <div className="min-w-0">
                  <div className="font-semibold text-slate-900 truncate">{inv.fullName || inv.email}</div>
                  <div className="text-slate-500 truncate">
                    {inv.email} ·{' '}
                    {inv.isExpired ? (
                      <span className="text-rose-600 font-semibold">expired</span>
                    ) : (
                      <>expires {new Date(inv.expiresAt).toLocaleDateString()}</>
                    )}
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <button type="button" disabled={busyId === inv.id} onClick={() => resend(inv)}
                    className="px-2.5 py-1 rounded-md border border-slate-200 hover:bg-slate-50 font-semibold disabled:opacity-60">
                    Resend
                  </button>
                  <button type="button" disabled={busyId === inv.id} onClick={() => cancel(inv)}
                    className="px-2.5 py-1 rounded-md border border-rose-200 text-rose-700 hover:bg-rose-50 font-semibold disabled:opacity-60">
                    Cancel
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
