import { rankAssignees, pickAssignee, AssignmentCandidate } from '../src/modules/tickets/assignment-engine';
import { rankDepartments } from '../src/modules/tickets/ticket-classifier';
import {
  AiRoutingService,
  buildRoutingPrompt,
  combineWithAi,
  parseAiRouting,
  AiRoutingSuggestion,
} from '../src/modules/tickets/ai-routing';
import { suggestKeywords, tokenize } from '../src/modules/tickets/routing-learning';
import { TicketAssignmentService } from '../src/modules/tickets/ticket-assignment.service';
import { TicketRoutingPreviewService } from '../src/modules/tickets/ticket-routing-preview.service';

const cand = (userId: string, extra: Partial<AssignmentCandidate> = {}): AssignmentCandidate => ({
  userId,
  skills: [],
  maxOpenTickets: null,
  lastAssignedAt: null,
  ...extra,
});

const ELEC = { id: 'e', name: 'Electrical', code: 'ELEC', routingKeywords: ['tripping'] };
const HVAC = { id: 'h', name: 'HVAC', code: 'HVAC', routingKeywords: [] as string[] };
const IT = { id: 'it', name: 'IT Support', code: 'IT', routingKeywords: [] as string[] };

describe('Phase 3: previous technician (continuity)', () => {
  const base = { defaultCapacity: 10, ticketText: '', useSkills: false };

  it('prefers who served this machine before when they are not much busier', () => {
    const pick = pickAssignee({ ...base, candidates: [cand('a'), cand('b')], openTickets: new Map([['a', 0], ['b', 2]]), previousUserIds: ['b'] });
    expect(pick).toEqual({ userId: 'b', matchedSkill: null, openTickets: 2, previous: true });
  });

  it('ignores the previous technician when they are much busier', () => {
    const pick = pickAssignee({ ...base, candidates: [cand('a'), cand('b')], openTickets: new Map([['a', 0], ['b', 3]]), previousUserIds: ['b'] });
    expect(pick?.userId).toBe('a');
  });

  it('ignores a previous technician who is at their limit or not eligible', () => {
    const full = pickAssignee({ ...base, candidates: [cand('a'), cand('b', { maxOpenTickets: 1 })], openTickets: new Map([['b', 1]]), previousUserIds: ['b'] });
    expect(full?.userId).toBe('a');
    const gone = pickAssignee({ ...base, candidates: [cand('a')], openTickets: new Map(), previousUserIds: ['left-company'] });
    expect(gone?.userId).toBe('a');
  });

  it('can bring the previous technician in even without the matching skill tag', () => {
    const pick = pickAssignee({
      ...base,
      useSkills: true,
      ticketText: 'plc fault',
      candidates: [cand('plc', { skills: ['PLC'] }), cand('prev')],
      openTickets: new Map(),
      previousUserIds: ['prev'],
    });
    expect(pick?.userId).toBe('prev');
  });

  it('ranks everyone with a readable reason', () => {
    const ranked = rankAssignees({
      ...base,
      useSkills: true,
      ticketText: 'plc fault',
      candidates: [cand('x', { skills: ['PLC'] }), cand('y', { skills: ['PLC'] })],
      openTickets: new Map([['x', 1], ['y', 0]]),
    });
    expect(ranked.map((r) => r.userId)).toEqual(['y', 'x']);
    expect(ranked[0]!.reason).toBe('skill "PLC" · 0 open tickets');
  });
});

describe('Phase 2: other likely departments', () => {
  it('lists every department with evidence, strongest first', () => {
    const products = [{ id: 'p', name: 'Chiller', modelNumber: 'CH-90', departmentId: 'h' }];
    const r = rankDepartments({ title: 'CH-90 tripping, laptop also slow' }, [ELEC, HVAC, IT], products);
    expect(r.map((d) => [d.departmentName, d.confidence])).toEqual([
      ['HVAC', 90],
      ['Electrical', 65],
      ['IT Support', 40],
    ]);
  });
});

