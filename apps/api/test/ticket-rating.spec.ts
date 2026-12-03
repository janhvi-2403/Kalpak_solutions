import { BadRequestException, NotFoundException } from '@nestjs/common';
import { createRatingToken, verifyRatingToken } from '../src/modules/tickets/ticket-rating-token';
import { createChatToken } from '../src/modules/tickets/ticket-chat-token';
import { TicketRatingService } from '../src/modules/tickets/ticket-rating.service';

process.env.SESSION_SECRET = 'test_session_secret_32_characters_long_min_!';

const CLOSED_AT = new Date('2026-12-06T10:00:00Z');
const payload = { tn: 't1', t: 'tk', c: 'c1', cl: CLOSED_AT.getTime(), exp: Date.now() + 60_000 };

describe('Rating link token', () => {
  it('round-trips, and rejects edits, expiry and other link types', () => {
    const token = createRatingToken(payload);
    expect(verifyRatingToken(token)).toEqual(payload);
    const [, sig] = token.split('.');
    const forged = Buffer.from(JSON.stringify({ ...payload, t: 'other' })).toString('base64url');
    expect(verifyRatingToken(`${forged}.${sig}`)).toBeNull();
    expect(verifyRatingToken(createRatingToken({ ...payload, exp: Date.now() - 1 }))).toBeNull();
    expect(verifyRatingToken(createChatToken({ tn: 't1', t: 'tk', c: 'c1', exp: Date.now() + 60_000 }))).toBeNull();
  });
});

describe('TicketRatingService (CSAT)', () => {
  function build(ticket: Record<string, any> = {}) {
    const prisma: any = {
      serviceTicket: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'tk', ticketNumber: 'KAL-1', title: 'Printer', status: 'CLOSED', closedAt: CLOSED_AT,
          departmentId: 'it', assignedToUserId: 'rahul', satisfactionScore: null, satisfactionComment: null,
          assignedTo: { fullName: 'Rahul' }, ...ticket,
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      tenant: { findUnique: jest.fn().mockResolvedValue({ name: 'Infosys' }) },
      ticketTimeline: { create: jest.fn().mockResolvedValue({}) },
      department: { findFirst: jest.fn().mockResolvedValue({ headUserId: 'head1' }) },
    };
    const notifications: any = { createNotification: jest.fn().mockResolvedValue({}), emailStaff: jest.fn().mockResolvedValue(undefined) };
    return { svc: new TicketRatingService(prisma, notifications), prisma, notifications };
  }
  const token = () => createRatingToken(payload);

  it('only opens the ticket and customer named in the link', async () => {
    const { svc, prisma } = build();
    await svc.describe(token());
    expect(prisma.serviceTicket.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: 'tk', tenantId: 't1', raisedForCustomerId: 'c1' }) }),
    );
    await expect(svc.describe('bad.token')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('opening the page saves nothing', async () => {
    const { svc, prisma } = build();
    await svc.describe(token());
    expect(prisma.serviceTicket.updateMany).not.toHaveBeenCalled();
  });

  it('saves the score and comment, and keeps it internal in the history', async () => {
    const { svc, prisma, notifications } = build();
    await svc.submit(token(), 5, ' Fast and friendly ');
    expect(prisma.serviceTicket.updateMany).toHaveBeenCalledWith({
      where: { id: 'tk', tenantId: 't1' },
      data: { satisfactionScore: 5, satisfactionComment: 'Fast and friendly', satisfactionAt: expect.any(Date) },
    });
    expect(prisma.ticketTimeline.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ visibility: 'INTERNAL' }) }),
    );
    expect(notifications.createNotification).not.toHaveBeenCalled();
  });

  it('a low score alerts the engineer and the department head', async () => {
    const { svc, notifications } = build();
    await svc.submit(token(), 1, 'Nobody called me back');
    const users = notifications.createNotification.mock.calls.map(([n]: any) => n.userId);
    expect(users.sort()).toEqual(['head1', 'rahul']);
    expect(notifications.emailStaff).toHaveBeenCalledTimes(2);
  });

  it('changing an already-low score does not alert again', async () => {
    const { svc, notifications } = build({ satisfactionScore: 2 });
    await svc.submit(token(), 1);
    expect(notifications.createNotification).not.toHaveBeenCalled();
  });

  it('rejects out-of-range scores', async () => {
    const { svc } = build();
    await expect(svc.submit(token(), 0)).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.submit(token(), 6)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('a link from before a reopen stops working', async () => {
    const { svc } = build({ status: 'IN_PROGRESS' });
    await expect(svc.submit(token(), 5)).rejects.toBeInstanceOf(BadRequestException);
    const later = build({ closedAt: new Date(CLOSED_AT.getTime() + 86_400_000) });
    await expect(later.svc.submit(token(), 5)).rejects.toBeInstanceOf(BadRequestException);
  });
});
