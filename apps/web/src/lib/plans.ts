import { useEffect, useState } from 'react';
import { PlanTier } from '@kalpak/types';

export interface PlanDetails {
  /** Plan code in capitals: a built-in plan (STARTER…) or a custom plan made by the super admin */
  key: string;
  code: string;
  name: string;
  tagline: string;
  badge?: string;
  isPopular?: boolean;
  description: string;
  monthlyPrice: number;
  annualMonthlyPrice: number;
  annualTotalPrice: number;
  discountPercent: number;
  maxTechnicians: number;
  maxTechniciansText: string;
  features: string[];
}

export const ALL_PLANS: Record<PlanTier, PlanDetails> = {
  STARTER: {
    key: 'STARTER',
    code: 'starter',
    name: 'Starter Plan',
    tagline: 'Core Service Management',
    badge: 'Starter Friendly',
    description: 'Perfect for small teams and workshops establishing structured field service workflows.',
    monthlyPrice: 2999,
    annualMonthlyPrice: 2399,
    annualTotalPrice: 28788,
    discountPercent: 20,
    maxTechnicians: 5,
    maxTechniciansText: 'Up to 5 Technicians',
    features: [
      'Up to 5 Technicians / Staff',
      'Unlimited Tickets & Service Calls',
      'Customer Profiles & Equipment History',
      'Centralized Status & SLA Tracking',
      'Standard SLA Escalation Rules',
      '2FA Security & Audit Logs',
      'Email Alerts & Real-Time Notifications',
    ],
  },
  PROFESSIONAL: {
    key: 'PROFESSIONAL',
    code: 'professional',
    name: 'Professional Plan',
    tagline: 'Automated Routing & Scale',
    badge: 'Most Popular',
    isPopular: true,
    description: 'Ideal for growing service networks needing automated routing and precision SLA control.',
    monthlyPrice: 6999,
    annualMonthlyPrice: 5599,
    annualTotalPrice: 67188,
    discountPercent: 20,
    maxTechnicians: 25,
    maxTechniciansText: 'Up to 25 Technicians',
    features: [
      'Up to 25 Technicians / Staff',
      'Everything in Starter Plan',
      'Automatic Skill & Dept Ticket Routing',
      'Technician Workload Balancing & Aging Alerts',
      'Multi-Tier SLA Escalations & Alerts',
      'Department-Level Analytics & Reports',
      'Priority Email & Chat Support',
    ],
  },
  ENTERPRISE: {
    key: 'ENTERPRISE',
    code: 'enterprise',
    name: 'Enterprise Plan',
    tagline: 'Enterprise Fleet & Multi-Org',
    badge: 'Maximum Scale',
    description: 'For large enterprises and multi-location field operations requiring dedicated scale.',
    monthlyPrice: 14999,
    annualMonthlyPrice: 11999,
    annualTotalPrice: 143988,
    discountPercent: 20,
    maxTechnicians: 9999,
    maxTechniciansText: 'Unlimited Technicians',
    features: [
      'Unlimited Technicians & Fleet',
      'Everything in Professional Plan',
      'Multi-Location & Multi-Org Hierarchy',
      'Custom ERP, Webhooks & REST API Integrations',
      'Dedicated Account Manager & SLA Guarantee',
      'Custom Role & Permission Matrix',
      '24/7 Dedicated Priority Phone Support',
    ],
  },
};

export function getPlanDetails(tier?: string | null): PlanDetails {
  const normalized = (tier || 'STARTER').toUpperCase();
  if (normalized === 'PROFESSIONAL') return ALL_PLANS.PROFESSIONAL;
  if (normalized === 'ENTERPRISE') return ALL_PLANS.ENTERPRISE;
  return ALL_PLANS.STARTER;
}

/**
 * The plans on sale as the super admin set them (GET /plans), built-in and custom, in the
 * super admin's order. Built-in defaults above fill any gap. Prices shown on /plans and checkout
 * then match what Razorpay charges.
 */
export type LivePlans = Record<string, PlanDetails>;

let livePlansPromise: Promise<LivePlans> | null = null;

const maxText = (max: number) => (max >= 9999 ? 'Unlimited Technicians' : `Up to ${max} Technician${max === 1 ? '' : 's'}`);

function mergeLive(list: any[]): LivePlans {
  if (!Array.isArray(list) || list.length === 0) return { ...ALL_PLANS };
  const out: LivePlans = {};
  for (const p of list) {
    const key = String(p?.code ?? '').toUpperCase();
    if (!key) continue;
    const base: PlanDetails = (ALL_PLANS as Record<string, PlanDetails>)[key] ?? {
      key,
      code: key.toLowerCase(),
      name: '',
      tagline: p.badge || '',
      badge: p.badge || undefined,
      description: '',
      monthlyPrice: 0,
      annualMonthlyPrice: 0,
      annualTotalPrice: 0,
      discountPercent: 0,
      maxTechnicians: 9999,
      maxTechniciansText: maxText(9999),
      features: [],
    };
    const maxUsers = p.limits?.maxUsers;
    const max =
      maxUsers === undefined || maxUsers === null || maxUsers === ''
        ? base.maxTechnicians
        : String(maxUsers).toLowerCase().startsWith('unlimited')
          ? 9999
          : Number(maxUsers) || base.maxTechnicians;
    const features: string[] = Array.isArray(p.highlights) && p.highlights.length ? p.highlights : base.features;
    out[key] = {
      ...base,
      name: p.name ? `${String(p.name).replace(/\s*Plan$/i, '')} Plan` : base.name || key,
      description: p.description || base.description,
      isPopular: p.isRecommended ?? base.isPopular,
      monthlyPrice: Number(p.monthlyPrice) || base.monthlyPrice,
      annualMonthlyPrice: Number(p.annualMonthlyPrice) || base.annualMonthlyPrice,
      annualTotalPrice: Number(p.annualTotalPrice) || base.annualTotalPrice,
      discountPercent: Number(p.discountPercent) || base.discountPercent,
      maxTechnicians: max,
      maxTechniciansText: maxText(max),
      features,
    };
  }
  return Object.keys(out).length ? out : { ...ALL_PLANS };
}

export function loadLivePlans(): Promise<LivePlans> {
  if (!livePlansPromise) {
    livePlansPromise = fetch('/api/v1/plans')
      .then((res) => (res.ok ? res.json() : null))
      .then((json) => mergeLive(json?.data ?? json))
      .catch(() => {
        livePlansPromise = null;
        return { ...ALL_PLANS };
      });
  }
  return livePlansPromise;
}

/** Built-in plans at first, replaced by the live ones as soon as they load. */
export function useLivePlans(): LivePlans {
  const [plans, setPlans] = useState<LivePlans>(ALL_PLANS);
  useEffect(() => {
    let alive = true;
    loadLivePlans().then((p) => alive && setPlans(p));
    return () => {
      alive = false;
    };
  }, []);
  return plans;
}
