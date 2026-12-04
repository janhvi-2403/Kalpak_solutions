import { decideHybrid, criticalModeOf } from '../src/modules/tickets/hybrid-assignment';
import { classifyTicket } from '../src/modules/tickets/ticket-classifier';
import { TicketAssignmentService } from '../src/modules/tickets/ticket-assignment.service';

const facts = (extra: Partial<Parameters<typeof decideHybrid>[0]> = {}) => ({
  routingConfidence: 90,
  routingMethod: 'MODEL',
  priority: 'MEDIUM',
  contractId: null,
  reopenCount: 0,
  ...extra,
});

describe('Routing confidence (classifier)', () => {
  const ELEC = { id: 'e', name: 'Electrical', code: 'ELEC', routingKeywords: ['vfd', 'tripping', 'drive fault'] };
  const IT = { id: 'it', name: 'IT Support', code: 'IT', routingKeywords: [] as string[] };
  const products = [{ id: 'p', name: 'Drive', modelNumber: 'VFD-200', departmentId: 'e' }];

  it('machine product = 95, model in text = 90', () => {
    expect(classifyTicket({ title: 'noise', productId: 'p' }, [ELEC, IT], products)).toMatchObject({ method: 'PRODUCT', confidence: 95 });
    expect(classifyTicket({ title: 'VFD-200 noise' }, [ELEC, IT], products)).toMatchObject({ method: 'MODEL', confidence: 90 });
  });

  it('several keywords = 80, one keyword = 65', () => {
    expect(classifyTicket({ title: 'drive fault, keeps tripping' }, [ELEC, IT], [])).toMatchObject({ method: 'KEYWORDS', confidence: 80 });
    expect(classifyTicket({ title: 'it keeps tripping' }, [ELEC, IT], [])).toMatchObject({ method: 'KEYWORD', confidence: 65 });
  });

  it('built-in words only = 40; nothing matched = 0 with no method', () => {
    expect(classifyTicket({ title: 'laptop cannot connect to wifi' }, [ELEC, IT], [])).toMatchObject({ method: 'BUILT_IN', confidence: 40 });
    expect(classifyTicket({ title: 'hello' }, [ELEC, IT], [])).toMatchObject({ method: null, confidence: 0, departmentId: null });
  });
});

describe('Hybrid decision', () => {
  it('assigns automatically when routing is confident', () => {
    expect(decideHybrid(facts(), null)).toEqual({ auto: true, holdReasons: [], notifyHead: false });
  });

  it('leaves uncertain routing to the head, with the reason', () => {
    const d = decideHybrid(facts({ routingConfidence: 40, routingMethod: 'BUILT_IN' }), null);
    expect(d.auto).toBe(false);
    expect(d.holdReasons[0]).toMatch(/40%.*general built-in words.*70%/);
  });

  it('uses the company threshold', () => {
    expect(decideHybrid(facts({ routingConfidence: 65 }), { hybridMinConfidence: 60 }).auto).toBe(true);
    expect(decideHybrid(facts({ routingConfidence: 80 }), { hybridMinConfidence: 90 }).auto).toBe(false);
  });

  it('default-department tickets (10%) always go to the head', () => {
    expect(decideHybrid(facts({ routingConfidence: 10, routingMethod: 'DEFAULT' }), null).auto).toBe(false);
  });

  it('tickets without a recorded confidence are not held for it', () => {
    expect(decideHybrid(facts({ routingConfidence: null, routingMethod: null }), null).auto).toBe(true);
  });

  it('Critical: auto + tell the head by default; head decides when configured', () => {
    expect(decideHybrid(facts({ priority: 'CRITICAL' }), null)).toMatchObject({ auto: true, notifyHead: true });
    expect(decideHybrid(facts({ priority: 'CRITICAL' }), { hybridCriticalMode: 'AUTO' })).toMatchObject({ auto: true, notifyHead: false });
    expect(decideHybrid(facts({ priority: 'CRITICAL' }), { hybridCriticalMode: 'HEAD' }).auto).toBe(false);
  });

  it('contract customers only when the company ticks it', () => {
    expect(decideHybrid(facts({ contractId: 'c1' }), null).auto).toBe(true);
    expect(decideHybrid(facts({ contractId: 'c1' }), { hybridHoldContract: true }).holdReasons).toContain('customer has a service contract');
  });

  it('tickets reopened twice go to the head unless switched off', () => {
    expect(decideHybrid(facts({ reopenCount: 2 }), null).auto).toBe(false);
    expect(decideHybrid(facts({ reopenCount: 1 }), null).auto).toBe(true);
    expect(decideHybrid(facts({ reopenCount: 3 }), { hybridHoldReopened: false }).auto).toBe(true);
  });

  it('collects every reason', () => {
    const d = decideHybrid(facts({ routingConfidence: 10, priority: 'CRITICAL', reopenCount: 2 }), { hybridCriticalMode: 'HEAD' });
    expect(d.holdReasons).toHaveLength(3);
  });

  it('unknown critical mode falls back to the default', () => {
    expect(criticalModeOf({ hybridCriticalMode: 'nonsense' })).toBe('AUTO_NOTIFY_HEAD');
  });
});

