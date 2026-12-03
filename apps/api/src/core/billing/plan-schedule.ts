import { logger } from '@kalpak/logger';

/** Order of the plans, lowest first. Paying for a higher plan is an upgrade. */
export const PLAN_RANK: Record<string, number> = { STARTER: 0, PROFESSIONAL: 1, ENTERPRISE: 2 };

/** Employee limit per plan (same as PLAN_PRICING.maxTechnicians). */
export const PLAN_USER_LIMIT: Record<string, number> = { STARTER: 5, PROFESSIONAL: 25, ENTERPRISE: 9999 };

export const planLabel = (plan: string) => plan.charAt(0) + plan.slice(1).toLowerCase();

/**
 * A plan paid in advance (renewal, or a switch to another plan) waits as SCHEDULED until the
 * current plan ends. This switches it on once its start time has come. It runs whenever the
 * company's plan is read (feature checks, subscription page), so no timer is needed.
 * Returns true when something was switched on.
 */
export async function activateDueSubscriptions(prisma: any, tenantId: string, now = new Date()): Promise<boolean> {
  const due = await prisma.subscription.findFirst({
    where: { tenantId, status: 'SCHEDULED', startsAt: { lte: now } },
    orderBy: { startsAt: 'asc' },
  });
  if (!due) return false;

  await prisma.$transaction(async (tx: any) => {
    await tx.subscription.updateMany({
      where: { tenantId, status: 'ACTIVE', NOT: { id: due.id } },
      data: { status: 'EXPIRED' },
    });
    await tx.subscription.update({ where: { id: due.id }, data: { status: 'ACTIVE' } });
    await tx.tenantPolicy.updateMany({
      where: { tenantId },
      data: {
        subscriptionStartsAt: due.startsAt,
        subscriptionEndsAt: due.endsAt,
        maxUsersQuota: PLAN_USER_LIMIT[due.plan] ?? 5,
      },
    });
  });
  logger.info({ tenantId, subscriptionId: due.id, plan: due.plan }, 'Scheduled plan started');
  return true;
}
