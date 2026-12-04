import { classifyTicket, detectPriority } from '../src/modules/tickets/ticket-classifier';
import { DepartmentRoutingService } from '../src/modules/email-integration/department-routing.service';

const IT = { id: 'd-it', name: 'IT Support', code: 'IT', routingKeywords: [] as string[] };
const ELEC = { id: 'd-elec', name: 'Electrical', code: 'ELEC', routingKeywords: ['vfd', 'tripping', 'drive fault'] };
const MECH = { id: 'd-mech', name: 'Mechanical', code: 'MECH', routingKeywords: [] as string[] };
const SALES = { id: 'd-sales', name: 'Sales', code: 'SALES', routingKeywords: [] as string[] };
const depts = [IT, ELEC, MECH, SALES];
const products = [
  { id: 'p-cnc', name: 'CNC Lathe Pro', modelNumber: 'KX-500', departmentId: 'd-mech' },
  { id: 'p-pump', name: 'Aqua Pump', modelNumber: 'AP-20', departmentId: null },
];

describe('ticket classifier', () => {
  it('uses the product of the ticket/machine first', () => {
    const c = classifyTicket({ title: 'VFD tripping again', description: 'drive fault', productId: 'p-cnc' }, depts, products);
    expect(c.departmentId).toBe('d-mech');
    expect(c.reason).toContain('CNC Lathe Pro');
  });

  it('recognises a product model number in the text', () => {
    const c = classifyTicket({ title: 'Our KX-500 makes noise', description: 'since Monday' }, depts, products);
    expect(c.departmentId).toBe('d-mech');
    expect(c.matched).toEqual(['KX-500']);
  });

  it("prefers the company's own keywords, most matches wins", () => {
    const c = classifyTicket({ title: 'Machine stopped', description: 'The VFD keeps tripping with a drive fault' }, depts, products);
    expect(c.departmentId).toBe('d-elec');
    expect(c.matched).toEqual(['vfd', 'tripping', 'drive fault']);
  });

  it('matches a department named in the text', () => {
    const c = classifyTicket({ title: 'Question for sales', description: 'Please send a quotation' }, depts, products);
    expect(c.departmentId).toBe('d-sales');
  });

  it('falls back to built-in keywords mapped by department code', () => {
    const c = classifyTicket({ title: 'Laptop cannot join wifi', description: 'office network is fine for others' }, depts, products);
    expect(c.departmentId).toBe('d-it');
    expect(c.category).toBe('Information Technology & Networks');
  });

  it('matches whole words only ("it", "with", "firewall" are not false hits)', () => {
    const c = classifyTicket({ title: 'Help with it please', description: 'nothing specific here' }, depts, products);
    expect(c.departmentId).toBeNull();
    expect(detectPriority('our firewall config').priority).toBe('MEDIUM');
    expect(detectPriority('there is a fire in the panel room').priority).toBe('CRITICAL');
  });

  it('returns no department (company default applies) when nothing matches; never just the first one', () => {
    const c = classifyTicket({ title: 'Hello there', description: 'Please call me back tomorrow' }, depts, products);
    expect(c.departmentId).toBeNull();
    expect(c.reason).toBeNull();
  });

  it('detects priority from urgency words', () => {
    expect(detectPriority('Production stopped on line 2').priority).toBe('CRITICAL');
    expect(detectPriority('Printer not working, urgent').priority).toBe('HIGH');
    expect(detectPriority('How to export a report?').priority).toBe('LOW');
    expect(detectPriority('Please update my address').priority).toBe('MEDIUM');
    expect(detectPriority('Please update my address').reason).toBeNull();
  });
});