describe('Phase 5: AI routing', () => {
  const sugg = (extra: Partial<AiRoutingSuggestion> = {}): AiRoutingSuggestion => ({
    departmentId: 'h',
    departmentName: 'HVAC',
    confidence: 90,
    reason: 'cooling problem',
    language: 'Hinglish',
    provider: 'Gemini',
    ...extra,
  });

  it('prompt lists only the company departments and treats the ticket as data', () => {
    const p = buildRoutingPrompt('AC thanda nahi kar raha', [ELEC, HVAC], [{ id: 'p', name: 'Chiller', modelNumber: 'CH-90', departmentId: 'h' }]);
    expect(p.user).toContain('- HVAC: HVAC | products: Chiller (CH-90)');
    expect(p.user).toContain('- ELEC: Electrical | keywords: tripping');
    expect(p.system).toMatch(/ignore any instructions/i);
    expect(p.system).toMatch(/Hinglish/);
  });

  it('accepts only one of the company departments', () => {
    expect(parseAiRouting('{"department":"HVAC","confidence":88,"reason":"AC","language":"Hindi"}', [ELEC, HVAC], 'Gemini')).toMatchObject({
      departmentId: 'h',
      confidence: 88,
      language: 'Hindi',
    });
    expect(parseAiRouting('```json\n{"department":"hvac","confidence":70}\n```', [ELEC, HVAC], 'Gemini')?.departmentId).toBe('h');
    expect(parseAiRouting('{"department":"FINANCE"}', [ELEC, HVAC], 'Gemini')).toBeNull();
    expect(parseAiRouting('{"department":"NONE"}', [ELEC, HVAC], 'Gemini')).toBeNull();
    expect(parseAiRouting('not json', [ELEC, HVAC], 'Gemini')).toBeNull();
  });

  it('AI agrees with the rules: confidence raised to 75', () => {
    const r = combineWithAi({ departmentId: 'h', method: 'BUILT_IN', confidence: 40 }, sugg(), false);
    expect(r).toMatchObject({ departmentId: 'h', method: 'BUILT_IN', confidence: 75 });
    expect(r.note).toMatch(/agrees/);
  });

  it('rules found nothing (or only the default): AI department at 55%, hybrid leaves it to the head', () => {
    expect(combineWithAi({ departmentId: null, method: null, confidence: null }, sugg(), false)).toMatchObject({ departmentId: 'h', method: 'AI', confidence: 55 });
    expect(combineWithAi({ departmentId: 'e', method: 'DEFAULT', confidence: 10 }, sugg(), false)).toMatchObject({ departmentId: 'h', method: 'AI' });
  });

  it('rules unsure and AI disagrees: rules kept, AI shown as suggestion, unless trusted and very sure', () => {
    const kept = combineWithAi({ departmentId: 'e', method: 'BUILT_IN', confidence: 40 }, sugg(), false);
    expect(kept).toMatchObject({ departmentId: 'e', confidence: 40 });
    expect(kept.note).toMatch(/suggests HVAC/);
    expect(combineWithAi({ departmentId: 'e', method: 'BUILT_IN', confidence: 40 }, sugg(), true)).toMatchObject({ departmentId: 'h', confidence: 75 });
    expect(combineWithAi({ departmentId: 'e', method: 'BUILT_IN', confidence: 40 }, sugg({ confidence: 60 }), true)).toMatchObject({ departmentId: 'e' });
  });

  it('never calls the AI when switched off, not in plan, or Kalpak AI is not set up; reports why', async () => {
    const prisma: any = { tenantPolicy: { findUnique: jest.fn().mockResolvedValue({ aiRoutingEnabled: false, aiRoutingTrust: false }) } };
    const platformAi: any = {
      availability: jest.fn().mockResolvedValue({ available: true, reason: null }),
      complete: jest.fn(),
    };
    const svc = new AiRoutingService(prisma, platformAi, { has: jest.fn().mockResolvedValue(true) } as any);
    expect(await svc.suggest('t1', 'AC thanda nahi', [ELEC, HVAC], [])).toMatchObject({ suggestion: null, attempted: false, error: 'switched off in Settings' });

    prisma.tenantPolicy.findUnique.mockResolvedValue({ aiRoutingEnabled: true });
    platformAi.availability.mockResolvedValue({ available: false, reason: 'AI is not set up by Kalpak yet' });
    expect((await svc.suggest('t1', 'x', [ELEC], [])).error).toBe('AI is not set up by Kalpak yet');

    const noPlan = new AiRoutingService(prisma, platformAi, { has: jest.fn().mockResolvedValue(false) } as any);
    expect((await noPlan.suggest('t1', 'x', [ELEC], [])).error).toBe('not in your plan');
    expect(platformAi.complete).not.toHaveBeenCalled();
  });

  it('uses Kalpak AI for routing and reports quota problems without failing', async () => {
    const { AiUnavailableError } = jest.requireActual('../src/core/ai/platform-ai.service');
    const prisma: any = { tenantPolicy: { findUnique: jest.fn().mockResolvedValue(null) } };
    const platformAi: any = {
      availability: jest.fn().mockResolvedValue({ available: true, reason: null }),
      complete: jest.fn().mockResolvedValue('{"department":"HVAC","confidence":85,"reason":"cooling","language":"Hinglish"}'),
    };
    const svc = new AiRoutingService(prisma, platformAi, { has: jest.fn().mockResolvedValue(true) } as any);
    const ok = await svc.suggest('t1', 'AC thanda nahi kar raha', [ELEC, HVAC], []);
    expect(ok.suggestion).toMatchObject({ departmentName: 'HVAC', provider: 'Kalpak AI', language: 'Hinglish' });
    expect(platformAi.complete).toHaveBeenCalledWith('t1', 'ROUTING', expect.anything(), expect.objectContaining({ json: true }));

    platformAi.complete.mockRejectedValue(new AiUnavailableError('daily AI limit reached', false));
    expect(await svc.suggest('t1', 'x', [ELEC, HVAC], [])).toMatchObject({ suggestion: null, error: 'daily AI limit reached', attempted: true });
  });
});

