import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { TicketsService } from '../src/modules/tickets/tickets.service';

const TENANT = 't1';
const DAY = 24 * 60 * 60 * 1000;

function build(ticket: Record<string, any>, policy: Record<string, any> = { reopenWindowDays: 7 }) {
  const prisma: any = {
    serviceTicket: {
      findFirst: jest.fn().mockResolvedValue({
        id: 'tk',
        ticketNumber: 'KAL-2026-0042',
        title: 'Printer jam',
        priority: 'MEDIUM',
        departmentId: 'd1',
        raisedForCustomerId: 'c1',
        customerAssetId: null,
        acceptedAt: null,
        firstResponseAt: null,
        ...ticket,
      }),
      updateMany: jest.fn(),
    },
    tenantPolicy: { findUnique: jest.fn().mockResolvedValue(policy) },
    ticketTimeline: { create: jest.fn().mockResolvedValue({ id: 'ev' }) },
    customer: { findFirst: jest.fn().mockResolvedValue({ email: 'ravi@customer.com' }) },
    user: { findUnique: jest.fn().mockResolvedValue({ fullName: 'Asha' }) },
    department: { findFirst: jest.fn().mockResolvedValue({ headUserId: 'head1' }) },
  };
  const notifications: any = {
    dispatchPublicReply: jest.fn().mockResolvedValue(undefined),
    createNotification: jest.fn().mockResolvedValue(undefined),
    emailStaff: jest.fn().mockResolvedValue(undefined),
  };
  const assignment: any = { autoAssignTicket: jest.fn().mockResolvedValue({ outcome: 'QUEUED' }) };
  const service = new TicketsService(prisma, { record: jest.fn() } as any, notifications, assignment);
  return { service, prisma, notifications, assignment };
}

