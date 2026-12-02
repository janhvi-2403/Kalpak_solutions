import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { pickAssignee, skillMatches, AssignmentCandidate } from '../src/modules/tickets/assignment-engine';
import { TicketAssignmentService } from '../src/modules/tickets/ticket-assignment.service';

const c = (userId: string, extra: Partial<AssignmentCandidate> = {}): AssignmentCandidate => ({
  userId,
  skills: [],
  maxOpenTickets: null,
  lastAssignedAt: null,
  ...extra,
});

describe('Assignment engine: pickAssignee', () => {
  it('picks the employee with the fewest open tickets', () => {
    const pick = pickAssignee({
      candidates: [c('a'), c('b'), c('c')],
      openTickets: new Map([['a', 3], ['b', 1], ['c', 2]]),
      defaultCapacity: 10,
      ticketText: 'printer jam',
      useSkills: false,
    });
    expect(pick?.userId).toBe('b');
  });

  it('breaks ties by who waited longest since their last assignment (fair rotation)', () => {
    const pick = pickAssignee({
      candidates: [
        c('recent', { lastAssignedAt: new Date('2026-12-02T10:00:00Z') }),
        c('older', { lastAssignedAt: new Date('2026-12-01T10:00:00Z') }),
      ],
      openTickets: new Map(),
      defaultCapacity: 10,
      ticketText: '',
      useSkills: false,
    });
    expect(pick?.userId).toBe('older');
  });

  it('treats someone never assigned as having waited longest', () => {
    const pick = pickAssignee({
      candidates: [c('veteran', { lastAssignedAt: new Date('2026-01-01') }), c('newbie')],
      openTickets: new Map(),
      defaultCapacity: 10,
      ticketText: '',
      useSkills: false,
    });
    expect(pick?.userId).toBe('newbie');
  });

  it('skips employees at their capacity (company default and personal override)', () => {
    const pick = pickAssignee({
      candidates: [c('full'), c('personalCap', { maxOpenTickets: 2 }), c('free')],
      openTickets: new Map([['full', 10], ['personalCap', 2], ['free', 9]]),
      defaultCapacity: 10,
      ticketText: '',
      useSkills: false,
    });
    expect(pick?.userId).toBe('free');
  });

  it('returns null when nobody has spare capacity (ticket goes to the queue)', () => {
    expect(
      pickAssignee({
        candidates: [c('a')],
        openTickets: new Map([['a', 5]]),
        defaultCapacity: 5,
        ticketText: '',
        useSkills: false,
      }),
    ).toBeNull();
    expect(
      pickAssignee({ candidates: [], openTickets: new Map(), defaultCapacity: 5, ticketText: '', useSkills: false }),
    ).toBeNull();
  });

  it('prefers a skilled employee even if busier', () => {
    const pick = pickAssignee({
      candidates: [c('generalist'), c('plcExpert', { skills: ['plc'] })],
      openTickets: new Map([['generalist', 0], ['plcExpert', 4]]),
      defaultCapacity: 10,
      ticketText: 'PLC fault on line 3',
      useSkills: true,
    });
    expect(pick).toEqual({ userId: 'plcExpert', matchedSkill: 'plc', openTickets: 4 });
  });

  it('falls back to everyone when no skill matches', () => {
    const pick = pickAssignee({
      candidates: [c('a', { skills: ['hydraulics'] }), c('b', { skills: ['vfd'] })],
      openTickets: new Map([['a', 2], ['b', 1]]),
      defaultCapacity: 10,
      ticketText: 'Printer not working',
      useSkills: true,
    });
    expect(pick?.userId).toBe('b');
    expect(pick?.matchedSkill).toBeNull();
  });

  it('ignores skills in round-robin mode', () => {
    const pick = pickAssignee({
      candidates: [c('expert', { skills: ['printer'] }), c('idle')],
      openTickets: new Map([['expert', 3], ['idle', 0]]),
      defaultCapacity: 10,
      ticketText: 'printer issue',
      useSkills: false,
    });
    expect(pick?.userId).toBe('idle');
  });

  it('matches skills as whole words only', () => {
    expect(skillMatches('plc', 'PLC fault')).toBe(true);
    expect(skillMatches('printer', 'Hi printer issue')).toBe(true);
    expect(skillMatches('ac', 'machine vibration')).toBe(false);
    expect(skillMatches('c++', 'c++ build error')).toBe(true);
  });
});

