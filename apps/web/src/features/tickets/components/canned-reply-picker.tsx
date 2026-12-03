'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiClient } from '@/lib/api-client';

export interface CannedReply {
  id: string;
  title: string;
  body: string;
  visibility: 'PERSONAL' | 'SHARED';
  usageCount: number;
  canEdit: boolean;
}

export interface CannedReplyList {
  canManageShared: boolean;
  replies: CannedReply[];
}

/** Values the placeholders in a saved reply are filled with. */
export interface CannedValues {
  customer_name?: string | null;
  ticket_number?: string | null;
  ticket_title?: string | null;
  agent_name?: string | null;
  company_name?: string | null;
}

export const CANNED_PLACEHOLDER_HELP = '{{customer_name}}, {{ticket_number}}, {{ticket_title}}, {{agent_name}}, {{company_name}}';

/** Fills {{placeholders}}; unknown or empty ones are left visible so the agent notices them. */
export function fillCannedReply(body: string, values: CannedValues): string {
  return body.replace(/\{\{\s*(\w+)\s*\}\}/g, (match, key: string) => {
    const value = values[key as keyof CannedValues];
    return value && value.trim() ? value.trim() : match;
  });
}

/** One shared fetch per page; refreshed after any change. */
let cache: Promise<CannedReplyList> | null = null;
export function loadCannedReplies(force = false): Promise<CannedReplyList> {
  if (!cache || force) {
    cache = apiClient<CannedReplyList>('/canned-replies');
    cache.catch(() => {
      cache = null;
    });
  }
  return cache;
}

/**
 * "Saved replies" button for a message box. Opens a searchable list; picking one fills in the
 * placeholders and inserts the text. Typing "/" at the start of the box opens it too
 * (pass `slashQuery`). The text typed so far can be saved as a new reply.
 */
