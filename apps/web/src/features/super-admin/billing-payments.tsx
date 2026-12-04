'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Download,
  FileText,
  IndianRupee,
  Loader2,
  Printer,
  RefreshCw,
  Search,
  XCircle,
} from 'lucide-react';
import { apiClient } from '@/lib/api-client';
import { Dialog } from '@/components/ui/dialog';

type PayStatus = 'PAID' | 'FAILED' | 'NOT_FINISHED' | 'PROCESSING' | 'REFUNDED';

interface PaymentRow {
  id: string;
  createdAt: string;
  company: { id: string; name: string; slug: string };
  paidBy: { name: string; email: string } | null;
  plan: string;
  planName: string;
  billingCycle: 'MONTHLY' | 'ANNUAL';
  amount: number;
  baseAmount: number | null;
  gstAmount: number | null;
  change: string | null;
  orderId: string;
  paymentId: string | null;
  status: PayStatus;
  failureReason: string | null;
}

interface ListResponse {
  summary: { collected: number; paid: number; failed: number; notFinished: number; processing: number; refunded: number };
  total: number;
  items: PaymentRow[];
}

interface Invoice {
  invoiceNumber: string;
  orderId: string;
  paymentId: string | null;
  paymentDate: string;
  planName: string;
  billingCycle: string;
  baseAmount: number;
  cgstAmount: number;
  sgstAmount: number;
  totalAmount: number;
  sacCode: string;
  seller: { companyName: string; gstin: string; address: string; supportEmail: string; website: string };
  buyer: { companyName: string; contactName: string; contactEmail: string; gstin: string; address: any };
}

interface PaymentDetail extends PaymentRow {
  updatedAt: string;
  paidBy: { name: string; email: string; phone?: string | null } | null;
  change: any;
  gstin: string | null;
  billingAddress: Record<string, string | undefined> | null;
  paymentMethod: string | null;
  subscription: { status: string; startsAt: string; endsAt: string } | null;
  invoice: Invoice | null;
}

const PERIODS = [
  { key: 'THIS_MONTH', label: 'This month' },
  { key: 'LAST_MONTH', label: 'Last month' },
  { key: 'LAST_90', label: 'Last 3 months' },
  { key: 'THIS_YEAR', label: 'This year' },
  { key: 'ALL', label: 'All time' },
] as const;
type PeriodKey = (typeof PERIODS)[number]['key'];

const STATUS_FILTERS: { key: '' | PayStatus; label: string }[] = [
  { key: '', label: 'All statuses' },
  { key: 'PAID', label: 'Paid' },
  { key: 'FAILED', label: 'Failed' },
  { key: 'NOT_FINISHED', label: 'Not finished' },
  { key: 'PROCESSING', label: 'Processing' },
  { key: 'REFUNDED', label: 'Refunded' },
];

const STATUS_UI: Record<PayStatus, { label: string; cls: string; icon: React.ComponentType<{ className?: string }> }> = {
  PAID: { label: 'Paid', cls: 'bg-emerald-50 text-emerald-700 border-emerald-200', icon: CheckCircle2 },
  FAILED: { label: 'Failed', cls: 'bg-rose-50 text-rose-700 border-rose-200', icon: XCircle },
  NOT_FINISHED: { label: 'Not finished', cls: 'bg-amber-50 text-amber-700 border-amber-200', icon: Clock },
  PROCESSING: { label: 'Processing', cls: 'bg-sky-50 text-sky-700 border-sky-200', icon: Loader2 },
  REFUNDED: { label: 'Refunded', cls: 'bg-slate-100 text-slate-700 border-slate-200', icon: RefreshCw },
};

const CHANGE_TEXT: Record<string, string> = {
  NEW: 'New plan',
  UPGRADE: 'Upgrade',
  RENEWAL: 'Renewal',
  DOWNGRADE: 'Switch to another plan',
};

const inr = (n: number | null | undefined) =>
  new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 }).format(Number(n) || 0);
const day = (iso: string | null | undefined) =>
  iso ? new Date(iso).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : '—';
const dayTime = (iso: string) =>
  new Date(iso).toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });

