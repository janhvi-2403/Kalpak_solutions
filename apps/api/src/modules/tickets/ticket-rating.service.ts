import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { TicketEventType } from '@kalpak/database';
import { PrismaService } from '../../core/database/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { verifyRatingToken } from './ticket-rating-token';

export const RATING_LABELS: Record<number, string> = {
  1: 'Very poor',
  2: 'Poor',
  3: 'Okay',
  4: 'Good',
  5: 'Excellent',
};

/** Scores at or below this alert the engineer and the department head. */
const LOW_SCORE = 2;

/**
 * Customer satisfaction (CSAT) after a ticket is closed. Everything comes from the signed link;
 * opening the page changes nothing (email scanners open links), the score is saved on submit.
 * Customers may change their rating while the link is valid.
 */
@Injectable()
export class TicketRatingService {
  private readonly logger = new Logger(TicketRatingService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notificationsService: NotificationsService,
  ) {}

  async describe(token: string) {
    const { ticket, companyName } = await this.load(token);
    return {
      ticketNumber: ticket.ticketNumber,
      title: ticket.title,
      companyName,
      engineerName: ticket.assignedTo?.fullName ?? null,
      currentScore: ticket.satisfactionScore,
      currentComment: ticket.satisfactionComment,
    };
  }

  async submit(token: string, score: number, comment?: string) {
    if (!Number.isInteger(score) || score < 1 || score > 5) {
      throw new BadRequestException('Choose a rating from 1 to 5');
    }
    const { payload, ticket } = await this.load(token);
    const text = comment?.trim().slice(0, 2000) || null;
    const previous = ticket.satisfactionScore;

    await this.prisma.serviceTicket.updateMany({
      where: { id: ticket.id, tenantId: payload.tn },
      data: { satisfactionScore: score, satisfactionComment: text, satisfactionAt: new Date() },
    });
    await this.prisma.ticketTimeline.create({
      data: {
        tenantId: payload.tn,
        ticketId: ticket.id,
        eventType: TicketEventType.NOTE_ADDED,
        note: `Customer rating: ${score}/5 (${RATING_LABELS[score]})${text ? `\n\n"${text}"` : ''}`,
        visibility: 'INTERNAL',
        metadata: { kind: 'CSAT', score, ...(previous && { previousScore: previous }) },
      },
    });

    // Bad experience: tell the engineer and their department head (once per drop to low)
    const becameLow = score <= LOW_SCORE && (previous == null || previous > LOW_SCORE);
    if (becameLow) {
      await this.alertLowScore(payload.tn, ticket, score, text).catch((err) =>
        this.logger.warn(`Low-rating alert for ${ticket.ticketNumber} failed: ${err}`),
      );
    }

    return {
      message:
        score <= LOW_SCORE
          ? 'Thank you for telling us. We are sorry it was not a good experience; a manager will look into it.'
          : 'Thank you for your feedback!',
    };
  }

  private async alertLowScore(
    tenantId: string,
    ticket: { id: string; ticketNumber: string; title: string; assignedToUserId: string | null; departmentId: string | null },
    score: number,
    comment: string | null,
  ) {
    const dept = ticket.departmentId
      ? await this.prisma.department.findFirst({
          where: { id: ticket.departmentId, tenantId, deletedAt: null },
          select: { headUserId: true },
        })
      : null;
    const recipients = [...new Set([ticket.assignedToUserId, dept?.headUserId].filter(Boolean) as string[])];
    const title = `Low rating on ${ticket.ticketNumber}: ${score}/5`;
    const message = `The customer rated "${ticket.title}" ${score}/5 (${RATING_LABELS[score]}).${comment ? `\n\nTheir comment: "${comment}"` : ''}`;
    for (const userId of recipients) {
      await this.notificationsService.createNotification({
        tenantId,
        userId,
        type: 'TICKET_CLOSED' as any,
        title,
        message: message.slice(0, 500),
        link: `/dashboard/tickets/${ticket.id}`,
        metadata: { ticketId: ticket.id, score },
      });
      await this.notificationsService.emailStaff({ tenantId, userId, subject: title, message, ticketId: ticket.id });
    }
  }

  private async load(token: string) {
    const payload = verifyRatingToken(token);
    const invalid = new NotFoundException('This rating link is invalid or has expired.');
    if (!payload) throw invalid;
    const [ticket, tenant] = await Promise.all([
      this.prisma.serviceTicket.findFirst({
        where: { id: payload.t, tenantId: payload.tn, raisedForCustomerId: payload.c, deletedAt: null },
        select: {
          id: true,
          ticketNumber: true,
          title: true,
          status: true,
          closedAt: true,
          departmentId: true,
          assignedToUserId: true,
          satisfactionScore: true,
          satisfactionComment: true,
          assignedTo: { select: { fullName: true } },
        },
      }),
      this.prisma.tenant.findUnique({ where: { id: payload.tn }, select: { name: true } }),
    ]);
    if (!ticket) throw invalid;
    // Only the closure this link was sent for (a reopen makes old links stop working)
    if (ticket.status !== 'CLOSED' || ticket.closedAt?.getTime() !== payload.cl) {
      throw new BadRequestException('This ticket was reopened, so this rating link no longer applies.');
    }
    return { payload, ticket, companyName: tenant?.name ?? 'Support' };
  }
}