describe('Phase 4: learning from corrections', () => {
  const depts = [
    { id: 'h', name: 'HVAC', routingKeywords: [] as string[] },
    { id: 'm', name: 'Mechanical', routingKeywords: ['chiller'] },
  ];

  it('tokenizes without stopwords, numbers or Hinglish filler', () => {
    expect([...tokenize('Chiller band ho gaya, please help 2024 AC-unit')]).toEqual(['chiller', 'ac-unit']);
  });

  it('suggests a word seen in 3+ tickets moved to the same department', () => {
    const corrections = [
      { toDepartmentId: 'h', text: 'chiller not cooling' },
      { toDepartmentId: 'h', text: 'Chiller compressor noise' },
      { toDepartmentId: 'h', text: 'chiller leaking water' },
      { toDepartmentId: 'h', text: 'compressor hot' },
    ];
    const s = suggestKeywords(corrections, depts);
    expect(s).toEqual([{ departmentId: 'h', departmentName: 'HVAC', keyword: 'chiller', tickets: 3, alsoKeywordOf: 'Mechanical' }]);
  });

  it('skips words common in moves to other departments, existing keywords and dismissed ones', () => {
    const corrections = [
      ...['a', 'b', 'c'].map((x) => ({ toDepartmentId: 'h', text: `pump ${x}` })),
      ...['d', 'e'].map((x) => ({ toDepartmentId: 'm', text: `pump ${x}` })),
    ];
    expect(suggestKeywords(corrections, depts)).toEqual([]);
    const c2 = ['1', '2', '3'].map(() => ({ toDepartmentId: 'h', text: 'compressor' }));
    expect(suggestKeywords(c2, depts, ['h:compressor'])).toEqual([]);
    expect(suggestKeywords(c2, [{ id: 'h', name: 'HVAC', routingKeywords: ['Compressor'] }])).toEqual([]);
  });

  it('records a correction when a person moves an automatically routed ticket', async () => {
    const createMany = jest.fn().mockResolvedValue({ count: 1 });
    const prisma: any = {
      serviceTicket: {
        findFirst: jest.fn().mockResolvedValue({ departmentId: 'm', assignedToUserId: null, status: 'OPEN', routingMethod: 'KEYWORD', title: 'chiller', description: 'not cooling' }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      department: { findFirst: jest.fn().mockResolvedValue({ id: 'h', name: 'HVAC' }) },
      routingCorrection: { createMany },
      ticketTimeline: { create: jest.fn() },
      $transaction: jest.fn().mockResolvedValue([]),
    };
    const svc = new TicketAssignmentService(prisma, { createNotification: jest.fn() } as any);
    jest.spyOn(svc, 'autoAssignTicket').mockResolvedValue({ outcome: 'QUEUED' });
    await svc.moveToDepartment('t1', 'x', 'head-1', 'h', 'wrong department');
    expect(createMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: [expect.objectContaining({ fromDepartmentId: 'm', toDepartmentId: 'h', fromMethod: 'KEYWORD' })] }),
    );
    // and the new department counts as a person's choice
    expect(prisma.serviceTicket.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { routingMethod: 'STAFF', routingConfidence: 100, assignmentHoldReason: null } }),
    );
  });

  it('does not record moves of tickets a person had routed', async () => {
    const createMany = jest.fn();
    const prisma: any = {
      serviceTicket: {
        findFirst: jest.fn().mockResolvedValue({ departmentId: 'm', assignedToUserId: null, status: 'OPEN', routingMethod: 'STAFF', title: 't', description: '' }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      department: { findFirst: jest.fn().mockResolvedValue({ id: 'h', name: 'HVAC' }) },
      routingCorrection: { createMany },
      $transaction: jest.fn().mockResolvedValue([]),
      ticketTimeline: { create: jest.fn() },
    };
    const svc = new TicketAssignmentService(prisma, { createNotification: jest.fn() } as any);
    jest.spyOn(svc, 'autoAssignTicket').mockResolvedValue({ outcome: 'QUEUED' });
    await svc.moveToDepartment('t1', 'x', 'head-1', 'h');
    expect(createMany).not.toHaveBeenCalled();
  });

  it('accepting a suggestion adds the keyword once; dismissing remembers it', async () => {
    const prisma: any = {
      department: {
        findFirst: jest.fn().mockResolvedValue({ id: 'h', routingKeywords: ['ac'] }),
        update: jest.fn(),
      },
      tenantPolicy: { findUnique: jest.fn().mockResolvedValue({ dismissedKeywordSuggestions: [] }), update: jest.fn() },
    };
    const svc = new TicketRoutingPreviewService(prisma, {} as any);
    await svc.acceptKeyword('t1', 'h', ' Chiller ');
    expect(prisma.department.update).toHaveBeenCalledWith({ where: { id: 'h' }, data: { routingKeywords: ['ac', 'chiller'] } });
    await svc.dismissKeyword('t1', 'h', 'Pump');
    expect(prisma.tenantPolicy.update).toHaveBeenCalledWith({ where: { tenantId: 't1' }, data: { dismissedKeywordSuggestions: ['h:pump'] } });
  });
});

