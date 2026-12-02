import { resolveTicketAccessScope, ticketScopeWhere } from '../src/modules/tickets/ticket-access';
import { TenantContext } from '@kalpak/types';

const TENANT = 'tenant-1';

function ctx(role: string, overrides: Partial<TenantContext> = {}): TenantContext {
  return { tenantId: TENANT, userId: 'user-1', roles: [role], permissions: [], isSuperAdmin: false, ...overrides };
}

function mockPrisma(opts: { headed?: string[]; profileDept?: string | null; allowSelfAssign?: boolean }) {
  return {
    department: { findMany: jest.fn().mockResolvedValue((opts.headed ?? []).map((id) => ({ id }))) },
    employeeProfile: {
      findFirst: jest.fn().mockResolvedValue(
        opts.profileDept === undefined ? null : { departmentId: opts.profileDept },
      ),
    },
    tenantPolicy: {
      findUnique: jest.fn().mockResolvedValue(
        opts.allowSelfAssign === undefined ? null : { allowSelfAssign: opts.allowSelfAssign },
      ),
    },
  } as any;
}

describe('Ticket access scope (server-side visibility)', () => {
  it('client admin and super admin see every ticket', async () => {
    expect(await resolveTicketAccessScope(mockPrisma({}), ctx('CLIENT_ADMIN'))).toEqual({ kind: 'ALL' });
    expect(
      await resolveTicketAccessScope(mockPrisma({}), ctx('SUPPORT_EMPLOYEE', { isSuperAdmin: true })),
    ).toEqual({ kind: 'ALL' });
  });

  it('department head sees headed departments plus own department', async () => {
    const scope = await resolveTicketAccessScope(
      mockPrisma({ headed: ['dept-a'], profileDept: 'dept-b' }),
      ctx('DEPARTMENT_ADMIN'),
    );
    expect(scope).toEqual({ kind: 'DEPARTMENTS', userId: 'user-1', departmentIds: ['dept-a', 'dept-b'] });
  });

  it('an employee who is set as head of a department is treated as its head', async () => {
    const scope = await resolveTicketAccessScope(
      mockPrisma({ headed: ['dept-a'], profileDept: 'dept-a' }),
      ctx('SUPPORT_EMPLOYEE'),
    );
    expect(scope.kind).toBe('DEPARTMENTS');
  });

  it('employee sees own tickets plus department queue when self-assign is allowed', async () => {
    const scope = await resolveTicketAccessScope(
      mockPrisma({ profileDept: 'dept-a', allowSelfAssign: true }),
      ctx('SUPPORT_EMPLOYEE'),
    );
    expect(scope).toEqual({ kind: 'OWN', userId: 'user-1', queueDepartmentId: 'dept-a' });
  });

  it('employee does not see the queue when self-assign is off', async () => {
    const scope = await resolveTicketAccessScope(
      mockPrisma({ profileDept: 'dept-a', allowSelfAssign: false }),
      ctx('SUPPORT_EMPLOYEE'),
    );
    expect(scope).toEqual({ kind: 'OWN', userId: 'user-1', queueDepartmentId: null });
  });

  it('customers and unknown roles see nothing through the staff ticket API', async () => {
    expect(await resolveTicketAccessScope(mockPrisma({}), ctx('CUSTOMER'))).toEqual({ kind: 'NONE' });
    expect(await resolveTicketAccessScope(mockPrisma({}), ctx(''))).toEqual({ kind: 'NONE' });
  });

  describe('ticketScopeWhere', () => {
    it('adds no filter for ALL', () => {
      expect(ticketScopeWhere({ kind: 'ALL' })).toEqual({});
      expect(ticketScopeWhere(undefined)).toEqual({});
    });

    it('limits a department head to their departments or their own assignments', () => {
      expect(ticketScopeWhere({ kind: 'DEPARTMENTS', userId: 'u', departmentIds: ['d1'] })).toEqual({
        OR: [{ departmentId: { in: ['d1'] } }, { assignedToUserId: 'u' }],
      });
    });

    it('limits an employee to assigned tickets plus unassigned queue tickets of their department', () => {
      expect(ticketScopeWhere({ kind: 'OWN', userId: 'u', queueDepartmentId: 'd1' })).toEqual({
        OR: [{ assignedToUserId: 'u' }, { departmentId: 'd1', assignedToUserId: null }],
      });
      expect(ticketScopeWhere({ kind: 'OWN', userId: 'u', queueDepartmentId: null })).toEqual({
        OR: [{ assignedToUserId: 'u' }],
      });
    });

    it('matches nothing for NONE', () => {
      expect(ticketScopeWhere({ kind: 'NONE' })).toEqual({ id: { in: [] } });
    });
  });
});
