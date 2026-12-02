'use client';

import React, { useEffect, useState } from 'react';
import { apiClient } from '@/lib/api-client';

interface MyWorkProfile {
  isAvailable: boolean;
  openTickets: number;
}

/**
 * "Available / On leave" switch for support staff. Automatic assignment skips people who are
 * on leave; tickets they already hold stay with them.
 */
export function AvailabilityToggle() {
  const [profile, setProfile] = useState<MyWorkProfile | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    apiClient<MyWorkProfile>('/employees/me')
      .then(setProfile)
      .catch(() => setProfile(null));
  }, []);

  if (!profile) return null;

  const toggle = async () => {
    const next = !profile.isAvailable;
    try {
      setIsSaving(true);
      setError(null);
      const updated = await apiClient<MyWorkProfile>('/employees/me/availability', {
        method: 'PATCH',
        body: JSON.stringify({ isAvailable: next }),
      });
      setProfile(updated);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update availability');
    } finally {
      setIsSaving(false);
    }
  };

  const available = profile.isAvailable;
  return (
    <button
      type="button"
      onClick={toggle}
      disabled={isSaving}
      role="switch"
      aria-checked={available}
      title={
        error ||
        (available
          ? `Receiving new tickets · ${profile.openTickets} open. Click to go on leave.`
          : 'On leave: no new tickets are auto-assigned to you. Click to become available.')
      }
      className={`flex items-center gap-2 rounded-full border px-3 py-1.5 text-xs font-semibold transition-colors disabled:opacity-60 ${
        available
          ? 'border-emerald-200 bg-emerald-50 text-emerald-800 hover:bg-emerald-100'
          : 'border-slate-300 bg-slate-100 text-slate-600 hover:bg-slate-200'
      }`}
    >
      <span className={`h-2 w-2 rounded-full ${available ? 'bg-emerald-500' : 'bg-slate-400'}`} />
      {available ? 'Available' : 'On leave'}
      {error && <span className="text-rose-600">!</span>}
    </button>
  );
}