function periodRange(key: PeriodKey): { from?: string; to?: string } {
  const now = new Date();
  if (key === 'THIS_MONTH') return { from: new Date(now.getFullYear(), now.getMonth(), 1).toISOString() };
  if (key === 'LAST_MONTH') {
    return {
      from: new Date(now.getFullYear(), now.getMonth() - 1, 1).toISOString(),
      to: new Date(new Date(now.getFullYear(), now.getMonth(), 1).getTime() - 1).toISOString(),
    };
  }
  if (key === 'LAST_90') return { from: new Date(now.getTime() - 90 * 86_400_000).toISOString() };
  if (key === 'THIS_YEAR') return { from: new Date(now.getFullYear(), 0, 1).toISOString() };
  return {};
}

function StatusPill({ status }: { status: PayStatus }) {
  const ui = STATUS_UI[status];
  const Icon = ui.icon;
  return (
    <span className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-bold ${ui.cls}`}>
      <Icon className="h-3 w-3" />
      {ui.label}
    </span>
  );
}

/** CSV cell: quoted, and never read as a formula by Excel (cells starting with = + - @). */
function csvCell(v: unknown): string {
  let s = v === null || v === undefined ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}

const esc = (v: unknown) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** Opens the invoice alone in a new window, ready to print or save as PDF. */
function printInvoice(inv: Invoice) {
  const w = window.open('', '_blank', 'width=820,height=1000');
  if (!w) return;
  const addr = inv.buyer.address
    ? [inv.buyer.address.street, inv.buyer.address.city, inv.buyer.address.state, inv.buyer.address.pincode].filter(Boolean).join(', ')
    : '';
  w.document.write(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>${esc(inv.invoiceNumber)}</title>
<style>
body{font-family:Arial,Helvetica,sans-serif;color:#0f172a;margin:40px;font-size:13px}
h1{font-size:18px;margin:0}.muted{color:#64748b}.row{display:flex;justify-content:space-between;gap:24px}
table{width:100%;border-collapse:collapse;margin-top:20px}th,td{border:1px solid #e2e8f0;padding:8px;text-align:left}
th{background:#f8fafc;font-size:11px;text-transform:uppercase;color:#64748b}.r{text-align:right}
.box{border:1px solid #e2e8f0;border-radius:8px;padding:12px;margin-top:20px}.total{font-weight:bold;font-size:15px}
</style></head><body>
<div class="row"><div><h1>${esc(inv.seller.companyName)}</h1>
<div class="muted">GSTIN: ${esc(inv.seller.gstin)}</div><div class="muted">${esc(inv.seller.address)}</div>
<div class="muted">${esc(inv.seller.supportEmail)} · ${esc(inv.seller.website)}</div></div>
<div class="r"><strong>TAX INVOICE</strong><div>${esc(inv.invoiceNumber)}</div>
<div class="muted">Date: ${esc(day(inv.paymentDate))}</div><div class="muted">SAC: ${esc(inv.sacCode)}</div></div></div>
<div class="box"><div class="muted">Billed to</div><strong>${esc(inv.buyer.companyName)}</strong>
<div>${esc(inv.buyer.contactName)} (${esc(inv.buyer.contactEmail)})</div>
${addr ? `<div>${esc(addr)}</div>` : ''}<div>GSTIN: ${esc(inv.buyer.gstin)}</div></div>
<table><thead><tr><th>Description</th><th>Billing</th><th class="r">Taxable amount</th></tr></thead>
<tbody><tr><td>${esc(inv.planName)} subscription</td><td>${inv.billingCycle === 'ANNUAL' ? 'Yearly' : 'Monthly'}</td>
<td class="r">${esc(inr(inv.baseAmount))}</td></tr></tbody></table>
<table><tbody>
<tr><td>CGST (9%)</td><td class="r">${esc(inr(inv.cgstAmount))}</td></tr>
<tr><td>SGST (9%)</td><td class="r">${esc(inr(inv.sgstAmount))}</td></tr>
<tr><td class="total">Total paid</td><td class="r total">${esc(inr(inv.totalAmount))}</td></tr>
</tbody></table>
<p class="muted" style="margin-top:20px">Razorpay order: ${esc(inv.orderId)} · Payment: ${esc(inv.paymentId || '—')}</p>
<script>window.onload=function(){window.print()}</script>
</body></html>`);
  w.document.close();
}

