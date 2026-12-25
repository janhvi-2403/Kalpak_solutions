import type { PlanLimits } from '../billing/plan-catalog';

/**
 * Super admin per-company changes to a plan's limits. A number is added to the plan's limit
 * (negative takes away), "UNLIMITED" removes the limit. Kept as a change, not a total, so a
 * company keeps its extra when the plan's own limit or the company's plan changes.
 */
export type LimitKey = keyof PlanLimits;
export type LimitAdjustment = number | 'UNLIMITED';
export type LimitAdjustments = Partial<Record<LimitKey, LimitAdjustment>>;

export const LIMIT_KEYS: LimitKey[] = ['maxUsers', 'maxDepartments', 'maxTicketsMonthly', 'aiCallsMonthly'];

export const LIMIT_LABELS: Record<LimitKey, string> = {
  maxUsers: 'Staff users',
  maxDepartments: 'Departments',
  maxTicketsMonthly: 'Tickets a month',
  aiCallsMonthly: 'AI calls a month',
};

/** Lowest a limit can go (AI may be 0 = no AI; a company needs room for at least one of the rest) */
const MIN: Record<LimitKey, number> = { maxUsers: 1, maxDepartments: 1, maxTicketsMonthly: 1, aiCallsMonthly: 0 };
const MAX_CHANGE = 1_000_000;
/** Stored user quota for "unlimited" */
const UNLIMITED_QUOTA = 9999;

export function isLimitKey(key: string): key is LimitKey {
  return (LIMIT_KEYS as string[]).includes(key);
}

/** A valid stored change, or undefined */
export function cleanAdjustment(value: unknown): LimitAdjustment | undefined {
  if (value === 'UNLIMITED') return 'UNLIMITED';
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
  if (!Number.isFinite(n) || !Number.isInteger(n) || n === 0 || Math.abs(n) > MAX_CHANGE) return undefined;
  return n;
}

export function readLimitAdjustments(raw: unknown): LimitAdjustments {
  const out: LimitAdjustments = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const a = cleanAdjustment(v);
    if (isLimitKey(k) && a !== undefined) out[k] = a;
  }
  return out;
}

/** One limit after the change; null = unlimited (an unlimited plan limit stays unlimited) */
export function adjustLimit(key: LimitKey, base: number | null, adjustment: LimitAdjustment | undefined): number | null {
  if (adjustment === undefined) return base;
  if (adjustment === 'UNLIMITED' || base === null) return null;
  return Math.max(MIN[key], base + adjustment);
}

export function applyLimitAdjustments(limits: PlanLimits, adjustments: LimitAdjustments): PlanLimits {
  const out = { ...limits };
  for (const key of LIMIT_KEYS) out[key] = adjustLimit(key, limits[key] ?? null, adjustments[key]);
  return out;
}

/**
 * Staff quota of a company: the stored plan quota with the super admin's change (9999 = unlimited).
 * Use instead of reading policy.maxUsersQuota directly.
 */
export function effectiveUserQuota(
  policy: { maxUsersQuota?: number | null; limitAdjustments?: unknown } | null | undefined,
  fallback = 5,
): number {
  const stored = policy?.maxUsersQuota || fallback;
  const base = stored >= UNLIMITED_QUOTA ? null : stored;
  const adjusted = adjustLimit('maxUsers', base, readLimitAdjustments(policy?.limitAdjustments).maxUsers);
  return adjusted === null ? UNLIMITED_QUOTA : adjusted;
}
