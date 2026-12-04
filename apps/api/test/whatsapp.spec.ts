import { createHmac } from 'crypto';
import { encryptSecret } from '@kalpak/auth';
import { normalizePhone, templateParam, WhatsAppService } from '../src/core/whatsapp/whatsapp.service';
import { WhatsAppNotificationAdapter } from '../src/modules/notifications/adapters/whatsapp-notification.adapter';
import { NotificationsService } from '../src/modules/notifications/notifications.service';
import { WhatsAppInboundService } from '../src/modules/whatsapp/whatsapp-inbound.service';

const KEY = 'test_key_for_whatsapp_specs_min_32_characters';
jest.spyOn(WhatsAppService.prototype as any, 'key', 'get').mockReturnValue(KEY);
const CONN = {
  id: '11111111-1111-4111-8111-111111111111',
  tenantId: 't1',
  phoneNumberId: '123456789012345',
  accessTokenEnc: encryptSecret('EAAtoken', KEY),
  appSecretEnc: encryptSecret('app-secret', KEY),
  verifyToken: 'verify-abc',
  templateName: 'kalpak_ticket_update',
  templateLanguage: 'en',
  isActive: true,
  lastError: null,
};

function prismaMock(opts: { conn?: any; windowOpen?: boolean } = {}) {
  const logged: any[] = [];
  const prisma: any = {
    whatsAppConnection: {
      findUnique: jest.fn().mockResolvedValue(opts.conn === undefined ? CONN : opts.conn),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    whatsAppMessage: {
      findFirst: jest.fn().mockResolvedValue(opts.windowOpen ? { id: 'in1' } : null),
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn(async ({ data }: any) => (logged.push(data), { id: `log${logged.length}`, ...data })),
      update: jest.fn().mockResolvedValue({}),
    },
  };
  return { prisma, logged };
}

const okFetch = () =>
  jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ messages: [{ id: 'wamid.OUT1' }] }) });

describe('WhatsApp helpers', () => {
  it('normalises Indian and international numbers', () => {
    expect(normalizePhone('+91 98765-43210')).toBe('919876543210');
    expect(normalizePhone('098765 43210')).toBe('919876543210');
    expect(normalizePhone('9876543210')).toBe('919876543210');
    expect(normalizePhone('0044 20 7946 0958')).toBe('442079460958');
    expect(normalizePhone('N/A')).toBeNull();
    expect(normalizePhone('12345')).toBeNull();
  });

  it('cleans template parameters the way Meta requires', () => {
    expect(templateParam('line1\n\nline2\t  x     y')).toBe('line1 line2 x y');
    expect(templateParam('')).toBe('-');
  });
});