export function CannedReplyPicker({
  values,
  currentText,
  onInsert,
  slashQuery,
  onSlashClose,
  align = 'left',
}: {
  values: CannedValues;
  /** What is typed in the box now (offered for "save as reply") */
  currentText: string;
  /** Receives the filled text; `replaceSlash` is true when opened by typing "/" */
  onInsert: (text: string, replaceSlash: boolean) => void;
  /** Text after a leading "/" in the box, or null */
  slashQuery?: string | null;
  onSlashClose?: () => void;
  align?: 'left' | 'right';
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [data, setData] = useState<CannedReplyList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [active, setActive] = useState(0);
  const [saving, setSaving] = useState<null | { title: string; shared: boolean; busy: boolean; error: string | null }>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const viaSlash = slashQuery !== null && slashQuery !== undefined;
  const isOpen = open || viaSlash;
  const query = viaSlash ? slashQuery! : search;

  useEffect(() => {
    if (!isOpen) return;
    let alive = true;
    loadCannedReplies()
      .then((d) => alive && (setData(d), setError(null)))
      .catch(() => alive && setError('Could not load saved replies'));
    return () => {
      alive = false;
    };
  }, [isOpen]);

  const close = useCallback(() => {
    setOpen(false);
    setSearch('');
    setSaving(null);
    onSlashClose?.();
  }, [onSlashClose]);

  // Close on outside click
  useEffect(() => {
    if (!isOpen) return;
    const onDown = (e: MouseEvent) => {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) close();
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [isOpen, close]);

  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = data?.replies ?? [];
    if (!q) return list;
    return list.filter((r) => r.title.toLowerCase().includes(q) || r.body.toLowerCase().includes(q));
  }, [data, query]);

  useEffect(() => setActive(0), [query]);

  const pick = useCallback(
    (reply: CannedReply) => {
      onInsert(fillCannedReply(reply.body, values), viaSlash);
      apiClient(`/canned-replies/${reply.id}/used`, { method: 'POST' }).catch(() => {});
      close();
    },
    [onInsert, values, viaSlash, close],
  );

  // Keyboard control while opened from the message box with "/"
  useEffect(() => {
    if (!viaSlash) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setActive((a) => Math.min(a + 1, Math.max(matches.length - 1, 0)));
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setActive((a) => Math.max(a - 1, 0));
      } else if ((e.key === 'Enter' || e.key === 'Tab') && matches[active]) {
        e.preventDefault();
        e.stopPropagation();
        pick(matches[active]!);
      } else if (e.key === 'Escape') {
        close();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [viaSlash, matches, active, pick, close]);

  const saveCurrent = async () => {
    if (!saving) return;
    const title = saving.title.trim();
    if (!title) {
      setSaving({ ...saving, error: 'Give it a short name' });
      return;
    }
    setSaving({ ...saving, busy: true, error: null });
    try {
      await apiClient('/canned-replies', {
        method: 'POST',
        body: JSON.stringify({ title, body: currentText.trim(), visibility: saving.shared ? 'SHARED' : 'PERSONAL' }),
      });
      setData(await loadCannedReplies(true));
      setSaving(null);
    } catch (err: any) {
      setSaving({ ...saving, busy: false, error: err?.errorResponse?.message || 'Could not save' });
    }
  };

  return (
    <div className="relative" ref={boxRef}>
      <button
        type="button"
        onClick={() => (isOpen ? close() : setOpen(true))}
        className="rounded-lg border border-slate-300 px-2.5 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
        title='Saved replies (or type "/" in the message box)'
        aria-haspopup="listbox"
        aria-expanded={isOpen}
      >
        ⚡<span className="sr-only sm:not-sr-only sm:ml-1">Saved</span>
      </button>
      {isOpen && (
        <div
          className={`absolute bottom-full z-30 mb-2 w-80 max-w-[90vw] rounded-xl border border-slate-200 bg-white shadow-xl ${
            align === 'right' ? 'right-0' : 'left-0'
          }`}
        >
          <div className="border-b border-slate-100 p-2">
            {viaSlash ? (
              <p className="px-1 text-[11px] text-slate-500">
                Saved replies matching “{query || '…'}”. ↑↓ to choose, Enter to insert, Esc to close.
              </p>
            ) : (
              <input
                autoFocus
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && matches[0]) {
                    e.preventDefault();
                    pick(matches[0]);
                  } else if (e.key === 'Escape') close();
                }}
                placeholder="Search saved replies..."
                className="w-full rounded-md border border-slate-200 px-2 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-blue-500/20"
              />
            )}
          </div>
          <ul role="listbox" className="max-h-64 overflow-y-auto py-1">
            {error && <li className="px-3 py-2 text-xs text-rose-600">{error}</li>}
            {!error && !data && <li className="px-3 py-2 text-xs text-slate-500">Loading...</li>}
            {data && matches.length === 0 && (
              <li className="px-3 py-2 text-xs text-slate-500">
                {data.replies.length === 0 ? 'No saved replies yet. Type a message and save it below.' : 'Nothing matches.'}
              </li>
            )}
            {matches.map((r, i) => (
              <li key={r.id} role="option" aria-selected={i === active}>
                <button
                  type="button"
                  onMouseEnter={() => setActive(i)}
                  onClick={() => pick(r)}
                  className={`block w-full px-3 py-2 text-left ${i === active ? 'bg-blue-50' : ''}`}
                >
                  <span className="flex items-center gap-2 text-xs font-semibold text-slate-800">
                    {r.title}
                    <span
                      className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                        r.visibility === 'SHARED' ? 'bg-blue-100 text-blue-800' : 'bg-slate-100 text-slate-600'
                      }`}
                    >
                      {r.visibility === 'SHARED' ? 'Team' : 'Mine'}
                    </span>
                  </span>
                  <span className="mt-0.5 line-clamp-2 block text-[11px] text-slate-500">{r.body}</span>
                </button>
              </li>
            ))}
          </ul>
          <div className="border-t border-slate-100 p-2">
            {saving ? (
              <div className="space-y-2">
                <input
                  autoFocus
                  value={saving.title}
                  maxLength={120}
                  onChange={(e) => setSaving({ ...saving, title: e.target.value })}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      saveCurrent();
                    }
                  }}
                  placeholder="Short name, e.g. Ask for photo"
                  className="w-full rounded-md border border-slate-200 px-2 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-blue-500/20"
                />
                {data?.canManageShared && (
                  <label className="flex items-center gap-1.5 text-[11px] text-slate-600">
                    <input type="checkbox" checked={saving.shared} onChange={(e) => setSaving({ ...saving, shared: e.target.checked })} />
                    Share with the whole team
                  </label>
                )}
                {saving.error && <p className="text-[11px] text-rose-600">{saving.error}</p>}
                <div className="flex justify-end gap-2">
                  <button type="button" onClick={() => setSaving(null)} className="px-2 py-1 text-[11px] font-semibold text-slate-500">
                    Cancel
                  </button>
                  <button
                    type="button"
                    disabled={saving.busy}
                    onClick={saveCurrent}
                    className="rounded-md bg-blue-600 px-2.5 py-1 text-[11px] font-semibold text-white disabled:opacity-50"
                  >
                    Save reply
                  </button>
                </div>
              </div>
            ) : (
              <div className="flex items-center justify-between gap-2">
                <button
                  type="button"
                  disabled={!currentText.trim() || currentText.trim().startsWith('/')}
                  onClick={() => setSaving({ title: '', shared: false, busy: false, error: null })}
                  className="text-[11px] font-semibold text-blue-700 disabled:text-slate-400"
                  title={currentText.trim() ? 'Save the text in the message box as a reusable reply' : 'Type a message first'}
                >
                  + Save typed text as a reply
                </button>
                <a href="/dashboard/saved-replies" className="text-[11px] text-slate-500 hover:text-slate-800">
                  Manage
                </a>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