describe('TicketAssignmentService safety rules', () => {
  const TENANT = 't1';

  function build(overrides: Record<string, any> = {}) {
    const prisma: any = {
      serviceTicket: { findFirst: jest.fn(), updateMany: jest.fn(), groupBy: jest.fn().mockResolvedValue([]) },
      tenantPolicy: { findUnique: jest.fn().mockResolvedValue({ allowSelfAssign: true, maxOpenTicketsPerAgent: 10 }) },
      employeeProfile: { findFirst: jest.fn() },
      tenantMembership: { findUnique: jest.fn() },
      department: { findFirst: jest.fn(), count: jest.fn().mockResolvedValue(0) },
      $transaction: jest.fn(),
      ...overrides,
    };
    const notifications: any = { dispatchTicketAssigned: jest.fn(), createNotification: jest.fn() };
    return { prisma, service: new TicketAssignmentService(prisma, notifications) };
  }

  it('requires a reason when reassigning', async () => {
    const { prisma, service } = build();
    prisma.serviceTicket.findFirst.mockResolvedValue({ id: 'x', status: 'ASSIGNED', assignedToUserId: 'old', departmentId: 'd' });
    await expect(
      service.assignManually(TENANT, 'x', 'head', { assignedToUserId: 'new' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects an assignee who is not a member of this company', async () => {
    const { prisma, service } = build();
    prisma.serviceTicket.findFirst.mockResolvedValue({ id: 'x', status: 'OPEN', assignedToUserId: null, departmentId: 'd' });
    prisma.tenantMembership.findUnique.mockResolvedValue(null);
    await expect(
      service.assignManually(TENANT, 'x', 'admin', { assignedToUserId: 'outsider' }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('rejects assigning tickets to customers', async () => {
    const { prisma, service } = build();
    prisma.tenantMembership.findUnique.mockResolvedValue({
      role: { name: 'CUSTOMER' },
      user: { isActive: true, deletedAt: null },
    });
    await expect(service.validateAssignee(TENANT, 'cust')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('stops a department head assigning to someone outside their departments', async () => {
    const { prisma, service } = build();
    prisma.tenantMembership.findUnique.mockResolvedValue({
      role: { name: 'SUPPORT_EMPLOYEE' },
      user: { isActive: true, deletedAt: null },
    });
    prisma.employeeProfile.findFirst.mockResolvedValue({ departmentId: 'other-dept' });
    await expect(service.validateAssignee(TENANT, 'emp', ['my-dept'])).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('take: refuses a ticket that is already taken', async () => {
    const { prisma, service } = build();
    prisma.serviceTicket.findFirst.mockResolvedValue({ id: 'x', status: 'ASSIGNED', assignedToUserId: 'someone', departmentId: 'd' });
    prisma.employeeProfile.findFirst.mockResolvedValue({ departmentId: 'd', maxOpenTickets: null });
    await expect(service.takeTicket(TENANT, 'x', 'me')).rejects.toBeInstanceOf(ConflictException);
  });

  it('take: refuses tickets from another department queue', async () => {
    const { prisma, service } = build();
    prisma.serviceTicket.findFirst.mockResolvedValue({ id: 'x', status: 'OPEN', assignedToUserId: null, departmentId: 'd2' });
    prisma.employeeProfile.findFirst.mockResolvedValue({ departmentId: 'd1', maxOpenTickets: null });
    await expect(service.takeTicket(TENANT, 'x', 'me')).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('take: refuses when the company disabled self-assignment', async () => {
    const { prisma, service } = build();
    prisma.tenantPolicy.findUnique.mockResolvedValue({ allowSelfAssign: false });
    prisma.serviceTicket.findFirst.mockResolvedValue({ id: 'x', status: 'OPEN', assignedToUserId: null, departmentId: 'd' });
    prisma.employeeProfile.findFirst.mockResolvedValue({ departmentId: 'd', maxOpenTickets: null });
    await expect(service.takeTicket(TENANT, 'x', 'me')).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('take: refuses when the employee is at their open-ticket limit', async () => {
    const { prisma, service } = build();
    prisma.serviceTicket.findFirst.mockResolvedValue({ id: 'x', status: 'OPEN', assignedToUserId: null, departmentId: 'd' });
    prisma.employeeProfile.findFirst.mockResolvedValue({ departmentId: 'd', maxOpenTickets: 2 });
    prisma.serviceTicket.groupBy.mockResolvedValue([{ assignedToUserId: 'me', _count: { _all: 2 } }]);
    await expect(service.takeTicket(TENANT, 'x', 'me')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('auto: manual mode leaves the ticket in the department queue and alerts the head', async () => {
    const createNotification = jest.fn();
    const prisma: any = {
      serviceTicket: {
        findFirst: jest
          .fn()
          .mockResolvedValueOnce({ id: 'x', title: 'Printer', status: 'OPEN', departmentId: 'd', assignedToUserId: null })
          .mockResolvedValue({ ticketNumber: 'KAL-1', title: 'Printer' }),
      },
      tenantPolicy: { findUnique: jest.fn().mockResolvedValue({ assignmentStrategy: 'MANUAL_DEPT_HEAD' }) },
      department: { findFirst: jest.fn().mockResolvedValue({ name: 'Hardware', headUserId: 'head-1' }) },
    };
    const service = new TicketAssignmentService(prisma, { createNotification } as any);
    const result = await service.autoAssignTicket(TENANT, 'x');
    expect(result.outcome).toBe('QUEUED');
    expect(createNotification).toHaveBeenCalledWith(expect.objectContaining({ userId: 'head-1' }));
  });
});
