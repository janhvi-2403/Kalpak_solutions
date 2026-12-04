'use client';

import React, { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import {
  ArrowRight,
  Building2,
  Clock,
  Loader2,
  Play,
  Route,
  Settings2,
  Tag,
  Users,
  Package,
  AlertTriangle,
} from 'lucide-react';
import { Button, Card, CardHeader, CardTitle, CardContent } from '@/components/ui';
import { Lightbulb, Check, X, Bot } from 'lucide-react';
import { apiClient } from '@/lib/api-client';

interface DeadlineRow {
  priority: 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW';
  hours: number;
  headAfterHours: number | null;
  adminsAfterHours: number | null;
}

interface RoutingOverview {
  autoRouting: boolean;
  configuredStrategy: string;
  strategy: string;
  autoAssignmentBlockedByPlan: boolean;
  maxOpenTicketsPerAgent: number;
  acceptTimeoutMinutes: number;
  defaultDepartmentName: string | null;
  escalationEnabled: boolean;
  preferPreviousTechnician: boolean;
  ai: { enabled: boolean; trust: boolean; reason: string | null; provider: string | null };
  hybrid: { minConfidence: number; criticalMode: 'AUTO' | 'AUTO_NOTIFY_HEAD' | 'HEAD'; holdContract: boolean; holdReopened: boolean };
  deadlines: DeadlineRow[];
  departments: Array<{
    id: string;
    name: string;
    code: string;
    headName: string | null;
    keywords: string[];
    products: Array<{ name: string; modelNumber: string }>;
    technicians: number;
    availableTechnicians: number;
  }>;
}

interface PreviewResult {
  department: { id: string; name: string } | null;
  departmentSource: 'MATCHED' | 'DEFAULT' | 'NONE';
  reason: string | null;
  methodLabel: string | null;
  confidence: number;
  decision: 'AUTO' | 'HEAD' | 'NONE';
  ai: { suggestion: { departmentName: string; confidence: number; reason: string; language: string | null; provider: string } | null; note: string | null; error: string | null } | null;
  priority: DeadlineRow['priority'];
  priorityReason: string;
  deadlineHours: number;
  headAfterHours: number | null;
  adminsAfterHours: number | null;
  strategy: string;
  assignee: { name: string; matchedSkill: string | null; openTickets: number } | null;
  assignmentNote: string;
}

const STRATEGY_LABEL: Record<string, string> = {
  MANUAL_DEPT_HEAD: 'Manual — the department head assigns',
  HYBRID: 'Hybrid — automatic when the system is sure, otherwise the head',
  AUTO_SKILLS: 'Automatic — matching skills, then least busy',
  AUTO_ROUND_ROBIN: 'Automatic — least busy, in turn',
};

const PRIORITY_STYLE: Record<string, string> = {
  CRITICAL: 'bg-red-100 text-red-800 border-red-200',
  HIGH: 'bg-orange-100 text-orange-800 border-orange-200',
  MEDIUM: 'bg-blue-100 text-blue-800 border-blue-200',
  LOW: 'bg-slate-100 text-slate-700 border-slate-200',
};

const CRITICAL_LABEL: Record<string, string> = {
  AUTO_NOTIFY_HEAD: 'assigned automatically, head told',
  AUTO: 'assigned automatically',
  HEAD: 'head decides',
};

const confidenceStyle = (c: number) =>
  c >= 80 ? 'bg-emerald-100 text-emerald-800' : c >= 60 ? 'bg-amber-100 text-amber-800' : 'bg-red-100 text-red-800';

const hrs = (h: number | null) => (h === null ? 'off' : h < 1 ? `${Math.round(h * 60)} min` : `${h} h`);
const title = (p: string) => p.charAt(0) + p.slice(1).toLowerCase();

const EXAMPLES = ['Laptop cannot connect to wifi', 'Please send a quotation for spares', 'machine band ho gayi, motor garam hai'];

interface KeywordSuggestions {
  corrections: number;
  suggestions: Array<{ departmentId: string; departmentName: string; keyword: string; tickets: number; alsoKeywordOf: string | null }>;
}

export function RoutingOverviewTab() {
  const [data, setData] = useState<RoutingOverview | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<PreviewResult | null>(null);
  const [testError, setTestError] = useState<string | null>(null);
  const [kw, setKw] = useState<KeywordSuggestions | null>(null);
  const [kwBusy, setKwBusy] = useState<string | null>(null);

  const loadKeywords = useCallback(async () => {
    try {
      setKw(await apiClient<KeywordSuggestions>('/tickets/routing/keyword-suggestions'));
    } catch {
      setKw(null);
    }
  }, []);

  const actOnKeyword = async (action: 'accept' | 'dismiss', departmentId: string, keyword: string) => {
    setKwBusy(`${departmentId}:${keyword}`);
    try {
      await apiClient(`/tickets/routing/keyword-suggestions/${action}`, {
        method: 'POST',
        body: JSON.stringify({ departmentId, keyword }),
      });
      await Promise.all([loadKeywords(), action === 'accept' ? load() : Promise.resolve()]);
    } finally {
      setKwBusy(null);
    }
  };

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      setData(await apiClient<RoutingOverview>('/tickets/routing/overview'));
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Could not load routing settings.');
    }
  }, []);

  useEffect(() => {
    void load();
    void loadKeywords();
  }, [load, loadKeywords]);

  const runTest = async (sample?: string) => {
    const value = (sample ?? text).trim();
    if (!value) return;
    if (sample) setText(sample);
    setTesting(true);
    setTestError(null);
    try {
      setResult(
        await apiClient<PreviewResult>('/tickets/routing/preview', {
          method: 'POST',
          body: JSON.stringify({ text: value }),
        }),
      );
    } catch (err) {
      setResult(null);
      setTestError(err instanceof Error ? err.message : 'Test failed.');
    } finally {
      setTesting(false);
    }
  };

  if (loadError) {
    return (
      <div className="p-4 rounded-xl border border-red-200 bg-red-50 text-sm text-red-700 flex items-center justify-between">
        <span>{loadError}</span>
        <Button variant="outline" size="sm" onClick={() => void load()}>
          Try again
        </Button>
      </div>
    );
  }
  if (!data) {
    return (
      <div className="flex items-center gap-2 text-sm text-slate-500 p-6">
        <Loader2 className="w-4 h-4 animate-spin" /> Loading routing settings…
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* ── Test a ticket ── */}
      <Card className="border border-slate-200/80 shadow-xs">
        <CardHeader className="pb-3 border-b border-slate-100">
          <div className="flex items-center gap-2">
            <Play className="w-4 h-4 text-orange-600" />
            <CardTitle className="text-sm font-bold">Test a ticket</CardTitle>
          </div>
          <p className="text-xs text-slate-500 mt-0.5">
            Type what a customer might write. Kalpak runs its real routing on it and shows where the ticket would go.
            Nothing is saved and nobody is notified.
          </p>
        </CardHeader>
        <CardContent className="pt-4 space-y-3">
          <textarea
            value={text}
            onChange={(e) => setText(e.target.value)}
            maxLength={2000}
            rows={3}
            placeholder="e.g. VFD-200 tripping again, line stopped"
            className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-orange-500 focus:ring-2 focus:ring-orange-100"
          />
          <div className="flex flex-wrap items-center gap-2">
            <Button onClick={() => void runTest()} disabled={testing || !text.trim()}>
              {testing ? <Loader2 className="w-4 h-4 animate-spin mr-1" /> : <Play className="w-4 h-4 mr-1" />}
              Test
            </Button>
            <span className="text-xs text-slate-400 ml-2">Try:</span>
            {EXAMPLES.map((ex) => (
              <button
                key={ex}
                type="button"
                onClick={() => void runTest(ex)}
                className="text-xs px-2 py-1 rounded-full border border-slate-200 text-slate-600 hover:bg-slate-50"
              >
                {ex}
              </button>
            ))}
          </div>

          {testError && <p className="text-sm text-red-600">{testError}</p>}

          {result && (
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3 pt-2">
              <div className="rounded-xl border border-slate-200 p-3">
                <p className="text-[11px] font-semibold uppercase text-slate-400 mb-1">Department</p>
                {result.department ? (
                  <p className="font-bold text-slate-900">{result.department.name}</p>
                ) : (
                  <p className="font-bold text-red-700">No department</p>
                )}
                <p className="text-xs text-slate-500 mt-1">
                  {result.reason
                    ? `Why: ${result.reason}`
                    : 'Nothing matched and no default department is set, so admins would be asked to route it.'}
                </p>
                {result.department && (
                  <p className="text-xs mt-2">
                    <span className={`font-bold px-2 py-0.5 rounded ${confidenceStyle(result.confidence)}`}>
                      {result.confidence}% sure
                    </span>
                    {result.methodLabel && <span className="text-slate-500 ml-2">{result.methodLabel}</span>}
                  </p>
                )}
              </div>
              <div className="rounded-xl border border-slate-200 p-3">
                <p className="text-[11px] font-semibold uppercase text-slate-400 mb-1">Priority & deadline</p>
                <span className={`inline-block text-xs font-bold px-2 py-0.5 rounded border ${PRIORITY_STYLE[result.priority]}`}>
                  {title(result.priority)}
                </span>
                <span className="text-sm font-semibold text-slate-800 ml-2">fix within {hrs(result.deadlineHours)}</span>
                <p className="text-xs text-slate-500 mt-1">Why: {result.priorityReason}.</p>
                <p className="text-xs text-slate-500">
                  If overdue: head alerted after {hrs(result.headAfterHours)}, admins after {hrs(result.adminsAfterHours)}.
                </p>
              </div>
              <div className="rounded-xl border border-slate-200 p-3">
                <p className="text-[11px] font-semibold uppercase text-slate-400 mb-1">Assigned to</p>
                <p className="font-bold text-slate-900">
                  {result.assignee ? result.assignee.name : result.decision === 'NONE' ? 'Nobody yet' : 'Department head decides'}
                </p>
                <span
                  className={`inline-block text-[10px] font-bold px-2 py-0.5 rounded mt-1 ${
                    result.decision === 'AUTO' ? 'bg-emerald-100 text-emerald-800' : 'bg-slate-100 text-slate-700'
                  }`}
                >
                  {result.decision === 'AUTO' ? 'AUTOMATIC' : result.decision === 'HEAD' ? 'HEAD REVIEWS' : 'ADMINS ROUTE'}
                </span>
                <p className="text-xs text-slate-500 mt-1">{result.assignmentNote}</p>
              </div>
              {result.ai && (
                <div className="md:col-span-3 rounded-xl border border-violet-200 bg-violet-50/50 p-3 text-xs text-violet-900 flex items-start gap-2">
                  <Bot className="w-4 h-4 shrink-0" />
                  <span>{result.ai.note ?? `AI skipped: ${result.ai.error}`}</span>
                </div>
              )}
            </div>
          )}
        </CardContent>
      </Card>

      {/* ── How assignment works ── */}
      <Card className="border border-slate-200/80 shadow-xs">
        <CardHeader className="pb-3 border-b border-slate-100 flex flex-row items-center justify-between">
          <div className="flex items-center gap-2">
            <Settings2 className="w-4 h-4 text-orange-600" />
            <CardTitle className="text-sm font-bold">Assignment and deadlines</CardTitle>
          </div>
          <Link href="/dashboard/settings" className="text-xs font-semibold text-orange-600 hover:underline flex items-center gap-1">
            Change in Settings <ArrowRight className="w-3 h-3" />
          </Link>
        </CardHeader>
        <CardContent className="pt-4 space-y-4 text-sm">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <Info label="Automatic routing" value={data.autoRouting ? 'On — department and priority picked from what the customer writes' : 'Off — every ticket goes to the default department'} />
            <Info label="Default department (when nothing matches)" value={data.defaultDepartmentName ?? 'Not set — admins are alerted to route by hand'} />
            <Info label="Who assigns" value={STRATEGY_LABEL[data.strategy] ?? data.strategy} />
            <Info label="Limits" value={`Up to ${data.maxOpenTicketsPerAgent} open tickets per technician; reassigned if not accepted in ${data.acceptTimeoutMinutes} min`} />
            <Info
              label="Repeat customers"
              value={data.preferPreviousTechnician ? 'Prefer the technician who served the same machine or customer before' : 'Off — no preference'}
            />
            <Info
              label="AI help for unclear tickets"
              value={
                data.ai.enabled
                  ? `On — ${data.ai.provider === 'GROQ' ? 'Groq' : 'Gemini'}, asked when the rules are below 50% sure${data.ai.trust ? '; very sure answers are trusted' : '; suggestions only'}`
                  : `Off — ${data.ai.reason ?? 'not set up'}`
              }
            />
          </div>
          {data.strategy === 'HYBRID' && (
            <div className="p-3 rounded-lg bg-emerald-50 border border-emerald-100 text-xs text-emerald-900 space-y-1">
              <p className="font-semibold">Hybrid rules</p>
              <p>Assigned automatically when the department is at least {data.hybrid.minConfidence}% sure; otherwise the head decides.</p>
              <p>Critical tickets: {CRITICAL_LABEL[data.hybrid.criticalMode]}.</p>
              {data.hybrid.holdContract && <p>Customers with a service contract: head decides.</p>}
              {data.hybrid.holdReopened && <p>Tickets reopened twice or more: head decides.</p>}
            </div>
          )}
          {data.autoAssignmentBlockedByPlan && (
            <div className="flex items-start gap-2 p-3 rounded-lg bg-amber-50 border border-amber-200 text-xs text-amber-800">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>
                Settings ask for automatic assignment, but your plan does not include it, so the department head assigns tickets.{' '}
                <Link href="/dashboard/subscription" className="font-semibold underline">See plans</Link>
              </span>
            </div>
          )}
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="text-left text-slate-500 border-b border-slate-100">
                  <th className="py-2 pr-3 font-semibold">Priority</th>
                  <th className="py-2 pr-3 font-semibold">Fix within</th>
                  <th className="py-2 pr-3 font-semibold">If overdue, head alerted after</th>
                  <th className="py-2 font-semibold">Admins alerted after</th>
                </tr>
              </thead>
              <tbody>
                {data.deadlines.map((d) => (
                  <tr key={d.priority} className="border-b border-slate-50">
                    <td className="py-2 pr-3">
                      <span className={`text-[11px] font-bold px-2 py-0.5 rounded border ${PRIORITY_STYLE[d.priority]}`}>{title(d.priority)}</span>
                    </td>
                    <td className="py-2 pr-3 font-semibold text-slate-800">{hrs(d.hours)}</td>
                    <td className="py-2 pr-3 text-slate-600">{hrs(d.headAfterHours)}</td>
                    <td className="py-2 text-slate-600">{hrs(d.adminsAfterHours)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {!data.escalationEnabled && <p className="text-xs text-slate-500 mt-2">Escalation is off: only the assigned technician is reminded.</p>}
          </div>
        </CardContent>
      </Card>

      {/* ── Learned keywords ── */}
      <Card className="border border-slate-200/80 shadow-xs">
        <CardHeader className="pb-3 border-b border-slate-100">
          <div className="flex items-center gap-2">
            <Lightbulb className="w-4 h-4 text-orange-600" />
            <CardTitle className="text-sm font-bold">Keywords learned from corrections</CardTitle>
          </div>
          <p className="text-xs text-slate-500 mt-0.5">
            When people move automatically routed tickets to another department, Kalpak looks for words those tickets
            share. A word seen in 3 or more moved tickets is suggested here. Nothing changes until you add it.
          </p>
        </CardHeader>
        <CardContent className="pt-4">
          {!kw ? (
            <p className="text-xs text-slate-400">Loading…</p>
          ) : kw.suggestions.length === 0 ? (
            <p className="text-xs text-slate-500">
              No suggestions yet ({kw.corrections} corrected ticket{kw.corrections === 1 ? '' : 's'} in the last 6 months).
            </p>
          ) : (
            <div className="space-y-2">
              {kw.suggestions.map((sg) => {
                const id = `${sg.departmentId}:${sg.keyword}`;
                return (
                  <div key={id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 px-3 py-2 text-xs">
                    <span>
                      Add <strong className="px-1.5 py-0.5 rounded bg-orange-50 border border-orange-100 text-orange-800">{sg.keyword}</strong> to{' '}
                      <strong>{sg.departmentName}</strong>
                      <span className="text-slate-500"> — in {sg.tickets} tickets moved there</span>
                      {sg.alsoKeywordOf && <span className="text-amber-700"> (also a keyword of {sg.alsoKeywordOf}; consider removing it there)</span>}
                    </span>
                    <span className="flex gap-1.5">
                      <Button size="sm" disabled={kwBusy !== null} onClick={() => void actOnKeyword('accept', sg.departmentId, sg.keyword)}>
                        <Check className="w-3 h-3 mr-1" /> Add
                      </Button>
                      <Button size="sm" variant="outline" disabled={kwBusy !== null} onClick={() => void actOnKeyword('dismiss', sg.departmentId, sg.keyword)}>
                        <X className="w-3 h-3 mr-1" /> Dismiss
                      </Button>
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </CardContent>
      </Card>

      {/* ── How the department is chosen ── */}
      <Card className="border border-slate-200/80 shadow-xs">
        <CardHeader className="pb-3 border-b border-slate-100">
          <div className="flex items-center gap-2">
            <Route className="w-4 h-4 text-orange-600" />
            <CardTitle className="text-sm font-bold">How the department is chosen</CardTitle>
          </div>
          <p className="text-xs text-slate-500 mt-0.5">The first check that matches decides. Whole words only, so “fire” does not match “firewall”.</p>
        </CardHeader>
        <CardContent className="pt-4">
          <ol className="text-xs text-slate-600 space-y-1 list-decimal pl-5">
            <li>The product or registered machine on the ticket belongs to a department.</li>
            <li>The text names one of your products by name or model number.</li>
            <li>The text contains a department’s keywords (most matches wins).</li>
            <li>The text names a department.</li>
            <li>Built-in words (IT, electrical, mechanical …) matched to a department with that code.</li>
            <li>If still unsure (below 50%) and AI help is on: the company&rsquo;s AI suggests a department (also in Hindi, Marathi, Hinglish).</li>
            <li>Otherwise the default department.</li>
          </ol>
        </CardContent>
      </Card>

      {/* ── Departments ── */}
      <Card className="border border-slate-200/80 shadow-xs">
        <CardHeader className="pb-3 border-b border-slate-100 flex flex-row items-center justify-between">
          <div className="flex items-center gap-2">
            <Building2 className="w-4 h-4 text-orange-600" />
            <CardTitle className="text-sm font-bold">What each department receives</CardTitle>
          </div>
          <div className="flex gap-3">
            <Link href="/dashboard/departments" className="text-xs font-semibold text-orange-600 hover:underline flex items-center gap-1">
              Edit keywords <ArrowRight className="w-3 h-3" />
            </Link>
            <Link href="/dashboard/products" className="text-xs font-semibold text-orange-600 hover:underline flex items-center gap-1">
              Edit products <ArrowRight className="w-3 h-3" />
            </Link>
          </div>
        </CardHeader>
        <CardContent className="pt-4">
          {data.departments.length === 0 ? (
            <p className="text-sm text-slate-500">
              No active departments yet. <Link href="/dashboard/departments" className="text-orange-600 font-semibold">Add a department</Link> so tickets can be routed.
            </p>
          ) : (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
              {data.departments.map((d) => (
                <div key={d.id} className="rounded-xl border border-slate-200 p-3 space-y-2">
                  <div className="flex items-center justify-between">
                    <p className="font-bold text-slate-900 text-sm">
                      {d.name} <span className="text-[10px] font-mono text-slate-400 ml-1">{d.code}</span>
                    </p>
                    <span className="text-[11px] text-slate-500 flex items-center gap-1">
                      <Users className="w-3 h-3" /> {d.availableTechnicians}/{d.technicians} technicians available
                    </span>
                  </div>
                  <p className="text-xs text-slate-500">Head: {d.headName ?? 'not set'}</p>
                  <Chips icon={<Tag className="w-3 h-3" />} label="Keywords" items={d.keywords} empty="No keywords — add some so tickets find this department" />
                  <Chips
                    icon={<Package className="w-3 h-3" />}
                    label="Products"
                    items={d.products.map((p) => (p.modelNumber ? `${p.name} (${p.modelNumber})` : p.name))}
                    empty="No products linked"
                  />
                </div>
              ))}
            </div>
          )}
          <p className="text-[11px] text-slate-400 mt-3 flex items-center gap-1">
            <Clock className="w-3 h-3" /> Every routing and assignment decision is also written on the ticket as an internal note, with its reason.
          </p>
        </CardContent>
      </Card>
    </div>
  );
}

function Info({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg bg-slate-50 border border-slate-100 p-3">
      <p className="text-[11px] font-semibold uppercase text-slate-400">{label}</p>
      <p className="text-sm text-slate-800 mt-0.5">{value}</p>
    </div>
  );
}

function Chips({ icon, label, items, empty }: { icon: React.ReactNode; label: string; items: string[]; empty: string }) {
  const shown = items.slice(0, 12);
  return (
    <div className="text-xs">
      <span className="text-slate-500 flex items-center gap-1 mb-1">
        {icon} {label}
      </span>
      {items.length === 0 ? (
        <span className="text-amber-700">{empty}</span>
      ) : (
        <div className="flex flex-wrap gap-1">
          {shown.map((k) => (
            <span key={k} className="px-2 py-0.5 rounded-full bg-orange-50 border border-orange-100 text-orange-800">
              {k}
            </span>
          ))}
          {items.length > shown.length && <span className="text-slate-400">+{items.length - shown.length} more</span>}
        </div>
      )}
    </div>
  );
}