describe('WhatsAppService.send', () => {
  it('uses the approved template outside the 24 h window', async () => {
    const { prisma, logged } = prismaMock();
    const fetchMock = okFetch();
    (global as any).fetch = fetchMock;
    const svc = new WhatsAppService(prisma, { has: async () => true } as any);
    const r = await svc.send('t1', { to: '+91 98765 43210', text: 'hello', template: { reference: 'KAL-1', update: 'assigned' } });
    expect(r).toMatchObject({ ok: true, kind: 'TEMPLATE', messageId: 'wamid.OUT1' });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toContain('/123456789012345/messages');
    expect(init.headers.Authorization).toBe('Bearer EAAtoken');
    const body = JSON.parse(init.body);
    expect(body.to).toBe('919876543210');
    expect(body.template.name).toBe('kalpak_ticket_update');
    expect(body.template.components[0].parameters.map((p: any) => p.text)).toEqual(['KAL-1', 'assigned', 'Reply to this message to talk to our team.']);
    expect(logged[0]).toMatchObject({ direction: 'OUT', kind: 'TEMPLATE', status: 'SENT', waMessageId: 'wamid.OUT1' });
  });

  it('sends free normal text while the customer window is open', async () => {
    const { prisma } = prismaMock({ windowOpen: true });
    const fetchMock = okFetch();
    (global as any).fetch = fetchMock;
    const svc = new WhatsAppService(prisma, { has: async () => true } as any);
    const r = await svc.send('t1', { to: '9876543210', text: 'Engineer is on the way', template: { reference: 'KAL-1', update: 'x' } });
    expect(r.kind).toBe('TEXT');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).text.body).toBe('Engineer is on the way');
  });

  it('records Meta errors and reports failure', async () => {
    const { prisma, logged } = prismaMock();
    (global as any).fetch = jest.fn().mockResolvedValue({ ok: false, status: 400, json: async () => ({ error: { message: 'Template name does not exist' } }) });
    const svc = new WhatsAppService(prisma, { has: async () => true } as any);
    const r = await svc.send('t1', { to: '9876543210', text: 'x', template: { reference: 'KAL-1', update: 'x' } });
    expect(r).toMatchObject({ ok: false, error: 'Template name does not exist' });
    expect(logged[0].status).toBe('FAILED');
    expect(prisma.whatsAppConnection.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { lastError: 'Template name does not exist' } }));
  });

  it('does nothing when not connected or not in the plan', async () => {
    (global as any).fetch = okFetch();
    const notConnected = new WhatsAppService(prismaMock({ conn: null }).prisma, { has: async () => true } as any);
    expect((await notConnected.send('t1', { to: '9876543210', text: 'x', template: { reference: 'a', update: 'b' } })).ok).toBe(false);
    const noPlan = new WhatsAppService(prismaMock().prisma, { has: async () => false } as any);
    expect(await noPlan.isConnected('t1')).toBe(false);
    expect((global as any).fetch).not.toHaveBeenCalled();
  });
});

describe('WhatsApp webhook security', () => {
  it('answers Meta verification only with the right token', async () => {
    const svc = new WhatsAppService(prismaMock().prisma);
    expect(await svc.verifyChallenge(CONN.id, 'subscribe', 'verify-abc', '42')).toBe('42');
    expect(await svc.verifyChallenge(CONN.id, 'subscribe', 'wrong', '42')).toBeNull();
    expect(await svc.verifyChallenge('not-a-uuid', 'subscribe', 'verify-abc', '42')).toBeNull();
  });

  it('accepts only bodies signed with the company app secret', async () => {
    const svc = new WhatsAppService(prismaMock().prisma);
    const raw = Buffer.from('{"entry":[]}');
    const good = 'sha256=' + createHmac('sha256', 'app-secret').update(raw).digest('hex');
    const bad = 'sha256=' + createHmac('sha256', 'other').update(raw).digest('hex');
    expect(await svc.verifySignature(CONN.id, raw, good)).toBeTruthy();
    expect(await svc.verifySignature(CONN.id, raw, bad)).toBeNull();
    expect(await svc.verifySignature(CONN.id, raw, undefined)).toBeNull();
  });
});

