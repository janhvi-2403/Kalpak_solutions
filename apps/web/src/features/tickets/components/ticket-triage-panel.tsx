'use client';

import React, { useEffect, useState } from 'react';
import { apiClient } from '@/lib/api-client';

interface Props {
  ticketId: string;
  departmentId?: string | null;
  category?: string | null;
  disabled?: boolean;
  onChanged: () => void | Promise<void>;
}

/**
 * Triage for admins and department heads: put the ticket in the right department and record
 * what kind of issue it is (the category is matched against employee skills for assignment).
 */
export function TicketTriagePanel({ ticketId, departmentId, category, disabled, onChanged }: Props) {
  const [departments, setDepartments] = useState<{ id: string; name: string }[]>([]);
  const [dept, setDept] = useState(departmentId ?? '');
  const [cat, setCat] = useState(category ?? '');
  const [reason, setReason] = useState('');
  const [isSaving, setIsSaving] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    apiClient<{ id: string; name: string }[]>('/departments?status=ACTIVE')
      .then((d) => setDepartments(Array.isArray(d) ? d : []))
      .catch(() => setDepartments([]));
  }, []);

  useEffect(() => {
    setDept(departmentId ?? '');
    setCat(category ?? '');
  }, [departmentId, category]);

  const deptChanged = Boolean(dept) && dept !== (departmentId ?? '');
  const catChanged = cat.trim().toLowerCase() !== (category ?? '');

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!deptChanged && !catChanged) return;
    try {
      setIsSaving(true);
      setMessage(null);
      await apiClient(`/tickets/${ticketId}/triage`, {
        method: 'PATCH',
        body: JSON.stringify({
          ...(deptChanged && { departmentId: dept, reason: reason.trim() || undefined }),
          ...(catChanged && { category: cat.trim() }),
        }),
      });
      setReason('');
      setMessage({
        ok: true,
        text: deptChanged
          ? 'Moved. If the current technician is not in that department, the ticket goes to its queue.'
          : 'Category saved.',
      });
      await onChanged();
    } catch (err) {
      setMessage({ ok: false, text: err instanceof Error ? err.message : 'Could not update the ticket' });
    } finally {
      setIsSaving(false);
    }
  };

  const field =
    'w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500';

  return (
    <form onSubmit={save} className="bg-white p-5 rounded-2xl border border-slate-200/80 shadow-sm space-y-3">
      <div className="text-xs font-bold text-slate-500 uppercase tracking-wider border-b border-slate-100 pb-2">
        Department &amp; category
      </div>
      <div>
        <label htmlFor="triage-dept" className="block text-[11px] font-semibold text-slate-600 mb-1">Department</label>
        <select id="triage-dept" className={field} value={dept} disabled={disabled} onChange={(e) => setDept(e.target.value)}>
          <option value="" disabled>Choose a department</option>
          {departments.map((d) => (
            <option key={d.id} value={d.id}>{d.name}</option>
          ))}
        </select>
      </div>
      {deptChanged && (
        <div>
          <label htmlFor="triage-reason" className="block text-[11px] font-semibold text-slate-600 mb-1">Reason for moving</label>
          <input id="triage-reason" className={field} maxLength={500} placeholder="e.g. Network issue, not hardware"
            value={reason} onChange={(e) => setReason(e.target.value)} />
        </div>
      )}
      <div>
        <label htmlFor="triage-cat" className="block text-[11px] font-semibold text-slate-600 mb-1">
          Category (matched to employee skills)
        </label>
        <input id="triage-cat" className={field} maxLength={100} placeholder="e.g. printer, network, plc"
          value={cat} disabled={disabled} onChange={(e) => setCat(e.target.value)} />
      </div>
      {message && (
        <p role="status" className={`text-[11px] ${message.ok ? 'text-emerald-700' : 'text-rose-700'}`}>{message.text}</p>
      )}
      <button type="submit" disabled={disabled || isSaving || (!deptChanged && !catChanged)}
        className="w-full rounded-lg bg-slate-900 hover:bg-slate-800 disabled:opacity-40 text-white text-xs font-bold py-2">
        {isSaving ? 'Saving...' : 'Save'}
      </button>
    </form>
  );
}