describe('Ticket work rules', () => {
  it('resolving requires a real summary of the fix', async () => {
    const { service } = build({ status: 'IN_PROGRESS' });
    await expect(
      service.updateStatus(TENANT, 'tk', 'u1', { status: 'RESOLVED', resolutionSummary: 'done' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('asking the customer requires the question', async () => {
    const { service } = build({ status: 'IN_PROGRESS' });
    await expect(service.updateStatus(TENANT, 'tk', 'u1', { status: 'AWAITING_CUSTOMER' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('only the assignee can accept a ticket', async () => {
    const { service } = build({ status: 'ASSIGNED', assignedToUserId: 'someone-else' });
    await expect(service.acceptTicket(TENANT, 'tk', 'me')).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('accept only works on ASSIGNED tickets', async () => {
    const { service } = build({ status: 'IN_PROGRESS', assignedToUserId: 'me' });
    await expect(service.acceptTicket(TENANT, 'tk', 'me')).rejects.toBeInstanceOf(BadRequestException);
  });

  describe('internal note vs public reply', () => {
    it('internal notes are never emailed to the customer', async () => {
      const { service, prisma, notifications } = build({ status: 'IN_PROGRESS' });
      await service.addNote(TENANT, 'tk', 'u1', { note: 'Customer is difficult, escalate if needed' });
      expect(prisma.ticketTimeline.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ visibility: 'INTERNAL' }) }),
      );
      expect(notifications.dispatchPublicReply).not.toHaveBeenCalled();
    });

    it('public replies are emailed and set the first response time', async () => {
      const { service, prisma, notifications } = build({ status: 'IN_PROGRESS' });
      await service.addNote(TENANT, 'tk', 'u1', { note: 'Please restart the printer', visibility: 'PUBLIC' });
      expect(notifications.dispatchPublicReply).toHaveBeenCalledWith(
        expect.objectContaining({ customerEmail: 'ravi@customer.com', message: 'Please restart the printer' }),
      );
      expect(prisma.serviceTicket.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: { firstResponseAt: expect.any(Date) } }),
      );
    });
  });

  describe('customer replies', () => {
    it('resumes a ticket that was waiting for the customer', async () => {
      const { service } = build({ status: 'AWAITING_CUSTOMER', assignedToUserId: 'u1' });
      const spy = jest.spyOn(service, 'updateStatus').mockResolvedValue({} as any);
      const res = await service.handleCustomerReply(TENANT, 'tk', { fromEmail: 'a@b.com', body: 'Here it is', source: 'EMAIL' });
      expect(res.action).toBe('RESUMED');
      expect(spy).toHaveBeenCalledWith(TENANT, 'tk', '', expect.objectContaining({ status: 'IN_PROGRESS' }));
    });

    it('reopens a resolved ticket to the same employee', async () => {
      const { service } = build({ status: 'RESOLVED', assignedToUserId: 'u1' });
      const spy = jest.spyOn(service, 'updateStatus').mockResolvedValue({} as any);
      const res = await service.handleCustomerReply(TENANT, 'tk', { fromEmail: 'a@b.com', body: 'Still broken', source: 'EMAIL' });
      expect(res.action).toBe('REOPENED');
      expect(spy).toHaveBeenCalledWith(TENANT, 'tk', '', expect.objectContaining({ status: 'IN_PROGRESS' }));
    });

    it('reopens a recently closed ticket', async () => {
      const { service } = build({ status: 'CLOSED', closedAt: new Date(Date.now() - 2 * DAY), assignedToUserId: 'u1' });
      jest.spyOn(service, 'updateStatus').mockResolvedValue({} as any);
      const res = await service.handleCustomerReply(TENANT, 'tk', { fromEmail: 'a@b.com', body: 'Again', source: 'EMAIL' });
      expect(res.action).toBe('REOPENED');
    });

    it('creates a follow-up ticket when closed longer ago than the reopen window', async () => {
      const { service } = build({ status: 'CLOSED', closedAt: new Date(Date.now() - 30 * DAY) });
      const create = jest.spyOn(service, 'createTicket').mockResolvedValue({ id: 'new', ticketNumber: 'KAL-2026-0099' } as any);
      const res = await service.handleCustomerReply(TENANT, 'tk', { fromEmail: 'a@b.com', body: 'New problem', source: 'EMAIL' });
      expect(res).toEqual({ ticketId: 'new', action: 'FOLLOW_UP_CREATED' });
      expect(create).toHaveBeenCalledWith(
        TENANT,
        null,
        expect.objectContaining({ raisedForCustomerId: 'c1', departmentId: 'd1' }),
      );
    });

    it('an in-progress ticket just gets the reply and the assignee is told', async () => {
      const { service, notifications } = build({ status: 'IN_PROGRESS', assignedToUserId: 'u1' });
      const res = await service.handleCustomerReply(TENANT, 'tk', { fromEmail: 'a@b.com', body: 'Any update?', source: 'EMAIL' });
      expect(res.action).toBe('NOTED');
      expect(notifications.createNotification).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u1' }));
    });
  });

  describe('chat-aware notifications', () => {
    it('emails the assignee about a customer reply when nobody has the ticket open', async () => {
      const { service, notifications } = build({ status: 'IN_PROGRESS', assignedToUserId: 'u1', staffLastSeenAt: null });
      await service.handleCustomerReply(TENANT, 'tk', { fromEmail: 'a@b.com', body: 'Any update?', source: 'CHAT' });
      expect(notifications.emailStaff).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'u1', ticketId: 'tk', message: expect.stringContaining('Any update?') }),
      );
    });

    it('does not email the assignee while they are looking at the chat', async () => {
      const { service, notifications } = build({ status: 'IN_PROGRESS', assignedToUserId: 'u1', staffLastSeenAt: new Date() });
      await service.handleCustomerReply(TENANT, 'tk', { fromEmail: 'a@b.com', body: 'Any update?', source: 'CHAT' });
      expect(notifications.createNotification).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u1' }));
      expect(notifications.emailStaff).not.toHaveBeenCalled();
    });

    it('an unassigned ticket alerts the department head instead', async () => {
      const { service, notifications } = build({ status: 'OPEN', assignedToUserId: null, staffLastSeenAt: null });
      await service.handleCustomerReply(TENANT, 'tk', { fromEmail: 'a@b.com', body: 'Hello?', source: 'EMAIL' });
      expect(notifications.createNotification).toHaveBeenCalledWith(expect.objectContaining({ userId: 'head1' }));
    });

    it('customer messages are tagged with their channel', async () => {
      const { service, prisma } = build({ status: 'IN_PROGRESS', assignedToUserId: 'u1' });
      await service.handleCustomerReply(TENANT, 'tk', { fromEmail: 'a@b.com', body: 'Hi', source: 'CHAT' });
      expect(prisma.ticketTimeline.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ metadata: { kind: 'CUSTOMER_MESSAGE', channel: 'CHAT' } }) }),
      );
    });

    it('a reply is not emailed while the customer is watching the chat, but is if they leave unseen', async () => {
      jest.useFakeTimers();
      try {
        const { service, prisma, notifications } = build({ status: 'IN_PROGRESS', customerLastSeenAt: new Date() });
        prisma.ticketTimeline.create.mockResolvedValue({ id: 'ev', createdAt: new Date() });
        await service.addNote(TENANT, 'tk', 'u1', { note: 'On my way', visibility: 'PUBLIC' }, { channel: 'CHAT' });
        expect(notifications.dispatchPublicReply).not.toHaveBeenCalled();

        // Customer closed the chat before the reply loaded: last seen stays before the reply
        prisma.serviceTicket.findFirst.mockResolvedValue({ customerLastSeenAt: new Date(Date.now() - 60_000) });
        await jest.advanceTimersByTimeAsync(2 * 60 * 1000 + 10);
        expect(notifications.dispatchPublicReply).toHaveBeenCalledWith(expect.objectContaining({ message: 'On my way' }));
      } finally {
        jest.useRealTimers();
      }
    });

    it('a reply the customer saw live is never emailed', async () => {
      jest.useFakeTimers();
      try {
        const { service, prisma, notifications } = build({ status: 'IN_PROGRESS', customerLastSeenAt: new Date() });
        const sentAt = new Date();
        prisma.ticketTimeline.create.mockResolvedValue({ id: 'ev', createdAt: sentAt });
        await service.addNote(TENANT, 'tk', 'u1', { note: 'On my way', visibility: 'PUBLIC' }, { channel: 'CHAT' });
        prisma.serviceTicket.findFirst.mockResolvedValue({ customerLastSeenAt: new Date(sentAt.getTime() + 4000) });
        await jest.advanceTimersByTimeAsync(2 * 60 * 1000 + 10);
        expect(notifications.dispatchPublicReply).not.toHaveBeenCalled();
      } finally {
        jest.useRealTimers();
      }
    });
  });
});
