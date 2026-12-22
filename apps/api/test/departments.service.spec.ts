import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { DepartmentsService } from '../src/modules/departments/departments.service';

const TENANT = 't1';

interface Setup {
  /** Is the user an active staff member of the company (head / contact checks) */
  staff?: boolean;
  /** Active departments the company already has */
  activeCount?: number;
  /** Plan limit for departments (null = unlimited) */
  maxDepartments?: number | null;
  /** The department being changed */
  existing?: Record<string, unknown> | null;
  /** Deleted departments still holding the code being used */
  deletedHolders?: { id: string }[];
  openTickets?: number;
  staffInDept?: number;
  /** How many of the requested products exist in this company */
  productsFound?: number;
}

function build(o: Setup = {}) {
  const prisma: any = {
    department: {
      findFirst: jest.fn().mockResolvedValue(o.existing === undefined ? null : o.existing),
      findMany: jest.fn().mockResolvedValue(o.deletedHolders ?? []),
      count: jest.fn().mockResolvedValue(o.activeCount ?? 0),
      create: jest.fn().mockImplementation(({ data }: any) => Promise.resolve({ id: 'new', ...data, headUser: null, pocUser: null })),
      update: jest.fn().mockImplementation(({ data }: any) => Promise.resolve({ id: 'd1', name: 'Service', code: 'SRV', ...data, headUser: null, pocUser: null })),
    },
    tenantMembership: {
      findFirst: jest.fn().mockResolvedValue(o.staff === false ? null : { id: 'm1' }),
      findMany: jest.fn().mockResolvedValue([{ user: { id: 'u1', fullName: 'Asha', email: 'a@x.com', phoneNumber: null } }]),
    },
    serviceTicket: { count: jest.fn().mockResolvedValue(o.openTickets ?? 0) },
    employeeProfile: { count: jest.fn().mockResolvedValue(o.staffInDept ?? 0) },
    product: {
      count: jest.fn().mockResolvedValue(o.productsFound ?? 0),
      updateMany: jest.fn().mockImplementation((args: any) => args),
    },
    $transaction: jest.fn().mockResolvedValue([]),
  };
  const audit: any = { record: jest.fn().mockResolvedValue(undefined) };
  // Real limit check, with the plan's department limit
  const entitlements: any = {
    requireWithinLimit: jest.fn().mockImplementation(async (_t: string, _k: string, used: () => Promise<number>) => {
      const max = o.maxDepartments === undefined ? 2 : o.maxDepartments;
      if (max !== null && (await used()) >= max) throw new ForbiddenException(`Your plan allows ${max} departments.`);
    }),
  };
  const svc = new DepartmentsService(prisma, audit, entitlements);
  return { svc, prisma, entitlements };
}

const service = { id: 'd1', tenantId: TENANT, name: 'Service', code: 'SRV', isActive: true, deletedAt: null };

describe('Departments: who can be head or contact person', () => {
  it('the head and contact pickers list staff only, never customers', async () => {
    const { svc, prisma } = build();
    await svc.getEligibleUsers(TENANT);
    expect(prisma.tenantMembership.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ tenantId: TENANT, role: { name: { in: ['CLIENT_ADMIN', 'DEPARTMENT_ADMIN', 'SUPPORT_EMPLOYEE'] } } }),
      }),
    );
  });

  it('refuses a head who is not active staff of this company (a customer, or someone from another company)', async () => {
    const { svc, prisma } = build({ staff: false });
    await expect(svc.createDepartment(TENANT, 'admin', { name: 'Service', code: 'SRV', headUserId: 'customer-1' })).rejects.toThrow(
      'Department head must be an active staff member of your company.',
    );
    expect(prisma.department.create).not.toHaveBeenCalled();
  });

  it('refuses such a contact person on edit as well', async () => {
    const { svc, prisma } = build({ staff: false, existing: service });
    await expect(svc.updateDepartment(TENANT, 'd1', 'admin', { pocUserId: 'customer-1' })).rejects.toThrow(BadRequestException);
    expect(prisma.department.update).not.toHaveBeenCalled();
  });

  it('accepts active staff', async () => {
    const { svc, prisma } = build();
    await svc.createDepartment(TENANT, 'admin', { name: 'Service', code: 'SRV', headUserId: 'staff-1' });
    expect(prisma.department.create).toHaveBeenCalled();
  });
});

describe('Departments: reusing the code of a deleted department', () => {
  it('a deleted department with the same code is renamed first, so the new one can be created', async () => {
    const { svc, prisma } = build({ deletedHolders: [{ id: 'old-dept-id-123' }] });
    await svc.createDepartment(TENANT, 'admin', { name: 'Service', code: 'srv' });
    expect(prisma.department.update).toHaveBeenCalledWith({ where: { id: 'old-dept-id-123' }, data: { code: 'SRV~DEL-old-dept' } });
    expect(prisma.department.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ code: 'SRV' }) }));
  });

  it('deleting a department frees its code straight away', async () => {
    const { svc, prisma } = build({ existing: service });
    await svc.deleteDepartment(TENANT, 'd1', 'admin');
    expect(prisma.department.update).toHaveBeenCalledWith({
      where: { id: 'd1' },
      data: { deletedAt: expect.any(Date), code: 'SRV~DEL-d1' },
    });
  });
});

