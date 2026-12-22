import { TicketAssignmentService } from '../src/modules/tickets/ticket-assignment.service';
import { TicketAutomationService } from '../src/modules/tickets/ticket-automation.service';

const NOW = new Date('2026-12-05T12:00:00Z');
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const ago = (ms: number) => new Date(NOW.getTime() - ms);

interface Data {
  strategy?: string;
  accept?: any[];
  queue?: any[];
  overdue?: any[];
  resolved?: any[];
  claim?: number;
  /** Features the plan has; omitted = no plan checks (everything allowed) */
  plan?: Record<string, boolean>;
}

function build(d: Data = {}) {
  const prisma: any = {
    tenant: {
      findMany: jest.fn().mockResolvedValue([
        { id: 't1', policy: { assignmentStrategy: d.strategy ?? 'MANUAL_DEPT_HEAD', acceptTimeoutMinutes: 120, autoCloseResolvedDays: 3 } },
      ]),
    },
    serviceTicket: {
      findMany: jest.fn().mockImplementation(({ where }: any) => {
        if (where.status === 'ASSIGNED') return Promise.resolve(d.accept ?? []);
        if (where.status === 'OPEN') return Promise.resolve(d.queue ?? []);
        if (where.status === 'RESOLVED') return Promise.resolve(d.resolved ?? []);
        if (where.status?.in) return Promise.resolve((d.overdue ?? []).filter((t: any) => (t.priority ?? 'MEDIUM') === where.priority));
        return Promise.resolve([]);
      }),
      updateMany: jest.fn().mockResolvedValue({ count: d.claim ?? 1 }),
    },
    ticketTimeline: { create: jest.fn().mockResolvedValue({}) },
    tenantMembership: { findMany: jest.fn().mockResolvedValue([{ userId: 'admin1' }]) },
    department: { findFirst: jest.fn().mockResolvedValue({ headUserId: 'head1', headUser: { isActive: true, deletedAt: null } }) },
  };
  const tickets: any = { updateStatus: jest.fn().mockResolvedValue({}) };
  const assignment: any = {
    reassignAfterAcceptTimeout: jest.fn().mockResolvedValue({ reassigned: false }),
    autoAssignTicket: jest.fn().mockResolvedValue({ outcome: 'QUEUED' }),
    effectiveStrategy: jest.fn().mockImplementation((_t: string, s?: string) => Promise.resolve(s ?? 'MANUAL_DEPT_HEAD')),
  };
  const notifications: any = {
    createNotification: jest.fn().mockResolvedValue({}),
    emailStaff: jest.fn().mockResolvedValue(undefined),
  };
  const entitlements: any = d.plan
    ? {
        get: jest.fn().mockResolvedValue({ access: 'FULL' }),
        has: jest.fn().mockImplementation((_t: string, f: string) => Promise.resolve(d.plan![f] ?? true)),
      }
    : undefined;
  const svc = new TicketAutomationService(prisma, tickets, assignment, notifications, entitlements);
  return { svc, prisma, tickets, assignment, notifications };
}

const bellsFor = (notifications: any, userId: string) =>
  notifications.createNotification.mock.calls.filter(([n]: any) => n.userId === userId).map(([n]: any) => n.title);

