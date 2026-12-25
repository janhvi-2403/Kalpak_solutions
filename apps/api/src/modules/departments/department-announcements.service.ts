import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { TenantContext } from '@kalpak/types';
import { PrismaService } from '../../core/database/prisma.service';
import { resolveTicketAccessScope, TicketAccessScope } from '../tickets/ticket-access';

const SELECT = {
  id: true,
  departmentId: true,
  title: true,
  message: true,
  isUrgent: true,
  authorName: true,
  createdById: true,
  createdAt: true,
} as const;

/** Newest first; enough for a notice board */
const LIST_LIMIT = 50;

/**
 * Department notice board. Who may do what (checked on the server):
 * - read: company admin (any department), department head (departments they head or belong to),
 *   employee (their own department)
 * - post / delete: company admin, or the head of that department
 */
@Injectable()
export class DepartmentAnnouncementsService {
  constructor(private readonly prisma: PrismaService) {}

  /** Departments whose notices this person may read; null = every department */
  private async readableDepartments(ctx: TenantContext, scope: TicketAccessScope): Promise<string[] | null> {
    if (scope.kind === 'ALL') return null;
    if (scope.kind === 'DEPARTMENTS') return scope.departmentIds;
    if (scope.kind === 'OWN') {
      const profile = await this.prisma.employeeProfile.findFirst({
        where: { tenantId: ctx.tenantId, userId: ctx.userId },
        select: { departmentId: true },
      });
      return profile?.departmentId ? [profile.departmentId] : [];
    }
    return [];
  }

  private async assertDepartment(tenantId: string, departmentId: string) {
    const dept = await this.prisma.department.findFirst({
      where: { id: departmentId, tenantId, deletedAt: null },
      select: { id: true },
    });
    if (!dept) throw new NotFoundException('Department not found');
  }

  async list(ctx: TenantContext, departmentId: string) {
    await this.assertDepartment(ctx.tenantId, departmentId);
    const scope = await resolveTicketAccessScope(this.prisma, ctx);
    const readable = await this.readableDepartments(ctx, scope);
    if (readable && !readable.includes(departmentId)) {
      throw new ForbiddenException('You can only see notices of your own department');
    }
    return this.prisma.departmentAnnouncement.findMany({
      where: { tenantId: ctx.tenantId, departmentId, deletedAt: null },
      select: SELECT,
      orderBy: { createdAt: 'desc' },
      take: LIST_LIMIT,
    });
  }

  /** Notices of every department this person belongs to (employee and head dashboards) */
  async listMine(ctx: TenantContext) {
    const scope = await resolveTicketAccessScope(this.prisma, ctx);
    const readable = await this.readableDepartments(ctx, scope);
    if (readable && readable.length === 0) return [];
    const rows = await this.prisma.departmentAnnouncement.findMany({
      where: { tenantId: ctx.tenantId, deletedAt: null, ...(readable && { departmentId: { in: readable } }) },
      select: SELECT,
      orderBy: { createdAt: 'desc' },
      take: LIST_LIMIT,
    });
    const names = await this.prisma.department.findMany({
      where: { tenantId: ctx.tenantId, id: { in: [...new Set(rows.map((r) => r.departmentId))] } },
      select: { id: true, name: true },
    });
    const nameOf = new Map(names.map((d) => [d.id, d.name]));
    return rows.map((r) => ({ ...r, departmentName: nameOf.get(r.departmentId) ?? null }));
  }

  private async assertCanManage(ctx: TenantContext, departmentId: string) {
    // Same rule as tickets: admins everywhere, heads (named head or Department Head role) in their departments
    const scope = await resolveTicketAccessScope(this.prisma, ctx);
    if (scope.kind === 'ALL') return;
    if (scope.kind === 'DEPARTMENTS' && scope.departmentIds.includes(departmentId)) return;
    throw new ForbiddenException('Only the department head or a company admin can post notices here');
  }

  async create(ctx: TenantContext, departmentId: string, dto: { title: string; message: string; isUrgent?: boolean }) {
    const title = dto.title?.trim();
    const message = dto.message?.trim();
    if (!title || !message) throw new BadRequestException('Write a headline and a message');
    await this.assertDepartment(ctx.tenantId, departmentId);
    await this.assertCanManage(ctx, departmentId);
    const author = await this.prisma.user.findUnique({ where: { id: ctx.userId }, select: { fullName: true } });
    return this.prisma.departmentAnnouncement.create({
      data: {
        tenantId: ctx.tenantId,
        departmentId,
        title,
        message,
        isUrgent: Boolean(dto.isUrgent),
        createdById: ctx.userId,
        authorName: author?.fullName || 'Department Head',
      },
      select: SELECT,
    });
  }

  async remove(ctx: TenantContext, id: string) {
    const notice = await this.prisma.departmentAnnouncement.findFirst({
      where: { id, tenantId: ctx.tenantId, deletedAt: null },
      select: { id: true, departmentId: true },
    });
    if (!notice) throw new NotFoundException('Notice not found');
    await this.assertCanManage(ctx, notice.departmentId);
    await this.prisma.departmentAnnouncement.update({ where: { id }, data: { deletedAt: new Date() } });
    return { deleted: true };
  }
}
