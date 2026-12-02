import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../core/database/prisma.service';
import { TicketsService } from './tickets.service';
import { verifyFeedbackToken } from './ticket-feedback-token';

export type FeedbackAnswer = 'FIXED' | 'NOT_FIXED';

/**
 * Handles the "Is your issue fixed?" buttons in the resolution email for customers who only
 * use email. Everything is derived from the signed token; nothing in the request is trusted.
 */
@Injectable()
export class TicketFeedbackService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ticketsService: TicketsService,
  ) {}

  /** What the confirmation page shows before the customer clicks (no state change on GET). */
  async describe(token: string) {
    const { ticket, company } = await this.load(token);
    const stillOpenForFeedback = ticket.status === 'RESOLVED';
    return {
      ticketNumber: ticket.ticketNumber,
      title: ticket.title,
      companyName: company?.name ?? 'Support',
      status: ticket.status,
      resolutionSummary: ticket.resolutionSummary,
      canAnswer: stillOpenForFeedback,
      message: stillOpenForFeedback
        ? null
        : ticket.status === 'CLOSED'
          ? 'This ticket is already closed. Reply to the email if you need more help.'
          : 'This ticket is being worked on again, so this link is no longer needed.',
    };
  }

  async submit(token: string, answer: FeedbackAnswer, message?: string) {
    const { payload, ticket } = await this.load(token);
    if (ticket.status !== 'RESOLVED') {
      throw new BadRequestException('This ticket is no longer waiting for your confirmation.');
    }

    if (answer === 'NOT_FIXED') {
      const text = (message ?? '').trim();
      if (text.length < 3) throw new BadRequestException('Please tell us what is still wrong.');
      const customer = await this.prisma.customer.findFirst({
        where: { id: payload.c, tenantId: payload.tn },
        select: { email: true },
      });
      await this.ticketsService.handleCustomerReply(payload.tn, ticket.id, {
        fromEmail: customer?.email || 'customer (email link)',
        body: text,
        source: 'EMAIL',
      });
      return { result: 'REOPENED', message: 'Sorry about that. We have reopened your ticket and the engineer has been told.' };
    }

    const policy = await this.prisma.tenantPolicy.findUnique({
      where: { tenantId: payload.tn },
      select: { closureAuthority: true },
    });
    if (['CLIENT', 'ANYONE'].includes(policy?.closureAuthority ?? '')) {
      await this.ticketsService.updateStatus(
        payload.tn,
        ticket.id,
        '',
        { status: 'CLOSED', note: 'Customer confirmed the issue is fixed (email link)' },
        'CUSTOMER',
      );
      return { result: 'CLOSED', message: 'Thank you for confirming. Your ticket is now closed.' };
    }
    await this.ticketsService.recordCustomerConfirmation(payload.tn, ticket.id);
    return { result: 'CONFIRMED', message: 'Thank you for confirming. The support team will close your ticket.' };
  }

  private async load(token: string) {
    const payload = verifyFeedbackToken(token);
    if (!payload) throw new NotFoundException('This link is invalid or has expired. Please reply to the email instead.');

    const ticket = await this.prisma.serviceTicket.findFirst({
      where: { id: payload.t, tenantId: payload.tn, raisedForCustomerId: payload.c, deletedAt: null },
      select: { id: true, ticketNumber: true, title: true, status: true, resolvedAt: true, resolutionSummary: true },
    });
    if (!ticket) throw new NotFoundException('This link is invalid or has expired. Please reply to the email instead.');

    // The link belongs to one specific resolution; after a reopen + new resolution it is stale
    const sameResolution = ticket.resolvedAt?.getTime() === payload.r;
    const company = await this.prisma.tenant.findUnique({ where: { id: payload.tn }, select: { name: true } });
    if (!sameResolution && ticket.status === 'RESOLVED') {
      throw new NotFoundException('This link is from an earlier update. Please use the newest email about this ticket.');
    }
    return { payload, ticket, company };
  }
}