describe('Ticket automation (Phase 4)', () => {
  it('only runs for active / trial companies', async () => {
    const { svc, prisma } = build();
    await svc.runOnce(NOW);
    expect(prisma.tenant.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ deletedAt: null, status: { in: ['ACTIVE', 'TRIAL'] } }) }),
    );
  });

  describe('accept timeout', () => {
    const ticket = { id: 'tk1', ticketNumber: 'KAL-1', title: 'Printer', assignedToUserId: 'rahul', departmentId: 'it', assignedTo: { fullName: 'Rahul' } };

    it('only looks at assigned, unaccepted tickets older than the timeout that were not chased yet', async () => {
      const { svc, prisma } = build();
      await svc.runOnce(NOW);
      const call = prisma.serviceTicket.findMany.mock.calls.find(([a]: any) => a.where.status === 'ASSIGNED')[0];
      expect(call.where).toMatchObject({ tenantId: 't1', acceptedAt: null, acceptEscalatedAt: null, assignedAt: { lt: ago(2 * HOUR) } });
    });

    it('manual mode: reminds the assignee and alerts the department head, once', async () => {
      const { svc, notifications, assignment, prisma } = build({ accept: [ticket] });
      const s = await svc.runOnce(NOW);
      expect(s.acceptReminders).toBe(1);
      expect(assignment.reassignAfterAcceptTimeout).toHaveBeenCalledWith('t1', 'tk1', 'rahul', 120);
      expect(bellsFor(notifications, 'rahul')).toEqual(['Please accept KAL-1']);
      expect(bellsFor(notifications, 'head1')).toEqual(['KAL-1 not accepted by Rahul']);
      expect(prisma.serviceTicket.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ acceptEscalatedAt: null, acceptedAt: null }), data: { acceptEscalatedAt: NOW } }),
      );
    });

    it('auto mode: a successful reassignment needs no alerts', async () => {
      const { svc, notifications, assignment } = build({ strategy: 'AUTO_ROUND_ROBIN', accept: [ticket] });
      assignment.reassignAfterAcceptTimeout.mockResolvedValue({ reassigned: true, newAssigneeId: 'priya' });
      const s = await svc.runOnce(NOW);
      expect(s.autoReassigned).toBe(1);
      expect(notifications.createNotification).not.toHaveBeenCalled();
    });

    it('does nothing if the assignee accepted (or another pass handled it) meanwhile', async () => {
      const { svc, notifications, assignment } = build({ accept: [ticket], claim: 0 });
      await svc.runOnce(NOW);
      expect(assignment.reassignAfterAcceptTimeout).not.toHaveBeenCalled();
      expect(notifications.createNotification).not.toHaveBeenCalled();
    });
  });

  describe('unassigned queue', () => {
    it('manual mode reminds the department head; no department goes to the admins', async () => {
      const { svc, notifications } = build({
        queue: [
          { id: 'q1', ticketNumber: 'KAL-2', title: 'VPN', departmentId: 'it', createdAt: ago(5 * HOUR), queuedAt: null, queueRemindedAt: null },
          { id: 'q2', ticketNumber: 'KAL-3', title: 'Mouse', departmentId: null, createdAt: ago(5 * HOUR), queuedAt: null, queueRemindedAt: null },
        ],
      });
      const s = await svc.runOnce(NOW);
      expect(s.queueReminders).toBe(2);
      expect(bellsFor(notifications, 'head1')).toEqual(['KAL-2 still has no assignee']);
      expect(bellsFor(notifications, 'admin1')).toEqual(['KAL-3 still needs a department']);
    });

    it('auto mode retries assignment instead (someone may be free now)', async () => {
      const { svc, assignment } = build({
        strategy: 'AUTO_SKILLS',
        queue: [{ id: 'q1', ticketNumber: 'KAL-2', title: 'VPN', departmentId: 'it', createdAt: ago(5 * HOUR), queuedAt: null, queueRemindedAt: null }],
      });
      assignment.autoAssignTicket.mockResolvedValue({ outcome: 'ASSIGNED' });
      const s = await svc.runOnce(NOW);
      expect(s.queueAutoAssigned).toBe(1);
      expect(assignment.autoAssignTicket).toHaveBeenCalledWith('t1', 'q1', expect.anything());
    });
  });

  describe('overdue escalation', () => {
    const base = { title: 'Printer', departmentId: 'it', assignedToUserId: 'rahul', assignedTo: { fullName: 'Rahul' } };

    it('ignores tickets waiting for the customer and closed ones', async () => {
      const { svc, prisma } = build();
      await svc.runOnce(NOW);
      const calls = prisma.serviceTicket.findMany.mock.calls.filter(([a]: any) => a.where.status?.in);
      expect(calls.map(([a]: any) => a.where.priority)).toEqual(['CRITICAL', 'HIGH', 'MEDIUM', 'LOW']);
      expect(calls[0][0].where.status.in).toEqual(['OPEN', 'ASSIGNED', 'IN_PROGRESS']);
    });

    it('level 1 at the deadline goes to the assignee; level 2 a day later to the head', async () => {
      const { svc, notifications } = build({
        overdue: [
          { ...base, id: 'o1', ticketNumber: 'KAL-4', dueAt: ago(2 * HOUR), escalationLevel: 0 },
          { ...base, id: 'o2', ticketNumber: 'KAL-5', dueAt: ago(DAY + HOUR), escalationLevel: 1 },
        ],
      });
      const s = await svc.runOnce(NOW);
      expect(s.escalated).toBe(2);
      expect(bellsFor(notifications, 'rahul')).toEqual(['KAL-4 is overdue']);
      expect(bellsFor(notifications, 'head1')).toEqual([expect.stringContaining('Escalation: KAL-5')]);
    });

    it('an old ticket seen for the first time jumps straight to admins (no flood through every level)', async () => {
      const { svc, notifications, prisma } = build({
        overdue: [{ ...base, id: 'o3', ticketNumber: 'KAL-6', dueAt: ago(5 * DAY), escalationLevel: 0 }],
      });
      await svc.runOnce(NOW);
      expect(prisma.serviceTicket.updateMany).toHaveBeenCalledWith({
        where: expect.objectContaining({ id: 'o3', escalationLevel: 0 }),
        data: { escalationLevel: 3, isOverdue: true },
      });
      expect(bellsFor(notifications, 'admin1')).toHaveLength(1);
      expect(bellsFor(notifications, 'rahul')).toHaveLength(0);
    });

    it('Starter (no escalation in the plan): an overdue ticket alerts the assignee and the admins, and goes no further', async () => {
      const { svc, notifications, prisma } = build({
        plan: { ticketAgingAlerts: false },
        overdue: [{ ...base, id: 'o4', ticketNumber: 'KAL-7', dueAt: ago(5 * DAY), escalationLevel: 0 }],
      });
      await svc.runOnce(NOW);
      expect(prisma.serviceTicket.updateMany).toHaveBeenCalledWith({
        where: expect.objectContaining({ id: 'o4', escalationLevel: 0 }),
        data: { escalationLevel: 1, isOverdue: true },
      });
      expect(bellsFor(notifications, 'rahul')).toEqual(['KAL-7 is overdue']);
      expect(bellsFor(notifications, 'admin1')).toEqual(['KAL-7 is overdue']);
      expect(bellsFor(notifications, 'head1')).toHaveLength(0);
    });

    it('a department head who was switched off is skipped: the escalation goes to the admins', async () => {
      const { svc, notifications, prisma } = build({
        overdue: [{ ...base, id: 'o6', ticketNumber: 'KAL-9', dueAt: ago(DAY + HOUR), escalationLevel: 1 }],
      });
      prisma.department.findFirst.mockResolvedValue({ headUserId: 'head1', headUser: { isActive: false, deletedAt: null } });
      await svc.runOnce(NOW);
      expect(bellsFor(notifications, 'head1')).toHaveLength(0);
      expect(bellsFor(notifications, 'admin1')).toEqual([expect.stringContaining('Escalation: KAL-9')]);
    });

    it('plans with escalation keep the level-1 alert for the assignee only', async () => {
      const { svc, notifications } = build({
        plan: { ticketAgingAlerts: true },
        overdue: [{ ...base, id: 'o5', ticketNumber: 'KAL-8', dueAt: ago(2 * HOUR), escalationLevel: 0 }],
      });
      await svc.runOnce(NOW);
      expect(bellsFor(notifications, 'rahul')).toEqual(['KAL-8 is overdue']);
      expect(bellsFor(notifications, 'admin1')).toHaveLength(0);
    });
  });

  it('critical tickets escalate to the head within hours, not a day', async () => {
    const { svc, notifications } = build({
      overdue: [{ title: 'Server down', departmentId: 'it', assignedToUserId: 'rahul', assignedTo: { fullName: 'Rahul' }, id: 'c1', ticketNumber: 'KAL-20', priority: 'CRITICAL', dueAt: ago(3 * HOUR), escalationLevel: 1 }],
    });
    const s = await svc.runOnce(NOW);
    expect(s.escalated).toBe(1);
    expect(bellsFor(notifications, 'head1')).toEqual([expect.stringContaining('Escalation: KAL-20')]);
  });

  it('sends one summary email per person per pass, not one per ticket', async () => {
    const base = { title: 'X', departmentId: 'it', assignedToUserId: 'rahul', assignedTo: { fullName: 'Rahul' }, escalationLevel: 0, dueAt: ago(HOUR) };
    const { svc, notifications } = build({
      overdue: [
        { ...base, id: 'a', ticketNumber: 'KAL-7' },
        { ...base, id: 'b', ticketNumber: 'KAL-8' },
        { ...base, id: 'c', ticketNumber: 'KAL-9' },
      ],
    });
    const s = await svc.runOnce(NOW);
    expect(notifications.createNotification).toHaveBeenCalledTimes(3);
    expect(notifications.emailStaff).toHaveBeenCalledTimes(1);
    expect(notifications.emailStaff).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'rahul', subject: '3 tickets need your attention' }),
    );
    expect(s.emailsSent).toBe(1);
  });

  describe('auto-close', () => {
    it('closes resolved tickets after the configured days as the system', async () => {
      const { svc, tickets, prisma } = build({ resolved: [{ id: 'r1', ticketNumber: 'KAL-10' }] });
      const s = await svc.runOnce(NOW);
      const call = prisma.serviceTicket.findMany.mock.calls.find(([a]: any) => a.where.status === 'RESOLVED')[0];
      expect(call.where.resolvedAt).toEqual({ lt: ago(3 * DAY) });
      expect(tickets.updateStatus).toHaveBeenCalledWith('t1', 'r1', '', expect.objectContaining({ status: 'CLOSED' }), 'SYSTEM');
      expect(s.autoClosed).toBe(1);
    });

    it('a ticket the customer just reopened is skipped without breaking the pass', async () => {
      const { svc, tickets } = build({ resolved: [{ id: 'r1', ticketNumber: 'KAL-10' }, { id: 'r2', ticketNumber: 'KAL-11' }] });
      tickets.updateStatus.mockRejectedValueOnce(new Error('Cannot transition ticket from IN_PROGRESS to CLOSED'));
      const s = await svc.runOnce(NOW);
      expect(s.autoClosed).toBe(1);
    });
  });
});


