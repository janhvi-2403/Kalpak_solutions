'use client';

import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import { apiClient } from '@/lib/api-client';

export type FeatureKey =
  | 'autoAssignment'
  | 'workloadBalancing'
  | 'employeeOnBehalf'
  | 'ticketAgingAlerts'
  | 'whatsappNotifications'
  | 'advancedReports'
  | 'customSla'
  | 'bulkImport'
  | 'bulkImportExport'
  | 'chatbot'
  | 'aiChatbot'
  | 'aiRouting';

export interface FeatureCatalogItem {
  key: FeatureKey;
  label: string;
  minPlan: string;
  minPlanName: string;
  enabled: boolean;
  overridden: boolean;
}

export interface Entitlements {
  /** Built-in plan it is filed under (STARTER, PROFESSIONAL, ENTERPRISE) */
  plan: string;
  /** The company's own plan code (custom plans keep theirs) */
  planCode?: string;
  planName: string;
  /** Plan limits; null = unlimited */
  limits?: { maxUsers: number | null; maxDepartments: number | null; maxTicketsMonthly: number | null; aiCallsMonthly?: number | null };
  /** End of the free trial (trial companies only) */
  trialEndsAt?: string | null;
  source: 'SUBSCRIPTION' | 'GRACE' | 'TRIAL' | 'EXPIRED' | 'NONE';
  /** FULL, GRACE (plan ended, renew soon) or BLOCKED (read-only until a plan is bought) */
  access?: 'FULL' | 'GRACE' | 'BLOCKED';
  graceEndsAt?: string | null;
  /** Custom company: set up by Kalpak with its own features and limits, no plan to buy */
  custom?: boolean;
  /** USED_BEFORE when this business already had its free trial */
  trialDenied?: string | null;
  /** The plan's own limits, before the Super Admin's change for this company */
  planLimits?: { maxUsers: number | null; maxDepartments: number | null; maxTicketsMonthly: number | null; aiCallsMonthly?: number | null };
  /** Super Admin's change to each limit for this company: number added, or UNLIMITED */
  limitAdjustments?: Partial<Record<'maxUsers' | 'maxDepartments' | 'maxTicketsMonthly' | 'aiCallsMonthly', number | 'UNLIMITED'>>;
  features: Record<FeatureKey, boolean>;
  overrides: Partial<Record<FeatureKey, boolean>>;
  catalog: FeatureCatalogItem[];
}

let cached: Promise<Entitlements> | null = null;
let loadedAt = 0;
const listeners = new Set<(e: Entitlements) => void>();
let focusHooked = false;

/** When the person comes back to the tab, pick up plan changes (payment, super admin). */
function hookFocusRefresh() {
  if (focusHooked || typeof window === 'undefined') return;
  focusHooked = true;
  window.addEventListener('focus', () => {
    if (listeners.size > 0 && Date.now() - loadedAt > 60_000) loadEntitlements(true).catch(() => undefined);
  });
}

/** The current company's plan features (fetched once per page load; force=true after a plan change). */
export function loadEntitlements(force = false): Promise<Entitlements> {
  if (!cached || force) {
    const p = apiClient<Entitlements>('/tenants/entitlements');
    cached = p;
    loadedAt = Date.now();
    hookFocusRefresh();
    p.then(
      (e) => listeners.forEach((fn) => fn(e)),
      () => {
        if (cached === p) cached = null;
      },
    );
  }
  return cached;
}

/**
 * Plan features for the current company. While loading (or if it fails) everything counts as
 * allowed: the server is the real gatekeeper, the UI only explains.
 */
export function useEntitlements() {
  const [data, setData] = useState<Entitlements | null>(null);
  useEffect(() => {
    let alive = true;
    // Every screen updates when the plan is reloaded (e.g. right after an upgrade).
    listeners.add(setData);
    loadEntitlements()
      .then((d) => alive && setData(d))
      .catch(() => undefined);
    return () => {
      alive = false;
      listeners.delete(setData);
    };
  }, []);
  const can = (feature: FeatureKey) => (data ? data.features[feature] !== false : true);
  const planFor = (feature: FeatureKey) => data?.catalog.find((c) => c.key === feature)?.minPlanName ?? 'a higher';
  return { entitlements: data, can, planFor };
}

/** Small "Professional plan" badge with a link to upgrade. */
export function UpgradeBadge({ plan }: { plan: string }) {
  const { entitlements } = useEntitlements();
  // A custom company (set up by Kalpak) has nothing to upgrade: Kalpak adds features
  if (entitlements?.custom) {
    return (
      <span
        className="ml-2 inline-flex items-center rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-slate-600"
        title="Not part of your company's setup. Contact Kalpak to add it."
      >
        🔒 Not in your setup
      </span>
    );
  }
  return (
    <Link
      href="/dashboard/subscription"
      className="ml-2 inline-flex items-center rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-amber-800 hover:bg-amber-200"
      title={`Available on the ${plan} plan. Click to upgrade.`}
    >
      🔒 {plan}
    </Link>
  );
}
