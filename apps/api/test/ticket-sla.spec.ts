import { computeDueAt, escalationDelaysMs, slaHoursFor } from '../src/modules/tickets/ticket-sla';
import { TicketsService } from '../src/modules/tickets/tickets.service';

const HOUR = 60 * 60 * 1000;

describe('SLA per priority', () => {
  it('uses the company settings, with sensible defaults', () => {
    expect(slaHoursFor(null, 'CRITICAL')).toBe(4);
    expect(slaHoursFor(null, 'LOW')).toBe(120);
    expect(slaHoursFor({ slaHoursHigh: 8 }, 'HIGH')).toBe(8);
    expect(slaHoursFor({ slaHoursMedium: 0 }, 'MEDIUM')).toBe(72);
    expect(slaHoursFor(null, undefined)).toBe(72);
  });

  it('computes the deadline from the start time', () => {
    const start = new Date('2026-12-06T10:00:00Z');
    expect(computeDueAt(start, { slaHoursCritical: 4 }, 'CRITICAL').toISOString()).toBe('2026-12-06T14:00:00.000Z');
  });

  it('escalation steps scale with the deadline, between 1 hour and 1 day', () => {
    expect(escalationDelaysMs(4)).toEqual({ head: 2 * HOUR, admins: 4 * HOUR });
    expect(escalationDelaysMs(1)).toEqual({ head: HOUR, admins: 2 * HOUR });
    expect(escalationDelaysMs(120)).toEqual({ head: 24 * HOUR, admins: 48 * HOUR });
  });
});

describe('Deadline clock in the ticket lifecycle', () => {
  function build(ticket: Record<string, any>, policy: Record<string, any> = {}) {
    const updates: any[] = [];
    const prisma: any = {
      serviceTicket: {
        findFirst: jest.fn().mockResolvedValue({ id: 'tk', ticketNumber: 'KAL-1', title: 'X', priority: 'MEDIUM', createdAt: new Date(), ...ticket }),
        updateMany: jest.fn(),
      },
      tenantPolicy: { findUnique: jest.fn().mockResolvedValue({ reopenWindowDays: 7, ...policy }) },
      ticketTimeline: { create: jest.fn() },
      employeeProfile: { updateMany: jest.fn() },
      $transaction: jest.fn().mockImplementation(async (fn: any) =>
        fn({
          serviceTicket: { update: jest.fn().mockImplementation((a: any) => updates.push(a.data)) },
          ticketTimeline: { create: jest.fn() },
          employeeProfile: { updateMany: jest.fn() },
        }),
      ),
    };
    const svc = new TicketsService(prisma, { record: jest.fn() } as any, { dispatchStatusChanged: jest.fn() } as any, {} as any);
    jest.spyOn(svc, 'getTicketById').mockResolvedValue({ id: 'tk', raisedForCustomer: null, assignedTo: null } as any);
    return { svc, updates };
  }

  it('pauses the clock when waiting for the customer', async () => {
    const { svc, updates } = build({ status: 'IN_PROGRESS', dueAt: new Date(Date.now() + HOUR), slaPausedAt: null });
    await svc.updateStatus('t1', 'tk', 'u1', { status: 'AWAITING_CUSTOMER', note: 'Which printer model?' });
    expect(updates[0].slaPausedAt).toBeInstanceOf(Date);
  });

  it('on resume the deadline moves back by the time spent waiting', async () => {
    const due = new Date(Date.now() + HOUR);
    const { svc, updates } = build({ status: 'AWAITING_CUSTOMER', dueAt: due, slaPausedAt: new Date(Date.now() - 5 * HOUR), isOverdue: false });
    await svc.updateStatus('t1', 'tk', '', { status: 'IN_PROGRESS', note: 'Customer replied' });
    const shift = updates[0].dueAt.getTime() - due.getTime();
    expect(Math.abs(shift - 5 * HOUR)).toBeLessThan(5000);
    expect(updates[0]).toMatchObject({ slaPausedAt: null, isOverdue: false, escalationLevel: 0 });
  });

  it('a reopened ticket gets a fresh deadline for its priority', async () => {
    const { svc, updates } = build({ status: 'RESOLVED', priority: 'CRITICAL', dueAt: new Date(Date.now() - 48 * HOUR) }, { slaHoursCritical: 4 });
    await svc.updateStatus('t1', 'tk', '', { status: 'IN_PROGRESS', note: 'Still broken' });
    const hours = (updates[0].dueAt.getTime() - Date.now()) / HOUR;
    expect(hours).toBeGreaterThan(3.9);
    expect(hours).toBeLessThan(4.1);
    expect(updates[0].isOverdue).toBe(false);
  });
});

describe('Configurable escalation', () => {
  const { escalationDelaysMs } = require('../src/modules/tickets/ticket-sla');
  const H = 3_600_000;

  it('automatic by default (half the deadline, 1 to 24 h; admins at twice that)', () => {
    expect(escalationDelaysMs(4)).toEqual({ head: 2 * H, admins: 4 * H });
    expect(escalationDelaysMs(120, { escalationEnabled: true, escalateHeadAfterHours: null })).toEqual({ head: 24 * H, admins: 48 * H });
  });

  it('uses the hours a company sets', () => {
    expect(escalationDelaysMs(24, { escalateHeadAfterHours: 3, escalateAdminsAfterHours: 10 })).toEqual({ head: 3 * H, admins: 10 * H });
    // only head set: admins follow at twice that
    expect(escalationDelaysMs(24, { escalateHeadAfterHours: 5 })).toEqual({ head: 5 * H, admins: 10 * H });
  });

  it('admins are never alerted before the head', () => {
    expect(escalationDelaysMs(24, { escalateHeadAfterHours: 8, escalateAdminsAfterHours: 2 })).toEqual({ head: 8 * H, admins: 8 * H });
  });

  it('switched off: head and admin steps never fire', () => {
    const d = escalationDelaysMs(4, { escalationEnabled: false });
    expect(d.head).toBeGreaterThan(50 * 365 * 24 * H);
    expect(d.admins).toBeGreaterThan(50 * 365 * 24 * H);
    // still a valid date when subtracted from now
    expect(Number.isNaN(new Date(Date.now() - d.admins).getTime())).toBe(false);
  });
});
