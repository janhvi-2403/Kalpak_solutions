import { BadRequestException, NotFoundException } from '@nestjs/common';
import { createFeedbackToken, verifyFeedbackToken } from '../src/modules/tickets/ticket-feedback-token';
import { createChatToken, isChatOnline, verifyChatToken } from '../src/modules/tickets/ticket-chat-token';
import { TicketChatService } from '../src/modules/tickets/ticket-chat.service';

process.env.SESSION_SECRET = 'test_session_secret_32_characters_long_min_!';

const payload = { tn: 't1', t: 'tk', c: 'c1', exp: Date.now() + 60_000 };

describe('Chat link token', () => {
  it('round-trips and rejects edits, expiry and garbage', () => {
    const token = createChatToken(payload);
    expect(verifyChatToken(token)).toEqual(payload);

    const [, sig] = token.split('.');
    const forged = Buffer.from(JSON.stringify({ ...payload, t: 'other-ticket' })).toString('base64url');
    expect(verifyChatToken(`${forged}.${sig}`)).toBeNull();
    expect(verifyChatToken(createChatToken({ ...payload, exp: Date.now() - 1 }))).toBeNull();
    expect(verifyChatToken('garbage')).toBeNull();
    expect(verifyChatToken(`${token}.extra`)).toBeNull();
  });

  it('a chat link cannot be used as an "is it fixed?" link, and vice versa', () => {
    const feedback = createFeedbackToken({ ...payload, r: 123 });
    expect(verifyChatToken(feedback)).toBeNull();
    expect(verifyFeedbackToken(createChatToken(payload))).toBeNull();
  });

  it('presence: online only if seen within the last 45 seconds', () => {
    expect(isChatOnline(new Date(Date.now() - 5_000))).toBe(true);
    expect(isChatOnline(new Date(Date.now() - 60_000))).toBe(false);
    expect(isChatOnline(null)).toBe(false);
  });
});

