import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { TicketAssignmentService } from '../src/modules/tickets/ticket-assignment.service';
import { PortalService } from '../src/modules/portal/portal.service';

const TENANT = 't1';

describe('Return to queue (release)', () => {
  function build(ticket: any) {
    const prisma: any = {
      serviceTicket: { findFirst: jest.fn().mockResolvedValue(ticket) },
      user: { findUnique: jest.fn().mockResolvedValue({ fullName: 'Rahul' }) },
    };
    return new TicketAssignmentService(prisma, {} as any);
  }

  it('only the assignee can return a ticket', async () => {
    const svc = build({ assignedToUserId: 'someone', status: 'IN_PROGRESS', departmentId: 'd' });
    await expect(svc.releaseTicket(TENANT, 'x', 'me', 'needs network skills')).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('a reason is required', async () => {
    const svc = build({ assignedToUserId: 'me', status: 'IN_PROGRESS', departmentId: 'd' });
    await expect(svc.releaseTicket(TENANT, 'x', 'me', '  ')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('resolved tickets cannot be returned', async () => {
    const svc = build({ assignedToUserId: 'me', status: 'RESOLVED', departmentId: 'd' });
    await expect(svc.releaseTicket(TENANT, 'x', 'me', 'needs network skills')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('returned tickets are re-offered to someone else, never back to the same person', async () => {
    const svc = build({ assignedToUserId: 'me', status: 'IN_PROGRESS', departmentId: 'd' });
    jest.spyOn(svc as any, 'clearAssignment').mockResolvedValue(true);
    const auto = jest.spyOn(svc, 'autoAssignTicket').mockResolvedValue({ outcome: 'QUEUED' });
    await svc.releaseTicket(TENANT, 'x', 'me', 'needs network skills');
    expect(auto).toHaveBeenCalledWith(TENANT, 'x', expect.objectContaining({ excludeUserIds: ['me'] }));
  });
});

describe('Move to another department (triage)', () => {
  function build(ownerDept: string | null) {
    const prisma: any = {
      serviceTicket: {
        findFirst: jest.fn().mockResolvedValue({ departmentId: 'hardware', assignedToUserId: ownerDept ? 'rahul' : null, status: 'ASSIGNED' }),
        updateMany: jest.fn(),
      },
      department: { findFirst: jest.fn().mockResolvedValue({ id: 'network', name: 'Network' }) },
      employeeProfile: { findFirst: jest.fn().mockResolvedValue(ownerDept ? { departmentId: ownerDept } : null) },
      ticketTimeline: { create: jest.fn() },
      $transaction: jest.fn().mockResolvedValue([]),
    };
    const svc = new TicketAssignmentService(prisma, {} as any);
    const clear = jest.spyOn(svc as any, 'clearAssignment').mockResolvedValue(true);
    const auto = jest.spyOn(svc, 'autoAssignTicket').mockResolvedValue({ outcome: 'QUEUED' });
    return { svc, clear, auto };
  }

  it('owner outside the new department: ticket goes to the new department queue', async () => {
    const { svc, clear, auto } = build('hardware');
    const res = await svc.moveToDepartment(TENANT, 'x', 'admin', 'network', 'network issue');
    expect(res).toEqual({ moved: true, requeued: true });
    expect(clear).toHaveBeenCalledWith(expect.objectContaining({ expectedAssigneeId: 'rahul', departmentId: 'network' }));
    expect(auto).toHaveBeenCalled();
  });

  it('owner already in the new department keeps the ticket', async () => {
    const { svc, clear, auto } = build('network');
    const res = await svc.moveToDepartment(TENANT, 'x', 'admin', 'network');
    expect(res).toEqual({ moved: true, requeued: false });
    expect(clear).not.toHaveBeenCalled();
    expect(auto).not.toHaveBeenCalled();
  });
});

describe('Customer portal: confirm fixed', () => {
  function build(status: string, closureAuthority: string) {
    const prisma: any = {
      serviceTicket: { findFirst: jest.fn().mockResolvedValue({ id: 'tk', status }) },
      tenantPolicy: { findUnique: jest.fn().mockResolvedValue({ closureAuthority }) },
    };
    const tickets: any = {
      updateStatus: jest.fn().mockResolvedValue({}),
      recordCustomerConfirmation: jest.fn().mockResolvedValue(undefined),
    };
    const svc = new PortalService(prisma, tickets, {} as any);
    jest.spyOn(svc, 'resolveCustomerForUser').mockResolvedValue({ id: 'c1', email: 'ravi@c.com' } as any);
    return { svc, tickets, prisma };
  }

  it('closes the ticket when the company lets customers close tickets', async () => {
    const { svc, tickets } = build('RESOLVED', 'CLIENT');
    const res = await svc.confirmResolution('u', TENANT, 'tk');
    expect(res.closed).toBe(true);
    expect(tickets.updateStatus).toHaveBeenCalledWith(TENANT, 'tk', 'u', expect.objectContaining({ status: 'CLOSED' }), 'CUSTOMER');
  });

  it('only records the confirmation when closing is reserved for staff', async () => {
    const { svc, tickets } = build('RESOLVED', 'SUPPORT_EMPLOYEE');
    const res = await svc.confirmResolution('u', TENANT, 'tk');
    expect(res.closed).toBe(false);
    expect(tickets.updateStatus).not.toHaveBeenCalled();
    expect(tickets.recordCustomerConfirmation).toHaveBeenCalledWith(TENANT, 'tk');
  });

  it('cannot confirm a ticket that is not resolved', async () => {
    const { svc } = build('IN_PROGRESS', 'CLIENT');
    await expect(svc.confirmResolution('u', TENANT, 'tk')).rejects.toBeInstanceOf(BadRequestException);
  });

  it("cannot touch another customer's ticket", async () => {
    const { svc, prisma } = build('RESOLVED', 'CLIENT');
    prisma.serviceTicket.findFirst.mockResolvedValue(null);
    await expect(svc.confirmResolution('u', TENANT, 'someone-elses')).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.serviceTicket.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ raisedForCustomerId: 'c1' }) }),
    );
  });
});
