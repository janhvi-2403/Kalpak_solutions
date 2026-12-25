import { INITIAL_CANONICAL_PLANS } from '../../modules/plans/plans.service';

export type PlanTierCode = 'STARTER' | 'PROFESSIONAL' | 'ENTERPRISE';

/** Order of the built-in plans, lowest first. */
export const PLAN_RANK: Record<string, number> = { STARTER: 0, PROFESSIONAL: 1, ENTERPRISE: 2 };

/** Number limits from a plan record; null means unlimited (also for blank, 0 or "Unlimited"). */
export interface PlanLimits {
  maxUsers: number | null;
  maxDepartments: number | null;
  maxTicketsMonthly: number | null;
  /** AI calls included per month (routing + chatbot); 0 = no AI, null = unlimited */
  aiCallsMonthly: number | null;
}

/** AI calls a month included in each built-in plan when the plan record does not say. */
export const AI_CALLS_MONTHLY_DEFAULT: Record<PlanTierCode, number> = { STARTER: 0, PROFESSIONAL: 1000, ENTERPRISE: 5000 };

/** AI allowance from a plan record: unlike the other limits, 0 means "no AI" (not unlimited). */
export function aiLimit(value: unknown, tier: PlanTierCode): number | null {
  if (value === null || value === undefined || value === '') return AI_CALLS_MONTHLY_DEFAULT[tier];
  if (typeof value === 'string' && value.trim().toLowerCase().startsWith('unlimited')) return null;
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n)) return AI_CALLS_MONTHLY_DEFAULT[tier];
  if (n >= UNLIMITED) return null;
  return Math.max(0, n);
}

/** Everything the billing and limit checks need to know about one plan. */
export interface PlanInfo {
  code: string;
  name: string;
  /**
   * Built-in plan this one is filed under (the database column for the plan is limited to the
   * three built-in plans; a custom plan keeps its own code next to it). Also gives the default
   * for any feature the plan record does not mention.
   */
  tier: PlanTierCode;
  status: string;
  monthlyPrice: number;
  annualMonthlyPrice: number;
  annualTotalPrice: number;
  discountPercent: number;
  trialDays: number;
  isFreeTrialAllowed: boolean;
  limits: PlanLimits;
  features: Record<string, unknown>;
  highlights: string[];
}

/** Treated as unlimited at or above this number (Enterprise is stored as 9999). */
export const UNLIMITED = 9999;

export function limitNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'string' && value.trim().toLowerCase().startsWith('unlimited')) return null;
  const n = Math.floor(Number(value));
  // 0 or blank means "not set" (a plan with room for nobody would be unusable)
  if (!Number.isFinite(n) || n < 1 || n >= UNLIMITED) return null;
  return n;
}

export function readLimits(raw: unknown, tier: PlanTierCode = 'STARTER'): PlanLimits {
  const l = (raw ?? {}) as Record<string, unknown>;
  return {
    maxUsers: limitNumber(l.maxUsers),
    maxDepartments: limitNumber(l.maxDepartments),
    maxTicketsMonthly: limitNumber(l.maxTicketsMonthly),
    aiCallsMonthly: aiLimit(l.aiCallsMonthly, tier),
  };
}

const BUILT_IN_PRICE: Record<PlanTierCode, number> = Object.fromEntries(
  INITIAL_CANONICAL_PLANS.map((p) => [p.code, p.monthlyPrice]),
) as Record<PlanTierCode, number>;

/**
 * A custom company (set up by Kalpak, not bought) keeps its own features and limits in a private
 * plan record, code CUSTOM-<company id>, status PRIVATE: never on sale or in plan lists.
 */
export const CUSTOM_PLAN_PREFIX = 'CUSTOM-';
export const CUSTOM_PLAN_STATUS = 'PRIVATE';
export const isCustomPlanCode = (code: unknown) => String(code ?? '').toUpperCase().startsWith(CUSTOM_PLAN_PREFIX);
export const customPlanCodeFor = (tenantId: string) => `${CUSTOM_PLAN_PREFIX}${tenantId.replace(/-/g, '').toUpperCase()}`;

/** Built-in plan a plan is filed under: itself, or the closest built-in plan by monthly price. */
export function tierFor(code: string, monthlyPrice: number): PlanTierCode {
  const c = String(code).toUpperCase();
  if (c in PLAN_RANK) return c as PlanTierCode;
  // A custom setup has every option open (its own record says what is on); limit messages say "contact Kalpak"
  if (isCustomPlanCode(c)) return 'ENTERPRISE';
  if (monthlyPrice >= BUILT_IN_PRICE.ENTERPRISE) return 'ENTERPRISE';
  if (monthlyPrice >= BUILT_IN_PRICE.PROFESSIONAL) return 'PROFESSIONAL';
  return 'STARTER';
}

