/**
 * Keeps a company's status in step with what it has paid for:
 *
 *   TRIAL ──(trial ends, no payment)──▶ EXPIRED ──(pays)──▶ ACTIVE
 *   ACTIVE ──(plan + grace days end)──▶ EXPIRED ──(renews)──▶ ACTIVE
 *
 * EXPIRED = paused: the company admin can still sign in, read and pay; staff and customers are
 * blocked (see access-policy.ts). SUSPENDED and CANCELLED are set by the super admin only and are
 * never changed here.
 */
import type { Entitlements } from '../entitlements/entitlements.service';

export type ExpiredReason = 'TRIAL_ENDED' | 'TRIAL_USED_BEFORE' | 'PLAN_ENDED' | 'NO_PLAN';
type Status = 'ACTIVE' | 'TRIAL' | 'EXPIRED' | 'SUSPENDED' | 'CANCELLED' | string;

/** Days a company may stay EXPIRED before the super admin is asked to decide about it. */
export const LONG_UNPAID_DAYS = 90;

/** The status a company should have now, or null when it is already right (or set by hand). */
export function nextTenantStatus(current: Status, ent: Pick<Entitlements, 'access' | 'source'>): 'ACTIVE' | 'TRIAL' | 'EXPIRED' | null {
  if (current === 'SUSPENDED' || current === 'CANCELLED') return null;
  const target = ent.access === 'BLOCKED' ? 'EXPIRED' : ent.source === 'TRIAL' ? 'TRIAL' : 'ACTIVE';
  return target === current ? null : target;
}

export function expiredReasonFor(
  ent: Pick<Entitlements, 'trialEndsAt' | 'trialDenied'>,
  everPaid: boolean,
): ExpiredReason {
  if (everPaid) return 'PLAN_ENDED';
  if (ent.trialDenied) return 'TRIAL_USED_BEFORE';
  if (ent.trialEndsAt) return 'TRIAL_ENDED';
  return 'NO_PLAN';
}

export interface StatusChange {
  tenantId: string;
  from: string;
  to: 'ACTIVE' | 'TRIAL' | 'EXPIRED';
  reason: ExpiredReason | null;
}

/**
 * Brings one company's status up to date. Returns the change made, or null.
 * The update only applies if nobody changed the status meanwhile (e.g. a super admin suspending it).
 */
export async function syncTenantStatus(
  prisma: any,
  entitlements: { get(id: string): Promise<Entitlements>; invalidate(id?: string): void },
  tenantId: string,
  now = new Date(),
): Promise<StatusChange | null> {
  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId }, select: { status: true, settings: true, deletedAt: true } });
  if (!tenant || tenant.deletedAt) return null;
  entitlements.invalidate(tenantId);
  const ent = await entitlements.get(tenantId);
  const to = nextTenantStatus(tenant.status, ent);
  if (!to) return null;

  const settings = { ...((tenant.settings ?? {}) as Record<string, unknown>) };
  let reason: ExpiredReason | null = null;
  if (to === 'EXPIRED') {
    const everPaid = (await prisma.subscription.count({ where: { tenantId, status: { in: ['ACTIVE', 'EXPIRED'] } } })) > 0;
    reason = expiredReasonFor(ent, everPaid);
    settings.expiredAt = now.toISOString();
    settings.expiredReason = reason;
  } else {
    delete settings.expiredAt;
    delete settings.expiredReason;
  }
  const done = await prisma.tenant.updateMany({
    where: { id: tenantId, status: tenant.status },
    data: { status: to, settings },
  });
  entitlements.invalidate(tenantId);
  return done.count > 0 ? { tenantId, from: tenant.status, to, reason } : null;
}

/** Short text for the super admin: why a company is EXPIRED. */
export function expiredText(reason: unknown): string {
  switch (reason) {
    case 'TRIAL_ENDED':
      return 'Trial ended';
    case 'TRIAL_USED_BEFORE':
      return 'Trial already used';
    case 'PLAN_ENDED':
      return 'Plan ended';
    default:
      return 'No plan';
  }
}
