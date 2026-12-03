'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { Zap } from 'lucide-react';
import { PageHeader } from '@/components/ui/page-header';
import { apiClient, ApiClientError } from '@/lib/api-client';
import {
  CANNED_PLACEHOLDER_HELP,
  CannedReply,
  CannedReplyList,
  loadCannedReplies,
} from '@/features/tickets/components/canned-reply-picker';

interface Draft {
  id: string | null;
  title: string;
  body: string;
  shared: boolean;
}

const EMPTY: Draft = { id: null, title: '', body: '', shared: false };

/**
 * Saved replies: team replies (managed by admins) and each person's own. Used from the
 * ⚡ button or by typing "/" in the customer chat, and in the notes box on a ticket.
 */
export default function SavedRepliesPage() {
  const [data, setData] = useState<CannedReplyList | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [filter, setFilter] = useState('');

  const refresh = useCallback(async () => {
    try {
      setData(await loadCannedReplies(true));
      setLoadError(null);
    } catch {
      setLoadError('Could not load saved replies.');
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const save = async () => {
    if (!draft) return;
    setSaving(true);
    setFormError(null);
    try {
      const body = JSON.stringify({
        title: draft.title.trim(),
        body: draft.body.trim(),
        visibility: draft.shared ? 'SHARED' : 'PERSONAL',
      });
      await apiClient(draft.id ? `/canned-replies/${draft.id}` : '/canned-replies', {
        method: draft.id ? 'PATCH' : 'POST',
        body,
      });
      setDraft(null);
      await refresh();
    } catch (err) {
      setFormError(err instanceof ApiClientError ? err.errorResponse.message || 'Could not save.' : 'Could not save.');
    } finally {
      setSaving(false);
    }
  };

  const remove = async (reply: CannedReply) => {
    if (!window.confirm(`Delete the saved reply "${reply.title}"?`)) return;
    try {
      await apiClient(`/canned-replies/${reply.id}`, { method: 'DELETE' });
      await refresh();
    } catch (err) {
      window.alert(err instanceof ApiClientError ? err.errorResponse.message : 'Could not delete.');
    }
  };

  const q = filter.trim().toLowerCase();
  const visible = (data?.replies ?? []).filter(
    (r) => !q || r.title.toLowerCase().includes(q) || r.body.toLowerCase().includes(q),
  );
  const team = visible.filter((r) => r.visibility === 'SHARED');
  const mine = visible.filter((r) => r.visibility === 'PERSONAL');

  return (
    <div className="max-w-4xl">
      <PageHeader
        title="Saved replies"
        description='Answers you send often. Insert them with the ⚡ button or by typing "/" in the customer chat.'
      >
        <button
          type="button"
          onClick={() => {
            setDraft(EMPTY);
            setFormError(null);
          }}
          className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-700"
        >
          + New reply
        </button>
      </PageHeader>

      {draft && (
        <div className="mb-6 space-y-3 rounded-2xl border border-blue-200 bg-blue-50/40 p-4">
          <h2 className="text-sm font-bold text-slate-900">{draft.id ? 'Edit reply' : 'New reply'}</h2>
          <input
            value={draft.title}
            maxLength={120}
            onChange={(e) => setDraft({ ...draft, title: e.target.value })}
            placeholder="Short name, e.g. Ask for a photo of the error"
            className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500/30"
          />
          <textarea
            value={draft.body}
            maxLength={4000}
            rows={6}
            onChange={(e) => setDraft({ ...draft, body: e.target.value })}
            placeholder={'Hi {{customer_name}},\n\nCould you send a photo of the error on the screen? You can attach it right here in the chat.\n\nThanks,\n{{agent_name}}'}
            className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500/30"
          />
          <p className="text-[11px] text-slate-500">
            Filled in automatically when inserted: {CANNED_PLACEHOLDER_HELP}
          </p>
          {data?.canManageShared && (
            <label className="flex items-center gap-2 text-sm text-slate-700">
              <input type="checkbox" checked={draft.shared} onChange={(e) => setDraft({ ...draft, shared: e.target.checked })} />
              Team reply (everyone can use it; only admins can change it)
            </label>
          )}
          {formError && <p className="text-sm text-rose-700">{formError}</p>}
          <div className="flex gap-2">
            <button
              type="button"
              disabled={saving || !draft.title.trim() || !draft.body.trim()}
              onClick={save}
              className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50"
            >
              {saving ? 'Saving...' : 'Save'}
            </button>
            <button type="button" onClick={() => setDraft(null)} className="px-3 py-2 text-sm font-semibold text-slate-600">
              Cancel
            </button>
          </div>
        </div>
      )}

      <input
        value={filter}
        onChange={(e) => setFilter(e.target.value)}
        placeholder="Search saved replies..."
        className="mb-4 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500/30"
      />

      {loadError && <p className="text-sm text-rose-700">{loadError}</p>}
      {!data && !loadError && <p className="text-sm text-slate-500">Loading...</p>}

      {data && (
        <div className="space-y-6">
          <ReplySection
            title="Team replies"
            empty={data.canManageShared ? 'No team replies yet. Create one and tick "Team reply".' : 'Your admin has not added team replies yet.'}
            replies={team}
            onEdit={(r) => setDraft({ id: r.id, title: r.title, body: r.body, shared: true })}
            onDelete={remove}
          />
          <ReplySection
            title="My replies"
            empty="Nothing yet. Save one here, or type a message in a chat and use ⚡ → Save typed text."
            replies={mine}
            onEdit={(r) => setDraft({ id: r.id, title: r.title, body: r.body, shared: false })}
            onDelete={remove}
          />
        </div>
      )}
    </div>
  );
}

function ReplySection({
  title,
  empty,
  replies,
  onEdit,
  onDelete,
}: {
  title: string;
  empty: string;
  replies: CannedReply[];
  onEdit: (r: CannedReply) => void;
  onDelete: (r: CannedReply) => void;
}) {
  return (
    <section>
      <h2 className="mb-2 flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-slate-600">
        <Zap className="h-3.5 w-3.5 text-blue-600" />
        {title} ({replies.length})
      </h2>
      {replies.length === 0 ? (
        <p className="rounded-xl border border-dashed border-slate-300 p-4 text-sm text-slate-500">{empty}</p>
      ) : (
        <ul className="divide-y divide-slate-100 overflow-hidden rounded-xl border border-slate-200 bg-white">
          {replies.map((r) => (
            <li key={r.id} className="flex items-start justify-between gap-4 p-4">
              <div className="min-w-0">
                <p className="text-sm font-semibold text-slate-900">{r.title}</p>
                <p className="mt-1 whitespace-pre-line text-xs text-slate-600 line-clamp-3">{r.body}</p>
                <p className="mt-1 text-[11px] text-slate-400">Used {r.usageCount} time{r.usageCount === 1 ? '' : 's'}</p>
              </div>
              {r.canEdit && (
                <div className="flex shrink-0 gap-3 text-xs font-semibold">
                  <button type="button" onClick={() => onEdit(r)} className="text-blue-700 hover:text-blue-900">
                    Edit
                  </button>
                  <button type="button" onClick={() => onDelete(r)} className="text-rose-600 hover:text-rose-800">
                    Delete
                  </button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
