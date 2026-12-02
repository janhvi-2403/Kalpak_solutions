import { Prisma } from '@kalpak/database';
import { SystemRole, TenantContext } from '@kalpak/types';
import { PrismaService } from '../../core/database/prisma.service';

/**
 * Which tickets a staff member may see and act on (enforced on the server, never only in the UI):
 * - Client admin / super admin: every ticket in the company
 * - Department head: tickets of the departments they head (or belong to as DEPARTMENT_ADMIN),
 *   plus anything assigned to them
 * - Support employee: tickets assigned to them, plus their department's unassigned queue when
 *   the company allows self-assignment
 * - Anyone else (e.g. customers, who use the portal API): nothing
 */
export type TicketAccessScope =
  | { kind: 'ALL' }
  | { kind: 'DEPARTMENTS'; userId: string; departmentIds: string[] }
  | { kind: 'OWN'; userId: string; queueDepartmentId: string | null }
  | { kind: 'NONE' };

export async function resolveTicketAccessScope(
  prisma: PrismaService,
  ctx: TenantContext,
): Promise<TicketAccessScope> {
  const role = ctx.roles[0];
  if (ctx.isSuperAdmin || role === SystemRole.CLIENT_ADMIN) {
    return { kind: 'ALL' };
  }

  const [headed, profile] = await Promise.all([
    prisma.department.findMany({
      where: { tenantId: ctx.tenantId, headUserId: ctx.userId, deletedAt: null },
      select: { id: true },
    }),
    prisma.employeeProfile.findFirst({
      where: { tenantId: ctx.tenantId, userId: ctx.userId },
      select: { departmentId: true },
    }),
  ]);

  const headedIds = headed.map((d) => d.id);
  if (role === SystemRole.DEPARTMENT_ADMIN || headedIds.length > 0) {
    const departmentIds = Array.from(
      new Set([...headedIds, ...(profile?.departmentId ? [profile.departmentId] : [])]),
    );
    return { kind: 'DEPARTMENTS', userId: ctx.userId, departmentIds };
  }

  if (role === SystemRole.SUPPORT_EMPLOYEE) {
    const policy = await prisma.tenantPolicy.findUnique({
      where: { tenantId: ctx.tenantId },
      select: { allowSelfAssign: true },
    });
    const allowQueue = policy?.allowSelfAssign ?? true;
    return {
      kind: 'OWN',
      userId: ctx.userId,
      queueDepartmentId: allowQueue ? profile?.departmentId ?? null : null,
    };
  }

  return { kind: 'NONE' };
}

/** Prisma filter for the tickets visible in a scope. Combine with other filters using AND. */
export function ticketScopeWhere(scope: TicketAccessScope | undefined): Prisma.ServiceTicketWhereInput {
  if (!scope || scope.kind === 'ALL') return {};
  switch (scope.kind) {
    case 'DEPARTMENTS':
      return {
        OR: [
          ...(scope.departmentIds.length > 0 ? [{ departmentId: { in: scope.departmentIds } }] : []),
          { assignedToUserId: scope.userId },
        ],
      };
    case 'OWN':
      return {
        OR: [
          { assignedToUserId: scope.userId },
          ...(scope.queueDepartmentId
            ? [{ departmentId: scope.queueDepartmentId, assignedToUserId: null }]
            : []),
        ],
      };
    default:
      return { id: { in: [] } };
  }
}