describe('Customer updates: WhatsApp first, email as fallback', () => {
  function build(setting: string, wa: { ok: boolean }, windowOpen = false) {
    const prisma: any = {
      tenantPolicy: { findUnique: jest.fn().mockResolvedValue({ notificationChannels: setting }) },
      tenant: { findUnique: jest.fn().mockResolvedValue({ slug: 'acme' }) },
      serviceTicket: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    const email = { send: jest.fn().mockResolvedValue({}) };
    const whatsapp = {
      isConfigured: jest.fn().mockResolvedValue(true),
      windowOpen: jest.fn().mockResolvedValue(windowOpen),
      send: jest.fn().mockResolvedValue(wa),
    };
    const svc = new NotificationsService(prisma, email as any, whatsapp as any, { has: async () => true } as any);
    const reply = () =>
      svc.dispatchPublicReply({
        tenantId: 't1',
        ticket: { id: 'tk', ticketNumber: 'KAL-1', title: 'Pump' },
        message: 'We will visit tomorrow',
        authorName: 'Ravi',
        customerEmail: 'c@x.com',
        customerPhone: '+919876543210',
      });
    return { email, whatsapp, reply };
  }

  it('WhatsApp only: sends on WhatsApp, no email', async () => {
    const { email, whatsapp, reply } = build('WHATSAPP', { ok: true });
    await reply();
    expect(whatsapp.send).toHaveBeenCalledWith(expect.objectContaining({ toPhone: '+919876543210', ticketId: 'tk' }));
    expect(email.send).not.toHaveBeenCalled();
  });

  it('WhatsApp failed: falls back to email', async () => {
    const { email, reply } = build('WHATSAPP', { ok: false });
    await reply();
    expect(email.send).toHaveBeenCalledTimes(1);
  });

  it('email company, customer chatting on WhatsApp now: answer goes to WhatsApp instead', async () => {
    const { email, whatsapp, reply } = build('EMAIL', { ok: true }, true);
    await reply();
    expect(whatsapp.send).toHaveBeenCalled();
    expect(email.send).not.toHaveBeenCalled();
  });

  it('email company, customer not on WhatsApp: email only', async () => {
    const { email, whatsapp, reply } = build('EMAIL', { ok: true }, false);
    await reply();
    expect(whatsapp.send).not.toHaveBeenCalled();
    expect(email.send).toHaveBeenCalledTimes(1);
  });
});

describe('Incoming WhatsApp messages', () => {
  const payload = (id = 'wamid.IN1', text = 'Pump motor is making noise since morning') => ({
    entry: [
      {
        changes: [
          {
            value: {
              contacts: [{ wa_id: '919876543210', profile: { name: 'Asha' } }],
              messages: [{ id, from: '919876543210', type: 'text', text: { body: text } }],
            },
          },
        ],
      },
    ],
  });

  function build(opts: { existingCustomer?: boolean; openTicket?: boolean; seen?: boolean } = {}) {
    const prisma: any = {
      whatsAppMessage: {
        findUnique: jest.fn().mockResolvedValue(opts.seen ? { id: 'x' } : null),
        create: jest.fn().mockResolvedValue({ id: 'log1' }),
        update: jest.fn().mockResolvedValue({}),
      },
      customer: {
        findMany: jest.fn().mockResolvedValue(opts.existingCustomer ? [{ id: 'c1', phone: '+91 98765 43210', alternatePhone: null }] : []),
        create: jest.fn().mockResolvedValue({ id: 'cNew', phone: '+919876543210', alternatePhone: null }),
      },
      serviceTicket: { findFirst: jest.fn().mockResolvedValue(opts.openTicket ? { id: 'tk1' } : null) },
    };
    const whatsapp = { planAllows: jest.fn().mockResolvedValue(true), markInbound: jest.fn(), applyStatuses: jest.fn() };
    const tickets = {
      handleCustomerReply: jest.fn().mockResolvedValue({ ticketId: 'tk1', action: 'NOTED' }),
      createTicket: jest.fn().mockResolvedValue({ id: 'tkNew' }),
    };
    const svc = new WhatsAppInboundService(prisma, whatsapp as any, tickets as any);
    return { svc, prisma, tickets };
  }

  it('adds the message to the customer open ticket chat', async () => {
    const { svc, tickets } = build({ existingCustomer: true, openTicket: true });
    await svc.handleWebhook('t1', payload());
    expect(tickets.handleCustomerReply).toHaveBeenCalledWith('t1', 'tk1', expect.objectContaining({ source: 'WHATSAPP', body: 'Pump motor is making noise since morning' }));
    expect(tickets.createTicket).not.toHaveBeenCalled();
  });

  it('new customer, no open ticket: creates the customer and a ticket', async () => {
    const { svc, prisma, tickets } = build();
    await svc.handleWebhook('t1', payload());
    expect(prisma.customer.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ contactPerson: 'Asha', phone: '+919876543210' }) }));
    expect(tickets.createTicket).toHaveBeenCalledWith('t1', null, expect.objectContaining({ source: 'WHATSAPP', raisedForCustomerId: 'cNew', raisedBy: 'CUSTOMER' }));
  });

  it('handles a message Meta delivers twice only once', async () => {
    const { svc, tickets } = build({ seen: true });
    await svc.handleWebhook('t1', payload());
    expect(tickets.createTicket).not.toHaveBeenCalled();
    expect(tickets.handleCustomerReply).not.toHaveBeenCalled();
  });
});