export function BillingPayments() {
  const [period, setPeriod] = useState<PeriodKey>('THIS_MONTH');
  const [status, setStatus] = useState<'' | PayStatus>('');
  const [searchInput, setSearchInput] = useState('');
  const [search, setSearch] = useState('');
  const [data, setData] = useState<ListResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);

  const [detailId, setDetailId] = useState<string | null>(null);
  const [detail, setDetail] = useState<PaymentDetail | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);

  // Search waits until typing stops
  useEffect(() => {
    const t = setTimeout(() => setSearch(searchInput.trim()), 350);
    return () => clearTimeout(t);
  }, [searchInput]);

  const query = useCallback(
    (limit: number) => {
      const p = new URLSearchParams();
      const range = periodRange(period);
      if (range.from) p.set('from', range.from);
      if (range.to) p.set('to', range.to);
      if (status) p.set('status', status);
      if (search) p.set('search', search);
      p.set('limit', String(limit));
      return `/payments/admin/transactions?${p.toString()}`;
    },
    [period, status, search],
  );

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setData(await apiClient<ListResponse>(query(200)));
    } catch (err: any) {
      setError(err?.message || 'Could not load payments.');
    } finally {
      setLoading(false);
    }
  }, [query]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!detailId) return;
    let alive = true;
    setDetail(null);
    setDetailError(null);
    apiClient<PaymentDetail>(`/payments/admin/transactions/${detailId}`)
      .then((d) => alive && setDetail(d))
      .catch((err: any) => alive && setDetailError(err?.message || 'Could not load this payment.'));
    return () => {
      alive = false;
    };
  }, [detailId]);

  const exportCsv = async () => {
    setExporting(true);
    try {
      const all = await apiClient<ListResponse>(query(1000));
      const header = ['Date', 'Company', 'Plan', 'Billing', 'Type', 'Base amount', 'GST', 'Total', 'Status', 'Failure reason', 'Paid by', 'Razorpay order', 'Razorpay payment'];
      const lines = all.items.map((r) =>
        [
          dayTime(r.createdAt),
          r.company.name,
          r.planName,
          r.billingCycle === 'ANNUAL' ? 'Yearly' : 'Monthly',
          r.change ? CHANGE_TEXT[r.change] ?? r.change : '',
          r.baseAmount ?? '',
          r.gstAmount ?? '',
          r.amount,
          STATUS_UI[r.status].label,
          r.failureReason ?? '',
          r.paidBy?.email ?? '',
          r.orderId,
          r.paymentId ?? '',
        ]
          .map(csvCell)
          .join(','),
      );
      const blob = new Blob(['﻿' + [header.map(csvCell).join(','), ...lines].join('\r\n')], { type: 'text/csv;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `kalpak-payments-${new Date().toISOString().slice(0, 10)}.csv`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err: any) {
      setError(err?.message || 'Could not download the list.');
    } finally {
      setExporting(false);
    }
  };

  const periodLabel = useMemo(() => PERIODS.find((p) => p.key === period)?.label ?? '', [period]);
  const s = data?.summary;

  const cards = [
    { label: `Collected · ${periodLabel.toLowerCase()}`, value: inr(s?.collected), hint: 'Paid payments, GST included', icon: IndianRupee, cls: 'text-emerald-600 bg-emerald-50' },
    { label: 'Paid payments', value: String(s?.paid ?? 0), hint: 'Plan switched on or scheduled', icon: CheckCircle2, cls: 'text-emerald-600 bg-emerald-50' },
    { label: 'Failed payments', value: String(s?.failed ?? 0), hint: 'Declined or cancelled at Razorpay', icon: XCircle, cls: 'text-rose-600 bg-rose-50' },
    { label: 'Not finished', value: String(s?.notFinished ?? 0), hint: 'Opened checkout but did not pay', icon: Clock, cls: 'text-amber-600 bg-amber-50' },
  ];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-xl font-extrabold text-slate-900">Billing &amp; Payments</h2>
          <p className="text-xs text-slate-500">All payments made by companies through Razorpay. Click a payment to see its details.</p>
        </div>
        <button
          type="button"
          onClick={() => void load()}
          className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          Refresh
        </button>
      </div>

      {/* Totals */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {cards.map((c) => (
          <div key={c.label} className="rounded-2xl border border-slate-200 bg-white p-5 shadow-xs">
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold text-slate-500">{c.label}</span>
              <span className={`rounded-lg p-1.5 ${c.cls}`}>
                <c.icon className="h-4 w-4" />
              </span>
            </div>
            <div className="mt-2 text-2xl font-black text-slate-900">{loading && !data ? '…' : c.value}</div>
            <p className="mt-1 text-[11px] text-slate-500">{c.hint}</p>
          </div>
        ))}
      </div>

      {/* Filters */}
      <div className="flex flex-wrap items-center gap-3">
        <div className="relative min-w-[220px] flex-1">
          <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
          <input
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            placeholder="Search company, email or Razorpay ID…"
            className="h-10 w-full rounded-xl border border-slate-200 bg-white pl-9 pr-3 text-sm focus:outline-none focus:ring-2 focus:ring-orange-500"
          />
        </div>
        <select
          value={status}
          onChange={(e) => setStatus(e.target.value as '' | PayStatus)}
          className="h-10 rounded-xl border border-slate-200 bg-white px-3 text-sm font-semibold text-slate-700"
        >
          {STATUS_FILTERS.map((f) => (
            <option key={f.key} value={f.key}>
              {f.label}
            </option>
          ))}
        </select>
        <select
          value={period}
          onChange={(e) => setPeriod(e.target.value as PeriodKey)}
          className="h-10 rounded-xl border border-slate-200 bg-white px-3 text-sm font-semibold text-slate-700"
        >
          {PERIODS.map((p) => (
            <option key={p.key} value={p.key}>
              {p.label}
            </option>
          ))}
        </select>
        <button
          type="button"
          onClick={() => void exportCsv()}
          disabled={exporting || !data?.items.length}
          className="inline-flex h-10 items-center gap-1.5 rounded-xl bg-slate-900 px-4 text-sm font-bold text-white hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {exporting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
          Download CSV
        </button>
      </div>

      {error && (
        <div className="flex items-center gap-2 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800">
          <AlertTriangle className="h-4 w-4" />
          {error}
        </div>
      )}

      {/* Table */}
      <div className="overflow-hidden rounded-3xl border border-slate-200 bg-white shadow-xs">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[860px] text-left text-sm">
            <thead className="border-b border-slate-200 bg-slate-50 text-[11px] font-black uppercase tracking-wider text-slate-500">
              <tr>
                <th className="px-4 py-3">Date</th>
                <th className="px-4 py-3">Company</th>
                <th className="px-4 py-3">Plan</th>
                <th className="px-4 py-3 text-right">Amount (incl. GST)</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3 text-right">Invoice</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {loading && !data && (
                <tr>
                  <td colSpan={6} className="px-4 py-10 text-center text-slate-500">
                    <Loader2 className="mx-auto h-5 w-5 animate-spin" />
                  </td>
                </tr>
              )}
              {data && data.items.length === 0 && (
                <tr>
                  <td colSpan={6} className="px-4 py-10 text-center text-sm text-slate-500">
                    No payments {search || status ? 'match these filters' : `in ${periodLabel.toLowerCase()}`}.
                  </td>
                </tr>
              )}
              {data?.items.map((r) => (
                <tr key={r.id} onClick={() => setDetailId(r.id)} className="cursor-pointer hover:bg-orange-50/40">
                  <td className="whitespace-nowrap px-4 py-3 text-slate-600">{day(r.createdAt)}</td>
                  <td className="px-4 py-3">
                    <div className="font-bold text-slate-900">{r.company.name}</div>
                    <div className="text-[11px] text-slate-500">{r.paidBy?.email ?? r.company.slug}</div>
                  </td>
                  <td className="px-4 py-3">
                    <div className="font-semibold text-slate-800">{r.planName}</div>
                    <div className="text-[11px] text-slate-500">
                      {r.billingCycle === 'ANNUAL' ? 'Yearly' : 'Monthly'}
                      {r.change ? ` · ${CHANGE_TEXT[r.change] ?? r.change}` : ''}
                    </div>
                  </td>
                  <td className="whitespace-nowrap px-4 py-3 text-right font-mono font-bold text-slate-900">{inr(r.amount)}</td>
                  <td className="px-4 py-3">
                    <StatusPill status={r.status} />
                    {r.failureReason && <div className="mt-1 max-w-[220px] truncate text-[11px] text-rose-600">{r.failureReason}</div>}
                  </td>
                  <td className="px-4 py-3 text-right">
                    {r.status === 'PAID' ? (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setDetailId(r.id);
                        }}
                        className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1 text-xs font-bold text-slate-700 hover:bg-slate-50"
                      >
                        <FileText className="h-3.5 w-3.5" />
                        Invoice
                      </button>
                    ) : (
                      <span className="text-xs text-slate-400">—</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {data && data.total > data.items.length && (
          <div className="border-t border-slate-100 px-4 py-3 text-xs text-slate-500">
            Showing the newest {data.items.length} of {data.total}. Narrow the filters, or download the CSV (up to 1,000).
          </div>
        )}
      </div>

      {/* Details */}
      <Dialog isOpen={!!detailId} onClose={() => setDetailId(null)} title="Payment details">
        {detailError && <p className="text-sm text-rose-700">{detailError}</p>}
        {!detail && !detailError && (
          <div className="py-8 text-center">
            <Loader2 className="mx-auto h-5 w-5 animate-spin text-slate-400" />
          </div>
        )}
        {detail && (
          <div className="space-y-4 text-sm">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <div className="text-lg font-black text-slate-900">{inr(detail.amount)}</div>
                <div className="text-xs text-slate-500">{dayTime(detail.createdAt)}</div>
              </div>
              <StatusPill status={detail.status} />
            </div>

            {detail.failureReason && (
              <div className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800">
                <strong>Why it failed:</strong> {detail.failureReason}
              </div>
            )}
            {detail.status === 'NOT_FINISHED' && (
              <div className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                The company opened Razorpay checkout but did not complete the payment. Nothing was charged.
              </div>
            )}

            <dl className="grid grid-cols-1 gap-x-6 gap-y-3 rounded-xl border border-slate-200 p-4 text-xs sm:grid-cols-2">
              <div>
                <dt className="text-slate-500">Company</dt>
                <dd className="font-bold text-slate-900">{detail.company.name}</dd>
              </div>
              <div>
                <dt className="text-slate-500">Paid by</dt>
                <dd className="font-semibold text-slate-800">
                  {detail.paidBy ? `${detail.paidBy.name} (${detail.paidBy.email})` : '—'}
                </dd>
              </div>
              <div>
                <dt className="text-slate-500">Plan</dt>
                <dd className="font-semibold text-slate-800">
                  {detail.planName} · {detail.billingCycle === 'ANNUAL' ? 'Yearly' : 'Monthly'}
                </dd>
              </div>
              <div>
                <dt className="text-slate-500">What it did</dt>
                <dd className="font-semibold text-slate-800">
                  {detail.change?.type ? CHANGE_TEXT[detail.change.type] ?? detail.change.type : '—'}
                  {detail.change?.credit ? ` (credit ${inr(detail.change.credit)})` : ''}
                </dd>
              </div>
              <div>
                <dt className="text-slate-500">Amount</dt>
                <dd className="font-semibold text-slate-800">
                  {detail.baseAmount !== null ? `${inr(detail.baseAmount)} + GST ${inr(detail.gstAmount)}` : inr(detail.amount)}
                </dd>
              </div>
              <div>
                <dt className="text-slate-500">Plan period</dt>
                <dd className="font-semibold text-slate-800">
                  {detail.subscription && detail.status === 'PAID'
                    ? `${day(detail.subscription.startsAt)} → ${day(detail.subscription.endsAt)}${
                        detail.subscription.status === 'SCHEDULED' ? ' (starts later)' : ''
                      }`
                    : '—'}
                </dd>
              </div>
              <div>
                <dt className="text-slate-500">GSTIN</dt>
                <dd className="font-mono text-slate-800">{detail.gstin || 'Not given'}</dd>
              </div>
              <div>
                <dt className="text-slate-500">Billing address</dt>
                <dd className="text-slate-800">
                  {detail.billingAddress
                    ? [detail.billingAddress.street, detail.billingAddress.city, detail.billingAddress.state, detail.billingAddress.pincode]
                        .filter(Boolean)
                        .join(', ') || '—'
                    : '—'}
                </dd>
              </div>
              <div>
                <dt className="text-slate-500">Razorpay order ID</dt>
                <dd className="break-all font-mono text-slate-800">{detail.orderId}</dd>
              </div>
              <div>
                <dt className="text-slate-500">Razorpay payment ID</dt>
                <dd className="break-all font-mono text-slate-800">{detail.paymentId || '—'}</dd>
              </div>
            </dl>

            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setDetailId(null)}
                className="rounded-xl border border-slate-200 px-4 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50"
              >
                Close
              </button>
              {detail.invoice && (
                <button
                  type="button"
                  onClick={() => printInvoice(detail.invoice!)}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-slate-900 px-4 py-2 text-xs font-bold text-white hover:bg-slate-800"
                >
                  <Printer className="h-3.5 w-3.5" />
                  Invoice · Print / Save PDF
                </button>
              )}
            </div>
          </div>
        )}
      </Dialog>
    </div>
  );
}
