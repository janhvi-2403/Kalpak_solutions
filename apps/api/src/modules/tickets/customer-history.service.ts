import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../core/database/prisma.service';
import { CHAT_LINK_TTL_MS, createChatToken } from './ticket-chat-token';
import { verifyHistoryToken } from './ticket-history-token';

const OPEN_STATUSES = ['OPEN', 'ASSIGNED', 'IN_PROGRESS', 'AWAITING_CUSTOMER'];

export interface CustomerHistoryTicket {
  ticketNumber: string;
  title: string;
  status: string;
  priority: string;
  createdAt: Date;
  updatedAt: Date;
  closedAt: Date | null;
  engineerName: string | null;
  /** Last thing the support team wrote to the customer */
  lastReplyAt: Date | null;
  satisfactionScore: number | null;
  /** Token for /ticket-chat (opens that ticket's conversation) */
  chatToken: string;
}

/**
 * "My requests": every ticket of the customer behind a signed link, newest activity first,
 * each with its own chat link. Read-only; internal notes and staff-only data are never returned.
 */
@Injectable()
export class CustomerHistoryService {
  constructor(private readonly prisma: PrismaService) {}

  async view(token: string) {
    const payload = verifyHistoryToken(token);
    if (!payload) throw new NotFoundException('This link is invalid or has expired. Open the link from a recent email.');
    const { tn: tenantId, c: customerId } = payload;

    const [tenant, customer] = await Promise.all([
      this.prisma.tenant.findFirst({ where: { id: tenantId, deletedAt: null }, select: { name: true } }),
      this.prisma.customer.findFirst({
        where: { id: customerId, tenantId, deletedAt: null },
        select: { companyName: true, contactPerson: true },
      }),
    ]);
    if (!tenant || !customer) throw new NotFoundException('This link is invalid or has expired. Open the link from a recent email.');

    const rows = await this.prisma.serviceTicket.findMany({
      where: { tenantId, raisedForCustomerId: customerId, deletedAt: null },
      orderBy: { updatedAt: 'desc' },
      take: 100,
      select: {
        id: true,
        ticketNumber: true,
        title: true,
        status: true,
        priority: true,
        createdAt: true,
        updatedAt: true,
        closedAt: true,
        satisfactionScore: true,
        assignedTo: { select: { fullName: true } },
        timeline: {
          where: { visibility: 'PUBLIC', eventType: 'NOTE_ADDED', actorUserId: { not: null } },
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: { createdAt: true },
        },
      },
    });

    const exp = Date.now() + CHAT_LINK_TTL_MS;
    const tickets: CustomerHistoryTicket[] = rows.map((t) => ({
      ticketNumber: t.ticketNumber,
      title: t.title,
      status: t.status,
      priority: t.priority,
      createdAt: t.createdAt,
      updatedAt: t.updatedAt,
      closedAt: t.closedAt,
      engineerName: t.assignedTo?.fullName ?? null,
      lastReplyAt: t.timeline[0]?.createdAt ?? null,
      satisfactionScore: t.satisfactionScore,
      chatToken: createChatToken({ tn: tenantId, t: t.id, c: customerId, exp }),
    }));

    return {
      companyName: tenant.name,
      customerName: customer.contactPerson || customer.companyName,
      openCount: tickets.filter((t) => OPEN_STATUSES.includes(t.status)).length,
      tickets,
    };
  }
}