describe('WhatsAppNotificationAdapter', () => {
  it('is "not configured" without the WhatsApp service (email is used)', async () => {
    expect(await new WhatsAppNotificationAdapter().isConfigured('t1')).toBe(false);
  });
});

describe('"Set up template for me"', () => {
  const withWaba = { ...CONN, businessAccountId: '987654321098765', templateName: 'infosysapp' };
  function build(conn: any) {
    const { prisma } = prismaMock({ conn });
    prisma.whatsAppConnection.update = jest.fn().mockResolvedValue({});
    prisma.whatsAppMessage.groupBy = jest.fn().mockResolvedValue([]);
    return { svc: new WhatsAppService(prisma, { has: async () => true } as any), prisma };
  }
  const reply = (body: any, ok = true) => ({ ok, status: ok ? 200 : 400, json: async () => body });

  it('needs the numeric WhatsApp Business Account ID', async () => {
    const { svc } = build({ ...withWaba, businessAccountId: 'someone@gmail.com' });
    await expect(svc.setupTemplate('t1')).rejects.toThrow(/WhatsApp Business Account ID/);
  });

  it('approved in another language → Kalpak switches to that language', async () => {
    (global as any).fetch = jest.fn().mockResolvedValue(reply({ data: [{ name: 'infosysapp', language: 'en_US', status: 'APPROVED' }] }));
    const { svc, prisma } = build(withWaba);
    const r = await svc.setupTemplate('t1');
    expect(r.status).toBe('READY');
    expect(r.message).toContain('en_US');
    expect(prisma.whatsAppConnection.update).toHaveBeenCalledWith({ where: { tenantId: 't1' }, data: { templateLanguage: 'en_US', lastError: null } });
  });

  it('missing → creates it in Meta as a Utility template with the standard text', async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce(reply({ data: [] }))
      .mockResolvedValueOnce(reply({ id: 'tpl1', status: 'PENDING', category: 'UTILITY' }));
    (global as any).fetch = fetchMock;
    const { svc } = build(withWaba);
    const r = await svc.setupTemplate('t1');
    expect(r.status).toBe('CREATED');
    const [url, init] = fetchMock.mock.calls[1];
    expect(url).toContain('/987654321098765/message_templates');
    const body = JSON.parse(init.body);
    expect(body).toMatchObject({ name: 'infosysapp', language: 'en', category: 'UTILITY' });
    expect(body.components[0].text).toContain('{{1}}');
    expect(init.headers.Authorization).toBe('Bearer EAAtoken');
  });

  it('pending or rejected → says so, creates nothing', async () => {
    (global as any).fetch = jest.fn().mockResolvedValue(reply({ data: [{ name: 'infosysapp', language: 'en', status: 'REJECTED', rejected_reason: 'INVALID_FORMAT' }] }));
    const r = await build(withWaba).svc.setupTemplate('t1');
    expect(r.status).toBe('REJECTED');
    expect(r.message).toContain('INVALID_FORMAT');
    expect((global as any).fetch).toHaveBeenCalledTimes(1);
  });
});

