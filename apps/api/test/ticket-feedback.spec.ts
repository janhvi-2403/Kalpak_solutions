import { BadRequestException, NotFoundException } from '@nestjs/common';
import { createFeedbackToken, verifyFeedbackToken } from '../src/modules/tickets/ticket-feedback-token';
import { TicketFeedbackService } from '../src/modules/tickets/ticket-feedback.service';

process.env.SESSION_SECRET = 'test_session_secret_32_characters_long_min_!';

const RESOLVED_AT = new Date('2026-12-03T10:00:00Z');
const payload = { tn: 't1', t: 'tk', c: 'c1', r: RESOLVED_AT.getTime(), exp: Date.now() + 60_000 };

describe('Feedback link token', () => {
  it('round-trips a valid token', () => {
    expect(verifyFeedbackToken(createFeedbackToken(payload))).toEqual(payload);
  });

  it('rejects a token edited to point at another ticket', () => {
    const [body, sig] = createFeedbackToken(payload).split('.');
    const forged = Buffer.from(JSON.stringify({ ...payload, t: 'someone-elses-ticket' })).toString('base64url');
    expect(verifyFeedbackToken(`${forged}.${sig}`)).toBeNull();
    expect(verifyFeedbackToken(`${body}.${sig}x`)).toBeNull();
  });

  it('rejects expired and malformed tokens', () => {
    expect(verifyFeedbackToken(createFeedbackToken({ ...payload, exp: Date.now() - 1 }))).toBeNull();
    expect(verifyFeedbackToken('garbage')).toBeNull();
    expect(verifyFeedbackToken('')).toBeNull();
  });
});

describe('TicketFeedbackService (email "Is your issue fixed?" buttons)', () => {
  function build(ticket: Record<string, any> | null, closureAuthority = 'CLIENT') {
    const prisma: any = {
      serviceTicket: {
        findFirst: jest.fn().mockResolvedValue(
          ticket && { id: 'tk', ticketNumber: 'KAL-1', title: 'Printer', resolutionSummary: 'Replaced fuser', ...ticket },
        ),
      },
      tenant: { findUnique: jest.fn().mockResolvedValue({ name: 'Infosys' }) },
      tenantPolicy: { findUnique: jest.fn().mockResolvedValue({ closureAuthority }) },
      customer: { findFirst: jest.fn().mockResolvedValue({ email: 'ravi@c.com' }) },
    };
    const tickets: any = {
      updateStatus: jest.fn().mockResolvedValue({}),
      recordCustomerConfirmation: jest.fn().mockResolvedValue(undefined),
      handleCustomerReply: jest.fn().mockResolvedValue({ ticketId: 'tk', action: 'REOPENED' }),
    };
    return { svc: new TicketFeedbackService(prisma, tickets), tickets, prisma };
  }
  const token = () => createFeedbackToken(payload);

  it('only looks up the ticket for the tenant and customer named in the signed token', async () => {
    const { svc, prisma } = build({ status: 'RESOLVED', resolvedAt: RESOLVED_AT });
    await svc.describe(token());
    expect(prisma.serviceTicket.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: 'tk', tenantId: 't1', raisedForCustomerId: 'c1' }) }),
    );
  });

  it('"Yes" closes the ticket when customers may close tickets', async () => {
    const { svc, tickets } = build({ status: 'RESOLVED', resolvedAt: RESOLVED_AT }, 'CLIENT');
    const res = await svc.submit(token(), 'FIXED');
    expect(res.result).toBe('CLOSED');
    expect(tickets.updateStatus).toHaveBeenCalledWith('t1', 'tk', '', expect.objectContaining({ status: 'CLOSED' }), 'CUSTOMER');
  });

  it('"Yes" only records the confirmation when closing is reserved for staff', async () => {
    const { svc, tickets } = build({ status: 'RESOLVED', resolvedAt: RESOLVED_AT }, 'SUPPORT_EMPLOYEE');
    const res = await svc.submit(token(), 'FIXED');
    expect(res.result).toBe('CONFIRMED');
    expect(tickets.updateStatus).not.toHaveBeenCalled();
  });

  it('"No" requires an explanation and reopens through the normal reply flow', async () => {
    const { svc, tickets } = build({ status: 'RESOLVED', resolvedAt: RESOLVED_AT });
    await expect(svc.submit(token(), 'NOT_FIXED', '')).rejects.toBeInstanceOf(BadRequestException);
    const res = await svc.submit(token(), 'NOT_FIXED', 'Still jams on page 2');
    expect(res.result).toBe('REOPENED');
    expect(tickets.handleCustomerReply).toHaveBeenCalledWith('t1', 'tk', expect.objectContaining({ body: 'Still jams on page 2' }));
  });

  it('a link from an earlier resolution stops working after a reopen + new resolution', async () => {
    const { svc } = build({ status: 'RESOLVED', resolvedAt: new Date('2026-12-05T10:00:00Z') });
    await expect(svc.submit(token(), 'FIXED')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('cannot answer once the ticket is closed or being worked on again', async () => {
    const { svc } = build({ status: 'CLOSED', resolvedAt: RESOLVED_AT });
    await expect(svc.submit(token(), 'FIXED')).rejects.toBeInstanceOf(BadRequestException);
    const ctx = await svc.describe(token());
    expect(ctx.canAnswer).toBe(false);
  });

  it('opening the page (describe) never changes the ticket', async () => {
    const { svc, tickets } = build({ status: 'RESOLVED', resolvedAt: RESOLVED_AT });
    await svc.describe(token());
    expect(tickets.updateStatus).not.toHaveBeenCalled();
    expect(tickets.handleCustomerReply).not.toHaveBeenCalled();
    expect(tickets.recordCustomerConfirmation).not.toHaveBeenCalled();
  });

  it('rejects a tampered link', async () => {
    const { svc } = build({ status: 'RESOLVED', resolvedAt: RESOLVED_AT });
    await expect(svc.describe('tampered.token')).rejects.toBeInstanceOf(NotFoundException);
  });
});
