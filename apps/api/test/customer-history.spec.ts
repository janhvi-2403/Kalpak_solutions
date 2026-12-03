import { NotFoundException } from '@nestjs/common';
import { createHistoryToken, historyTokenFor, verifyHistoryToken } from '../src/modules/tickets/ticket-history-token';
import { createChatToken, verifyChatToken } from '../src/modules/tickets/ticket-chat-token';
import { CustomerHistoryService } from '../src/modules/tickets/customer-history.service';

process.env.SESSION_SECRET = 'test_session_secret_32_characters_long_min_!';

describe('"My requests" link', () => {
  it('round-trips and refuses edits, expiry and other kinds of links', () => {
    const token = historyTokenFor('t1', 'c1');
    expect(verifyHistoryToken(token)).toMatchObject({ tn: 't1', c: 'c1' });

    const [, sig] = token.split('.');
    const forged = Buffer.from(JSON.stringify({ tn: 't1', c: 'other-customer', exp: Date.now() + 1e6 })).toString('base64url');
    expect(verifyHistoryToken(`${forged}.${sig}`)).toBeNull();
    expect(verifyHistoryToken(createHistoryToken({ tn: 't1', c: 'c1', exp: Date.now() - 1 }))).toBeNull();

    // A chat link (one ticket) cannot be used to list all tickets, and vice versa
    expect(verifyHistoryToken(createChatToken({ tn: 't1', t: 'tk', c: 'c1', exp: Date.now() + 1e6 }))).toBeNull();
    expect(verifyChatToken(token)).toBeNull();
  });
});

describe('CustomerHistoryService', () => {
  function build() {
    const prisma: any = {
      tenant: { findFirst: jest.fn().mockResolvedValue({ name: 'Infosys' }) },
      customer: { findFirst: jest.fn().mockResolvedValue({ companyName: 'VIT', contactPerson: 'Janhvi' }) },
      serviceTicket: {
        findMany: jest.fn().mockResolvedValue([
          { id: 'a', ticketNumber: 'KAL-2', title: 'Printer', status: 'IN_PROGRESS', priority: 'HIGH', createdAt: new Date(), updatedAt: new Date(), closedAt: null, satisfactionScore: null, assignedTo: { fullName: 'Rahul' }, timeline: [] },
          { id: 'b', ticketNumber: 'KAL-1', title: 'Scanner', status: 'CLOSED', priority: 'LOW', createdAt: new Date(), updatedAt: new Date(), closedAt: new Date(), satisfactionScore: 5, assignedTo: null, timeline: [] },
        ]),
      },
    };
    return { svc: new CustomerHistoryService(prisma), prisma };
  }

  it("only lists this customer's tickets in this company, never deleted/spam ones", async () => {
    const { svc, prisma } = build();
    const res = await svc.view(historyTokenFor('t1', 'c1'));
    expect(prisma.serviceTicket.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { tenantId: 't1', raisedForCustomerId: 'c1', deletedAt: null } }),
    );
    expect(res.openCount).toBe(1);
    expect(res.customerName).toBe('Janhvi');
  });

  it('each ticket gets a chat link for exactly that ticket and customer', async () => {
    const { svc } = build();
    const res = await svc.view(historyTokenFor('t1', 'c1'));
    expect(verifyChatToken(res.tickets[0]!.chatToken)).toMatchObject({ tn: 't1', t: 'a', c: 'c1' });
    // Internal ids are not exposed beyond the signed link
    expect(Object.keys(res.tickets[0]!)).not.toContain('id');
  });

  it('only public staff replies count as "last reply"', async () => {
    const { svc, prisma } = build();
    await svc.view(historyTokenFor('t1', 'c1'));
    const select = prisma.serviceTicket.findMany.mock.calls[0][0].select;
    expect(select.timeline.where).toMatchObject({ visibility: 'PUBLIC', eventType: 'NOTE_ADDED' });
  });

  it('bad links and removed customers get "not found"', async () => {
    const { svc, prisma } = build();
    await expect(svc.view('garbage')).rejects.toBeInstanceOf(NotFoundException);
    prisma.customer.findFirst.mockResolvedValue(null);
    await expect(svc.view(historyTokenFor('t1', 'c1'))).rejects.toBeInstanceOf(NotFoundException);
  });
});
