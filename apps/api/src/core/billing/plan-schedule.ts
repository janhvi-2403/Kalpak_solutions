import { logger } from '@kalpak/logger';
import { findPlan, planCodeOf, userQuotaOf } from './plan-catalog';

export { PLAN_RANK, planLabel } from './plan-catalog';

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
  const plan = await findPlan(prisma, planCodeOf(due));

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
        maxUsersQuota: userQuotaOf(plan),
      },
    });
  });
  logger.info({ tenantId, subscriptionId: due.id, plan: planCodeOf(due) }, 'Scheduled plan started');
  return true;
}