describe('Send test repairs the template by itself', () => {
  const reply = (body: any, ok = true) => ({ ok, status: ok ? 200 : 400, json: async () => body });
  function build(conn: any) {
    const { prisma } = prismaMock({ conn });
    prisma.whatsAppConnection.update = jest.fn().mockResolvedValue({});
    prisma.whatsAppMessage.groupBy = jest.fn().mockResolvedValue([]);
    return { svc: new WhatsAppService(prisma, { has: async () => true } as any), prisma };
  }
  const templateError = reply({ error: { message: '(#132001) Template name does not exist in the translation' } }, false);

  it('wrong language → switches to the approved one and the retry is sent', async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce(reply({ error: { message: '(#131047) Re-engagement message' } }, false)) // text first: outside 24 h
      .mockResolvedValueOnce(templateError) // then template
      .mockResolvedValueOnce(reply({ data: [{ name: 'kalpak_ticket_update', language: 'en_US', status: 'APPROVED' }] })) // list
      .mockResolvedValueOnce(reply({ error: { message: '(#131047) Re-engagement message' } }, false)) // retry: text
      .mockResolvedValueOnce(reply({ messages: [{ id: 'wamid.OK' }] })); // retry: template
    (global as any).fetch = fetchMock;
    const { svc, prisma } = build({ ...CONN, businessAccountId: '987654321098765' });
    const r = await svc.sendTest('t1', '+91 98765 43210');
    expect(r.ok).toBe(true);
    expect(r.hint).toContain('fixed the template');
    expect(prisma.whatsAppConnection.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ templateLanguage: 'en_US' }) }));
  });

  it('no account ID typed → found from the token; template created; hello_world proves the connection', async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce(reply({ error: { message: '(#131047) Re-engagement message' } }, false)) // text first: outside 24 h
      .mockResolvedValueOnce(templateError) // then template
      .mockResolvedValueOnce(reply({ data: { granular_scopes: [{ scope: 'whatsapp_business_management', target_ids: ['555666777888999'] }] } })) // debug_token
      .mockResolvedValueOnce(reply({ data: [] })) // list: none
      .mockResolvedValueOnce(reply({ id: 'tpl', status: 'PENDING' })) // create
      .mockResolvedValueOnce(reply({ messages: [{ id: 'wamid.HELLO' }] })); // hello_world
    (global as any).fetch = fetchMock;
    const { svc, prisma } = build({ ...CONN, businessAccountId: 'someone@gmail.com' });
    const r = await svc.sendTest('t1', '+91 98765 43210');
    expect(prisma.whatsAppConnection.update).toHaveBeenCalledWith({ where: { tenantId: 't1' }, data: { businessAccountId: '555666777888999' } });
    expect(fetchMock.mock.calls[4][0]).toContain('/555666777888999/message_templates');
    expect(JSON.parse(fetchMock.mock.calls[5][1].body).template).toEqual({ name: 'hello_world', language: { code: 'en_US' } });
    expect(r).toMatchObject({ ok: false, connectionWorks: true });
    expect(r.hint).toContain('connection works');
    expect(r.hint).toContain('waiting for approval');
  });

  it('template not approved yet but the customer wrote in the last 24 h → sent as normal text', async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce(templateError)
      .mockResolvedValueOnce(reply({ messages: [{ id: 'wamid.TEXT' }] }));
    (global as any).fetch = fetchMock;
    const { svc } = build(CONN);
    const r = await svc.send('t1', { to: '9876543210', text: 'Your ticket ACM-1 is in progress', template: { reference: 'ACM-1', update: 'In progress' } });
    expect(r.ok).toBe(true);
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toMatchObject({ type: 'text', text: { body: 'Your ticket ACM-1 is in progress' } });
  });

  it('Send test uses a normal text first (reliable inside the 24 h window)', async () => {
    const fetchMock = jest.fn().mockResolvedValueOnce(reply({ messages: [{ id: 'wamid.TEXT' }] }));
    (global as any).fetch = fetchMock;
    const r = await build(CONN).svc.sendTest('t1', '+91 98765 43210');
    expect(r.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).type).toBe('text');
  });
});
