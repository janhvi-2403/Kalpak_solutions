import { ForbiddenException } from '@nestjs/common';
import { DepartmentAnnouncementsService } from '../src/modules/departments/department-announcements.service';

const ctx = (role: string, userId = 'u1') => ({ tenantId: 't1', userId, roles: [role], permissions: [], isSuperAdmin: false });

function build({ headOf = [] as string[], profileDept = null as string | null } = {}) {
  const created: any[] = [];
  const prisma: any = {
    department: {
      findFirst: jest.fn().mockResolvedValue({ id: 'd-mech' }),
      findMany: jest.fn(async (args: any) =>
        args.where.headUserId ? headOf.map((id) => ({ id })) : [{ id: 'd-mech', name: 'Mechanical Service' }],
      ),
    },
    employeeProfile: { findFirst: jest.fn().mockResolvedValue(profileDept ? { departmentId: profileDept } : null) },
    tenantPolicy: { findUnique: jest.fn().mockResolvedValue({ allowSelfAssign: true }) },
    user: { findUnique: jest.fn().mockResolvedValue({ fullName: 'Asha Head' }) },
    departmentAnnouncement: {
      findMany: jest.fn().mockResolvedValue([{ id: 'n1', departmentId: 'd-mech', title: 'T', message: 'M' }]),
      findFirst: jest.fn().mockResolvedValue({ id: 'n1', departmentId: 'd-mech' }),
      create: jest.fn(async ({ data }: any) => (created.push(data), { id: 'n2', ...data })),
      update: jest.fn().mockResolvedValue({}),
    },
  };
  return { svc: new DepartmentAnnouncementsService(prisma), prisma, created };
}

describe('department notice board', () => {
  it('the department head posts a notice, saved with their name', async () => {
    const { svc, created } = build({ headOf: ['d-mech'] });
    await svc.create(ctx('DEPARTMENT_ADMIN') as any, 'd-mech', { title: ' Bench A down ', message: '2-4 PM', isUrgent: true });
    expect(created[0]).toMatchObject({ tenantId: 't1', departmentId: 'd-mech', title: 'Bench A down', isUrgent: true, authorName: 'Asha Head' });
  });

  it('the company admin can post in any department', async () => {
    const { svc, created } = build();
    await svc.create(ctx('CLIENT_ADMIN') as any, 'd-mech', { title: 'T', message: 'M' });
    expect(created).toHaveLength(1);
  });

  it('an engineer cannot post', async () => {
    const { svc } = build({ profileDept: 'd-mech' });
    await expect(svc.create(ctx('SUPPORT_EMPLOYEE') as any, 'd-mech', { title: 'T', message: 'M' })).rejects.toBeInstanceOf(ForbiddenException);
  });

  it("a head cannot post in another department", async () => {
    const { svc } = build({ headOf: ['d-it'] });
    await expect(svc.create(ctx('DEPARTMENT_ADMIN') as any, 'd-mech', { title: 'T', message: 'M' })).rejects.toBeInstanceOf(ForbiddenException);
  });

  it("an engineer reads their own department's notices, not others'", async () => {
    const { svc } = build({ profileDept: 'd-mech' });
    await expect(svc.list(ctx('SUPPORT_EMPLOYEE') as any, 'd-mech')).resolves.toHaveLength(1);
    await expect(svc.list(ctx('SUPPORT_EMPLOYEE') as any, 'd-it')).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('"mine" is limited to the engineer\'s department and names it', async () => {
    const { svc, prisma } = build({ profileDept: 'd-mech' });
    const rows = await svc.listMine(ctx('SUPPORT_EMPLOYEE') as any);
    expect(prisma.departmentAnnouncement.findMany.mock.calls[0][0].where.departmentId).toEqual({ in: ['d-mech'] });
    expect(rows[0]?.departmentName).toBe('Mechanical Service');
  });

  it('an engineer without a department sees nothing', async () => {
    const { svc } = build();
    await expect(svc.listMine(ctx('SUPPORT_EMPLOYEE') as any)).resolves.toEqual([]);
  });
});