describe('Departments: closing one down with work left in it', () => {
  it('delete is refused while open tickets or staff remain, saying what to move', async () => {
    const { svc, prisma } = build({ existing: service, openTickets: 4, staffInDept: 2 });
    await expect(svc.deleteDepartment(TENANT, 'd1', 'admin')).rejects.toThrow(
      "'Service' still has 4 open tickets and 2 staff members. Move them to another department before deleting it.",
    );
    expect(prisma.department.update).not.toHaveBeenCalled();
  });

  it('switching off is refused while open tickets remain (staff may stay)', async () => {
    const { svc, prisma } = build({ existing: service, openTickets: 1, staffInDept: 3 });
    await expect(svc.toggleDepartmentStatus(TENANT, 'd1', 'admin', false)).rejects.toThrow("'Service' still has 1 open ticket.");
    await expect(svc.updateDepartment(TENANT, 'd1', 'admin', { isActive: false })).rejects.toThrow(BadRequestException);
    expect(prisma.department.update).not.toHaveBeenCalled();
  });

  it('an empty department can be switched off and deleted', async () => {
    const { svc, prisma } = build({ existing: service });
    await svc.toggleDepartmentStatus(TENANT, 'd1', 'admin', false);
    await svc.deleteDepartment(TENANT, 'd1', 'admin');
    expect(prisma.department.update).toHaveBeenCalledTimes(2);
  });
});

describe('Departments: plan limit counts active departments only', () => {
  it('counts only active, not deleted departments', async () => {
    const { svc, prisma } = build({ activeCount: 1 });
    await svc.createDepartment(TENANT, 'admin', { name: 'Installation', code: 'INS' });
    expect(prisma.department.count).toHaveBeenCalledWith({ where: { tenantId: TENANT, deletedAt: null, isActive: true } });
  });

  it('a switched-off department frees its place: a new one can be added', async () => {
    const { svc, prisma } = build({ activeCount: 1, maxDepartments: 2 });
    await svc.createDepartment(TENANT, 'admin', { name: 'Installation', code: 'INS' });
    expect(prisma.department.create).toHaveBeenCalled();
  });

  it('switching a department back on checks the limit (no way round it)', async () => {
    const off = { ...service, isActive: false };
    const { svc, prisma } = build({ existing: off, activeCount: 2, maxDepartments: 2 });
    await expect(svc.toggleDepartmentStatus(TENANT, 'd1', 'admin', true)).rejects.toThrow('Your plan allows 2 departments.');
    await expect(svc.updateDepartment(TENANT, 'd1', 'admin', { isActive: true })).rejects.toThrow(ForbiddenException);
    expect(prisma.department.update).not.toHaveBeenCalled();
  });

  it('a department created switched off does not use a place', async () => {
    const { svc, entitlements } = build({ activeCount: 2, maxDepartments: 2 });
    await svc.createDepartment(TENANT, 'admin', { name: 'Old', code: 'OLD', isActive: false });
    expect(entitlements.requireWithinLimit).not.toHaveBeenCalled();
  });
});

describe('Departments: skills, services, issue types and products are saved', () => {
  it('saves the lists cleaned: trimmed, repeats (any case) and blanks dropped', async () => {
    const { svc, prisma } = build();
    await svc.createDepartment(TENANT, 'admin', {
      name: 'Service',
      code: 'SRV',
      skills: [' PLC ', 'plc', 'VFD', '', 'Panel   Wiring'],
      services: ['Installation', 'AMC'],
      issueTypes: ['Motor failure'],
    });
    expect(prisma.department.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          skills: ['PLC', 'VFD', 'Panel Wiring'],
          services: ['Installation', 'AMC'],
          issueTypes: ['Motor failure'],
        }),
      }),
    );
  });

  it('edit changes only the lists it sends', async () => {
    const { svc, prisma } = build({ existing: service });
    await svc.updateDepartment(TENANT, 'd1', 'admin', { skills: ['Hydraulics'] });
    const data = prisma.department.update.mock.calls[0][0].data;
    expect(data.skills).toEqual(['Hydraulics']);
    expect(data.services).toBeUndefined();
    expect(data.issueTypes).toBeUndefined();
  });

  it('picked products move to the department; its other products are released', async () => {
    const { svc, prisma } = build({ existing: service, productsFound: 2 });
    await svc.updateDepartment(TENANT, 'd1', 'admin', { productIds: ['p1', 'p2'] });
    expect(prisma.$transaction).toHaveBeenCalled();
    expect(prisma.product.updateMany).toHaveBeenCalledWith({
      where: { tenantId: TENANT, departmentId: 'd1', deletedAt: null, id: { notIn: ['p1', 'p2'] } },
      data: { departmentId: null },
    });
    expect(prisma.product.updateMany).toHaveBeenCalledWith({
      where: { tenantId: TENANT, id: { in: ['p1', 'p2'] }, deletedAt: null },
      data: { departmentId: 'd1' },
    });
  });

  it("refuses products that are not this company's", async () => {
    const { svc, prisma } = build({ existing: service, productsFound: 1 });
    await expect(svc.updateDepartment(TENANT, 'd1', 'admin', { productIds: ['p1', 'other-company-product'] })).rejects.toThrow(
      'Some products were not found in your company.',
    );
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('without productIds the products are left as they are', async () => {
    const { svc, prisma } = build({ existing: service });
    await svc.updateDepartment(TENANT, 'd1', 'admin', { name: 'Service Team' });
    expect(prisma.product.updateMany).not.toHaveBeenCalled();
  });
});