describe('DepartmentRoutingService (email) uses the classifier', () => {
  it('routes by company keywords and gives a reason', async () => {
    const prisma: any = {
      department: { findMany: jest.fn().mockResolvedValue([IT, ELEC]) },
      product: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const r = await new DepartmentRoutingService(prisma).routeInboundEmail('t1', 'VFD tripping', 'urgent please');
    expect(r.departmentId).toBe('d-elec');
    expect(r.priority).toBe('HIGH');
    expect(r.reason).toContain('vfd');
  });

  it('no longer dumps unmatched emails into the first department', async () => {
    const prisma: any = { department: { findMany: jest.fn().mockResolvedValue([SALES, ELEC]) } };
    const r = await new DepartmentRoutingService(prisma).routeInboundEmail('t1', 'Hello', 'just saying hi');
    expect(r.departmentId).toBeUndefined();
  });
});

describe('createTicket automatic flow', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { TicketsService } = require('../src/modules/tickets/tickets.service');

  function build(policy: any, aiRouting?: any) {
    const created: any[] = [];
    const timeline: any[] = [];
    const prisma: any = {
      tenantPolicy: { findUnique: jest.fn().mockResolvedValue(policy) },
      department: { findMany: jest.fn().mockResolvedValue([IT, ELEC]), findFirst: jest.fn().mockResolvedValue(IT) },
      product: { findMany: jest.fn().mockResolvedValue([]) },
      serviceTicket: { findUnique: jest.fn().mockResolvedValue(null) },
      $transaction: jest.fn(async (cb: any) =>
        cb({
          serviceTicket: { create: jest.fn(async ({ data }: any) => (created.push(data), { id: 'tk', ...data, department: null })) },
          ticketTimeline: { create: jest.fn(async ({ data }: any) => timeline.push(data)) },
        }),
      ),
    };
    const assignment = { autoAssignTicket: jest.fn().mockResolvedValue({ outcome: 'QUEUED', departmentId: null }) };
    const svc = new TicketsService(prisma, { record: jest.fn() }, { dispatchTicketCreated: jest.fn() }, assignment, undefined, aiRouting);
    jest.spyOn(svc as any, 'generateTicketNumber').mockResolvedValue('KAL-1');
    return { svc, created, timeline };
  }

  const dto = { title: 'VFD tripping on line 2', description: 'Production stopped since morning', source: 'PORTAL' };

  it('routes, sets priority and explains both in an internal note', async () => {
    const { svc, created, timeline } = build({ autoRouting: true });
    await svc.createTicket('t1', 'u1', { ...dto });
    expect(created[0].departmentId).toBe('d-elec');
    expect(created[0].priority).toBe('CRITICAL');
    const note = timeline.find((e) => e.eventType === 'NOTE_ADDED');
    expect(note.visibility).toBe('INTERNAL');
    expect(note.note).toContain('Auto-routed to Electrical');
    expect(note.note).toContain('Priority set to CRITICAL');
  });

  it('keeps what a person chose (department and priority)', async () => {
    const { svc, created, timeline } = build({ autoRouting: true });
    await svc.createTicket('t1', 'u1', { ...dto, departmentId: 'd-it', priority: 'LOW' });
    expect(created[0].departmentId).toBe('d-it');
    expect(created[0].priority).toBe('LOW');
    expect(timeline.some((e) => e.eventType === 'NOTE_ADDED')).toBe(false);
  });

  it('does nothing automatic when the company turned the flow off', async () => {
    const { svc, created } = build({ autoRouting: false });
    await svc.createTicket('t1', 'u1', { ...dto });
    expect(created[0].departmentId).toBeUndefined();
    expect(created[0].priority).toBe('MEDIUM');
  });

  it('records how sure the routing is', async () => {
    const { svc, created } = build({ autoRouting: true });
    await svc.createTicket('t1', 'u1', { ...dto });
    expect(created[0]).toMatchObject({ routingMethod: 'KEYWORDS', routingConfidence: 80 });
    const chosen = build({ autoRouting: true });
    await chosen.svc.createTicket('t1', 'u1', { ...dto, departmentId: 'd-it' });
    expect(chosen.created[0]).toMatchObject({ routingMethod: 'STAFF', routingConfidence: 100 });
  });

  it('asks the AI only when the rules are unsure, and saves its suggestion', async () => {
    const ai = {
      suggest: jest.fn().mockResolvedValue({
        suggestion: { departmentId: 'd-elec', departmentName: 'Electrical', confidence: 90, reason: 'motor problem', language: 'Hinglish', provider: 'Gemini' },
        trust: false,
        error: null,
        attempted: true,
      }),
    };
    const { svc, created, timeline } = build({ autoRouting: true }, ai);
    await svc.createTicket('t1', 'u1', { title: 'machine band ho gayi', description: 'motor garam ho raha hai', source: 'PORTAL' });
    expect(ai.suggest).toHaveBeenCalledTimes(1);
    expect(created[0]).toMatchObject({ departmentId: 'd-elec', routingMethod: 'AI', routingConfidence: 55 });
    expect(created[0].aiRoutingSuggestion).toMatchObject({ departmentName: 'Electrical', used: true });
    expect(timeline.find((e) => e.eventType === 'NOTE_ADDED').note).toContain('AI (Gemini, Hinglish) chose Electrical');

    const sure = build({ autoRouting: true }, ai);
    await sure.svc.createTicket('t1', 'u1', { ...dto });
    expect(ai.suggest).toHaveBeenCalledTimes(1); // confident rules: no AI call
  });

  it('carries on without AI when it fails, and says why', async () => {
    const ai = { suggest: jest.fn().mockResolvedValue({ suggestion: null, trust: false, error: 'AI did not answer in time', attempted: true }) };
    const { svc, created, timeline } = build({ autoRouting: true }, ai);
    await svc.createTicket('t1', 'u1', { title: 'hello', description: 'something odd', source: 'PORTAL' });
    expect(created[0].departmentId).toBeUndefined();
    expect(timeline.find((e) => e.eventType === 'NOTE_ADDED').note).toContain('AI routing skipped: AI did not answer in time');
  });
});