function fromRecord(p: any): PlanInfo {
  const monthlyPrice = Number(p.monthlyPrice) || 0;
  const tier = tierFor(p.code || p.id, monthlyPrice);
  return {
    code: String(p.code || p.id).toUpperCase(),
    name: String(p.name || p.code),
    tier,
    status: String(p.status || 'ACTIVE'),
    monthlyPrice,
    annualMonthlyPrice: Number(p.annualMonthlyPrice) || 0,
    annualTotalPrice: Number(p.annualTotalPrice) || 0,
    discountPercent: Number(p.discountPercent) || 0,
    trialDays: Math.max(0, Math.floor(Number(p.trialDays) || 0)),
    isFreeTrialAllowed: Boolean(p.isFreeTrialAllowed),
    limits: readLimits(p.limits, tier),
    features: (p.features ?? {}) as Record<string, unknown>,
    highlights: Array.isArray(p.highlights) ? p.highlights : [],
  };
}

export const BUILT_IN_PLANS: PlanInfo[] = INITIAL_CANONICAL_PLANS.map(fromRecord);

/** The plan's code on a subscription or payment: its own code for a custom plan. */
export function planCodeOf(row: { plan?: string | null; planCode?: string | null } | null | undefined): string {
  return String(row?.planCode || row?.plan || 'STARTER').toUpperCase();
}

/**
 * A plan by code: the super admin's record, or the built-in plan when there is no record.
 * With activeOnly, a plan that is not on sale (draft, archived) is not returned.
 */
export async function findPlan(prisma: any, code: string, opts: { activeOnly?: boolean } = {}): Promise<PlanInfo | null> {
  const c = String(code ?? '').trim().toUpperCase();
  if (!c) return null;
  try {
    const rec = await prisma.subscriptionPlan.findUnique({ where: { code: c } });
    if (rec) {
      const info = fromRecord({ code: c, ...rec });
      if (opts.activeOnly && info.status !== 'ACTIVE') return null;
      return info;
    }
  } catch {
    /* table missing: built-in plans below */
  }
  return BUILT_IN_PLANS.find((p) => p.code === c) ?? null;
}

/** Plans on sale, cheapest first. */
export async function activePlans(prisma: any): Promise<PlanInfo[]> {
  try {
    const recs = await prisma.subscriptionPlan.findMany({ where: { status: 'ACTIVE' } });
    if (recs?.length) return recs.map(fromRecord).sort((a: PlanInfo, b: PlanInfo) => a.monthlyPrice - b.monthlyPrice);
  } catch {
    /* built-in plans below */
  }
  return [...BUILT_IN_PLANS];
}

/** Display name of a plan code, without a database read. */
export const planLabel = (plan: string) => {
  const c = String(plan ?? '').toUpperCase();
  if (isCustomPlanCode(c)) return 'Custom';
  const built = BUILT_IN_PLANS.find((p) => p.code === c);
  if (built) return built.name;
  return c
    .split(/[_\s-]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0) + w.slice(1).toLowerCase())
    .join(' ');
};

/**
 * Compares two plans for a plan change: positive = `to` costs more (upgrade, starts now),
 * 0 = same plan (renewal), negative = cheaper or same price (starts when the current plan ends).
 */
export function comparePlans(to: PlanInfo, from: PlanInfo): number {
  if (to.code === from.code) return 0;
  const diff = to.monthlyPrice - from.monthlyPrice;
  if (diff !== 0) return Math.sign(diff);
  const rank = (PLAN_RANK[to.tier] ?? 0) - (PLAN_RANK[from.tier] ?? 0);
  return rank > 0 ? 1 : -1;
}

/** Employee quota stored on the company policy for a plan. */
export const userQuotaOf = (plan: PlanInfo | null | undefined) => plan?.limits.maxUsers ?? UNLIMITED;

/**
 * Plan a new company tries during its free trial, and for how long: the plan picked on the
 * pricing page when it offers a free trial, otherwise the longest free trial on sale.
 * Days is 0 when no plan on sale offers a free trial.
 */
export async function trialPlanFor(prisma: any, requested?: string | null): Promise<{ plan: PlanInfo | null; days: number }> {
  const plans = (await activePlans(prisma)).filter((p) => p.isFreeTrialAllowed && p.trialDays > 0);
  const wanted = requested ? plans.find((p) => p.code === String(requested).toUpperCase()) : undefined;
  const plan =
    wanted ??
    plans.sort((a, b) => b.trialDays - a.trialDays || b.monthlyPrice - a.monthlyPrice)[0] ??
    null;
  return { plan, days: plan?.trialDays ?? 0 };
}

/**
 * When a company's free trial ends. Set at sign-up; for companies created before that, counted
 * from the sign-up date with today's longest free trial.
 */
export async function trialEndsAtOf(
  prisma: any,
  tenant: { createdAt?: Date | string | null; settings?: unknown },
): Promise<Date> {
  const s = (tenant.settings ?? {}) as Record<string, unknown>;
  if (s.trialEndsAt) {
    const d = new Date(String(s.trialEndsAt));
    if (!Number.isNaN(d.getTime())) return d;
  }
  const { days } = await trialPlanFor(prisma, typeof s.selectedPlan === 'string' ? s.selectedPlan : null);
  const start = tenant.createdAt ? new Date(tenant.createdAt) : new Date();
  return new Date(start.getTime() + days * 86_400_000);
}
