import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { TicketEventType, TicketStatus } from '@kalpak/database';
import { SystemRole } from '@kalpak/types';
import { PrismaService } from '../../core/database/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { pickAssignee } from './assignment-engine';
import { TicketAccessScope } from './ticket-access';
import { countOpenTicketsByUser } from './ticket-workload';

const STAFF_ROLES: string[] = [SystemRole.SUPPORT_EMPLOYEE, SystemRole.DEPARTMENT_ADMIN, SystemRole.CLIENT_ADMIN];
const FINAL_STATUSES: TicketStatus[] = [TicketStatus.CLOSED, TicketStatus.CANCELLED];

export type AssignmentMode = 'MANUAL' | 'AUTO' | 'SELF';

export interface AutoAssignResult {
  outcome: 'ASSIGNED' | 'QUEUED' | 'UNROUTED' | 'SKIPPED';
  assigneeId?: string;
  departmentId?: string | null;
  reason?: string;
}

/**
 * Owns every change of a ticket's assignee: automatic assignment, manual (re)assignment by a
 * department head or admin, and employees taking tickets from their department queue.
 */
@Injectable()
export class TicketAssignmentService {
  private readonly logger = new Logger(TicketAssignmentService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notificationsService: NotificationsService,
  ) {}

  // ─────────────────────────────────────────────────────────────────────────
  // Automatic assignment (called when a ticket is created, and by timers later)
  // ─────────────────────────────────────────────────────────────────────────
  async autoAssignTicket(
    tenantId: string,
    ticketId: string,
    opts: { excludeUserIds?: string[] } = {},
  ): Promise<AutoAssignResult> {
    const [ticket, policy] = await Promise.all([
      this.prisma.serviceTicket.findFirst({
        where: { id: ticketId, tenantId, deletedAt: null },
        select: {
          id: true,
          title: true,
          category: true,
          status: true,
          departmentId: true,
          assignedToUserId: true,
          product: { select: { name: true } },
          customerAsset: { select: { product: { select: { name: true } } } },
        },
      }),
      this.prisma.tenantPolicy.findUnique({ where: { tenantId } }),
    ]);
    if (!ticket || ticket.assignedToUserId || FINAL_STATUSES.includes(ticket.status)) {
      return { outcome: 'SKIPPED', reason: 'Ticket missing, already assigned or closed' };
    }

    // 1. Department: routing result, else the company's default department
    let departmentId = ticket.departmentId;
    if (!departmentId && policy?.defaultDepartmentId) {
      departmentId = policy.defaultDepartmentId;
      await this.prisma.serviceTicket.updateMany({
        where: { id: ticketId, tenantId, departmentId: null },
        data: { departmentId },
      });
    }
    if (!departmentId) {
      await this.notifyAdminsUnrouted(tenantId, ticketId);
      return { outcome: 'UNROUTED', departmentId: null, reason: 'No department matched and no default department set' };
    }

    // 2. Manual mode: the ticket waits in the department queue for the head
    const strategy = policy?.assignmentStrategy ?? 'MANUAL_DEPT_HEAD';
    if (strategy === 'MANUAL_DEPT_HEAD') {
      await this.notifyDepartmentQueue(tenantId, ticketId, departmentId, 'Manual assignment mode');
      return { outcome: 'QUEUED', departmentId, reason: 'Manual assignment mode' };
    }

    // 3. Auto mode: pick the best available employee in the department
    const department = await this.prisma.department.findFirst({
      where: { id: departmentId, tenantId, deletedAt: null },
      select: { headUserId: true },
    });
    const exclude = [...(opts.excludeUserIds ?? []), ...(department?.headUserId ? [department.headUserId] : [])];

    const profiles = await this.prisma.employeeProfile.findMany({
      where: {
        tenantId,
        departmentId,
        isAvailable: true,
        ...(exclude.length > 0 && { userId: { notIn: exclude } }),
        user: {
          isActive: true,
          deletedAt: null,
          memberships: { some: { tenantId, role: { name: SystemRole.SUPPORT_EMPLOYEE } } },
        },
      },
      select: { userId: true, skills: true, maxOpenTickets: true, lastAssignedAt: true },
    });

    const openTickets = await countOpenTicketsByUser(
      this.prisma,
      tenantId,
      profiles.map((p) => p.userId),
    );
    const ticketText = [
      ticket.category,
      ticket.product?.name,
      ticket.customerAsset?.product?.name,
      ticket.title,
    ]
      .filter(Boolean)
      .join(' ');

    const pick = pickAssignee({
      candidates: profiles,
      openTickets,
      defaultCapacity: policy?.maxOpenTicketsPerAgent ?? 10,
      ticketText,
      useSkills: strategy === 'AUTO_SKILLS',
    });

    if (!pick) {
      const reason =
        profiles.length === 0
          ? 'No available employees in this department'
          : 'Every available employee is at their open-ticket limit';
      await this.notifyDepartmentQueue(tenantId, ticketId, departmentId, reason);
      return { outcome: 'QUEUED', departmentId, reason };
    }

    const note = pick.matchedSkill
      ? `Auto-assigned (skill "${pick.matchedSkill}", ${pick.openTickets} open tickets)`
      : `Auto-assigned to least busy available employee (${pick.openTickets} open tickets)`;
    const ok = await this.applyAssignment({
      tenantId,
      ticketId,
      assigneeId: pick.userId,
      actorUserId: null,
      departmentId,
      note,
      expectedAssigneeId: null,
      mode: 'AUTO',
    });
    if (!ok) return { outcome: 'SKIPPED', reason: 'Ticket was assigned by someone else meanwhile' };
    return { outcome: 'ASSIGNED', assigneeId: pick.userId, departmentId };
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Manual assignment / reassignment (department head or admin)
  // ─────────────────────────────────────────────────────────────────────────
  async assignManually(
    tenantId: string,
    ticketId: string,
    actorUserId: string,
    dto: { assignedToUserId: string; departmentId?: string; note?: string },
    scope?: TicketAccessScope,
  ): Promise<void> {
    const ticket = await this.prisma.serviceTicket.findFirst({
      where: { id: ticketId, tenantId, deletedAt: null },
      select: { id: true, status: true, assignedToUserId: true, departmentId: true },
    });
    if (!ticket) throw new NotFoundException('Ticket not found');
    if (FINAL_STATUSES.includes(ticket.status)) {
      throw new BadRequestException(`Cannot assign a ${ticket.status} ticket`);
    }
    if (ticket.assignedToUserId === dto.assignedToUserId) {
      throw new BadRequestException('Ticket is already assigned to this person');
    }
    const isReassign = Boolean(ticket.assignedToUserId);
    if (isReassign && !dto.note?.trim()) {
      throw new BadRequestException('A reason is required when reassigning a ticket');
    }

    if (dto.departmentId) {
      const dept = await this.prisma.department.findFirst({
        where: { id: dto.departmentId, tenantId, deletedAt: null },
        select: { id: true },
      });
      if (!dept) throw new NotFoundException('Department not found in this organization');
    }

    // Department heads may only hand tickets to people in the departments they manage
    const restrictTo = scope?.kind === 'DEPARTMENTS' ? scope.departmentIds : undefined;
    await this.validateAssignee(tenantId, dto.assignedToUserId, restrictTo);

    const ok = await this.applyAssignment({
      tenantId,
      ticketId,
      assigneeId: dto.assignedToUserId,
      actorUserId,
      departmentId: dto.departmentId ?? null,
      note: dto.note?.trim(),
      expectedAssigneeId: ticket.assignedToUserId,
      mode: 'MANUAL',
    });
    if (!ok) {
      throw new ConflictException('This ticket was just assigned by someone else. Refresh and try again.');
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Self-assignment from the department queue ("Take it")
  // ─────────────────────────────────────────────────────────────────────────
  async takeTicket(tenantId: string, ticketId: string, userId: string): Promise<void> {
    const [ticket, policy, profile] = await Promise.all([
      this.prisma.serviceTicket.findFirst({
        where: { id: ticketId, tenantId, deletedAt: null },
        select: { id: true, status: true, assignedToUserId: true, departmentId: true },
      }),
      this.prisma.tenantPolicy.findUnique({ where: { tenantId } }),
      this.prisma.employeeProfile.findFirst({
        where: { tenantId, userId },
        select: { departmentId: true, maxOpenTickets: true },
      }),
    ]);
    if (!ticket) throw new NotFoundException('Ticket not found');
    if (policy && !policy.allowSelfAssign) {
      throw new ForbiddenException('Your organization does not allow taking tickets from the queue');
    }
    if (ticket.assignedToUserId) {
      throw new ConflictException('This ticket has already been taken');
    }
    if (FINAL_STATUSES.includes(ticket.status)) {
      throw new BadRequestException(`Cannot take a ${ticket.status} ticket`);
    }
    if (!profile?.departmentId || profile.departmentId !== ticket.departmentId) {
      throw new ForbiddenException('You can only take tickets from your own department queue');
    }

    const open = (await countOpenTicketsByUser(this.prisma, tenantId, [userId])).get(userId) ?? 0;
    const cap = profile.maxOpenTickets ?? policy?.maxOpenTicketsPerAgent ?? 10;
    if (open >= cap) {
      throw new BadRequestException(`You already have ${open} open tickets (limit ${cap}). Finish some first.`);
    }

    const ok = await this.applyAssignment({
      tenantId,
      ticketId,
      assigneeId: userId,
      actorUserId: userId,
      departmentId: null,
      note: 'Taken from the department queue',
      expectedAssigneeId: null,
      mode: 'SELF',
    });
    if (!ok) throw new ConflictException('This ticket has already been taken');
  }

  /** Ensures an assignee is an active staff member of this tenant (and, if given, of these departments). */
  async validateAssignee(tenantId: string, userId: string, restrictToDepartmentIds?: string[]) {
    const membership = await this.prisma.tenantMembership.findUnique({
      where: { uq_membership_tenant_user: { tenantId, userId } },
      select: {
        role: { select: { name: true } },
        user: { select: { isActive: true, deletedAt: true } },
      },
    });
    if (!membership || !membership.user.isActive || membership.user.deletedAt) {
      throw new NotFoundException('Assignee is not an active member of this organization');
    }
    if (!STAFF_ROLES.includes(membership.role.name)) {
      throw new BadRequestException('Tickets can only be assigned to staff members');
    }

    if (restrictToDepartmentIds) {
      const [profile, headed] = await Promise.all([
        this.prisma.employeeProfile.findFirst({ where: { tenantId, userId }, select: { departmentId: true } }),
        this.prisma.department.count({
          where: { tenantId, headUserId: userId, id: { in: restrictToDepartmentIds }, deletedAt: null },
        }),
      ]);
      const inDept = profile?.departmentId ? restrictToDepartmentIds.includes(profile.departmentId) : false;
      if (!inDept && headed === 0) {
        throw new ForbiddenException('You can only assign tickets to members of your department');
      }
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Core: race-safe assignee change + history + notification
  // ─────────────────────────────────────────────────────────────────────────
  /**
   * Changes the assignee only if it is still `expectedAssigneeId` (optimistic concurrency), so a
   * department head and the engine (or two employees) can never both win. Returns false if the
   * ticket changed in the meantime.
   */
  private async applyAssignment(p: {
    tenantId: string;
    ticketId: string;
    assigneeId: string;
    actorUserId: string | null;
    departmentId: string | null;
    note?: string;
    expectedAssigneeId: string | null;
    mode: AssignmentMode;
  }): Promise<boolean> {
    const now = new Date();

    const changed = await this.prisma.$transaction(async (tx) => {
      const ticket = await tx.serviceTicket.findFirst({
        where: { id: p.ticketId, tenantId: p.tenantId, deletedAt: null },
        select: { status: true, departmentId: true, assignedToUserId: true },
      });
      if (!ticket) return false;

      // A newly assigned person must accept the ticket again
      const newStatus: TicketStatus = ['OPEN', 'ASSIGNED', 'IN_PROGRESS'].includes(ticket.status)
        ? TicketStatus.ASSIGNED
        : ticket.status;

      const res = await tx.serviceTicket.updateMany({
        where: {
          id: p.ticketId,
          tenantId: p.tenantId,
          deletedAt: null,
          assignedToUserId: p.expectedAssigneeId,
          status: { notIn: FINAL_STATUSES },
        },
        data: {
          assignedToUserId: p.assigneeId,
          departmentId: p.departmentId ?? ticket.departmentId,
          status: newStatus,
          assignedAt: now,
          acceptedAt: null,
        },
      });
      if (res.count === 0) return false;

      if (ticket.assignedToUserId) {
        await tx.ticketAssignment.updateMany({
          where: { ticketId: p.ticketId, isActive: true },
          data: { isActive: false, unassignedAt: now },
        });
        await tx.employeeProfile.updateMany({
          where: { userId: ticket.assignedToUserId, tenantId: p.tenantId, activeTicketsCount: { gt: 0 } },
          data: { activeTicketsCount: { decrement: 1 } },
        });
      }

      await tx.ticketAssignment.create({
        data: {
          tenantId: p.tenantId,
          ticketId: p.ticketId,
          assignedToUserId: p.assigneeId,
          assignedByUserId: p.actorUserId,
          departmentId: p.departmentId ?? ticket.departmentId,
          isActive: true,
        },
      });
      await tx.employeeProfile.updateMany({
        where: { userId: p.assigneeId, tenantId: p.tenantId },
        data: { activeTicketsCount: { increment: 1 }, lastAssignedAt: now },
      });
      await tx.ticketTimeline.create({
        data: {
          tenantId: p.tenantId,
          ticketId: p.ticketId,
          eventType: ticket.assignedToUserId ? TicketEventType.REASSIGNED : TicketEventType.ASSIGNED,
          actorUserId: p.actorUserId,
          previousStatus: ticket.status,
          newStatus,
          note: p.note,
          visibility: 'INTERNAL',
          metadata: {
            mode: p.mode,
            assignedToUserId: p.assigneeId,
            previousAssigneeId: ticket.assignedToUserId,
          },
        },
      });
      return true;
    });

    if (changed) {
      await this.notifyAssignee(p.tenantId, p.ticketId, p.assigneeId, p.actorUserId).catch((err) =>
        this.logger.warn(`Assignment notification failed for ticket ${p.ticketId}: ${err}`),
      );
    }
    return changed;
  }

  private async notifyAssignee(tenantId: string, ticketId: string, userId: string, actorUserId: string | null) {
    const [ticket, tech] = await Promise.all([
      this.prisma.serviceTicket.findFirst({
        where: { id: ticketId, tenantId },
        select: {
          id: true,
          ticketNumber: true,
          title: true,
          priority: true,
          raisedForCustomer: { select: { companyName: true } },
          customerAsset: {
            select: { serialNumber: true, product: { select: { name: true, modelNumber: true } } },
          },
        },
      }),
      this.prisma.user.findUnique({
        where: { id: userId },
        select: { id: true, fullName: true, email: true, phoneNumber: true },
      }),
    ]);
    if (!ticket || !tech) return;
    await this.notificationsService.dispatchTicketAssigned({
      tenantId,
      ticket: ticket as any,
      technician: { id: tech.id, fullName: tech.fullName, email: tech.email, phone: tech.phoneNumber },
      assignedByUserId: actorUserId || undefined,
    });
  }

  /** Tells the department head(s) that a ticket is waiting in their queue. */
  private async notifyDepartmentQueue(tenantId: string, ticketId: string, departmentId: string, reason: string) {
    try {
      const [ticket, dept] = await Promise.all([
        this.prisma.serviceTicket.findFirst({ where: { id: ticketId, tenantId }, select: { ticketNumber: true, title: true } }),
        this.prisma.department.findFirst({ where: { id: departmentId, tenantId }, select: { name: true, headUserId: true } }),
      ]);
      if (!ticket || !dept?.headUserId) {
        await this.notifyAdminsUnrouted(tenantId, ticketId);
        return;
      }
      await this.notificationsService.createNotification({
        tenantId,
        userId: dept.headUserId,
        type: 'TICKET_CREATED' as any,
        title: `${ticket.ticketNumber} waiting in ${dept.name} queue`,
        message: `"${ticket.title}" needs an assignee. ${reason}.`,
        link: `/dashboard/tickets/${ticketId}`,
        metadata: { ticketId, departmentId, reason },
      });
    } catch (err) {
      this.logger.warn(`Queue notification failed for ticket ${ticketId}: ${err}`);
    }
  }

  /** Tickets with no department (and no default) go to the client admins to route. */
  private async notifyAdminsUnrouted(tenantId: string, ticketId: string) {
    try {
      const [ticket, admins] = await Promise.all([
        this.prisma.serviceTicket.findFirst({ where: { id: ticketId, tenantId }, select: { ticketNumber: true, title: true } }),
        this.prisma.tenantMembership.findMany({
          where: { tenantId, role: { name: SystemRole.CLIENT_ADMIN } },
          select: { userId: true },
        }),
      ]);
      if (!ticket) return;
      for (const admin of admins) {
        await this.notificationsService.createNotification({
          tenantId,
          userId: admin.userId,
          type: 'TICKET_CREATED' as any,
          title: `${ticket.ticketNumber} needs a department`,
          message: `"${ticket.title}" could not be routed. Pick a department or set a default department in Settings.`,
          link: `/dashboard/tickets/${ticketId}`,
          metadata: { ticketId },
        });
      }
    } catch (err) {
      this.logger.warn(`Unrouted notification failed for ticket ${ticketId}: ${err}`);
    }
  }
}
