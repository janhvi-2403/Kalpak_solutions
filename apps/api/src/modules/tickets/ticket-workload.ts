import { TicketStatus } from '@kalpak/database';
import { PrismaService } from '../../core/database/prisma.service';

/** Statuses that count towards an employee's current workload. */
export const ACTIVE_TICKET_STATUSES: TicketStatus[] = [
  TicketStatus.ASSIGNED,
  TicketStatus.IN_PROGRESS,
  TicketStatus.AWAITING_CUSTOMER,
];

/**
 * Live count of open tickets per assignee, computed from the tickets themselves.
 * Used instead of the stored activeTicketsCount counter, which can drift.
 */
export async function countOpenTicketsByUser(
  prisma: PrismaService,
  tenantId: string,
  userIds?: string[],
): Promise<Map<string, number>> {
  const rows = await prisma.serviceTicket.groupBy({
    by: ['assignedToUserId'],
    where: {
      tenantId,
      deletedAt: null,
      status: { in: ACTIVE_TICKET_STATUSES },
      assignedToUserId: userIds ? { in: userIds } : { not: null },
    },
    _count: { _all: true },
  });
  const counts = new Map<string, number>();
  for (const row of rows) {
    if (row.assignedToUserId) counts.set(row.assignedToUserId, row._count._all);
  }
  return counts;
}