describe('TicketAssignmentService.reassignAfterAcceptTimeout', () => {
  function build(ticket: Record<string, any>, strategy = 'AUTO_ROUND_ROBIN', profiles: any[] = [{ userId: 'priya', skills: [], maxOpenTickets: null, lastAssignedAt: null }]) {
    const prisma: any = {
      serviceTicket: {
        findFirst: jest.fn().mockResolvedValue({
          title: 'Printer', category: null, status: 'ASSIGNED', departmentId: 'it', assignedToUserId: 'rahul', acceptedAt: null,
          ticketNumber: 'KAL-1', product: null, customerAsset: null, ...ticket,
        }),
        groupBy: jest.fn().mockResolvedValue([]),
      },
      tenantPolicy: { findUnique: jest.fn().mockResolvedValue({ assignmentStrategy: strategy, maxOpenTicketsPerAgent: 10 }) },
      department: { findFirst: jest.fn().mockResolvedValue({ headUserId: 'head1', headUser: { isActive: true, deletedAt: null } }) },
      employeeProfile: { findMany: jest.fn().mockResolvedValue(profiles) },
    };
    const notifications: any = { createNotification: jest.fn().mockResolvedValue({}) };
    const svc = new TicketAssignmentService(prisma, notifications);
    const apply = jest.spyOn(svc as any, 'applyAssignment').mockResolvedValue(true);
    return { svc, prisma, apply, notifications };
  }

  it('hands the ticket to the next free employee, never back to the same person, only if still unaccepted', async () => {
    const { svc, prisma, apply, notifications } = build({});
    const res = await svc.reassignAfterAcceptTimeout('t1', 'tk', 'rahul', 120);
    expect(res).toEqual({ reassigned: true, newAssigneeId: 'priya' });
    expect(prisma.employeeProfile.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ userId: { notIn: ['rahul', 'head1'] } }) }),
    );
    expect(apply).toHaveBeenCalledWith(expect.objectContaining({ assigneeId: 'priya', expectedAssigneeId: 'rahul', expectedStatus: 'ASSIGNED' }));
    expect(notifications.createNotification).toHaveBeenCalledWith(expect.objectContaining({ userId: 'rahul' }));
  });

  it('keeps the ticket where it is when nobody else is free', async () => {
    const { svc, apply } = build({}, 'AUTO_ROUND_ROBIN', []);
    expect(await svc.reassignAfterAcceptTimeout('t1', 'tk', 'rahul', 120)).toEqual({ reassigned: false });
    expect(apply).not.toHaveBeenCalled();
  });

  it('never moves tickets in manual mode, or once accepted / reassigned meanwhile', async () => {
    for (const [ticket, strategy] of [
      [{}, 'MANUAL_DEPT_HEAD'],
      [{ acceptedAt: new Date() }, 'AUTO_ROUND_ROBIN'],
      [{ status: 'IN_PROGRESS' }, 'AUTO_ROUND_ROBIN'],
      [{ assignedToUserId: 'someone-else' }, 'AUTO_ROUND_ROBIN'],
    ] as const) {
      const { svc, apply } = build(ticket, strategy);
      expect(await svc.reassignAfterAcceptTimeout('t1', 'tk', 'rahul', 120)).toEqual({ reassigned: false });
      expect(apply).not.toHaveBeenCalled();
    }
  });
});