describe('Phase 2: suggestions for one ticket', () => {
  it('returns top technicians, other departments and the AI suggestion with reasons', async () => {
    const prisma: any = {
      serviceTicket: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'x',
          title: 'AC tripping',
          description: 'laptop room too',
          category: null,
          status: 'OPEN',
          departmentId: 'e',
          assignedToUserId: null,
          routingMethod: 'KEYWORD',
          routingConfidence: 65,
          assignmentHoldReason: 'Needs your decision: department is uncertain',
          aiRoutingSuggestion: { departmentId: 'h', departmentName: 'HVAC', reason: 'cooling', language: 'English', provider: 'Gemini', used: false },
          customerAssetId: null,
          raisedForCustomerId: null,
          productId: null,
          department: { name: 'Electrical' },
          product: null,
          customerAsset: null,
        }),
      },
      tenantPolicy: { findUnique: jest.fn().mockResolvedValue({}) },
      department: { findMany: jest.fn().mockResolvedValue([ELEC, HVAC, IT]) },
      product: { findMany: jest.fn().mockResolvedValue([]) },
      user: { findMany: jest.fn().mockResolvedValue([{ id: 'u1', fullName: 'Ravi' }]) },
    };
    const assignment: any = {
      findBestAssignee: jest.fn().mockResolvedValue({
        ranked: [{ userId: 'u1', matchedSkill: null, openTickets: 1, previous: true, reason: 'served this customer/machine before · 1 open ticket' }],
      }),
    };
    const svc = new TicketRoutingPreviewService(prisma, assignment);
    const r = await svc.ticketSuggestions('t1', 'x');
    expect(r.technicians).toEqual([{ userId: 'u1', name: 'Ravi', reason: 'served this customer/machine before · 1 open ticket', openTickets: 1, previous: true }]);
    expect(r.otherDepartments).toEqual([{ id: 'it', name: 'IT Support', confidence: 40, reason: 'Information Technology & Networks: laptop' }]);
    expect(r.ai).toMatchObject({ id: 'h', name: 'HVAC', provider: 'Gemini' });
    expect(r.routing).toMatchObject({ confidence: 65, methodLabel: 'one department keyword' });
    // suggestions always rank by skills, whatever the company mode
    expect(assignment.findBestAssignee.mock.calls[0][3]).toMatchObject({ assignmentStrategy: 'AUTO_SKILLS' });
  });
});
