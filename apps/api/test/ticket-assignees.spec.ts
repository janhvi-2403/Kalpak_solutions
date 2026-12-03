import { TicketAssignmentService } from '../src/modules/tickets/ticket-assignment.service';

/** The Assign / Reassign picker on the ticket page (GET /tickets/:id/assignees). */
describe('TicketAssignmentService.listAssignees', () => {
  const member = (id: string, role: string, profile: Record<string, any> | null) => ({
    role: { name: role },
    user: { id, fullName: id, email: `${id}@co.com`, employeeProfile: profile },
  });

  function build() {
    const prisma: any = {
      serviceTicket: {
        findFirst: jest.fn().mockResolvedValue({ departmentId: 'it', assignedToUserId: 'rahul' }),
        groupBy: jest.fn().mockResolvedValue([
          { assignedToUserId: 'rahul', _count: { _all: 3 } },
          { assignedToUserId: 'busy', _count: { _all: 10 } },
        ]),
      },
      tenantPolicy: { findUnique: jest.fn().mockResolvedValue({ maxOpenTicketsPerAgent: 10 }) },
      tenantMembership: {
        findMany: jest.fn().mockResolvedValue([
          member('admin', 'CLIENT_ADMIN', null),
          member('rahul', 'SUPPORT_EMPLOYEE', { departmentId: 'it', department: { name: 'IT' }, isAvailable: true }),
          member('busy', 'SUPPORT_EMPLOYEE', { departmentId: 'it', department: { name: 'IT' }, isAvailable: true }),
          member('leave', 'SUPPORT_EMPLOYEE', { departmentId: 'it', department: { name: 'IT' }, isAvailable: false }),
          member('priya', 'SUPPORT_EMPLOYEE', { departmentId: 'it', department: { name: 'IT' }, isAvailable: true }),
          member('hr-emp', 'SUPPORT_EMPLOYEE', { departmentId: 'hr', department: { name: 'HR' }, isAvailable: true }),
          member('janu', 'DEPARTMENT_ADMIN', null),
        ]),
      },
      department: {
        findMany: jest.fn().mockResolvedValue([{ id: 'it', name: 'IT', headUserId: 'janu' }]),
      },
    };
    return { prisma, service: new TicketAssignmentService(prisma, {} as any) };
  }

  it('only asks the database for active staff, never customers', async () => {
    const { prisma, service } = build();
    await service.listAssignees('t1', 'tk');
    expect(prisma.tenantMembership.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          tenantId: 't1',
          role: { name: { in: expect.not.arrayContaining(['CUSTOMER']) } },
          user: { isActive: true, deletedAt: null },
        }),
      }),
    );
  });

  it('lists the ticket department first, free people before busy or on-leave ones', async () => {
    const { service } = build();
    const list = await service.listAssignees('t1', 'tk');
    expect(list.map((p) => p.userId)).toEqual(['janu', 'priya', 'rahul', 'leave', 'busy', 'admin', 'hr-emp']);
    const byId = (id: string) => list.find((p) => p.userId === id)!;
    expect(byId('rahul').isCurrentAssignee).toBe(true);
    expect(byId('busy').atCapacity).toBe(true);
    expect(byId('janu')).toMatchObject({ isDepartmentHead: true, departmentName: 'IT', inTicketDepartment: true });
    expect(byId('hr-emp').inTicketDepartment).toBe(false);
  });

  it('a department head only sees people in the departments they manage', async () => {
    const { service } = build();
    const list = await service.listAssignees('t1', 'tk', { kind: 'DEPARTMENTS', userId: 'janu', departmentIds: ['it'] });
    expect(list.map((p) => p.userId).sort()).toEqual(['busy', 'janu', 'leave', 'priya', 'rahul']);
  });
});