describe('Hybrid in the assignment service', () => {
  const TENANT = 't1';
  const ticket = (extra: Record<string, unknown> = {}) => ({
    id: 'x',
    title: 'Something broke',
    category: null,
    status: 'OPEN',
    departmentId: 'd',
    assignedToUserId: null,
    priority: 'MEDIUM',
    contractId: null,
    reopenCount: 0,
    routingMethod: 'BUILT_IN',
    routingConfidence: 40,
    assignmentHoldReason: null,
    product: null,
    customerAsset: null,
    ...extra,
  });

  function build(t: Record<string, unknown>, policy: Record<string, unknown>) {
    const createNotification = jest.fn();
    const prisma: any = {
      serviceTicket: {
        findFirst: jest.fn().mockResolvedValueOnce(t).mockResolvedValue({ ticketNumber: 'KAL-1', title: 'Something broke' }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        groupBy: jest.fn().mockResolvedValue([]),
      },
      ticketTimeline: { create: jest.fn() },
      tenantPolicy: { findUnique: jest.fn().mockResolvedValue({ assignmentStrategy: 'HYBRID', ...policy }) },
      department: { findFirst: jest.fn().mockResolvedValue({ name: 'Hardware', headUserId: 'head-1' }) },
      employeeProfile: { findMany: jest.fn().mockResolvedValue([]) },
      $transaction: jest.fn().mockResolvedValue([]),
    };
    const service = new TicketAssignmentService(prisma, { createNotification, emailStaff: jest.fn().mockResolvedValue(undefined) } as any);
    return { prisma, service, createNotification };
  }

  it('uncertain ticket: queued for the head, reason saved and noted once', async () => {
    const { prisma, service, createNotification } = build(ticket(), {});
    const r = await service.autoAssignTicket(TENANT, 'x');
    expect(r.outcome).toBe('QUEUED');
    expect(r.reason).toMatch(/^Needs your decision: department is uncertain/);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(prisma.employeeProfile.findMany).not.toHaveBeenCalled();
    expect(createNotification).toHaveBeenCalledWith(expect.objectContaining({ userId: 'head-1' }));
  });

  it('same reason again (queue reminder): no duplicate timeline note', async () => {
    const first = build(ticket(), {});
    const r = await first.service.autoAssignTicket(TENANT, 'x');
    const again = build(ticket({ assignmentHoldReason: r.reason }), {});
    await again.service.autoAssignTicket(TENANT, 'x');
    expect(again.prisma.$transaction).not.toHaveBeenCalled();
  });

  it('confident ticket: goes on to pick a technician', async () => {
    const { prisma, service } = build(ticket({ routingMethod: 'MODEL', routingConfidence: 90 }), {});
    const r = await service.autoAssignTicket(TENANT, 'x');
    expect(prisma.employeeProfile.findMany).toHaveBeenCalled();
    expect(r.reason).toBe('No available employees in this department');
  });

  it('default department applied: recorded as DEFAULT 10% and held', async () => {
    const { prisma, service } = build(ticket({ departmentId: null, routingMethod: null, routingConfidence: null }), { defaultDepartmentId: 'd' });
    const r = await service.autoAssignTicket(TENANT, 'x');
    expect(prisma.serviceTicket.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { departmentId: 'd', routingMethod: 'DEFAULT', routingConfidence: 10 } }),
    );
    expect(r.outcome).toBe('QUEUED');
  });
});