describe('TicketChatService', () => {
  const T0 = new Date('2026-12-04T10:00:00Z');
  const at = (min: number) => new Date(T0.getTime() + min * 60_000);

  function build(ticketOverrides: Record<string, any> = {}) {
    const ticket = {
      id: 'tk',
      ticketNumber: 'KAL-1',
      title: 'Printer not printing',
      description: 'Printer shows paper jam',
      status: 'IN_PROGRESS',
      raisedBy: 'CUSTOMER',
      createdAt: T0,
      customerLastSeenAt: null,
      staffLastSeenAt: new Date(),
      raisedForCustomerId: 'c1',
      assignedTo: { fullName: 'Rahul' },
      raisedForCustomer: { companyName: 'VIT', contactPerson: 'Janhvi' },
      ...ticketOverrides,
    };
    const prisma: any = {
      serviceTicket: {
        findFirst: jest.fn().mockResolvedValue(ticket),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        count: jest.fn().mockResolvedValue(1),
      },
      customer: { findFirst: jest.fn().mockResolvedValue({ email: 'janhvi@vit.edu' }) },
      tenant: { findUnique: jest.fn().mockResolvedValue({ name: 'Infosys' }) },
      ticketTimeline: {
        // newest first, as the service asks for
        findMany: jest.fn().mockResolvedValue([
          { id: 'e4', eventType: 'NOTE_ADDED', newStatus: null, note: 'Try reloading the tray', metadata: { kind: 'STAFF_MESSAGE', channel: 'CHAT' }, createdAt: at(4), actorUserId: 'u1', actor: { fullName: 'Rahul' } },
          { id: 'e3', eventType: 'NOTE_ADDED', newStatus: null, note: '[Customer reply from janhvi@vit.edu]\n\nStill jammed', metadata: {}, createdAt: at(3), actorUserId: null, actor: null },
          { id: 'e2', eventType: 'STATUS_CHANGED', newStatus: 'IN_PROGRESS', note: null, metadata: {}, createdAt: at(2), actorUserId: 'u1', actor: { fullName: 'Rahul' } },
        ]),
      },
    };
    const tickets: any = {
      handleCustomerReply: jest.fn().mockResolvedValue({ ticketId: 'tk', action: 'NOTED' }),
      addNote: jest.fn().mockResolvedValue({}),
    };
    const attachments: any = {
      listByTimeline: jest.fn().mockResolvedValue(new Map()),
      listLoose: jest.fn().mockResolvedValue([]),
    };
    return { svc: new TicketChatService(prisma, tickets, attachments), prisma, tickets, attachments };
  }
  const token = () => createChatToken(payload);

  it('only opens the ticket named in the link, for the customer named in the link', async () => {
    const { svc, prisma } = build();
    await svc.customerView(token());
    expect(prisma.serviceTicket.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: 'tk', tenantId: 't1', raisedForCustomerId: 'c1' }) }),
    );
    await expect(svc.customerView('tampered.token')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('builds one conversation: request, customer replies (prefix stripped), staff replies, status lines', async () => {
    const { svc } = build();
    const convo = await svc.customerView(token());
    expect(convo.messages.map((m) => [m.author, m.body])).toEqual([
      ['CUSTOMER', 'Printer shows paper jam'],
      ['SYSTEM', 'We are working on it'],
      ['CUSTOMER', 'Still jammed'],
      ['STAFF', 'Try reloading the tray'],
    ]);
    expect(convo.ticket).toMatchObject({ companyName: 'Infosys', engineerName: 'Rahul' });
    expect(convo.counterpart.online).toBe(true); // staff looked at it just now
  });

  it('never reads internal notes into the conversation', async () => {
    const { svc, prisma } = build();
    await svc.staffView('t1', 'tk');
    expect(prisma.ticketTimeline.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ visibility: 'PUBLIC', tenantId: 't1', ticketId: 'tk' }) }),
    );
  });

  it('opening the chat records presence for that side only', async () => {
    const { svc, prisma } = build();
    await svc.customerView(token());
    expect(prisma.serviceTicket.updateMany).toHaveBeenCalledWith({
      where: { id: 'tk', tenantId: 't1' },
      data: { customerLastSeenAt: expect.any(Date) },
    });
    prisma.serviceTicket.updateMany.mockClear();
    await svc.staffView('t1', 'tk');
    expect(prisma.serviceTicket.updateMany).toHaveBeenCalledWith({
      where: { id: 'tk', tenantId: 't1' },
      data: { staffLastSeenAt: expect.any(Date) },
    });
  });

  it('customer messages go through the normal reply flow (reopen / resume rules apply)', async () => {
    const { svc, tickets } = build();
    await svc.customerSend(token(), '  Still jammed on page 2  ');
    expect(tickets.handleCustomerReply).toHaveBeenCalledWith('t1', 'tk', {
      fromEmail: 'janhvi@vit.edu',
      body: 'Still jammed on page 2',
      source: 'CHAT',
    });
  });

  it('rejects empty and oversized messages', async () => {
    const { svc } = build();
    await expect(svc.customerSend(token(), '   ')).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.customerSend(token(), 'x'.repeat(4001))).rejects.toBeInstanceOf(BadRequestException);
  });

  it('staff messages are customer-visible replies tagged as chat', async () => {
    const { svc, tickets } = build();
    await svc.staffSend('t1', 'tk', 'u1', 'On my way');
    expect(tickets.addNote).toHaveBeenCalledWith('t1', 'tk', 'u1', { note: 'On my way', visibility: 'PUBLIC' }, { channel: 'CHAT' });
  });

  it('staff cannot message on a closed ticket; the customer can (it reopens like an email reply)', async () => {
    const { svc } = build({ status: 'CLOSED' });
    expect((await svc.staffView('t1', 'tk')).canSend).toBe(false);
    expect((await svc.customerView(token())).canSend).toBe(true);
  });

  it('a ticket without a customer has nobody to chat with', async () => {
    const { svc } = build({ raisedForCustomerId: null });
    await expect(svc.staffSend('t1', 'tk', 'u1', 'hi')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('typing: each side sees the other typing for a few seconds; sending clears it', async () => {
    jest.useFakeTimers({ now: Date.now(), doNotFake: ['nextTick', 'setImmediate'] });
    try {
      const { svc } = build();
      await svc.customerTyping(token());
      expect((await svc.staffView('t1', 'tk')).counterpart.typing).toBe(true);
      expect((await svc.customerView(token())).counterpart.typing).toBe(false); // own typing is not echoed

      jest.advanceTimersByTime(8000);
      expect((await svc.staffView('t1', 'tk')).counterpart.typing).toBe(false);

      await svc.staffTyping('t1', 'tk');
      expect((await svc.customerView(token())).counterpart.typing).toBe(true);
      await svc.staffSend('t1', 'tk', 'u1', 'Done');
      expect((await svc.customerView(token())).counterpart.typing).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });

  it('typing for a ticket of another company is refused', async () => {
    const { svc, prisma } = build();
    prisma.serviceTicket.count.mockResolvedValue(0);
    await expect(svc.staffTyping('other-tenant', 'tk')).rejects.toBeInstanceOf(NotFoundException);
  });
});
